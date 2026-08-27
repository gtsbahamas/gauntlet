/**
 * The coverage oracle: which code in scope the test suite never executed.
 *
 * "A test file exists, therefore the feature is tested" is on this repo's own
 * list of forbidden reasoning shortcuts, and the reason it is forbidden is that
 * the test may be empty, skipped, or exercising a different path entirely.
 * Nothing about the file distinguishes those cases. An instrumented run does
 * distinguish them: the counter for a function nothing called is 0, and no
 * amount of fluent prose about the test suite moves it. That is this oracle's
 * whole contribution — turning "this is tested" from an assertion into a
 * measurement.
 *
 * What it reports is deliberately modest, and the wording of every finding is
 * load-bearing. Uncovered code is not broken code; it is code the suite is not
 * evidence about. So the severity ceiling is `medium`, every claim states what
 * was measured rather than what is wrong, and anything that cannot be anchored
 * to a real line becomes a gap instead of a finding. A reviewer that announces
 * working code is broken gets switched off, and a reviewer that is switched off
 * catches nothing at all.
 *
 * It reads two files rather than one. `coverage-summary.json` carries per-file
 * totals only — enough to say "62% of this file ran", which is not a fact a
 * reader can act on. `coverage-final.json`, which every istanbul-shaped reporter
 * writes beside it, carries `fnMap` (a name and a declaration site per function)
 * and `f` (how many times each one ran). "This export was never called" comes
 * from there, so a repository that emits only the summary gets a named gap
 * rather than a vaguer finding.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REENTRANCY_ENV } from '../../backends/cli.js';
import { BASE_ENV_ALLOWLIST } from '../../backends/presets.js';
import { buildEnv, runProcess } from '../../backends/process.js';
import { normalizeRepoPath } from '../../core/context.js';
import type { RawFinding } from '../../core/schema.js';
import type { CodeOracle, OracleContext, OracleResult, Unchecked } from '../oracle.js';

export interface CoverageOracleOptions {
  /**
   * e.g. `["npm", "run", "test:coverage"]`. An argv array, never a string:
   * there is no shell anywhere in this codebase, and `gauntlet.json` arrives
   * from a repository, which is untrusted data.
   *
   * Optional. With no command, this oracle reads a summary somebody else
   * produced — a CI artifact, the last local run — which is the cheap path and
   * the only one that fits inside a pre-commit budget.
   */
  command?: readonly string[] | undefined;
  /** Istanbul-format summary. Default `coverage/coverage-summary.json`. */
  summaryPath?: string | undefined;
  /** Environment names passed through to the child; nothing else reaches it. */
  envAllowlist?: readonly string[] | undefined;
  /** Parent environment to filter. Defaults to process.env. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Injected for tests. */
  spawnFn?: typeof spawn | undefined;
  maxOutputBytes?: number | undefined;
  killGraceMs?: number | undefined;
}

const UNEXERCISED_EXPORT = 'covered/unexercised-export';
const UNEXERCISED_FILE = 'covered/unexercised-file';

const DEFAULT_SUMMARY_PATH = 'coverage/coverage-summary.json';
const FINAL_BASENAME = 'coverage-final.json';
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_000;
/** Below this there is no point starting: node and npm alone cost most of it. */
const MIN_BUDGET_MS = 500;
/** How many paths a single gap entry names before it starts counting instead. */
const MAX_NAMES = 5;

/**
 * Extensions an istanbul-shaped instrument produces counters for.
 *
 * A README or a JSON fixture in the change set is not unchecked code — there is
 * nothing in it to execute — so it is out of scope by definition rather than a
 * gap. That distinction is not pedantry. Every gap makes the review
 * `inconclusive`, which at pre-commit blocks the commit, and an oracle that
 * blocks a commit for touching a Markdown file does not survive the week.
 */
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

/**
 * The suite is the instrument, not the instrumented. Vitest, jest and nyc all
 * exclude test files from coverage by default, so a changed test file is absent
 * from the summary for a reason that has nothing to do with the code under
 * review — counting it as a gap would fire on every commit that edits a test.
 */
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** A function name that can be both anchored in source and put in a sentence. */
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

export class CoverageOracle implements CodeOracle {
  readonly name = 'coverage';
  readonly ruleIds: readonly string[] = [UNEXERCISED_EXPORT, UNEXERCISED_FILE];

  constructor(private readonly opts: CoverageOracleOptions) {}

  async run(ctx: OracleContext): Promise<OracleResult> {
    const findings: RawFinding[] = [];
    const unchecked: Unchecked[] = [];
    const warnings: string[] = [];
    /**
     * Running a project's test suite writes to the worktree — this oracle's own
     * `coverage/` directory at minimum, and whatever else a suite touches on the
     * way through. Saying so is not a formality: the runner refuses a review
     * whose backend edited the worktree, and reporting `[]` after running a
     * suite would walk straight past the one gate that enforces "a reviewer does
     * not write". Reading a summary somebody else produced writes nothing, so
     * the flag follows the command, not the oracle.
     */
    let ranCommand = false;
    const result = (): OracleResult => ({
      findings,
      unchecked,
      warnings,
      ...(ranCommand ? { mayMutate: true } : {}),
    });

    const summaryRel = this.opts.summaryPath ?? DEFAULT_SUMMARY_PATH;
    const summaryInRepo = normalizeRepoPath(ctx.repoRoot, summaryRel);
    if (summaryInRepo === null) {
      // A configured path that climbs out of the worktree is either a mistake or
      // an attempt to make this process open something else. Either way it is
      // not coverage for the code under review.
      unchecked.push({
        what: 'test coverage for every file in scope',
        why: `verify.coverage.summaryPath (${summaryRel}) resolves outside the repository`,
      });
      return result();
    }
    const summaryAbs = path.join(ctx.repoRoot, summaryInRepo);

    const command = this.opts.command;
    if (command !== undefined && command.length > 0) {
      ranCommand = true;
      const failure = await this.runCommand(command, ctx, warnings);
      if (failure !== null) {
        unchecked.push(failure);
        return result();
      }
    }

    const summary = readJson(summaryAbs);
    if ('error' in summary) {
      unchecked.push({
        what: `test coverage for ${ctx.files.length} file(s) in scope`,
        why: ranCommand
          ? `\`${(command ?? []).join(' ')}\` finished, but ${summaryInRepo} could not be read afterwards ` +
            `(${summary.error}). Check the run emits the "json-summary" reporter, and that ` +
            'verify.coverage.summaryPath points where it writes it.'
          : `there is no readable coverage summary at ${summaryInRepo} (${summary.error}) and no ` +
            'verify.coverage.command configured to produce one. Set the command to the argv that runs ' +
            'the suite with coverage (e.g. ["npm","run","test:coverage"]), or point summaryPath at ' +
            'wherever the summary already lands.',
      });
      return result();
    }

    const totalsByPath = indexSummary(summary.value, ctx.repoRoot);
    if (totalsByPath.size === 0) {
      unchecked.push({
        what: `test coverage for ${ctx.files.length} file(s) in scope`,
        why:
          `${summaryInRepo} parsed but names no file inside this repository. A summary with only a ` +
          '"total" row, or one whose paths belong to another package, measures nothing here.',
      });
      return result();
    }

    const scope: string[] = [];
    const testFiles: string[] = [];
    for (const file of ctx.files) {
      if (!CODE_EXTENSIONS.has(path.extname(file))) continue;
      if (TEST_FILE.test(file)) {
        testFiles.push(file);
        continue;
      }
      scope.push(file);
    }
    if (testFiles.length > 0) {
      warnings.push(
        `coverage: ${testFiles.length} test file(s) in this change are not treated as instrumented ` +
          `code (${nameList(testFiles)})`,
      );
    }
    // No source in the change set is not a gap: there is nothing here for a
    // test suite to be evidence about.
    if (scope.length === 0) return result();

    const absent = scope.filter((file) => !totalsByPath.has(file));
    if (absent.length > 0) {
      unchecked.push({
        what: `whether ${absent.length} file(s) are exercised at all: ${nameList(absent)}`,
        why:
          `they are absent from ${summaryInRepo}, which means the instrument never loaded them. ` +
          'Absent is not 0% covered — a file the coverage config excludes and a file the suite never ' +
          'reaches look identical here, so neither is reported as a finding.',
      });
    }

    const finalRel = path.posix.join(path.posix.dirname(summaryInRepo), FINAL_BASENAME);
    const finalRead = readJson(path.join(ctx.repoRoot, finalRel));
    const uncoveredByPath = 'error' in finalRead ? null : indexFinal(finalRead.value, ctx.repoRoot);

    const noFunctionDetail: string[] = [];
    let unreportedInternal = 0;
    let unreportedAnonymous = 0;

    for (const rel of scope) {
      const totals = totalsByPath.get(rel);
      if (totals === undefined) continue;
      // A module of types, interfaces or a bare re-export has no statements to
      // run. Nothing was skipped, so there is nothing to say about it.
      if (totals.total === 0) continue;

      const source = readSource(path.join(ctx.repoRoot, rel));
      if (source === null) {
        unchecked.push({
          what: `unexercised code in ${rel}`,
          why:
            'it is measured in the coverage summary but could not be read from the worktree, and a ' +
            'finding that cannot cite a real line is not a finding',
        });
        continue;
      }

      if (totals.covered === 0) {
        const anchor = source.firstCodeLine;
        if (anchor === null) {
          unchecked.push({
            what: `the unexercised file ${rel}`,
            why: 'it has statements in the coverage data but no line of source to anchor a finding to',
          });
          continue;
        }
        findings.push(unexercisedFile(rel, anchor, totals));
        // Every function in it is uncovered as well. Reporting each one would
        // bury the single fact that matters under its own consequences.
        continue;
      }

      const uncovered = uncoveredByPath?.get(rel);
      if (uncovered === undefined) {
        noFunctionDetail.push(rel);
        continue;
      }

      const fileFindings: RawFinding[] = [];
      let internal = 0;
      let anonymous = 0;
      let mismatch: string | null = null;

      for (const fn of uncovered) {
        if (!IDENTIFIER.test(fn.name)) {
          anonymous += 1;
          continue;
        }
        const text = source.lines[fn.line - 1];
        if (text === undefined || !text.includes(fn.name)) {
          mismatch = `line ${fn.line} does not contain ${fn.name}`;
          break;
        }
        if (!isExported(fn.name, text, source.exported)) {
          internal += 1;
          continue;
        }
        fileFindings.push(unexercisedExport(rel, fn.name, fn.line, text, totals));
      }

      if (mismatch !== null) {
        // Two things produce this, and both end here rather than in a finding.
        // Coverage generated before the change describes code that has since
        // moved; and an instrument may record a declaration site whose line
        // carries a different name than the counter does — V8-derived data
        // names a class constructor after its class, and points at the
        // constructor. Measured on this repository 2026-08-27: 11 of 73
        // unexercised exports were classes, every one of them refused here.
        // Anchoring anyway would cite a real line holding different code, which
        // is the most expensive kind of wrong: it reads as grounded.
        unchecked.push({
          what: `unexercised exports in ${rel}`,
          why:
            `the coverage data does not line up with the file on disk (${mismatch}), so anchoring a ` +
            'finding here would cite a line holding different code. Either the coverage predates the ' +
            'change — regenerate it, or set verify.coverage.command so this run does — or the ' +
            'instrument recorded a declaration site that carries a different name, as V8-derived ' +
            'data does for a class constructor.',
        });
        continue;
      }

      findings.push(...fileFindings);
      unreportedInternal += internal;
      unreportedAnonymous += anonymous;
    }

    if (noFunctionDetail.length > 0) {
      unchecked.push({
        what:
          `which specific exports are unexercised in ${noFunctionDetail.length} partially covered ` +
          `file(s): ${nameList(noFunctionDetail)}`,
        why:
          `${finalRel} has no entry for them, and coverage-summary.json carries per-file totals only. ` +
          '"62% of this file ran" is not something a reader can act on, so no finding is made from it. ' +
          'Enable the "json" reporter alongside "json-summary" to get per-function counts.',
      });
    }

    if (unreportedInternal + unreportedAnonymous > 0) {
      // A warning, not a gap. These functions WERE measured; the decision not to
      // report them is this oracle's, and a gap would make the review
      // inconclusive over code it deliberately chose to stay quiet about.
      warnings.push(
        `coverage: ${unreportedInternal + unreportedAnonymous} unexercised function(s) were measured ` +
          `but not reported — ${unreportedInternal} are not module exports, ${unreportedAnonymous} are ` +
          'anonymous (no name to anchor a finding to)',
      );
    }

    return result();
  }

  /** Returns the gap that stops the run, or null when the command succeeded. */
  private async runCommand(
    command: readonly string[],
    ctx: OracleContext,
    warnings: string[],
  ): Promise<Unchecked | null> {
    const label = command.join(' ');
    const killGraceMs = this.opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const maxOutputBytes = this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    // The grace period is spent inside the budget, not after it: a stage that
    // said 30s means the hook returns in 30s, including the SIGTERM wait.
    const budget = ctx.timeoutMs - killGraceMs;
    if (budget < MIN_BUDGET_MS) {
      return {
        what: `\`${label}\``,
        why: `the stage's ${ctx.timeoutMs}ms budget leaves ${Math.max(0, budget)}ms to run a test suite in`,
      };
    }

    const result = await runProcess({
      argv: command,
      cwd: ctx.repoRoot,
      env: {
        ...buildEnv(this.opts.env ?? process.env, [
          ...BASE_ENV_ALLOWLIST,
          ...(this.opts.envAllowlist ?? []),
        ]),
        // Unlike a typecheck, this command runs the repository's own test suite,
        // and a suite that invokes an agent would fire the Stop hook that starts
        // another review, which runs the suite again. Set after the allowlist
        // because it is a fact about this call, not an inherited variable.
        [REENTRANCY_ENV]: '1',
      },
      stdin: null,
      timeoutMs: budget,
      killGraceMs,
      maxOutputBytes,
      spawnFn: this.opts.spawnFn ?? spawn,
    });

    if (result.timedOut) {
      return {
        what: 'test coverage for every file in scope',
        why: `\`${label}\` was still running after ${budget}ms of the stage budget and was killed`,
      };
    }
    if (result.exitCode !== 0) {
      // A suite that did not finish leaves code uncovered that a finished run
      // would have exercised, so findings read off it would be false ones —
      // worth far less than the trust they would cost.
      return {
        what: 'test coverage for every file in scope',
        why:
          `\`${label}\` exited ${String(result.exitCode)}, so whatever coverage it wrote describes a ` +
          `run that did not complete: ${tail(result.stderr === '' ? result.stdout : result.stderr)}`,
      };
    }
    if (result.truncated) {
      warnings.push(
        `coverage: \`${label}\` produced more than ${maxOutputBytes} bytes of output and was ` +
          'truncated; the summary file it wrote is unaffected',
      );
    }
    return null;
  }
}

interface Totals {
  total: number;
  covered: number;
  pct: number | undefined;
}

interface UncoveredFn {
  name: string;
  line: number;
}

interface SourceFile {
  lines: string[];
  /** Local names carried out by an `export { … }` list rather than a keyword. */
  exported: Set<string>;
  firstCodeLine: { line: number; text: string } | null;
}

/**
 * Neither finding says the code is wrong, because neither measurement says so.
 * `medium` is this oracle's ceiling and it belongs to the whole-file case: a
 * file the suite never loads at all is a bigger absence of evidence than one
 * export it misses. Under the shipped stage defaults neither severity blocks
 * anything — `high` is the pre-commit bar — which is the intended relationship
 * between "nobody tested this" and "stop the commit".
 *
 * Confidence is `high` on both, and that is not a contradiction. Confidence is
 * about whether the finding is real, and a counter reading 0 is as real as
 * evidence gets. It is the severity that says how much it matters.
 */
function unexercisedFile(
  rel: string,
  anchor: { line: number; text: string },
  totals: Totals,
): RawFinding {
  return {
    ruleId: UNEXERCISED_FILE,
    type: 'coverage-gap',
    severity: 'medium',
    title: `${rel} is never executed by the test suite`,
    claim:
      `The instrumented run recorded 0 of ${totals.total} statements executed in ${rel}. Nothing ` +
      'here is known to be wrong — the measurement is that the suite is not evidence that any of it works.',
    evidence: {
      kind: 'source',
      file: rel,
      startLine: anchor.line,
      endLine: anchor.line,
      snippet: anchor.text,
    },
    verification: {
      method: 'test',
      status: 'verified',
      details: `0/${totals.total} statements executed`,
    },
    suggestion:
      `Add a test that exercises ${rel}, or delete it if nothing needs it. If it only runs somewhere ` +
      'the instrument cannot see — a subprocess, a worker, a browser — dismiss this once and the ' +
      'verdict memory will keep it dismissed.',
    confidence: 'high',
  };
}

function unexercisedExport(
  rel: string,
  name: string,
  line: number,
  text: string,
  totals: Totals,
): RawFinding {
  const pct = totals.pct ?? Math.round((totals.covered / totals.total) * 100);
  return {
    ruleId: UNEXERCISED_EXPORT,
    type: 'coverage-gap',
    severity: 'low',
    title: `${name} is exported from ${rel} and never called by the test suite`,
    claim:
      `The instrumented run recorded 0 calls to ${name}. ${pct}% of the statements in ${rel} did ` +
      'run, so the suite is evidence about the rest of this file — it is not evidence about this export.',
    evidence: { kind: 'source', file: rel, startLine: line, endLine: line, snippet: text },
    verification: {
      method: 'test',
      status: 'verified',
      details: `coverage-final.json hit count 0 for ${name} at ${rel}:${line}`,
    },
    suggestion:
      `Call ${name} from a test, or delete it if nothing needs it. If it only runs somewhere the ` +
      'instrument cannot see — a subprocess, a worker, a browser — dismiss this once and the verdict ' +
      'memory will keep it dismissed.',
    confidence: 'high',
  };
}

function readJson(abs: string): { value: unknown } | { error: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { value: JSON.parse(raw) };
  } catch (err) {
    return { error: `it is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Per-file statement totals, keyed by repository-relative path.
 *
 * Istanbul writes absolute paths and nyc sometimes writes relative ones, so both
 * go through `normalizeRepoPath` — which also drops anything outside the
 * worktree, because a monorepo summary carries sibling packages this review
 * knows nothing about.
 */
function indexSummary(value: unknown, repoRoot: string): Map<string, Totals> {
  const out = new Map<string, Totals>();
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    // The roll-up row, not a file.
    if (key === 'total') continue;
    const rel = normalizeRepoPath(repoRoot, key);
    if (rel === null || !isRecord(entry)) continue;
    // Statements are the finer measure; `lines` is the fallback for reporters
    // that emit only line counts.
    const totals = readTotals(entry['statements']) ?? readTotals(entry['lines']);
    if (totals === undefined) continue;
    out.set(rel, totals);
  }
  return out;
}

function readTotals(value: unknown): Totals | undefined {
  if (!isRecord(value)) return undefined;
  const total = value['total'];
  const covered = value['covered'];
  const pct = value['pct'];
  if (typeof total !== 'number' || typeof covered !== 'number') return undefined;
  return { total, covered, pct: typeof pct === 'number' ? pct : undefined };
}

/**
 * The functions with a hit count of exactly 0, per file, in source order.
 *
 * A file present here with an empty array means "measured, everything ran" — a
 * different answer from a file that is absent, which means the per-function
 * detail was never written. The caller depends on being able to tell those apart.
 */
function indexFinal(value: unknown, repoRoot: string): Map<string, UncoveredFn[]> {
  const out = new Map<string, UncoveredFn[]>();
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    const rel = normalizeRepoPath(repoRoot, key);
    if (rel === null || !isRecord(entry)) continue;
    const fnMap = entry['fnMap'];
    const hits = entry['f'];
    if (!isRecord(fnMap) || !isRecord(hits)) continue;

    const uncovered: UncoveredFn[] = [];
    for (const [id, meta] of Object.entries(fnMap)) {
      const count = hits[id];
      // Ran at least once, or carries no counter at all. A missing counter is
      // not a measurement of zero.
      if (typeof count !== 'number' || count > 0) continue;
      if (!isRecord(meta)) continue;
      const line = declarationLine(meta);
      if (line === undefined) continue;
      uncovered.push({ name: typeof meta['name'] === 'string' ? meta['name'] : '', line });
    }
    uncovered.sort((a, b) => a.line - b.line);
    out.set(rel, uncovered);
  }
  return out;
}

/**
 * Where to anchor a function. `decl` is the declaration itself, which is the
 * line a reader wants; `loc` spans the body and `line` is the legacy field.
 */
function declarationLine(meta: Record<string, unknown>): number | undefined {
  return startLineOf(meta['decl']) ?? startLineOf(meta['loc']) ?? positiveInt(meta['line']);
}

function startLineOf(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const start = value['start'];
  return isRecord(start) ? positiveInt(start['line']) : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readSource(abs: string): SourceFile | null {
  let raw: string;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split('\n');
  return { lines, exported: exportedNames(raw), firstCodeLine: firstCodeLine(lines) };
}

/**
 * The first line that is neither blank nor a comment.
 *
 * Evidence validation strips whitespace and blank lines before matching, so a
 * blank line is an ungroundable snippet. Skipping the leading comment block on
 * top of that is what puts the anchor on the first import or declaration, which
 * is where a reader looking at "this file never ran" expects to land.
 */
function firstCodeLine(lines: string[]): { line: number; text: string } | null {
  let fallback: { line: number; text: string } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ?? '';
    const trimmed = text.trim();
    if (trimmed === '') continue;
    if (fallback === null) fallback = { line: i + 1, text };
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    return { line: i + 1, text };
  }
  return fallback;
}

/**
 * Names carried out of the module by an `export { … }` list.
 *
 * Without this, a function declared plainly and exported at the bottom of the
 * file reads as internal and goes unreported. `export { x } from './y'` is
 * excluded deliberately: that re-exports someone else's binding, and the local
 * function of the same name — if there even is one — is not what leaves.
 */
function exportedNames(source: string): Set<string> {
  const out = new Set<string>();
  for (const match of source.matchAll(/export\s*\{([^}]*)\}(?!\s*from)/g)) {
    for (const raw of (match[1] ?? '').split(',')) {
      // `a as b` exports the local `a`; `type A` is a type, whose name can still
      // collide with nothing that carries a coverage counter.
      const local = raw.replace(/^\s*type\s+/, '').split(/\s+as\s+/)[0]?.trim() ?? '';
      if (IDENTIFIER.test(local)) out.add(local);
    }
  }
  for (const match of source.matchAll(/export\s+default\s+([A-Za-z_$][\w$]*)\s*;/g)) {
    const name = match[1];
    if (name !== undefined) out.add(name);
  }
  return out;
}

/**
 * Whether this function is part of the module's public surface.
 *
 * A keyword on the declaration line, or a name in an export list. Both are
 * cheap and neither guesses: a method on an exported class does not match, and
 * that is the direction to be wrong in. It goes into the unreported tally
 * instead of becoming a finding that calls something an export when it is not.
 */
function isExported(name: string, declarationText: string, exported: ReadonlySet<string>): boolean {
  return /^\s*export\b/.test(declarationText) || exported.has(name);
}

function nameList(items: readonly string[]): string {
  const shown = items.slice(0, MAX_NAMES).join(', ');
  return items.length <= MAX_NAMES ? shown : `${shown}, and ${items.length - MAX_NAMES} more`;
}

/** The end of a failed command's output, which is where the reason usually is. */
function tail(text: string): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  if (flat === '') return 'it printed nothing';
  return flat.length <= 200 ? flat : `…${flat.slice(-200)}`;
}
