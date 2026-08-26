import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isDirectInvocation, runCli } from '../../src/cli.js';
import { loadMemory } from '../../src/core/memory.js';
import { cleanupRepos, commitAll, git, initGitRepo, makeRepo, SAMPLE_FILES, writeFiles } from '../fixtures/repo.js';
import { src } from '../helpers/evidence.js';

afterEach(cleanupRepos);

describe('gauntlet review', () => {
  it('runs a stage and exits 0 on a clean review', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=pre-commit',
      '--fixture=clean',
      '--file=src/user.ts',
      '--no-write',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/clean/);
  });

  it('exits 1 when a critical finding blocks the stage', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=pre-commit',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--no-write',
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toMatch(/CRITICAL/);
  });

  it('exits 2 when the reviewer output could not be read', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=pre-commit',
      '--fixture=malformed',
      '--file=src/user.ts',
      '--no-write',
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toMatch(/INCONCLUSIVE/);
  });

  it('exits 3 on an unknown stage without running anything', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli(['review', `--repo=${repo}`, '--stage=whenever']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/unknown stage/);
  });

  it('exits 3 when --stage is missing', async () => {
    const result = await runCli(['review']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/--stage is required/);
  });

  it('exits 3 on an unknown backend', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli(['review', `--repo=${repo}`, '--stage=project', '--backend=telepathy']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/unknown backend/);
  });

  it('exits 3 on a malformed gauntlet.json rather than reviewing with defaults', async () => {
    const repo = makeRepo({ ...SAMPLE_FILES, 'gauntlet.json': '{ "version": 1, ' });
    const result = await runCli(['review', `--repo=${repo}`, '--stage=project']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/not valid JSON/);
  });

  it('reads stage policy out of gauntlet.json', async () => {
    const repo = makeRepo({
      ...SAMPLE_FILES,
      'gauntlet.json': JSON.stringify({
        version: 1,
        backend: 'fake',
        stages: { 'pre-commit': { blockingSeverity: 'none' } },
      }),
    });
    const result = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=pre-commit',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--no-write',
    ]);
    // The same critical finding no longer blocks, because the repo said so.
    expect(result.exitCode).toBe(0);
  });

  it('emits machine-readable JSON on request', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=project',
      '--fixture=findings',
      '--json',
      '--no-write',
    ]);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.stage).toBe('project');
    expect(parsed.reviewOutcome).toBe('findings');
    expect(parsed.gateDecision).toBe('warn');
  });

  it('writes the report into .gauntlet/ by default and nowhere else', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    await runCli(['review', `--repo=${repo}`, '--stage=project', '--fixture=findings']);
    expect(fs.existsSync(path.join(repo, '.gauntlet/last-report.json'))).toBe(true);
    expect(fs.readdirSync(repo).sort()).toEqual(['.gauntlet', 'src']);
  });

  it('honours an environment override over a flag', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli(
      ['review', `--repo=${repo}`, '--stage=project', '--fixture=critical-finding', '--json', '--no-write'],
      { GAUNTLET_BLOCKING_SEVERITY: 'critical' },
    );
    expect(JSON.parse(result.stdout).gateDecision).toBe('block');
  });
});

describe('gauntlet dismiss', () => {
  it('appends an auditable record and reports where it went', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'dismiss',
      'f_1234567890abcdef',
      `--repo=${repo}`,
      '--reason=the id is an internal integer, never user input',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/recorded dismissed for f_1234567890abcdef/);

    const { records } = loadMemory(path.join(repo, '.gauntlet/memory.jsonl'));
    expect(records).toHaveLength(1);
    expect(records[0]?.reason).toMatch(/internal integer/);
    expect(records[0]?.by).toBeTruthy();
    expect(records[0]?.scope).toBe('repository');
  });

  it('refuses a dismissal with no reason', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli(['dismiss', 'f_1234', `--repo=${repo}`]);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/--reason is required/);
  });

  it('refuses a path-scoped dismissal with no path', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli(['dismiss', 'f_1234', `--repo=${repo}`, '--reason=x', '--scope=path']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/--path is required/);
  });

  it('refuses a nonsense expiry', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'dismiss',
      'f_1234',
      `--repo=${repo}`,
      '--reason=x',
      '--expires=next tuesday',
    ]);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/ISO-8601/);
  });

  it('closes the loop: dismiss then review, and the finding is gone', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const first = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=pre-commit',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--json',
      '--no-write',
    ]);
    const findingId = JSON.parse(first.stdout).findings[0].id as string;
    expect(first.exitCode).toBe(1);

    await runCli(['dismiss', findingId, `--repo=${repo}`, '--reason=reviewed by hand, id is internal']);

    const second = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=pre-commit',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--json',
      '--no-write',
    ]);
    const report = JSON.parse(second.stdout);
    expect(report.findings).toHaveLength(0);
    expect(report.suppressedFindingCount).toBe(1);
    expect(second.exitCode).toBe(0);
  });
});

describe('flag parsing', () => {
  it('accepts a space-separated value, which is the form the terminal output tells people to type', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'dismiss',
      'f_1234567890abcdef',
      '--repo',
      repo,
      '--reason',
      'the id is an internal integer, never user input',
    ]);
    expect(result.exitCode).toBe(0);
    const { records } = loadMemory(path.join(repo, '.gauntlet/memory.jsonl'));
    expect(records[0]?.reason).toBe('the id is an internal integer, never user input');
  });

  it('accepts the --flag=value form for the same flag', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    await runCli(['dismiss', 'f_1', `--repo=${repo}`, '--reason=short and equal']);
    const { records } = loadMemory(path.join(repo, '.gauntlet/memory.jsonl'));
    expect(records[0]?.reason).toBe('short and equal');
  });

  it('does not let a boolean flag swallow the next argument', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    // --json takes no value; src/user.ts must stay a positional, not become one.
    const result = await runCli([
      'review',
      '--repo',
      repo,
      '--stage',
      'project',
      '--fixture',
      'findings',
      '--json',
      '--no-write',
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).stage).toBe('project');
  });

  it('collects a repeated space-separated flag', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli([
      'review',
      '--repo',
      repo,
      '--stage',
      'pre-commit',
      '--fixture',
      'findings',
      '--file',
      'src/user.ts',
      '--file',
      'src/db.ts',
      '--json',
      '--no-write',
    ]);
    const report = JSON.parse(result.stdout);
    for (const f of report.findings) expect(['src/user.ts', 'src/db.ts']).toContain(src(f.evidence).file);
  });

  it('still refuses a value flag left dangling at the end', async () => {
    const result = await runCli(['dismiss', 'f_1', '--reason']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/requires a value/);
  });
});

describe('usage', () => {
  it('prints usage for --help and exits 0', async () => {
    const result = await runCli(['--help']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/one review engine, four checkpoints/);
  });

  it('prints usage and exits 3 when invoked with nothing', async () => {
    const result = await runCli([]);
    expect(result.exitCode).toBe(3);
  });

  it('exits 3 on an unknown command', async () => {
    const result = await runCli(['reveiw', '--stage=project']);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/unknown command/);
  });

  it('lists init and doctor among the commands it offers', async () => {
    const result = await runCli(['--help']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/gauntlet init/);
    expect(result.stdout).toMatch(/gauntlet doctor/);
  });
});

describe('git-backed stages', () => {
  it('reviews the staged diff at pre-commit', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'src/added.ts': 'export function added() {\n  return eval("1");\n}\n' });
    git(repo, ['add', 'src/added.ts']);

    const result = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=pre-commit',
      '--fixture=findings',
      '--json',
      '--no-write',
    ]);
    const report = JSON.parse(result.stdout);
    expect(report.findings.length).toBeGreaterThan(0);
    for (const f of report.findings) expect(src(f.evidence).file).toBe('src/added.ts');
  });

  it('reviews the branch delta against the merge base', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo, 'main');
    commitAll(repo, 'initial');
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeFiles(repo, { 'src/feature.ts': 'export function feature() {\n  return 1;\n}\n' });
    commitAll(repo, 'feature');

    const result = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=branch',
      '--base=main',
      '--fixture=findings',
      '--json',
      '--no-write',
    ]);
    const report = JSON.parse(result.stdout);
    expect(report.stage).toBe('branch');
    for (const f of report.findings) expect(src(f.evidence).file).toBe('src/feature.ts');
  });

  it('refuses to let a branch dismiss the finding it just introduced', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo, 'main');
    writeFiles(repo, { '.gauntlet/memory.jsonl': '' });
    commitAll(repo, 'initial');

    // Find the id on main, where the dismissal does not exist yet.
    const before = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=branch',
      '--base=main',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--json',
      '--no-write',
    ]);
    const findingId = JSON.parse(before.stdout).findings[0].id as string;

    // On a branch, add the dismissal and the code in the same change.
    git(repo, ['checkout', '-q', '-b', 'sneaky']);
    await runCli(['dismiss', findingId, `--repo=${repo}`, '--reason=nothing to see here']);
    commitAll(repo, 'dismiss my own finding');

    const after = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=branch',
      '--base=main',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--json',
      '--no-write',
    ]);
    const report = JSON.parse(after.stdout);
    expect(report.findings).toHaveLength(1);
    expect(report.suppressedFindingCount).toBe(0);
    expect(report.warnings.join(' ')).toMatch(/dismiss its own finding/);
    expect(after.exitCode).toBe(1);
  });

  it('honours a dismissal that already existed on the base branch', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo, 'main');
    commitAll(repo, 'initial');

    const before = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=branch',
      '--base=main',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--json',
      '--no-write',
    ]);
    const findingId = JSON.parse(before.stdout).findings[0].id as string;

    await runCli(['dismiss', findingId, `--repo=${repo}`, '--reason=adjudicated on main']);
    commitAll(repo, 'record the dismissal on main');

    git(repo, ['checkout', '-q', '-b', 'work']);
    writeFiles(repo, { 'src/other.ts': 'export const o = 1;\n' });
    commitAll(repo, 'unrelated work');

    const after = await runCli([
      'review',
      `--repo=${repo}`,
      '--stage=branch',
      '--base=main',
      '--fixture=critical-finding',
      '--file=src/user.ts',
      '--json',
      '--no-write',
    ]);
    const report = JSON.parse(after.stdout);
    expect(report.findings).toHaveLength(0);
    expect(report.suppressedFindingCount).toBe(1);
    expect(after.exitCode).toBe(0);
  });
});

/**
 * The bug this guards against shipped invisibly once already: installed via
 * npm, `argv[1]` is `node_modules/.bin/gauntlet` while the module's own URL is
 * the linked `dist/cli.js`. Compared as plain strings they differ, the entry
 * branch never fires, and the binary exits 0 having done nothing — a review
 * gate that passes everything, silently, on every machine but the author's.
 */
describe('the binary knows when it is the program', () => {
  const real = '/pkg/node_modules/gauntlet-review/dist/cli.js';

  it('recognises itself through an npm bin symlink', () => {
    const resolve = (p: string): string => (p === '/pkg/node_modules/.bin/gauntlet' ? real : p);
    expect(isDirectInvocation('/pkg/node_modules/.bin/gauntlet', real, resolve)).toBe(true);
  });

  it('recognises a plain direct invocation', () => {
    expect(isDirectInvocation(real, real, (p) => p)).toBe(true);
  });

  it('says no when something else is the program', () => {
    expect(isDirectInvocation('/pkg/other-tool.js', real, (p) => p)).toBe(false);
    expect(isDirectInvocation(undefined, real, (p) => p)).toBe(false);
  });

  it('falls back to a plain comparison rather than crashing at startup', () => {
    const explode = (): string => {
      throw new Error('ENOENT');
    };
    expect(isDirectInvocation(real, real, explode)).toBe(true);
    expect(isDirectInvocation('/pkg/other.js', real, explode)).toBe(false);
  });
});
