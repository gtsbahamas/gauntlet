/**
 * Pre-commit, branch and project trigger tests.
 *
 * These adapters generate text that other systems execute — a POSIX shell hook
 * and two GitHub workflows. Nothing here can be proven by "it compiles", so the
 * shell script is actually run by `sh` against real repositories, and the
 * workflow files are parsed for the specific properties that make them work
 * rather than eyeballed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SKIP_ENV, preCommitScript, PRE_COMMIT_HOOK_PATH } from '../../src/triggers/precommit.js';
import {
  annotationLevel,
  branchWorkflow,
  BRANCH_WORKFLOW_PATH,
  renderAnnotation,
  renderAnnotations,
  renderJobSummary,
} from '../../src/triggers/branch.js';
import { projectWorkflow, PROJECT_MANUAL_INSTRUCTIONS, PROJECT_WORKFLOW_PATH } from '../../src/triggers/project.js';
import { STAGE_DEFAULTS } from '../../src/core/policy.js';
import type { Finding, Report } from '../../src/core/schema.js';
import { cleanupRepos, commitAll, initGitRepo, makeRepo, writeFiles } from '../fixtures/repo.js';

afterEach(cleanupRepos);

function makeFinding(over: Partial<Finding> = {}): Finding {
  return {
    schemaVersion: 1,
    id: 'find-1',
    occurrenceId: 'occ-1',
    ruleId: 'security/sql-injection',
    type: 'security',
    severity: 'critical',
    title: 'SQL injection',
    claim: 'User input is interpolated into a query.',
    evidence: { file: 'src/user.ts', startLine: 4, endLine: 6, snippet: 'db.query(...)' },
    evidenceStatus: 'exact',
    suggestion: 'Use a parameterized query.',
    confidence: 'high',
    ...over,
  } as Finding;
}

function makeReport(over: Partial<Report> = {}): Report {
  return {
    schemaVersion: 1,
    reportId: 'r1',
    stage: 'branch',
    backend: 'fake',
    startedAt: new Date(0).toISOString(),
    durationMs: 5,
    reviewOutcome: 'findings',
    gateDecision: 'block',
    findings: [makeFinding()],
    suppressedFindingCount: 0,
    invalidFindingCount: 0,
    warnings: [],
    errors: [],
    ...over,
  } as Report;
}

/* ------------------------------------------------------------------ */
/* pre-commit                                                          */
/* ------------------------------------------------------------------ */

/** Install the generated hook and run it exactly as git would. */
function runHook(repo: string, env: Record<string, string> = {}, command?: string[]): { code: number; err: string } {
  const hookPath = path.join(repo, PRE_COMMIT_HOOK_PATH);
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, preCommitScript(command ? { command } : {}), { mode: 0o755 });

  // The hook says everything on stderr, including on the paths where it exits 0,
  // so stderr has to be captured on the success path as well as the failure one.
  const errFile = path.join(repo, 'hook-stderr.txt');
  try {
    execFileSync('sh', [hookPath], {
      cwd: repo,
      encoding: 'utf8',
      // A PATH without gauntlet on it is the whole point of the fail-closed test.
      env: { PATH: '/usr/bin:/bin', HOME: repo, ...env },
      stdio: ['ignore', 'pipe', fs.openSync(errFile, 'w')],
    });
    return { code: 0, err: fs.readFileSync(errFile, 'utf8') };
  } catch (err) {
    // stderr was redirected to the file above, so it is read from there on this
    // path too rather than from the error object, which now carries nothing.
    const e = err as { status?: number };
    return { code: e.status ?? -1, err: fs.readFileSync(errFile, 'utf8') };
  }
}

describe('pre-commit hook script', () => {
  it('is POSIX sh, not bash', () => {
    const script = preCommitScript();
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    // Constructs that dash does not have.
    expect(script).not.toMatch(/\[\[/);
    expect(script).not.toMatch(/\blocal\s/);
  });

  it('fails closed when gauntlet cannot be found, and prints the bypass', () => {
    const repo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'a.ts': 'export const a = 2;\n' });
    execFileSync('git', ['-C', repo, 'add', 'a.ts']);

    const { code, err } = runHook(repo);

    // Fail closed: a gate that cannot run must not look like a pass.
    expect(code).toBe(1);
    expect(err).toContain('not found');
    expect(err).toContain('fails closed');
    // ...but never leave the human with no way through.
    expect(err).toContain(`${DEFAULT_SKIP_ENV}=1`);
    expect(err).toContain('--no-verify');
  });

  it('skips silently when nothing is staged, without invoking a backend', () => {
    const repo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);
    commitAll(repo, 'initial');

    // gauntlet is not on PATH here; exit 0 proves it was never reached.
    const { code } = runHook(repo);
    expect(code).toBe(0);
  });

  it('honours the skip environment variable before anything else', () => {
    const repo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'a.ts': 'export const a = 2;\n' });
    execFileSync('git', ['-C', repo, 'add', 'a.ts']);

    const { code, err } = runHook(repo, { [DEFAULT_SKIP_ENV]: '1' });
    expect(code).toBe(0);
    expect(err).toContain('skipped');
  });

  it('propagates the review exit code so git blocks on findings', () => {
    const repo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'a.ts': 'export const a = 2;\n' });
    execFileSync('git', ['-C', repo, 'add', 'a.ts']);

    // A stand-in "gauntlet" that exits 1, the blocking-findings code.
    const fake = path.join(repo, 'fake-gauntlet.sh');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const { code, err } = runHook(repo, {}, ['sh', fake]);
    expect(code).toBe(1);
    expect(err).toContain('commit blocked');
  });

  it('turns a configuration failure (exit 3) into a blocked commit that says so', () => {
    const repo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'a.ts': 'export const a = 2;\n' });
    execFileSync('git', ['-C', repo, 'add', 'a.ts']);

    const fake = path.join(repo, 'fake-gauntlet.sh');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 3\n', { mode: 0o755 });

    const { code, err } = runHook(repo, {}, ['sh', fake]);
    expect(code).toBe(1);
    expect(err).toContain('configuration is invalid');
  });

  it('passes the commit through when the review is clean', () => {
    const repo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'a.ts': 'export const a = 2;\n' });
    execFileSync('git', ['-C', repo, 'add', 'a.ts']);

    const fake = path.join(repo, 'fake-gauntlet.sh');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    expect(runHook(repo, {}, ['sh', fake]).code).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* branch / CI                                                         */
/* ------------------------------------------------------------------ */

describe('github annotations', () => {
  const policy = STAGE_DEFAULTS.branch;

  it('emits a workflow command anchored to the evidence lines', () => {
    const line = renderAnnotation(makeFinding(), policy);
    expect(line.startsWith('::error ')).toBe(true);
    expect(line).toContain('file=src/user.ts');
    expect(line).toContain('line=4');
    expect(line).toContain('endLine=6');
    expect(line).toContain('dismiss: gauntlet dismiss find-1');
  });

  it('escapes the message and the properties by their different rules', () => {
    const finding = makeFinding({
      title: 'a, b: c',
      claim: 'line one\nline two with 100% risk',
    });
    const line = renderAnnotation(finding, policy);

    // Property values escape the command's own delimiters...
    expect(line).toContain('%2C');
    expect(line).toContain('%3A');
    // ...and a newline in the message must never end the command early.
    expect(line.split('\n')).toHaveLength(1);
    expect(line).toContain('%0A');
    expect(line).toContain('100%25 risk');
  });

  it('grades the annotation by the same threshold the gate used', () => {
    expect(annotationLevel(makeFinding({ severity: 'critical' }), policy)).toBe('error');
    expect(annotationLevel(makeFinding({ severity: 'low' }), policy)).toBe('warning');
    expect(annotationLevel(makeFinding({ severity: 'info' }), policy)).toBe('notice');
  });

  it('annotates review errors too, so a failed review cannot read as a pass', () => {
    const out = renderAnnotations(
      makeReport({ findings: [], reviewOutcome: 'inconclusive', errors: ['backend timed out'] }),
      policy,
    );
    expect(out).toContain('::error ');
    expect(out).toContain('backend timed out');
  });

  it('emits nothing at all for a clean report', () => {
    const out = renderAnnotations(makeReport({ findings: [], reviewOutcome: 'clean', gateDecision: 'pass' }), policy);
    expect(out).toBe('');
  });
});

describe('job summary', () => {
  it('tabulates findings and keeps a pipe from breaking the table', () => {
    const summary = renderJobSummary(makeReport({ findings: [makeFinding({ title: 'a | b' })] }));
    expect(summary).toContain('| Severity | Finding | Location | Rule |');
    expect(summary).toContain('a \\| b');
    expect(summary).toContain('gauntlet dismiss find-1');
  });

  it('says inconclusive out loud rather than showing an empty clean table', () => {
    const summary = renderJobSummary(
      makeReport({ findings: [], reviewOutcome: 'inconclusive', invalidFindingCount: 2, errors: ['bad output'] }),
    );
    expect(summary).toContain('❓');
    expect(summary).toContain('inconclusive, not clean');
    expect(summary).toContain('bad output');
  });

  it('reports adjudicated findings instead of claiming nothing was found', () => {
    const summary = renderJobSummary(
      makeReport({ findings: [], reviewOutcome: 'clean', gateDecision: 'pass', suppressedFindingCount: 3 }),
    );
    expect(summary).toContain('3 previously adjudicated');
  });
});

describe('workflows', () => {
  it('fetches full history, because the branch scope needs a merge base', () => {
    const yaml = branchWorkflow();
    expect(yaml).toContain('fetch-depth: 0');
    expect(yaml).toContain('--stage=branch');
    expect(yaml).toContain('--format=github');
    expect(yaml).toContain('--base=origin/');
  });

  it('passes the backend as a flag the CLI actually accepts', () => {
    // A GAUNTLET_BACKEND env var would be read by nothing and silently ignored.
    const yaml = branchWorkflow({ backend: 'cli' });
    expect(yaml).toContain('--backend=cli');
    expect(yaml).not.toContain('GAUNTLET_BACKEND');
  });

  it('asks for no more permission than reading the repository', () => {
    expect(branchWorkflow()).toContain('contents: read');
    expect(branchWorkflow()).not.toContain('pull-requests: write');
  });

  it('schedules the project sweep and lets it be run by hand', () => {
    const yaml = projectWorkflow({ cron: '0 7 * * 1' });
    expect(yaml).toContain("cron: '0 7 * * 1'");
    expect(yaml).toContain('workflow_dispatch:');
    expect(yaml).toContain('--stage=project');
  });

  it('lets the project sweep pass on findings but not on its own failure', () => {
    const yaml = projectWorkflow();
    // `|| true` would swallow exit 2 and exit 3 along with the findings.
    expect(yaml).not.toContain('|| true');
    expect(yaml).toContain('STATUS -eq 3');
    expect(yaml).toContain('STATUS -eq 2');
  });

  it('documents a manual entry point with its exit codes', () => {
    expect(PROJECT_MANUAL_INSTRUCTIONS).toContain('gauntlet review --stage=project');
    expect(PROJECT_MANUAL_INSTRUCTIONS).toContain('Exit codes');
  });

  it('writes workflows where GitHub looks for them', () => {
    expect(BRANCH_WORKFLOW_PATH.startsWith('.github/workflows/')).toBe(true);
    expect(PROJECT_WORKFLOW_PATH.startsWith('.github/workflows/')).toBe(true);
  });
});
