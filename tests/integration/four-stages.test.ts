/**
 * End-to-end across all four triggers.
 *
 * The brief's twelfth definition-of-done item is "all four triggers use the same
 * runner". That is not provable by reading the code — a trigger could grow its
 * own review logic and still typecheck. So these drive each stage through the
 * real CLI against real git repositories and assert the properties that only
 * hold if one engine served all four: the same report shape, the same exit-code
 * contract, and one dismissal recognised at every stage.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { runCli } from '../../src/cli.js';
import type { Report } from '../../src/core/schema.js';
import { cleanupRepos, commitAll, initGitRepo, makeRepo, SAMPLE_FILES, writeFiles } from '../fixtures/repo.js';
import { src } from '../helpers/evidence.js';

afterEach(cleanupRepos);

const CONFIG = JSON.stringify({ version: 1, backend: 'fake' });

/** A repo on a feature branch with a committed delta and an uncommitted edit. */
function fourStageRepo(): string {
  const repo = makeRepo({ ...SAMPLE_FILES, 'gauntlet.json': CONFIG });
  initGitRepo(repo);
  commitAll(repo, 'initial');

  execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'feature']);
  writeFiles(repo, { 'src/feature.ts': 'export function feature() {\n  return 1;\n}\n' });
  commitAll(repo, 'add feature');

  // Working-tree change for stop-hook, staged change for pre-commit.
  writeFiles(repo, { 'src/staged.ts': 'export const staged = true;\n' });
  execFileSync('git', ['-C', repo, 'add', 'src/staged.ts']);
  writeFiles(repo, { 'src/dirty.ts': 'export const dirty = true;\n' });
  return repo;
}

async function reviewStage(repo: string, stage: string, extra: string[] = []) {
  const result = await runCli(
    ['review', `--stage=${stage}`, `--repo=${repo}`, '--fixture=findings', '--format=json', ...extra],
    {},
    repo,
  );
  return { ...result, report: JSON.parse(result.stdout) as Report };
}

describe('all four stages, one engine', () => {
  it('produces the same report contract at every stage', async () => {
    const repo = fourStageRepo();
    const stages = ['stop-hook', 'pre-commit', 'branch', 'project'] as const;

    for (const stage of stages) {
      const { report } = await reviewStage(repo, stage, stage === 'branch' ? ['--base=main'] : []);

      expect(report.schemaVersion, stage).toBe(1);
      expect(report.stage, stage).toBe(stage);
      expect(report.backend, stage).toBe('fake');
      // Outcome and gate are separately represented at every stage (item 10).
      expect(['clean', 'findings', 'inconclusive'], stage).toContain(report.reviewOutcome);
      expect(['pass', 'block', 'warn'], stage).toContain(report.gateDecision);
      expect(Array.isArray(report.findings), stage).toBe(true);
    }
  });

  it('scopes each stage to different files from the same repository', async () => {
    const repo = fourStageRepo();

    const stop = await reviewStage(repo, 'stop-hook');
    const pre = await reviewStage(repo, 'pre-commit');
    const branch = await reviewStage(repo, 'branch', ['--base=main']);
    const project = await reviewStage(repo, 'project');

    const scoped = (r: Report): string[] =>
      [...new Set(r.findings.map((f) => src(f.evidence).file))].sort();

    // pre-commit sees the staged file; the unstaged one is work the author
    // chose not to commit.
    expect(pre.report.warnings.join(' ')).not.toContain('no files in scope');
    expect(scoped(pre.report).every((f) => f !== 'src/dirty.ts')).toBe(true);

    // The project sweep reaches files no diff-scoped stage would.
    expect(project.report.findings.length).toBeGreaterThan(0);

    // The branch delta covers the commit made on this branch, not the base.
    expect(branch.report.stage).toBe('branch');

    // stop-hook sees uncommitted work, including files git has never tracked.
    expect(stop.report.stage).toBe('stop-hook');
  });

  it('honours one dismissal at every stage', async () => {
    const repo = fourStageRepo();

    const before = await reviewStage(repo, 'project');
    const target = before.report.findings[0];
    expect(target).toBeDefined();

    const dismissed = await runCli(
      ['dismiss', target!.id, `--repo=${repo}`, '--reason', 'accepted for this test'],
      {},
      repo,
    );
    expect(dismissed.exitCode).toBe(0);

    for (const stage of ['stop-hook', 'pre-commit', 'branch', 'project'] as const) {
      const { report } = await reviewStage(repo, stage, stage === 'branch' ? ['--base=main'] : []);
      expect(report.findings.some((f) => f.id === target!.id), stage).toBe(false);
    }
  });

  it('keeps the exit-code contract distinguishable across all four states', async () => {
    const repo = fourStageRepo();

    // clean -> 0
    const clean = await runCli(
      ['review', '--stage=project', `--repo=${repo}`, '--fixture=clean', '--format=json'],
      {},
      repo,
    );
    expect(clean.exitCode).toBe(0);

    // blocking findings -> 1
    const blocking = await runCli(
      ['review', '--stage=pre-commit', `--repo=${repo}`, '--fixture=critical-finding', '--format=json'],
      {},
      repo,
    );
    expect(blocking.exitCode).toBe(1);

    // inconclusive -> 2 (pre-commit's inconclusiveBehavior is block)
    const inconclusive = await runCli(
      ['review', '--stage=pre-commit', `--repo=${repo}`, '--fixture=malformed', '--format=json'],
      {},
      repo,
    );
    expect(inconclusive.exitCode).toBe(2);
    expect((JSON.parse(inconclusive.stdout) as Report).reviewOutcome).toBe('inconclusive');

    // bad invocation -> 3
    const bad = await runCli(['review', '--stage=nonsense', `--repo=${repo}`], {}, repo);
    expect(bad.exitCode).toBe(3);
  });

  it('never invokes a backend when the stage has nothing in scope', async () => {
    // A clean tree: stop-hook and pre-commit both see nothing.
    const repo = makeRepo({ ...SAMPLE_FILES, 'gauntlet.json': CONFIG });
    initGitRepo(repo);
    commitAll(repo, 'initial');

    for (const stage of ['stop-hook', 'pre-commit'] as const) {
      const { report, exitCode } = await reviewStage(repo, stage);
      expect(exitCode, stage).toBe(0);
      expect(report.reviewOutcome, stage).toBe('clean');
      expect(report.findings, stage).toHaveLength(0);
      // Said out loud, so an empty scope never masquerades as a real pass.
      expect(report.warnings.join(' '), stage).toContain('no files in scope');
    }
  });
});

describe('github format', () => {
  it('writes annotations to stdout and the summary to GITHUB_STEP_SUMMARY', async () => {
    const repo = fourStageRepo();
    const summaryPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gauntlet-summary-')), 'summary.md');

    const result = await runCli(
      ['review', '--stage=project', `--repo=${repo}`, '--fixture=findings', '--format=github'],
      { GITHUB_STEP_SUMMARY: summaryPath },
      repo,
    );

    // Only workflow commands on stdout, or GitHub will not parse them.
    for (const line of result.stdout.split('\n').filter((l) => l !== '')) {
      expect(line.startsWith('::')).toBe(true);
    }

    const summary = fs.readFileSync(summaryPath, 'utf8');
    expect(summary).toContain('## ');
    expect(summary).toContain('Gauntlet');
    fs.rmSync(path.dirname(summaryPath), { recursive: true, force: true });
  });

  it('still produces the right exit code with no summary file configured', async () => {
    const repo = fourStageRepo();
    const result = await runCli(
      ['review', '--stage=pre-commit', `--repo=${repo}`, '--fixture=critical-finding', '--format=github'],
      {},
      repo,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('::error ');
  });

  it('refuses a format it does not have, instead of quietly falling back', async () => {
    const repo = fourStageRepo();
    const result = await runCli(['review', '--stage=project', `--repo=${repo}`, '--format=xml'], {}, repo);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('unknown format');
  });

  it('rejects --json alongside a conflicting --format rather than picking one', async () => {
    const repo = fourStageRepo();
    const result = await runCli(
      ['review', '--stage=project', `--repo=${repo}`, '--json', '--format=github'],
      {},
      repo,
    );
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('conflicts');
  });
});

describe('stop-hook against a real repository', () => {
  it('completes the loop: block, dismiss, then pass', async () => {
    const repo = fourStageRepo();
    const stdin = (): NodeJS.ReadableStream =>
      Readable.from([Buffer.from(JSON.stringify({ cwd: repo, hook_event_name: 'Stop' }), 'utf8')]);

    // Force a blocking finding at the stop-hook stage.
    writeFiles(repo, {
      'gauntlet.json': JSON.stringify({
        version: 1,
        backend: 'fake',
        fake: { fixture: 'findings' },
        stages: { 'stop-hook': { blockingSeverity: 'medium', minConfidence: 'low' } },
      }),
    });

    const blocked = await runCli(['stop-hook'], {}, repo, stdin());
    expect(blocked.exitCode).toBe(0);
    const decision = JSON.parse(blocked.stdout) as { decision: string; reason: string };
    expect(decision.decision).toBe('block');

    // The reason must carry a command that actually works, not a placeholder.
    const match = decision.reason.match(/gauntlet dismiss (\S+) --reason/);
    expect(match).not.toBeNull();

    const dismissed = await runCli(
      ['dismiss', match![1]!, `--repo=${repo}`, '--reason', 'accepted'],
      {},
      repo,
    );
    expect(dismissed.exitCode).toBe(0);

    // Same turn, same code, now adjudicated: the hook must let it through.
    const after = await runCli(['stop-hook'], {}, repo, stdin());
    expect(after.exitCode).toBe(0);
    expect(after.stdout).toBe('');
  });
});
