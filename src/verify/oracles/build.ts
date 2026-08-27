/**
 * The typecheck oracle: the one thing Gauntlet says about code that is not an
 * opinion.
 *
 * Every other code backend here hands source to a model and asks what it
 * thinks, which is the same class of thing that wrote the code reviewing the
 * code. A compiler is a decision procedure. It has no priors, it does not
 * phrase the same defect two ways on two runs, and there is nothing in it to
 * argue with — which is why the verify backend can declare `ruleIdsAreStable`
 * on the back of it and a model backend cannot.
 *
 * Three disciplines shape everything below, and each exists because its
 * opposite is the comfortable default:
 *
 *   Could-not-check is never found-nothing. A missing script, a timeout, a
 *   failure this oracle could not parse — every one of them is `unchecked`,
 *   which the runner counts into `unreportableFindings` and turns into
 *   `inconclusive`. Staying quiet instead would be indistinguishable, in the
 *   summary the user actually reads, from a clean compile.
 *
 *   Only diagnostics in the files under review become findings. A pre-commit
 *   review that fails on errors the commit never went near is switched off
 *   within a day, and a tool that is switched off catches nothing at all.
 *   Everything else is one counted line in `warnings` — named, never silently
 *   dropped.
 *
 *   Nothing is invented to fill an anchor. A diagnostic with no file, a file
 *   this oracle cannot read, a line past the end of one: each is a gap, never
 *   a guessed line number. The runner validates every anchor against the
 *   bundle, so a guess does not become a wrong finding — it becomes a finding
 *   that vanishes, which is worse, because the error it described is real.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BASE_ENV_ALLOWLIST } from '../../backends/presets.js';
import { buildEnv, runProcess } from '../../backends/process.js';
import { normalizeRepoPath } from '../../core/context.js';
import type { RawFinding } from '../../core/schema.js';
import type { CodeOracle, OracleContext, OracleResult, Unchecked } from '../oracle.js';

export interface BuildOracleOptions {
  /**
   * e.g. `["npm", "run", "typecheck"]`. An argv array, never a string: there is
   * no shell anywhere in this codebase, and `gauntlet.json` arrives from a
   * repository, which is untrusted data.
   */
  typecheck?: readonly string[] | undefined;
  /**
   * e.g. `["npm", "run", "build"]`. Only ever run when it is configured here.
   * A `build` script means "produce the deployable artifact", which writes
   * `dist/` or `.next/` into the worktree — and Gauntlet's contract is that a
   * reviewer does not write. Discovering one and running it on every commit
   * would break that contract on the user's behalf without being asked.
   */
  build?: readonly string[] | undefined;
  /** Environment names passed through to the child; nothing else reaches it. */
  envAllowlist?: readonly string[] | undefined;
  /** Parent environment to filter. Defaults to process.env. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Injected for tests. */
  spawnFn?: typeof spawn | undefined;
  maxOutputBytes?: number | undefined;
  killGraceMs?: number | undefined;
}

const TYPECHECK_FAILED = 'build/typecheck-failed';
const BUILD_FAILED = 'build/build-failed';

/**
 * Script names that answer "does this compile", in the order they are tried.
 * `build` is deliberately absent: it is the last-resort fallback below, chosen
 * only when none of these exist, because it is the one that has side effects.
 */
const TYPECHECK_SCRIPTS = ['typecheck', 'type-check', 'tsc'] as const;

/** The four runners a `packageManager` field or a lockfile may select. */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_000;
/** Below this there is no point starting: node and npm alone cost most of it. */
const MIN_BUDGET_MS = 500;
const MAX_TITLE_CHARS = 120;
const MAX_MESSAGE_CHARS = 400;

export interface PlannedCommand {
  kind: 'typecheck' | 'build';
  argv: readonly string[];
  /** How the command is named in findings and warnings. */
  label: string;
}

interface Diagnostic {
  file: string;
  line: number;
  column: number;
  code: string;
  severity: 'error' | 'warning';
  message: string;
}

export class BuildOracle implements CodeOracle {
  readonly name = 'build';
  readonly ruleIds: readonly string[] = [TYPECHECK_FAILED, BUILD_FAILED];

  constructor(private readonly opts: BuildOracleOptions) {}

  async run(ctx: OracleContext): Promise<OracleResult> {
    const startedAt = Date.now();
    const plan = planCommands(ctx.repoRoot, this.opts);

    const findings: RawFinding[] = [];
    const unchecked: Unchecked[] = [...plan.unchecked];
    const warnings: string[] = [...plan.warnings];

    const inScope = new Set(ctx.files);
    const source = new SourceCache(ctx.repoRoot);
    const killGraceMs = this.opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const env = buildEnv(this.opts.env ?? process.env, [
      ...BASE_ENV_ALLOWLIST,
      ...(this.opts.envAllowlist ?? []),
    ]);

    let typecheckErrors = 0;
    // Set the moment a build command is actually SPAWNED, not when it is
    // planned and not when it succeeds. A build killed by the timeout has
    // still had time to write half of `dist/`, and a half-written artifact is
    // exactly the state a reviewer must not claim it left the tree in.
    let mayMutate = false;

    for (const cmd of plan.commands) {
      // A build after a failed typecheck re-reports the same errors under a
      // second rule id, so the reader dismisses each defect twice. The question
      // "does this compile" was already answered, and answered no.
      if (cmd.kind === 'build' && typecheckErrors > 0) {
        warnings.push(
          `skipped \`${cmd.label}\`: the typecheck already located ${typecheckErrors} error(s) ` +
            'in this change and a build would report the same ones a second time',
        );
        continue;
      }

      // The grace period is spent inside the budget, not after it: a stage that
      // said 30s means the hook returns in 30s, including the SIGTERM wait.
      const budget = ctx.timeoutMs - (Date.now() - startedAt) - killGraceMs;
      if (budget < MIN_BUDGET_MS) {
        unchecked.push({
          what: `\`${cmd.label}\``,
          why:
            `only ${Math.max(0, budget)}ms of the stage's ${ctx.timeoutMs}ms budget was left when ` +
            'it came up; the commands before it spent the rest',
        });
        continue;
      }

      if (cmd.kind === 'build') mayMutate = true;
      const result = await runProcess({
        argv: cmd.argv,
        cwd: ctx.repoRoot,
        env,
        stdin: null,
        timeoutMs: budget,
        killGraceMs,
        maxOutputBytes: this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        spawnFn: this.opts.spawnFn ?? spawn,
      });

      const outcome = interpret(cmd, result, ctx.repoRoot, inScope, source);
      findings.push(...outcome.findings);
      unchecked.push(...outcome.unchecked);
      warnings.push(...outcome.warnings);
      if (cmd.kind === 'typecheck') typecheckErrors += outcome.findings.length;
    }

    return { findings, unchecked, warnings, ...(mayMutate ? { mayMutate: true } : {}) };
  }
}

export interface Plan {
  commands: PlannedCommand[];
  unchecked: Unchecked[];
  warnings: string[];
}

/**
 * Which commands this run will execute, and — when the answer is none — why,
 * in enough detail to act on.
 *
 * Configuration wins outright. Discovery only happens when nothing is
 * configured, because a user who named a typecheck command and no build command
 * has said what they want run, and quietly adding a second command to that is
 * how a fast hook becomes a slow one.
 */
export function planCommands(repoRoot: string, opts: BuildOracleOptions): Plan {
  const commands: PlannedCommand[] = [];
  const unchecked: Unchecked[] = [];
  const warnings: string[] = [];

  if (opts.typecheck !== undefined && opts.typecheck.length > 0) {
    commands.push({ kind: 'typecheck', argv: opts.typecheck, label: label(opts.typecheck) });
  }
  if (opts.build !== undefined && opts.build.length > 0) {
    commands.push({ kind: 'build', argv: opts.build, label: label(opts.build) });
  }
  if (commands.length > 0) return { commands, unchecked, warnings };

  const pkg = readPackageJson(repoRoot);
  if (pkg === null) {
    unchecked.push({
      what: 'whether this code compiles',
      why:
        'there is no readable package.json at the repository root, so no command could be ' +
        'discovered; set verify.build.typecheck in gauntlet.json to an argv array such as ' +
        '["npm", "run", "typecheck"]',
    });
    return { commands, unchecked, warnings };
  }

  const runner = packageRunner(repoRoot, pkg);
  const scripts = pkg.scripts ?? {};
  const found = TYPECHECK_SCRIPTS.find((name) => typeof scripts[name] === 'string');
  if (found !== undefined) {
    const argv = [runner, 'run', found];
    commands.push({ kind: 'typecheck', argv, label: label(argv) });
    return { commands, unchecked, warnings };
  }

  // No fallback to `npm run build`, and the temptation to add one is exactly
  // why this comment exists. A build script's whole job is to write the
  // deployable artifact — `dist/`, `.next/` — into the worktree, and Gauntlet's
  // load-bearing claim is that a reviewer does not write. Discovering a build
  // script and running it because no typechecker was found would break that
  // contract on the user's behalf, without being asked, on every commit.
  //
  // A configured `verify.build.build` is different in the only way that
  // matters: the user asked for it. That path reports `mayMutate`, so the
  // backend answers `mutatedFiles: null` instead of claiming a clean worktree
  // it cannot vouch for.
  const defined = Object.keys(scripts);
  unchecked.push({
    what: 'whether this code compiles',
    why:
      `package.json defines no ${TYPECHECK_SCRIPTS.join(', ')} or build script ` +
      `(it defines ${defined.length === 0 ? 'no scripts at all' : defined.join(', ')}), so there ` +
      'was no command to run; set verify.build.typecheck in gauntlet.json to an argv array',
  });
  return { commands, unchecked, warnings };
}

/**
 * Turn one command's exit into findings and gaps.
 *
 * The load-bearing case is the last one: a command that failed while producing
 * nothing this oracle could locate. That has to be `unchecked`, because the
 * alternative — reporting no findings and moving on — is a compiler saying no
 * and Gauntlet saying nothing.
 */
function interpret(
  cmd: PlannedCommand,
  result: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; durationMs: number; truncated: boolean },
  repoRoot: string,
  inScope: ReadonlySet<string>,
  source: SourceCache,
): OracleResult {
  const findings: RawFinding[] = [];
  const unchecked: Unchecked[] = [];
  const warnings: string[] = [];

  const parsed = parseDiagnostics(`${result.stdout}\n${result.stderr}`);
  const errors = parsed.diagnostics.filter((d) => d.severity === 'error');
  const warned = parsed.diagnostics.length - errors.length;
  if (warned > 0) {
    warnings.push(
      `\`${cmd.label}\` also printed ${warned} compiler warning(s); only errors are reported, ` +
        'because only an error means the code cannot run',
    );
  }

  // Grouped by file and line, not per diagnostic. Finding identity is keyed on
  // the rule family and the snippet, so two errors on one line are one
  // occurrence — the second would be dropped by the runner and its message
  // never read by anyone.
  const byLine = new Map<string, Diagnostic[]>();
  const outOfScope = new Map<string, number>();
  const unresolvable: string[] = [];

  for (const d of errors) {
    const rel = normalizeRepoPath(repoRoot, d.file);
    if (rel === null) {
      unresolvable.push(d.file);
      continue;
    }
    if (!inScope.has(rel)) {
      outOfScope.set(rel, (outOfScope.get(rel) ?? 0) + 1);
      continue;
    }
    const key = `${rel}\u0000${d.line}`;
    const at = { ...d, file: rel };
    const existing = byLine.get(key);
    if (existing === undefined) byLine.set(key, [at]);
    else existing.push(at);
  }

  const unanchored: string[] = [];
  for (const group of byLine.values()) {
    const first = group[0];
    if (first === undefined) continue;
    const anchored = source.anchor(first.file, first.line);
    if (anchored === null) {
      unanchored.push(`${first.file}:${first.line} (${first.code})`);
      continue;
    }
    findings.push(finding(cmd, first, group.slice(1), anchored, result.exitCode));
  }

  if (outOfScope.size > 0) {
    const total = [...outOfScope.values()].reduce((a, b) => a + b, 0);
    const names = [...outOfScope.keys()].sort();
    const shown = names.slice(0, 3).join(', ');
    const more = names.length > 3 ? `, +${names.length - 3} more` : '';
    warnings.push(
      `\`${cmd.label}\` reported ${total} error(s) in ${names.length} file(s) outside this change ` +
        `(${shown}${more}); not reported, because a review that fails on code the change never ` +
        'touched is a review that gets switched off',
    );
  }

  if (result.timedOut) {
    unchecked.push({
      what: `the rest of \`${cmd.label}\``,
      why:
        `it was killed after ${result.durationMs}ms without finishing, so the files it had not ` +
        'reached yet were never checked; a timeout is not a pass',
    });
  }
  if (result.exitCode === null && !result.timedOut) {
    unchecked.push({
      what: `\`${cmd.label}\``,
      why: `it never ran: ${firstLine(result.stderr) || 'the process produced no exit code and no output'}`,
    });
  }
  if (result.truncated) {
    unchecked.push({
      what: `diagnostics past the output cap of \`${cmd.label}\``,
      why: 'its output exceeded the capture limit, so anything printed after that was never read',
    });
  }
  if (unanchored.length > 0) {
    unchecked.push({
      what: `${unanchored.length} diagnostic(s) from \`${cmd.label}\``,
      why:
        `the cited line could not be read from the file on disk (${unanchored.slice(0, 3).join(', ')}` +
        `${unanchored.length > 3 ? ', …' : ''}); a guessed anchor would be dropped by the runner, ` +
        'so the error is reported as a gap instead',
    });
  }
  if (unresolvable.length > 0) {
    unchecked.push({
      what: `${unresolvable.length} diagnostic(s) from \`${cmd.label}\``,
      why:
        `their paths resolve outside the repository (${[...new Set(unresolvable)].slice(0, 3).join(', ')}), ` +
        'so there is no file in the review bundle to anchor them to',
    });
  }
  if (parsed.projectLevel.length > 0) {
    unchecked.push({
      what: `${parsed.projectLevel.length} project-level diagnostic(s) from \`${cmd.label}\``,
      why:
        `they name no file, so no line can be cited: ${parsed.projectLevel.slice(0, 2).join('; ')}` +
        `${parsed.projectLevel.length > 2 ? ' …' : ''}`,
    });
  }

  const failed = result.exitCode !== 0;
  const explained =
    findings.length > 0 ||
    outOfScope.size > 0 ||
    unanchored.length > 0 ||
    unresolvable.length > 0 ||
    parsed.projectLevel.length > 0 ||
    result.timedOut ||
    result.exitCode === null;
  if (failed && !explained) {
    unchecked.push({
      what: `why \`${cmd.label}\` failed`,
      why:
        `it exited ${result.exitCode} without printing a single diagnostic this oracle could ` +
        `parse, so the failure is real and unlocated. Its first line of output was ` +
        `${JSON.stringify(firstLine(result.stdout) || firstLine(result.stderr) || '(nothing)')}`,
    });
  }

  // A script that ends `|| true`, or a wrapper that swallows the child's status.
  // Worth saying out loud: it means the repository's own CI is reporting green
  // on the errors listed above.
  if (result.exitCode === 0 && findings.length > 0) {
    warnings.push(
      `\`${cmd.label}\` exited 0 while printing ${findings.length} error diagnostic(s); the ` +
        "script is swallowing the compiler's exit code",
    );
  }

  return { findings, unchecked, warnings };
}

function finding(
  cmd: PlannedCommand,
  first: Diagnostic,
  rest: readonly Diagnostic[],
  anchored: Anchor,
  exitCode: number | null,
): RawFinding {
  const where = `${first.file}:${first.line}:${first.column}`;
  const also =
    rest.length === 0
      ? ''
      : ` (and ${rest.length} more on this line: ${rest.map((d) => `${d.code}: ${d.message}`).join('; ')})`;
  return {
    ruleId: cmd.kind === 'typecheck' ? TYPECHECK_FAILED : BUILD_FAILED,
    type: cmd.kind,
    // Critical, without a confidence discount anywhere: this is not a prediction
    // that the code might misbehave. It does not compile, so it does not run.
    severity: 'critical',
    title: truncate(`${first.code}: ${first.message}`, MAX_TITLE_CHARS),
    claim: `\`${cmd.label}\` reports ${first.code} at ${where}: ${first.message}${also}`,
    evidence: {
      kind: 'source',
      file: first.file,
      startLine: anchored.startLine,
      endLine: anchored.endLine,
      snippet: anchored.snippet,
    },
    verification: {
      method: 'static',
      status: 'failed',
      details: `${cmd.label} exited ${exitCode === null ? 'without a status' : String(exitCode)}`,
    },
    suggestion: `Fix ${first.code} at ${where}. There is nothing to weigh here — the compiler exits non-zero until it is gone.`,
    // A compiler is deterministic. Same input, same diagnostic, every time.
    confidence: 'high',
  };
}

interface ParsedOutput {
  diagnostics: Diagnostic[];
  /** Failures that name no file: TS18003 "No inputs were found", and friends. */
  projectLevel: string[];
}

/** Colour codes survive a pipe whenever a project sets `pretty` explicitly. */
const ANSI = /\u001B\[[0-9;]*m/g;
/** `src/a.ts(12,5): error TS2339: …` — tsc's format when stdout is not a TTY. */
const PLAIN = /^(.+?)\((\d+),(\d+)\)\s*:\s*(error|warning)\s+(TS\d+)\s*:\s*(.*)$/;
/** `src/a.ts:12:5 - error TS2339: …` — the `pretty` format, without the colour. */
const PRETTY = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+)\s*:\s*(.*)$/;
/** `error TS18003: …` — a diagnostic about the project, not about a line. */
const PROJECT = /^(?:error|warning)\s+(TS\d+)\s*:\s*(.*)$/;

/**
 * Read compiler diagnostics out of whatever the command printed.
 *
 * Both tsc formats are handled because which one appears is not ours to choose:
 * tsc drops `pretty` when stdout is a pipe, as it is here, but a project that
 * sets `"pretty": true` in its tsconfig gets it back — and a parser that knew
 * only one format would read zero diagnostics from a failing typecheck. That
 * failure mode is silent, which is precisely the one this file exists to
 * prevent, so both are parsed and an unparsed failure is still a gap.
 */
export function parseDiagnostics(text: string): ParsedOutput {
  const diagnostics: Diagnostic[] = [];
  const projectLevel: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of text.replace(ANSI, '').split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (line === '') continue;

    const m = PLAIN.exec(line) ?? PRETTY.exec(line);
    if (m !== null) {
      const [, file, lineNo, column, severity, code, message] = m;
      if (file === undefined || lineNo === undefined || column === undefined) continue;
      if (severity === undefined || code === undefined) continue;
      const key = `${file}\u0000${lineNo}\u0000${column}\u0000${code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      diagnostics.push({
        file,
        line: Number(lineNo),
        column: Number(column),
        code,
        severity: severity === 'warning' ? 'warning' : 'error',
        message: truncate((message ?? '').trim(), MAX_MESSAGE_CHARS),
      });
      continue;
    }

    const p = PROJECT.exec(line);
    if (p !== null) {
      const summary = `${p[1]}: ${truncate((p[2] ?? '').trim(), MAX_MESSAGE_CHARS)}`;
      if (!seen.has(summary)) {
        seen.add(summary);
        projectLevel.push(summary);
      }
    }
  }

  return { diagnostics, projectLevel };
}

interface Anchor {
  startLine: number;
  endLine: number;
  snippet: string;
}

/**
 * The file contents, read once, and the line a diagnostic points at.
 *
 * Read from disk rather than from the bundle because the bundle is capped and
 * the worktree is whole — and because this oracle already ran a compiler
 * against those same files on disk a moment ago.
 */
class SourceCache {
  private readonly files = new Map<string, string[] | null>();

  constructor(private readonly repoRoot: string) {}

  private lines(rel: string): string[] | null {
    const cached = this.files.get(rel);
    if (cached !== undefined) return cached;
    let value: string[] | null;
    try {
      value = fs.readFileSync(path.join(this.repoRoot, rel), 'utf8').split('\n');
    } catch {
      value = null;
    }
    this.files.set(rel, value);
    return value;
  }

  /**
   * A range whose literal text is non-empty.
   *
   * The widening is not cosmetic: the evidence validator rejects a snippet that
   * normalizes to nothing, so a diagnostic on a blank line — TS1005 at the end
   * of a truncated file is the everyday case — would be discarded as an
   * ungrounded finding and counted against the review. Extending to the nearest
   * line that has text keeps the anchor honest and keeps the error visible.
   */
  anchor(rel: string, line: number): Anchor | null {
    const lines = this.lines(rel);
    if (lines === null) return null;
    if (line < 1 || line > lines.length) return null;

    let startLine = line;
    let endLine = line;
    if ((lines[line - 1] ?? '').trim() === '') {
      let above = line - 1;
      while (above >= 1 && (lines[above - 1] ?? '').trim() === '') above--;
      if (above >= 1) {
        startLine = above;
      } else {
        let below = line + 1;
        while (below <= lines.length && (lines[below - 1] ?? '').trim() === '') below++;
        if (below > lines.length) return null;
        endLine = below;
      }
    }

    return { startLine, endLine, snippet: lines.slice(startLine - 1, endLine).join('\n') };
  }
}

interface PackageJson {
  scripts?: Record<string, unknown>;
  packageManager?: unknown;
}

function readPackageJson(repoRoot: string): PackageJson | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    return parsed as PackageJson;
  } catch {
    return null;
  }
}

/**
 * Which binary runs a script.
 *
 * `packageManager` is read but never trusted as a command: it is a string from
 * a repository, and this argv is spawned. It selects from four known runners or
 * it is ignored — the alternative is a `gauntlet.json`-adjacent file naming the
 * binary Gauntlet executes, which is the whole reason there is no shell here.
 *
 * The lockfile fallback matters for more than tidiness: `npm run` in a Yarn PnP
 * repository finds no `node_modules/.bin`, so the script fails for reasons that
 * have nothing to do with the code under review.
 */
function packageRunner(repoRoot: string, pkg: PackageJson): string {
  const declared =
    typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0] : undefined;
  if (declared !== undefined && PACKAGE_MANAGERS.has(declared)) return declared;
  if (fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(repoRoot, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(repoRoot, 'bun.lockb')) || fs.existsSync(path.join(repoRoot, 'bun.lock'))) {
    return 'bun';
  }
  return 'npm';
}

function label(argv: readonly string[]): string {
  return truncate(argv.join(' '), MAX_TITLE_CHARS);
}

function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '') return truncate(trimmed, 200);
  }
  return '';
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
