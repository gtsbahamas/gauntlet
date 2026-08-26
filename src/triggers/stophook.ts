/**
 * Agent stop-hook adapter.
 *
 * One adapter, two hosts. Claude Code and Codex CLI implement the same Stop-hook
 * wire format, and that is not an assumption — Codex's own embedded JSON schema
 * (`stop.command.output`) documents the compatibility in its `reason` field:
 *
 *   "Claude requires `reason` when `decision` is `block`; we enforce that
 *    semantic rule during output parsing rather than in the JSON schema."
 *
 * So the contract this file speaks is the intersection of the two, verified
 * against both rather than remembered:
 *
 *   stdin   { cwd, session_id, transcript_path, stop_hook_active, ... }
 *   stdout  { "decision": "block", "reason": "<non-empty>" }   to block
 *           (nothing at all)                                    to allow
 *
 * Deliberately NOT emitted: `systemMessage`, `continue`, `stopReason`,
 * `suppressOutput`. They exist in Codex's schema; they are not verified on
 * Claude Code's Stop event. A field that is right on one host and unverified on
 * the other has no business in an adapter that claims to serve both.
 *
 * The governing rule of this file: a review hook must never wedge an agent
 * session. Every failure path here ends in "allow, and say why on stderr".
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { review, type ReviewOptions } from '../commands/review.js';
import type { Report } from '../core/schema.js';
import { REENTRANCY_ENV } from '../backends/cli.js';

/** The subset of the host payload this adapter reads. Extra keys are ignored. */
export interface StopHookPayload {
  cwd?: string;
  session_id?: string;
  transcript_path?: string | null;
  /** True when the host is already replaying a turn a hook blocked. */
  stop_hook_active?: boolean;
  hook_event_name?: string;
  /** Codex extension. Present on Codex, absent on Claude Code. */
  turn_id?: string;
}

/** What we write to stdout. Blocking is expressed here, never in the exit code. */
export interface StopHookDecision {
  decision: 'block';
  reason: string;
}

export interface StopHookResult {
  /** JSON for stdout, or '' to stay silent and let the turn end. */
  stdout: string;
  /** Human-facing note. Never a protocol channel. */
  stderr: string;
  /** Always 0. A non-zero exit from a Stop hook is a different, louder contract. */
  exitCode: 0;
  /** Why this adapter did what it did. Surfaced for tests and for `doctor`. */
  disposition: 'blocked' | 'allowed' | 'skipped' | 'failed';
  report?: Report;
}

export function parsePayload(raw: string): StopHookPayload | null {
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as StopHookPayload;
}

/**
 * The repository the turn happened in. `cwd` comes from the host and is a real
 * path on this machine, but it may sit below the repository root, so ask git
 * rather than assuming. Returns null when this is not a repository at all —
 * an agent session in a plain directory is not an error, it is just not
 * something Gauntlet can review.
 */
export function resolveRepoRoot(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const root = out.trim();
    return root === '' ? null : path.resolve(root);
  } catch {
    return null;
  }
}

/**
 * The text handed back to the agent when the gate blocks. It is the only thing
 * the model sees, so it carries the findings and the two ways out — fix it, or
 * dismiss it with a reason that gets recorded. A blocking reason that does not
 * say how to stop being blocked is how a hook becomes a loop.
 */
export function blockingReason(report: Report): string {
  const blocking = report.findings;
  const lines: string[] = [
    `Gauntlet reviewed this turn's changes and is holding it back: ${blocking.length} finding(s).`,
    '',
  ];

  for (const f of blocking) {
    lines.push(
      `${f.severity.toUpperCase()}  ${f.title}`,
      `  ${f.evidence.file}:${f.evidence.startLine}-${f.evidence.endLine}  [${f.ruleId}]`,
      `  ${f.claim}`,
    );
    if (f.suggestion.trim() !== '') lines.push(`  fix: ${f.suggestion}`);
    // The exact command, per finding. A `<id>` placeholder makes the agent
    // copy an id from another line, and an agent that mistypes it records a
    // dismissal against a finding that does not exist.
    lines.push(`  dismiss: gauntlet dismiss ${f.id} --reason "..."`);
    lines.push('');
  }

  if (report.errors.length > 0) {
    for (const e of report.errors) lines.push(`error: ${e}`);
    lines.push('');
  }

  lines.push(
    'Do one of these before finishing:',
    '  1. Fix the code the evidence points at, then say what you changed.',
    '  2. If a finding is wrong or accepted, run the dismiss command printed',
    '     above it and say why.',
    'Do not repeat this turn unchanged; you will be stopped again.',
  );

  return lines.join('\n');
}

export interface StopHookOptions {
  payload: StopHookPayload;
  /** Fallback when the payload carries no cwd. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Escape hatch for tests and for callers that already built a reviewer. */
  reviewOverrides?: Partial<ReviewOptions>;
}

export async function runStopHook(opts: StopHookOptions): Promise<StopHookResult> {
  const { payload } = opts;

  // The OTHER loop guard, and the one nobody thinks of until it bites.
  //
  // `gauntlet init` installs this hook into the repository. The `cli` backend
  // then runs an agent **in that same repository**, so the agent finishing its
  // turn fires this hook, which starts a second full review inside the first
  // one. Measured 2026-08-26: two ~70s agent invocations per commit, and the
  // nested run's report file reported to the outer run as the backend having
  // edited the worktree — every commit blocked as `inconclusive`.
  //
  // `stop_hook_active` below does not catch this. That flag is the host telling
  // us it is replaying a turn its own hook blocked; it says nothing about
  // Gauntlet already running further up the process tree. This does.
  const env = opts.env ?? process.env;
  if (env[REENTRANCY_ENV] === '1') {
    return {
      stdout: '',
      stderr:
        `gauntlet: ${REENTRANCY_ENV}=1 — this agent was started by a gauntlet review, so reviewing ` +
        'it again would review the reviewer. Allowing the turn to end.',
      exitCode: 0,
      disposition: 'skipped',
    };
  }

  // Loop guard, and the single most important line in this file. Both hosts set
  // this when they are replaying a turn a hook already blocked. Blocking again
  // is how an agent session gets stuck bouncing off its own reviewer.
  if (payload.stop_hook_active === true) {
    return {
      stdout: '',
      stderr: 'gauntlet: stop_hook_active — this turn was already reviewed; not blocking again',
      exitCode: 0,
      disposition: 'skipped',
    };
  }

  const cwd = payload.cwd ?? opts.cwd ?? process.cwd();
  const repoRoot = resolveRepoRoot(cwd);
  if (repoRoot === null) {
    return {
      stdout: '',
      stderr: `gauntlet: ${cwd} is not inside a git repository; nothing to review`,
      exitCode: 0,
      disposition: 'skipped',
    };
  }

  let report: Report;
  try {
    const result = await review({
      repoRoot,
      stage: 'stop-hook',
      ...(opts.env ? { env: opts.env } : {}),
      ...opts.reviewOverrides,
    });
    report = result.report;
  } catch (err) {
    // A reviewer that cannot run must not take the agent session down with it.
    return {
      stdout: '',
      stderr: `gauntlet: stop-hook review failed, allowing the turn to end: ${
        err instanceof Error ? err.message : String(err)
      }`,
      exitCode: 0,
      disposition: 'failed',
    };
  }

  if (report.gateDecision !== 'block') {
    const summary =
      report.findings.length > 0
        ? `gauntlet: ${report.findings.length} non-blocking finding(s) at stop-hook (${report.reviewOutcome})`
        : `gauntlet: ${report.reviewOutcome}`;
    return { stdout: '', stderr: summary, exitCode: 0, disposition: 'allowed', report };
  }

  // Both hosts reject decision:block with an empty reason. There is always
  // something to say here, but the fallback exists so a report shape we did not
  // anticipate degrades into a valid protocol message instead of a hook error.
  const reason = blockingReason(report).trim();
  const decision: StopHookDecision = {
    decision: 'block',
    reason: reason === '' ? 'Gauntlet blocked this turn but produced no detail; re-run gauntlet review.' : reason,
  };

  return {
    stdout: JSON.stringify(decision),
    stderr: '',
    exitCode: 0,
    disposition: 'blocked',
    report,
  };
}

/** Read all of stdin. Hosts close it; a missing stdin resolves to ''. */
export async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
