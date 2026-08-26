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
import { spawn } from 'node:child_process';
import { OperationalError } from '../core/errors.js';
import { buildEnv, runProcess } from './process.js';
import type { ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';
import { diffSnapshots, snapshotWorktree } from '../core/worktree.js';
import { buildReviewerPrompt } from './prompt.js';
import { BASE_ENV_ALLOWLIST, resolvePreset, type CliPreset, type PromptTransport } from './presets.js';
import type { RawOutput, RepairableReviewer } from './types.js';

export { buildEnv } from './process.js';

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

/**
 * Set in every backend's environment. It means: *a Gauntlet review is already
 * running above you.*
 *
 * Without it, `gauntlet init` and the `cli` backend combine into a loop that
 * costs money. `init` writes a Claude Code Stop hook into the repository; the
 * `cli` backend then runs Claude Code **in that same repository**, so when the
 * agent finishes its turn the host fires that Stop hook, which starts a second
 * full review, which writes `.gauntlet/last-report.json` — and the outer run's
 * mutation detector then reports its own nested run as the backend editing the
 * worktree. Measured 2026-08-26: two ~70s agent invocations, and every commit
 * blocked as `inconclusive`. Claude Code's own `stop_hook_active` does not
 * help; that guards the host against re-entering its hook, not us against
 * re-entering ourselves.
 */
export const REENTRANCY_ENV = 'GAUNTLET_ACTIVE';

/**
 * Never counted as a worktree mutation.
 *
 * `.gauntlet/last-report.json` is Gauntlet's own output. Whatever writes it —
 * this run, or a nested one — it is never evidence that the reviewed agent
 * touched the user's source, which is the only thing mutation detection is
 * trying to establish.
 *
 * Deliberately NOT `.gauntlet/**`. `.gauntlet/memory.jsonl` is the verdict
 * memory, and an agent appending a dismissal to it mid-review is exactly the
 * laundering this project refuses to allow. That has to stay visible.
 */
export const NEVER_A_MUTATION: readonly string[] = ['.gauntlet/last-report.json'];

interface ResolvedInvocation {
  argv: readonly string[];
  promptVia: PromptTransport;
  envAllowlist: readonly string[];
  /** Files this provider's own CLI is known to scribble in the repository. */
  mutationIgnore: readonly string[];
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

  /**
   * Every path this run refuses to call a worktree mutation: Gauntlet's own
   * output, whatever the provider's CLI is known to scribble, and whatever the
   * user configured. Exposed because "which of these three layers dropped my
   * file" is otherwise unanswerable from outside.
   */
  get mutationIgnore(): readonly string[] {
    return [...NEVER_A_MUTATION, ...this.invocation.mutationIgnore, ...(this.options.mutationIgnore ?? [])];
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
      env: {
        ...buildEnv(this.options.env ?? process.env, [
          ...BASE_ENV_ALLOWLIST,
          ...this.invocation.envAllowlist,
          ...(this.options.envAllowlist ?? []),
        ]),
        // Added after the allowlist, not through it: this is a fact about the
        // call we are making, not a variable inherited from the parent.
        [REENTRANCY_ENV]: '1',
      },
      stdin: this.invocation.promptVia === 'stdin' ? prompt : null,
      timeoutMs: policy.timeoutMs,
      killGraceMs: this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      spawnFn: this.options.spawnFn ?? spawn,
    });

    const after = snapshotWorktree(cwd);
    const mutatedFiles = diffSnapshots(before, after, this.mutationIgnore);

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
      // A custom argv is a binary we know nothing about, so we assume it
      // scribbles nothing and report everything it touches.
      mutationIgnore: [],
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
    mutationIgnore: preset.mutationIgnore ?? [],
    presetName: preset.name,
    presetWarning: preset.verified
      ? null
      : `the "${preset.name}" CLI preset is unverified: ${preset.notes}`,
  };
}

/** An allowlist, not a filter: anything not named here never reaches the child. */

