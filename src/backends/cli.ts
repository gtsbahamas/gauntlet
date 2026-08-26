/**
 * The BYO-agent backend: run the coding agent the user already pays for, as a
 * subprocess, and read a report off its stdout.
 *
 * Everything here is about containment, because this is the one place Gauntlet
 * hands control to something it did not write:
 *
 *   - argv arrays only. There is no shell anywhere in this file, so a file path
 *     containing `;` or `$(…)` is a filename, not a command.
 *   - the prompt goes over stdin by default. argv has a length limit and shows
 *     up in `ps`; a review bundle belongs in neither.
 *   - the environment is an allowlist, not the parent's env. An agent does not
 *     need every secret this shell happens to be carrying.
 *   - the child is spawned in its own process group and the whole group is
 *     killed on timeout, so an agent that spawned helpers cannot leave them
 *     running after we have given up on it.
 *   - stdout and stderr are capped. A runaway agent should not exhaust memory.
 *   - the worktree is photographed before and after. If the agent edited
 *     anything, that is reported and the review is inconclusive.
 *
 * The limitation we do not hide: this does not sandbox the agent. It runs with
 * whatever permissions the user's own installation already grants it. Gauntlet
 * detects damage; it does not prevent it.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { OperationalError } from '../core/errors.js';
import type { ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';
import { diffSnapshots, snapshotWorktree } from '../core/worktree.js';
import { buildReviewerPrompt } from './prompt.js';
import { BASE_ENV_ALLOWLIST, resolvePreset, type CliPreset, type PromptTransport } from './presets.js';
import type { RawOutput, RepairableReviewer } from './types.js';

export interface CliReviewerOptions {
  /** A shipped preset name. Ignored when `command` is supplied. */
  provider?: string;
  /** Explicit argv. argv[0] is the binary; there is no shell. */
  command?: readonly string[];
  promptVia?: PromptTransport;
  model?: string;
  /** Additional environment variable names to pass through. */
  envAllowlist?: readonly string[];
  /** Parent environment to filter. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
  /** Grace between SIGTERM and SIGKILL for the process group. */
  killGraceMs?: number;
  /** Paths whose mutation is expected (agent scratch dirs, etc). */
  mutationIgnore?: readonly string[];
  cwd?: string;
  /** Injected for tests. */
  spawnFn?: typeof spawn;
}

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;

interface ResolvedInvocation {
  argv: readonly string[];
  promptVia: PromptTransport;
  envAllowlist: readonly string[];
  presetName: string;
  presetWarning: string | null;
}

export class CliReviewer implements RepairableReviewer {
  readonly name: string;
  /** A model invents its rule names; they are not identity material. */
  readonly ruleIdsAreStable = false;
  private readonly options: CliReviewerOptions;
  private readonly invocation: ResolvedInvocation;
  /** Populated per run so callers and tests can see what actually happened. */
  readonly warnings: string[] = [];

  constructor(options: CliReviewerOptions = {}) {
    this.options = options;
    this.invocation = resolveInvocation(options);
    this.name = `cli:${this.invocation.presetName}`;
  }

  /** The exact argv this reviewer will run. Exposed for `doctor` and for tests. */
  get argv(): readonly string[] {
    return this.invocation.argv;
  }

  async review(request: ReviewRequest, policy: StagePolicy): Promise<RawOutput> {
    return this.invoke(buildReviewerPrompt(request, policy), request, policy);
  }

  async repair(
    request: ReviewRequest,
    policy: StagePolicy,
    previous: { output: RawOutput; error: string },
  ): Promise<RawOutput> {
    const prompt = buildReviewerPrompt(request, policy, {
      repair: { error: previous.error, previousOutput: previous.output.stdout },
    });
    return this.invoke(prompt, request, policy);
  }

  private async invoke(prompt: string, request: ReviewRequest, policy: StagePolicy): Promise<RawOutput> {
    const cwd = this.options.cwd ?? request.repoRoot;
    const before = snapshotWorktree(cwd);

    const argv = [...this.invocation.argv];
    if (this.invocation.promptVia === 'arg') argv.push(prompt);

    const result = await runProcess({
      argv,
      cwd,
      env: buildEnv(this.options.env ?? process.env, [
        ...BASE_ENV_ALLOWLIST,
        ...this.invocation.envAllowlist,
        ...(this.options.envAllowlist ?? []),
      ]),
      stdin: this.invocation.promptVia === 'stdin' ? prompt : null,
      timeoutMs: policy.timeoutMs,
      killGraceMs: this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      spawnFn: this.options.spawnFn ?? spawn,
    });

    const after = snapshotWorktree(cwd);
    const mutatedFiles = diffSnapshots(before, after, this.options.mutationIgnore ?? []);

    const output: RawOutput = {
      backend: this.name,
      ...(this.options.model !== undefined ? { model: this.options.model } : {}),
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      truncated: result.truncated,
      mutatedFiles,
    };

    if (this.invocation.presetWarning !== null) {
      if (!this.warnings.includes(this.invocation.presetWarning)) {
        this.warnings.push(this.invocation.presetWarning);
      }
      return { ...output, warnings: [this.invocation.presetWarning] };
    }
    return output;
  }
}

function resolveInvocation(options: CliReviewerOptions): ResolvedInvocation {
  if (options.command && options.command.length > 0) {
    return {
      argv: [...options.command],
      promptVia: options.promptVia ?? 'stdin',
      envAllowlist: [],
      presetName: 'custom',
      presetWarning: null,
    };
  }

  const providerName = options.provider ?? 'claude';
  let preset: CliPreset;
  try {
    preset = resolvePreset(providerName);
  } catch (err) {
    throw new OperationalError(err instanceof Error ? err.message : String(err));
  }

  const argv = [...preset.command];
  if (options.model !== undefined) argv.push('--model', options.model);

  return {
    argv,
    promptVia: options.promptVia ?? preset.promptVia,
    envAllowlist: preset.envAllowlist,
    presetName: preset.name,
    presetWarning: preset.verified
      ? null
      : `the "${preset.name}" CLI preset is unverified: ${preset.notes}`,
  };
}

/** An allowlist, not a filter: anything not named here never reaches the child. */
export function buildEnv(
  parent: NodeJS.ProcessEnv,
  allowlist: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of new Set(allowlist)) {
    const value = parent[key];
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

interface RunProcessOptions {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string | null;
  timeoutMs: number;
  killGraceMs: number;
  maxOutputBytes: number;
  spawnFn: typeof spawn;
}

interface RunProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  truncated: boolean;
}

function runProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  const [binary, ...args] = options.argv;
  if (binary === undefined) {
    return Promise.reject(new OperationalError('cli backend has an empty command'));
  }

  const startedAt = Date.now();

  return new Promise<RunProcessResult>((resolve) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so a timeout can kill the agent AND anything it
      // spawned. Killing only the direct child leaves orphans holding the CPU.
      detached: true,
      // No shell. Ever. This is the line that makes every path in argv inert.
      shell: false,
    };

    let child: ChildProcess;
    try {
      child = options.spawnFn(binary, args, spawnOptions);
    } catch (err) {
      resolve({
        stdout: '',
        stderr: `failed to start ${binary}: ${err instanceof Error ? err.message : String(err)}`,
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        truncated: false,
      });
      return;
    }

    const stdout = new CappedBuffer(options.maxOutputBytes);
    const stderr = new CappedBuffer(options.maxOutputBytes);
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        // Negative pid targets the whole process group.
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* already gone */
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      graceTimer = setTimeout(() => killGroup('SIGKILL'), options.killGraceMs);
      graceTimer.unref?.();
    }, options.timeoutMs);
    timer.unref?.();

    const settle = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      resolve({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        truncated: stdout.truncated || stderr.truncated,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    child.on('error', (err) => {
      stderr.push(Buffer.from(`\n${err.message}`));
      settle(null);
    });
    child.on('close', (code) => settle(code));

    if (options.stdin !== null) {
      const stream = child.stdin;
      if (stream) {
        // An agent that exits before reading the prompt gives us EPIPE. That is
        // its business, not a crash of ours.
        stream.on('error', () => undefined);
        stream.end(options.stdin, 'utf8');
      }
    } else {
      child.stdin?.end();
    }
  });
}

/**
 * Bounded output accumulator. Appends only — no read-modify-write of a shared
 * string, which is how these quietly become O(n^2) and lose data under load.
 */
class CappedBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (this.size >= this.limit) {
      this.truncated = true;
      return;
    }
    const room = this.limit - this.size;
    if (chunk.byteLength <= room) {
      this.chunks.push(chunk);
      this.size += chunk.byteLength;
      return;
    }
    this.chunks.push(chunk.subarray(0, room));
    this.size = this.limit;
    this.truncated = true;
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}
