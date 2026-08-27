/**
 * `gauntlet review --stage=<stage>`.
 *
 * A thin command: load config, resolve policy, assemble context, run the shared
 * runner, write the report. All four triggers land here, which is the whole
 * point of the design — one engine, four checkpoints.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildReviewRequest } from '../core/context.js';
import { ConfigError } from '../core/errors.js';
import { DEFAULT_MEMORY_PATH, loadMemory, newRecordIdsInChange } from '../core/memory.js';
import { parseConfig, resolvePolicy, type GauntletConfig, type PolicyOverride, type StagePolicy } from '../core/policy.js';
import { runReview } from '../core/runner.js';
import { signalReview, type SendOptions } from '../core/signal.js';
import type { Report, Stage, VerdictRecord } from '../core/schema.js';
import { FAKE_FIXTURES, FakeReviewer, type FakeFixture } from '../backends/fake.js';
import { CliReviewer } from '../backends/cli.js';
import { ProveReviewer } from '../backends/prove.js';
import { VerifyReviewer } from '../backends/verify.js';
import { oraclesFromConfig } from '../verify/oracles/index.js';
import { assayReviewerFromConfig } from '../backends/assay.js';
import type { Reviewer } from '../backends/types.js';
import { exitCodeForReport, type ExitCode } from '../output/exit-codes.js';
import { toJson } from '../output/json.js';
import { renderTerminal } from '../output/terminal.js';

export const GAUNTLET_DIR = '.gauntlet';
export const CONFIG_FILE = 'gauntlet.json';

export function loadConfig(repoRoot: string): GauntletConfig | undefined {
  const file = path.join(repoRoot, CONFIG_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`${CONFIG_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseConfig(parsed);
}

export interface ReviewOptions {
  repoRoot: string;
  stage: Stage;
  backend?: string;
  fixture?: FakeFixture;
  /** Injected reviewer; used by tests and by callers that already built one. */
  reviewer?: Reviewer;
  explicitFiles?: string[];
  baseRef?: string;
  flags?: PolicyOverride;
  env?: NodeJS.ProcessEnv;
  config?: GauntletConfig | undefined;
  memoryPath?: string;
  writeReport?: boolean;
  /** `--url`: sweep this page with the prove backend instead of ingesting a report. */
  url?: string;
  now?: () => Date;
  reportId?: string;
  reviewerRunId?: string;
  /**
   * Telemetry plumbing. Injectable so tests can drive the opt-in path without
   * touching the real home directory or the real network — and so the default,
   * which is off, stays the thing that runs everywhere else.
   */
  signal?: SendOptions;
}

export interface ReviewResult {
  report: Report;
  exitCode: ExitCode;
  terminal: string;
  json: string;
  reportPath?: string;
  /**
   * The policy this run actually resolved. Renderers that classify findings
   * (the GitHub annotation level, for one) need the same blocking threshold the
   * gate used; re-resolving it downstream is how two parts of one run end up
   * disagreeing about what "blocking" meant.
   */
  policy: StagePolicy;
}

function selectReviewer(
  opts: ReviewOptions,
  config: GauntletConfig | undefined,
  policy: StagePolicy,
): Reviewer {
  if (opts.reviewer) return opts.reviewer;
  const name = opts.backend ?? config?.backend ?? 'fake';
  if (name === 'fake') {
    // An explicit --fixture wins over the configured one; a config fixture that
    // is not a real fixture name is a configuration error, not a silent default.
    const configured = config?.fake?.fixture;
    if (configured !== undefined && !(FAKE_FIXTURES as readonly string[]).includes(configured)) {
      throw new ConfigError(
        `unknown fake fixture "${configured}" in gauntlet.json; expected one of ${FAKE_FIXTURES.join(', ')}`,
      );
    }
    const fixture = opts.fixture ?? (configured as FakeFixture | undefined);
    return new FakeReviewer(fixture !== undefined ? { fixture } : {});
  }
  if (name === 'cli') {
    const cli = config?.cli;
    // allowFileMutations lives on the cli config for discoverability, but it is
    // a policy question; policy.ts is where the runner reads it from.
    return new CliReviewer({
      ...(cli?.provider !== undefined ? { provider: cli.provider } : {}),
      ...(cli?.command !== undefined ? { command: cli.command } : {}),
      ...(cli?.promptVia !== undefined ? { promptVia: cli.promptVia } : {}),
      ...(cli?.model !== undefined ? { model: cli.model } : {}),
      ...(cli?.envAllowlist !== undefined ? { envAllowlist: cli.envAllowlist } : {}),
      ...(cli?.maxOutputBytes !== undefined ? { maxOutputBytes: cli.maxOutputBytes } : {}),
      ...(cli?.killGraceMs !== undefined ? { killGraceMs: cli.killGraceMs } : {}),
      ...(cli?.mutationIgnore !== undefined ? { mutationIgnore: cli.mutationIgnore } : {}),
    });
  }
  if (name === 'prove') {
    const p = config?.prove;
    // A configured url means drive; otherwise fall back to ingesting a report.
    // Defaulting reportPath only when no url is set keeps the two modes from
    // silently overlapping — a stale report next to a fresh url would be the
    // worst of both.
    return new ProveReviewer({
      repoRoot: opts.repoRoot,
      ...(opts.url !== undefined ? { url: opts.url } : p?.url !== undefined ? { url: p.url } : {}),
      ...(p?.route !== undefined ? { route: p.route } : {}),
      ...(p?.followNavigation !== undefined ? { followNavigation: p.followNavigation } : {}),
      ...(p?.maxAffordances !== undefined ? { maxAffordances: p.maxAffordances } : {}),
      ...(p?.cdpEndpoint !== undefined ? { cdpEndpoint: p.cdpEndpoint } : {}),
      ...(p?.attachToUrl !== undefined ? { attachToUrl: p.attachToUrl } : {}),
      ...(p?.auth !== undefined ? { auth: p.auth } : {}),
      ...(p?.journey !== undefined ? { journey: p.journey } : {}),
      ...(p?.avoid !== undefined ? { avoid: p.avoid } : {}),
      ...(p?.pressDestructive !== undefined ? { pressDestructive: p.pressDestructive } : {}),
      ...(opts.url === undefined && p?.url === undefined
        ? { reportPath: p?.reportPath ?? '.gauntlet/proof-report.json' }
        : p?.reportPath !== undefined
          ? { reportPath: p.reportPath }
          : {}),
    });
  }
  if (name === 'assay') {
    // The stage budget is part of whether an assay configuration is valid at
    // all: the hosted transport cannot finish inside a stop-hook's minute, so
    // it refuses here instead of burning the whole budget to prove it.
    return assayReviewerFromConfig(config?.assay ?? {}, {
      stage: policy.stage,
      timeoutMs: policy.timeoutMs,
      ...(opts.env ? { env: opts.env } : {}),
    });
  }
  if (name === 'verify') {
    return new VerifyReviewer({
      repoRoot: opts.repoRoot,
      oracles: oraclesFromConfig(config?.verify ?? {}),
    });
  }
  throw new ConfigError(`unknown backend "${name}"`);
}

/**
 * Which memory records did the change under review introduce? Answering "we
 * cannot tell" (null) is a real answer: the runner then reports that same-change
 * dismissal protection is inactive instead of pretending it is on.
 */
function memoryRecordsAddedByChange(
  repoRoot: string,
  memoryFile: string,
  baseRef: string | undefined,
): ReadonlySet<string> | null {
  if (baseRef === undefined) return null;

  // Distinguish "that ref does not exist here" (we cannot verify anything, and
  // must say so) from "the ref exists but had no memory file yet" (every record
  // really is new to this change).
  try {
    execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }

  const rel = path.relative(repoRoot, memoryFile).split(path.sep).join('/');
  let baseContent: string;
  try {
    baseContent = execFileSync('git', ['-C', repoRoot, 'show', `${baseRef}:${rel}`], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    baseContent = '';
  }
  let headContent: string;
  try {
    headContent = fs.readFileSync(memoryFile, 'utf8');
  } catch {
    return new Set<string>();
  }
  return newRecordIdsInChange(baseContent, headContent);
}

export async function review(opts: ReviewOptions): Promise<ReviewResult> {
  const repoRoot = path.resolve(opts.repoRoot);
  const config = opts.config ?? loadConfig(repoRoot);
  const policy = resolvePolicy({
    stage: opts.stage,
    config,
    flags: opts.flags,
    env: opts.env,
  });

  const memoryFile = path.resolve(repoRoot, opts.memoryPath ?? config?.memoryPath ?? DEFAULT_MEMORY_PATH);
  const { records, warnings: memoryWarnings } = loadMemory(memoryFile);

  const reviewer = selectReviewer(opts, config, policy);

  const request = buildReviewRequest({
    repoRoot,
    stage: opts.stage,
    policy,
    reviewerRunId: opts.reviewerRunId ?? randomUUID(),
    ...(opts.explicitFiles ? { explicitFiles: opts.explicitFiles } : {}),
    ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
    relevantVerdicts: relevantVerdicts(records),
  });

  // The branch stage protects memory even when the file list was supplied
  // explicitly, so the base ref is resolved independently of how scope was built.
  const protectionBase =
    request.scope.baseRef ?? (opts.stage === 'branch' ? (opts.baseRef ?? 'origin/main') : undefined);
  const newRecordIds = policy.protectMemory
    ? memoryRecordsAddedByChange(repoRoot, memoryFile, protectionBase)
    : null;

  const report = await runReview({
    request,
    reviewer,
    policy,
    memoryRecords: records,
    memoryWarnings,
    newRecordIds,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.reportId ? { reportId: opts.reportId } : {}),
  });

  const json = toJson(report);
  const result: ReviewResult = {
    report,
    exitCode: exitCodeForReport(report, policy),
    terminal: renderTerminal(report),
    json,
    policy,
  };

  if (opts.writeReport !== false) {
    // The only place Gauntlet is allowed to write.
    const dir = path.join(repoRoot, GAUNTLET_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const reportPath = path.join(dir, 'last-report.json');
    fs.writeFileSync(reportPath, `${json}\n`, 'utf8');
    result.reportPath = reportPath;
  }

  // Last, and after the exit code is already decided. Telemetry is off unless
  // the user turned it on, and even then it cannot reach anything above it:
  // `signalReview` swallows every failure and returns a boolean nobody reads.
  await signalReview(
    {
      stage: report.stage,
      // The reviewer that ran, not the one the config named. With no
      // gauntlet.json at all the config says nothing while a real backend
      // still ran, and reporting "other" for a plain default is a lie about
      // the commonest case there is.
      backend: report.backend,
      outcome: report.reviewOutcome,
      gate: report.gateDecision,
      findings: report.findings.length,
      suppressed: report.suppressedFindingCount,
    },
    config?.telemetry,
    { ...(opts.env ? { env: opts.env } : {}), ...(opts.signal ?? {}) },
  );

  return result;
}

/** Dismissal context handed to the reviewer so it stops re-deriving rejected findings. */
function relevantVerdicts(records: readonly VerdictRecord[]): VerdictRecord[] {
  return records
    .filter((r) => r.verdict === 'dismissed' || r.verdict === 'accepted-risk')
    .slice(-50);
}
