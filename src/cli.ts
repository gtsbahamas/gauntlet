#!/usr/bin/env node
/**
 * The CLI. Deliberately dependency-free argument parsing: this binary runs in a
 * pre-commit hook on someone else's machine, and every dependency is a way for
 * that to fail at the worst moment.
 *
 * `runCli` returns its output instead of printing it, so the whole surface is
 * testable without spawning a process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, GauntletError, EXIT_INVALID_USAGE, type ExitCode } from './core/errors.js';
import { STAGES, type Stage } from './core/schema.js';
import type { PolicyOverride } from './core/policy.js';
import { VERSION } from './core/version.js';
import {
  disableTelemetry,
  enableTelemetry,
  signalDismissal,
  telemetryStatus,
  type SendOptions,
} from './core/signal.js';
import { loadConfig, review } from './commands/review.js';
import { dismiss } from './commands/dismiss.js';
import { init } from './commands/init.js';
import { doctor } from './commands/doctor.js';
import { FAKE_FIXTURES, type FakeFixture } from './backends/fake.js';
import { renderTerminal } from './output/terminal.js';
import { renderAnnotations, renderJobSummary } from './triggers/branch.js';
import { parsePayload, readStdin, runStopHook } from './triggers/stophook.js';

export interface CliResult {
  exitCode: ExitCode;
  stdout: string;
  stderr: string;
}

const USAGE = `gauntlet - one review engine, four checkpoints

Usage:
  gauntlet review --stage=<stop-hook|pre-commit|branch|project> [options]
  gauntlet dismiss <finding-id> --reason "<why>" [options]
  gauntlet stop-hook [--repo=<path>]
  gauntlet init [--force] [--dry-run] [--merge-precommit] [--backend=<name>]
  gauntlet doctor [--repo=<path>]
  gauntlet telemetry <on|off|status>
  gauntlet --help | --version

Review options:
  --stage=<stage>          required; which checkpoint's scope and policy to use
  --repo=<path>            repository root (default: cwd)
  --backend=<name>         reviewer backend (default: gauntlet.json, else "fake")
  --fixture=<name>         fake-backend fixture, for testing the pipeline
  --url=<url>              prove backend: sweep this page in a real browser
  --base=<ref>             base ref for the branch stage (default: origin/main)
  --file=<path>            review these files explicitly (repeatable)
  --timeout-ms=<n>         override the stage timeout
  --blocking=<severity>    critical|high|medium|low|info|none
  --min-confidence=<c>     high|medium|low
  --inconclusive=<b>       pass|warn|block
  --format=<f>             terminal (default) | json | github
  --json                   alias for --format=json
  --verbose                show snippets and every warning
  --no-write               do not write .gauntlet/last-report.json

Stop-hook:
  Reads a Claude Code / Codex CLI Stop-hook payload on stdin and writes
  {"decision":"block","reason":"..."} when the gate blocks. Always exits 0:
  a review hook must never wedge an agent session.

Dismiss options:
  --reason=<text>          required; recorded verbatim and shown to future reviews
  --verdict=<v>            dismissed|accepted-risk|fixed|reopened|stale (default: dismissed)
  --scope=<s>              repository|path|rule|occurrence (default: repository)
  --path=<p>               required for --scope=path
  --rule=<id>              required for --scope=rule
  --occurrence=<id>        required for --scope=occurrence
  --expires=<iso8601>      the verdict stops applying after this time

Init options:
  --force                  replace files that already exist
  --dry-run                print the plan, write nothing
  --merge-precommit        keep an existing pre-commit hook and run it BEFORE
                           gauntlet's, instead of declining the slot. The old
                           hook moves to .git/hooks/pre-commit.local; undo by
                           moving it back.

Telemetry:
  Off by default. Nothing is sent, no identifier is created, no file is written
  until you run \`gauntlet telemetry on\`. \`gauntlet telemetry status\` prints
  every field that would be sent and where the local copy of it is kept.

Exit codes:
  0 clean or non-blocking   1 blocking findings   2 inconclusive   3 bad invocation`;

interface ParsedArgs {
  command: string | undefined;
  positionals: string[];
  flags: Map<string, string | true>;
  repeated: Map<string, string[]>;
}

/**
 * Flags that take a value. Declared explicitly rather than guessed, so
 * `--json src/a.ts` cannot silently swallow the path as the value of --json.
 * Both `--reason=text` and `--reason text` work; the terminal output tells
 * people to type the second form, so it had better.
 */
const VALUE_FLAGS = new Set([
  'stage',
  'format',
  'repo',
  'backend',
  'fixture',
  'url',
  'base',
  'file',
  'timeout-ms',
  'blocking',
  'min-confidence',
  'inconclusive',
  'reason',
  'verdict',
  'scope',
  'path',
  'rule',
  'occurrence',
  'expires',
  'model',
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const repeated = new Map<string, string[]>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    const key = eq === -1 ? body : body.slice(0, eq);

    let value: string | true;
    if (eq !== -1) {
      value = body.slice(eq + 1);
    } else if (VALUE_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
      value = argv[i + 1]!;
      i++;
    } else {
      value = true;
    }

    flags.set(key, value);
    if (typeof value === 'string') {
      const list = repeated.get(key) ?? [];
      list.push(value);
      repeated.set(key, list);
    }
  }

  const command = positionals.shift();
  return { command, positionals, flags, repeated };
}

function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  if (value === undefined) return undefined;
  if (value === true) throw new ConfigError(`--${name} requires a value (use --${name}=<value>)`);
  return value;
}

function intFlag(args: ParsedArgs, name: string): number | undefined {
  const raw = stringFlag(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`--${name} must be a positive integer, got "${raw}"`);
  return n;
}

function policyFlags(args: ParsedArgs): PolicyOverride {
  const out: Record<string, unknown> = {};
  const timeout = intFlag(args, 'timeout-ms');
  if (timeout !== undefined) out['timeoutMs'] = timeout;
  const blocking = stringFlag(args, 'blocking');
  if (blocking !== undefined) out['blockingSeverity'] = blocking;
  const minConfidence = stringFlag(args, 'min-confidence');
  if (minConfidence !== undefined) out['minConfidence'] = minConfidence;
  const inconclusive = stringFlag(args, 'inconclusive');
  if (inconclusive !== undefined) out['inconclusiveBehavior'] = inconclusive;
  return out as PolicyOverride;
}

async function runReviewCommand(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal: SendOptions | undefined,
): Promise<CliResult> {
  const stage = stringFlag(args, 'stage');
  if (stage === undefined) {
    throw new ConfigError(`--stage is required; expected one of ${STAGES.join(', ')}`);
  }
  if (!(STAGES as readonly string[]).includes(stage)) {
    throw new ConfigError(`unknown stage "${stage}"; expected one of ${STAGES.join(', ')}`);
  }

  const fixture = stringFlag(args, 'fixture');
  if (fixture !== undefined && !(FAKE_FIXTURES as readonly string[]).includes(fixture)) {
    throw new ConfigError(`unknown fixture "${fixture}"; expected one of ${FAKE_FIXTURES.join(', ')}`);
  }

  const files = args.repeated.get('file');
  const result = await review({
    repoRoot: path.resolve(cwd, stringFlag(args, 'repo') ?? '.'),
    stage: stage as Stage,
    ...(stringFlag(args, 'backend') !== undefined ? { backend: stringFlag(args, 'backend')! } : {}),
    ...(fixture !== undefined ? { fixture: fixture as FakeFixture } : {}),
    ...(stringFlag(args, 'url') !== undefined ? { url: stringFlag(args, 'url')! } : {}),
    ...(stringFlag(args, 'base') !== undefined ? { baseRef: stringFlag(args, 'base')! } : {}),
    ...(files && files.length > 0 ? { explicitFiles: files } : {}),
    flags: policyFlags(args),
    env,
    writeReport: args.flags.get('no-write') === undefined,
    ...(signal ? { signal } : {}),
  });

  const format = resolveFormat(args);

  if (format === 'github') {
    // The summary is a side effect on a file the runner owns, not stdout: the
    // annotations have to be the only thing on stdout or GitHub will not parse
    // them as workflow commands.
    const summaryPath = env['GITHUB_STEP_SUMMARY'];
    let stderr = '';
    if (summaryPath !== undefined && summaryPath !== '') {
      try {
        fs.appendFileSync(summaryPath, `${renderJobSummary(result.report)}\n`, 'utf8');
      } catch (err) {
        // A summary that cannot be written must not change the gate's verdict.
        stderr = `gauntlet: could not write the job summary: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return { exitCode: result.exitCode, stdout: renderAnnotations(result.report, result.policy), stderr };
  }

  const stdout =
    format === 'json'
      ? result.json
      : renderTerminal(result.report, { verbose: args.flags.get('verbose') !== undefined });

  return { exitCode: result.exitCode, stdout, stderr: '' };
}

const FORMATS = ['terminal', 'json', 'github'] as const;
type Format = (typeof FORMATS)[number];

/** `--json` predates `--format` and still works; they must not disagree. */
function resolveFormat(args: ParsedArgs): Format {
  const explicit = stringFlag(args, 'format');
  const jsonFlag = args.flags.get('json') !== undefined;

  if (explicit === undefined) return jsonFlag ? 'json' : 'terminal';
  if (!(FORMATS as readonly string[]).includes(explicit)) {
    throw new ConfigError(`unknown format "${explicit}"; expected one of ${FORMATS.join(', ')}`);
  }
  if (jsonFlag && explicit !== 'json') {
    throw new ConfigError(`--json conflicts with --format=${explicit}; pass only one`);
  }
  return explicit as Format;
}

/**
 * The agent stop-hook entry point. Blocking is expressed in the JSON on stdout,
 * never in the exit code, and every failure path allows the turn: a reviewer
 * that wedges an agent session is worse than one that misses a finding.
 */
async function runStopHookCommand(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  cwd: string,
  stdin: NodeJS.ReadableStream,
): Promise<CliResult> {
  const raw = await readStdin(stdin);
  const payload = parsePayload(raw);
  if (payload === null) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: 'gauntlet: stop-hook payload was not a JSON object; allowing the turn to end',
    };
  }

  const result = await runStopHook({
    payload,
    cwd: path.resolve(cwd, stringFlag(args, 'repo') ?? '.'),
    env,
  });
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}

/**
 * The dismissal signal is emitted here rather than inside `dismiss()` on
 * purpose. `dismiss()` is the primitive that appends a record; this is the
 * human typing "no, I've decided about this one". The ordinal we care about
 * counts the second kind of event, so it is counted where that event happens.
 */
async function runDismissCommand(
  args: ParsedArgs,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: SendOptions | undefined,
): Promise<CliResult> {
  const findingId = args.positionals[0];
  if (findingId === undefined) throw new ConfigError('usage: gauntlet dismiss <finding-id> --reason "<why>"');
  const reason = stringFlag(args, 'reason');
  if (reason === undefined) throw new ConfigError('--reason is required');

  const repoRoot = path.resolve(cwd, stringFlag(args, 'repo') ?? '.');
  const { record, memoryPath } = dismiss({
    repoRoot,
    findingId,
    reason,
    ...(stringFlag(args, 'verdict') !== undefined
      ? { verdict: stringFlag(args, 'verdict') as (typeof record)['verdict'] }
      : {}),
    ...(stringFlag(args, 'scope') !== undefined
      ? { scope: stringFlag(args, 'scope') as (typeof record)['scope'] }
      : {}),
    ...(stringFlag(args, 'path') !== undefined ? { path: stringFlag(args, 'path')! } : {}),
    ...(stringFlag(args, 'rule') !== undefined ? { ruleId: stringFlag(args, 'rule')! } : {}),
    ...(stringFlag(args, 'occurrence') !== undefined ? { occurrenceId: stringFlag(args, 'occurrence')! } : {}),
    ...(stringFlag(args, 'expires') !== undefined ? { expiresAt: stringFlag(args, 'expires')! } : {}),
    ...(stringFlag(args, 'stage') !== undefined ? { stage: stringFlag(args, 'stage')! } : {}),
  });

  // A config that cannot be read must not cost the user their dismissal: the
  // record is already on disk, and the only thing `telemetry.allowed` gates is
  // whether we say anything about it.
  let telemetryConfig;
  try {
    telemetryConfig = loadConfig(repoRoot)?.telemetry;
  } catch {
    telemetryConfig = undefined;
  }
  await signalDismissal(
    { verdict: record.verdict, scope: record.scope, stage: record.stage },
    telemetryConfig,
    { env, ...(signal ?? {}) },
  );

  return {
    exitCode: 0,
    stdout: `recorded ${record.verdict} for ${record.findingId} (${record.scope}) in ${memoryPath}`,
    stderr: '',
  };
}

function runTelemetryCommand(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal: SendOptions | undefined,
): CliResult {
  const action = args.positionals[0] ?? 'status';
  let config;
  try {
    config = loadConfig(path.resolve(cwd, stringFlag(args, 'repo') ?? '.'))?.telemetry;
  } catch {
    config = undefined;
  }
  const opts = { env, ...(signal ?? {}) };

  switch (action) {
    case 'on': {
      const result = enableTelemetry(opts);
      return {
        exitCode: 0,
        stdout: `${
          result.changed ? 'Telemetry is on.' : 'Telemetry was already on.'
        }\n\n${telemetryStatus(config, opts)}`,
        stderr: '',
      };
    }
    case 'off': {
      const result = disableTelemetry(opts);
      return {
        exitCode: 0,
        stdout: `${
          result.changed
            ? 'Telemetry is off. The install id and its counters were deleted, not parked.'
            : 'Telemetry was already off.'
        }\n\n${telemetryStatus(config, opts)}`,
        stderr: '',
      };
    }
    case 'status':
      return { exitCode: 0, stdout: telemetryStatus(config, opts), stderr: '' };
    default:
      throw new ConfigError(`unknown telemetry action "${action}"; expected on, off or status`);
  }
}

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  stdin: NodeJS.ReadableStream = process.stdin,
  signal?: SendOptions,
): Promise<CliResult> {
  const args = parseArgs(argv);

  try {
    // Before the usage branch, not after it. `gauntlet --version` has no
    // command word, so the bare-invocation check below used to swallow it and
    // print usage with exit 3 — a version flag that never once printed a version.
    if (args.flags.has('version')) {
      return { exitCode: 0, stdout: VERSION, stderr: '' };
    }
    if (args.flags.has('help') || args.command === 'help' || args.command === undefined) {
      return { exitCode: args.command === undefined && !args.flags.has('help') ? EXIT_INVALID_USAGE : 0, stdout: USAGE, stderr: '' };
    }

    switch (args.command) {
      case 'review':
        return await runReviewCommand(args, env, cwd, signal);
      case 'dismiss':
        return await runDismissCommand(args, cwd, env, signal);
      case 'telemetry':
        return runTelemetryCommand(args, env, cwd, signal);
      case 'stop-hook':
        return await runStopHookCommand(args, env, cwd, stdin);
      case 'init': {
        const result = init({
          repoRoot: path.resolve(cwd, stringFlag(args, 'repo') ?? '.'),
          force: args.flags.get('force') !== undefined,
          dryRun: args.flags.get('dry-run') !== undefined,
          mergePreCommit: args.flags.get('merge-precommit') !== undefined,
          ...(stringFlag(args, 'backend') !== undefined ? { backend: stringFlag(args, 'backend')! } : {}),
        });
        return { exitCode: 0, stdout: result.output, stderr: '' };
      }
      case 'doctor': {
        const result = doctor({ repoRoot: path.resolve(cwd, stringFlag(args, 'repo') ?? '.'), env });
        // Exit 3 on a failed diagnosis: "bad invocation or configuration" is
        // exactly what doctor found, and CI should be able to gate on it.
        return { exitCode: result.healthy ? 0 : EXIT_INVALID_USAGE, stdout: result.output, stderr: '' };
      }
      default:
        throw new ConfigError(`unknown command "${args.command}"\n\n${USAGE}`);
    }
  } catch (err) {
    if (err instanceof GauntletError) {
      return { exitCode: err.exitCode, stdout: '', stderr: `gauntlet: ${err.message}` };
    }
    return {
      exitCode: 2,
      stdout: '',
      stderr: `gauntlet: unexpected failure: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    };
  }
}

/**
 * Was this module started as the program, rather than imported?
 *
 * Comparing `import.meta.url` to `path.resolve(process.argv[1])` is the usual
 * recipe and it is wrong the moment the binary is installed. npm links
 * `node_modules/.bin/gauntlet` to `node_modules/gauntlet-review/dist/cli.js`,
 * so `argv[1]` is the symlink and `import.meta.url` is its target: the strings
 * differ, the branch never runs, and the CLI exits 0 having printed nothing.
 * Which is exactly what a packed tarball did before this was fixed — a gate
 * that installs cleanly, says nothing, and passes everything.
 *
 * Both sides get resolved through symlinks. Exported and pure so the case can
 * be tested without packing a tarball, which is how it went unnoticed.
 */
export function isDirectInvocation(
  argv1: string | undefined,
  selfPath: string,
  realpath: (p: string) => string = fs.realpathSync,
): boolean {
  if (argv1 === undefined) return false;
  try {
    return realpath(argv1) === realpath(selfPath);
  } catch {
    // A path that cannot be resolved (deleted mid-run, a permission wall) falls
    // back to the plain comparison rather than crashing at startup.
    return path.resolve(argv1) === path.resolve(selfPath);
  }
}

/**
 * Flush one string to a stream and resolve when the OS has it.
 *
 * `stream.write(data, cb)` fires `cb` once the chunk has actually been handed
 * over, which for a pipe means after however many drain cycles the payload
 * needs. Errors resolve rather than reject: a consumer that closed early
 * (`gauntlet review --json | head`) produces EPIPE, and a reviewer that crashes
 * because its reader went away is worse than one whose last line was not read.
 * The exit code still carries the verdict either way.
 */
function writeFlushed(stream: NodeJS.WriteStream, data: string): Promise<void> {
  return new Promise((resolve) => {
    stream.once('error', () => resolve());
    stream.write(data, () => resolve());
  });
}

/**
 * Write the result, then exit — in that order, and not before the write lands.
 *
 * `process.stdout.write` to a PIPE is asynchronous, and `process.exit` does not
 * flush what is still queued. Past one pipe buffer (65536 bytes on macOS) the
 * remainder is discarded and the process still exits with the review's own
 * code, so `gauntlet review --format=json | jq` receives a truncated report
 * alongside a success status. That is the exact false-clean this tool exists to
 * prevent, arriving through its own front door.
 *
 * Observed 2026-08-27 on a real sweep: a 28-finding project report cut at
 * exactly 65536 bytes, exit 0. It had never shown up in manual use because
 * stdout to a TTY is synchronous — only piped callers, which is every CI and
 * programmatic one, were ever affected.
 *
 * Exported so the streams can be doubled in a test. The old form was inside a
 * `c8 ignore` block and had no test at all, which is how it shipped.
 */
export async function emitResult(
  result: { exitCode: number; stdout: string; stderr: string },
  stdout: NodeJS.WriteStream = process.stdout,
  stderr: NodeJS.WriteStream = process.stderr,
): Promise<number> {
  await Promise.all([
    result.stdout === '' ? Promise.resolve() : writeFlushed(stdout, `${result.stdout}\n`),
    result.stderr === '' ? Promise.resolve() : writeFlushed(stderr, `${result.stderr}\n`),
  ]);
  return result.exitCode;
}

/* c8 ignore start - process wiring, exercised by the binary not by unit tests */
const invokedDirectly = isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const result = await runCli(process.argv.slice(2));
  process.exit(await emitResult(result));
}
/* c8 ignore stop */
