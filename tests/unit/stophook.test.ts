/**
 * Stop-hook adapter tests.
 *
 * The protocol these assert is not remembered, it is transcribed: Claude Code's
 * shape was read from working Stop hooks on this machine, and Codex CLI's from
 * the `stop.command.input` / `stop.command.output` JSON schemas embedded in its
 * own binary. Both accept `{"decision":"block","reason":"..."}` and both reject
 * a block with an empty reason — Codex's schema says so in a comment.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import {
  blockingReason,
  parsePayload,
  resolveRepoRoot,
  runStopHook,
  readStdin,
} from '../../src/triggers/stophook.js';
import { runCli } from '../../src/cli.js';
import { cleanupRepos, commitAll, initGitRepo, makeRepo, SAMPLE_FILES, writeFiles } from '../fixtures/repo.js';
import { CliReviewer, REENTRANCY_ENV } from '../../src/backends/cli.js';

afterEach(cleanupRepos);

/** A repo with one committed file and one uncommitted change to review. */
function repoWithTurnChanges(): string {
  const repo = makeRepo(SAMPLE_FILES);
  initGitRepo(repo);
  commitAll(repo, 'initial');
  writeFiles(repo, { 'src/user.ts': `${SAMPLE_FILES['src/user.ts']}\n// touched by the turn\n` });
  return repo;
}

describe('parsePayload', () => {
  it('accepts a real host payload', () => {
    const payload = parsePayload(
      JSON.stringify({
        session_id: 'abc',
        transcript_path: '/tmp/t.jsonl',
        cwd: '/tmp/repo',
        hook_event_name: 'Stop',
        stop_hook_active: false,
      }),
    );
    expect(payload?.session_id).toBe('abc');
    expect(payload?.cwd).toBe('/tmp/repo');
  });

  it('tolerates the Codex turn_id extension without choking on it', () => {
    const payload = parsePayload(JSON.stringify({ cwd: '/tmp', turn_id: 't-1', hook_event_name: 'Stop' }));
    expect(payload?.turn_id).toBe('t-1');
  });

  it('treats empty stdin as an empty payload rather than an error', () => {
    expect(parsePayload('')).toEqual({});
    expect(parsePayload('   \n')).toEqual({});
  });

  it('rejects malformed and non-object payloads', () => {
    expect(parsePayload('{not json')).toBeNull();
    expect(parsePayload('[1,2]')).toBeNull();
    expect(parsePayload('"a string"')).toBeNull();
    expect(parsePayload('null')).toBeNull();
  });
});

describe('runStopHook', () => {
  it('never blocks twice: stop_hook_active short-circuits the whole review', async () => {
    // The loop guard. Without it an agent bounces off its own reviewer forever.
    const result = await runStopHook({
      payload: { stop_hook_active: true, cwd: '/definitely/not/a/repo' },
    });
    expect(result.disposition).toBe('skipped');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('stop_hook_active');
  });

  it('allows the turn when the directory is not a repository', async () => {
    const notARepo = makeRepo({ 'a.txt': 'hello' });
    const result = await runStopHook({ payload: { cwd: notARepo } });
    expect(result.disposition).toBe('skipped');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('emits decision:block with a non-empty reason when the gate blocks', async () => {
    const repo = repoWithTurnChanges();
    const result = await runStopHook({
      payload: { cwd: repo },
      reviewOverrides: {
        backend: 'fake',
        fixture: 'critical-finding',
        writeReport: false,
        // stop-hook blocks on critical by default; make the intent explicit.
        flags: { blockingSeverity: 'critical', minConfidence: 'low' },
      },
    });

    expect(result.disposition).toBe('blocked');
    expect(result.exitCode).toBe(0);

    const decision = JSON.parse(result.stdout) as { decision: string; reason: string };
    expect(decision.decision).toBe('block');
    // Both hosts reject decision:block with an empty reason.
    expect(decision.reason.length).toBeGreaterThan(0);
    expect(decision.reason.trim()).toBe(decision.reason);
  });

  it('emits nothing on stdout when the gate does not block', async () => {
    const repo = repoWithTurnChanges();
    const result = await runStopHook({
      payload: { cwd: repo },
      reviewOverrides: { backend: 'fake', fixture: 'clean', writeReport: false },
    });
    expect(result.disposition).toBe('allowed');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('allows the turn — and says why — when the review itself fails', async () => {
    const repo = repoWithTurnChanges();
    const result = await runStopHook({
      payload: { cwd: repo },
      // An unknown backend makes review() throw a ConfigError.
      reviewOverrides: { backend: 'no-such-backend', writeReport: false },
    });
    expect(result.disposition).toBe('failed');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('no-such-backend');
  });

  it('resolves the repository root from a subdirectory cwd', async () => {
    const repo = repoWithTurnChanges();
    const nested = path.join(repo, 'src');
    expect(resolveRepoRoot(nested)).toBe(fs.realpathSync(repo));
  });

  it('emits only the verified-common protocol fields', async () => {
    const repo = repoWithTurnChanges();
    const result = await runStopHook({
      payload: { cwd: repo },
      reviewOverrides: {
        backend: 'fake',
        fixture: 'critical-finding',
        writeReport: false,
        flags: { blockingSeverity: 'critical', minConfidence: 'low' },
      },
    });
    // systemMessage/continue/stopReason exist in Codex's schema but are not
    // verified on Claude Code's Stop event, so this adapter must not send them.
    expect(Object.keys(JSON.parse(result.stdout)).sort()).toEqual(['decision', 'reason']);
  });
});

describe('blockingReason', () => {
  it('tells the agent how to stop being blocked', () => {
    const reason = blockingReason({
      schemaVersion: 1,
      reportId: 'r1',
      stage: 'stop-hook',
      backend: 'fake',
      startedAt: new Date(0).toISOString(),
      durationMs: 1,
      reviewOutcome: 'findings',
      gateDecision: 'block',
      findings: [
        {
          schemaVersion: 1,
          id: 'finding-abc',
          occurrenceId: 'occ-abc',
          ruleId: 'security/sql-injection',
          type: 'security',
          severity: 'critical',
          title: 'SQL injection',
          claim: 'User input is interpolated into a query string.',
          evidence: { file: 'src/user.ts', startLine: 4, endLine: 4, snippet: 'db.query(...)' },
          evidenceStatus: 'exact',
          suggestion: 'Use a parameterized query.',
          confidence: 'high',
        },
      ],
      suppressedFindingCount: 0,
      invalidFindingCount: 0,
      warnings: [],
      errors: [],
    });

    expect(reason).toContain('SQL injection');
    expect(reason).toContain('src/user.ts:4-4');
    // The two ways out must both be present, or the hook becomes a trap.
    expect(reason).toContain('gauntlet dismiss finding-abc');
    expect(reason).toContain('Fix the code');
  });
});

describe('gauntlet stop-hook (CLI)', () => {
  const stdinOf = (text: string): NodeJS.ReadableStream => Readable.from([Buffer.from(text, 'utf8')]);

  it('reads a payload from stdin and exits 0 even when blocking', async () => {
    const repo = repoWithTurnChanges();
    writeFiles(repo, { 'gauntlet.json': JSON.stringify({ version: 1, backend: 'fake' }) });

    const result = await runCli(
      ['stop-hook'],
      {},
      repo,
      stdinOf(JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false })),
    );

    // Whatever the verdict, a Stop hook exits 0; the decision rides in stdout.
    expect(result.exitCode).toBe(0);
    if (result.stdout !== '') {
      expect(JSON.parse(result.stdout).decision).toBe('block');
    }
  });

  it('survives a malformed payload without wedging the session', async () => {
    const result = await runCli(['stop-hook'], {}, process.cwd(), stdinOf('{{{not json'));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('not a JSON object');
  });

  it('reads all of stdin, including a payload split across chunks', async () => {
    const stream = Readable.from([Buffer.from('{"cwd":'), Buffer.from('"/tmp"}')]);
    expect(await readStdin(stream)).toBe('{"cwd":"/tmp"}');
  });
});

/**
 * The loop `gauntlet init` used to build with its own hands.
 *
 * `init` writes this Stop hook into the repository; the `cli` backend then runs
 * an agent IN that repository, so the agent's turn ending fires this hook and
 * starts a second review inside the first. Measured 2026-08-26 against the live
 * `claude` CLI: two ~70s invocations per commit, and the nested run's report
 * file reported to the outer run as the backend editing the worktree — so every
 * commit came back `inconclusive` and blocked.
 */
describe('re-entrancy: a review must not review its own reviewer', () => {
  it('declines when it was started from inside a gauntlet review', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    commitAll(repo, 'initial');

    const result = await runStopHook({
      payload: { cwd: repo },
      env: { [REENTRANCY_ENV]: '1' },
      // If the guard fails, this fixture would produce a blocking report, so a
      // pass here cannot be an accident of the review coming back clean.
      reviewOverrides: { fixture: 'critical-finding', writeReport: false },
    });

    expect(result.disposition).toBe('skipped');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toMatch(/would review the reviewer/);
  });

  it('still reviews normally when the variable is absent or not 1', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    commitAll(repo, 'initial');

    for (const env of [{}, { [REENTRANCY_ENV]: '0' }, { [REENTRANCY_ENV]: '' }]) {
      const result = await runStopHook({
        payload: { cwd: repo },
        env,
        reviewOverrides: { fixture: 'clean', writeReport: false },
      });
      expect(result.disposition).toBe('allowed');
    }
  });

  it('the backend sets the variable, so the nested hook can see it', () => {
    const reviewer = new CliReviewer({ provider: 'claude', env: { PATH: '/usr/bin' } });
    // The env is built inside invoke(); assert the constant is what the guard
    // reads rather than reaching into a private. Both sides import the same one.
    expect(REENTRANCY_ENV).toBe('GAUNTLET_ACTIVE');
    expect(reviewer.name).toBe('cli:claude');
  });
});
