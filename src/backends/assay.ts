/**
 * The Assay backend.
 *
 * Assay is a formal/LLM code verifier. Everything Assay-shaped stops at this
 * file: the core contract never learns what a "check", a "claim", a "BAS score"
 * or a "learned rule" is. What crosses the boundary is a Gauntlet RawReport on
 * stdout, exactly as if a CLI agent had produced it, so the same extraction,
 * evidence validation, identity and memory pipeline applies unchanged.
 *
 * Every design decision below came from calling the real thing (assay 0.33.2)
 * rather than from its documentation, and three of them are load-bearing:
 *
 * 1. **Assay reports no file path.** Its findings and annotations describe a
 *    snippet, never a location in a repository. So this adapter verifies ONE
 *    FILE AT A TIME and attributes the path itself. There is no other honest
 *    way to get from its output to a citation.
 *
 * 2. **Its line number points at the enclosing unit, not the offending line.**
 *    Measured: a function declared on line 1 whose SQL injection sits on line 5
 *    is reported as `line: 1`. An adapter that trusted that number positionally
 *    would cite the wrong lines, fail Gauntlet's evidence check, and turn every
 *    Assay review inconclusive. The line is used as a search hint only.
 *
 * 3. **The snippet handed to the contract is always real source read from the
 *    bundle**, never Assay's own `evidence` string — which is prose with a
 *    truncated code fragment embedded in it ("SQL query uses template literal
 *    interpolation: `SELECT * FROM users WHERE id = ${"). Prose cannot validate
 *    against a file, and fabricating a snippet to make it validate would defeat
 *    the entire point of evidence validation.
 *
 * There are two transports, and they are not the same product:
 *
 * **Local (default).** The Assay binary over MCP stdio, spawned through the same
 * hardened process layer as the CLI backend. Sends nothing over the network:
 * `assay assess` publishes to tryassay.ai unless told not to, and this adapter
 * deliberately does not use that path.
 *
 * **Hosted (`assay.baseUrl` + `assay.sendSource: true`).** `POST
 * <baseUrl>/api/v1/forward` — the 3-phase pipeline: claim extraction, claim
 * verification (LLM + formal), remediation generation. It sends your source to
 * a server, it is slow, and its output is not reproducible. All three are
 * measured, all three are stated out loud, and none of them is inferred from
 * documentation. See HOSTED_* below and the hosted mapping section.
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ConfigError, OperationalError } from '../core/errors.js';
import type { BundleFile, ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';
import { SCHEMA_VERSION, type Confidence, type Severity, type Stage, type Verification } from '../core/schema.js';
import { buildEnv, runProcess } from './process.js';
import type { RawOutput, Reviewer } from './types.js';

/** Assay needs a runtime and a home directory. Nothing else, and no secrets. */
export const ASSAY_ENV_ALLOWLIST: readonly string[] = ['PATH', 'HOME', 'NODE_OPTIONS', 'TMPDIR', 'LANG'];

export const DEFAULT_ASSAY_TOOL = 'stream_verify';

/** Extensions Assay's formal checks understand. Anything else is skipped. */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
};

export function languageFor(filePath: string): string | null {
  return LANGUAGE_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? null;
}

/** Assay's severities happen to be a subset of ours; unknowns land on medium. */
const SEVERITY_MAP: Record<string, Severity> = {
  critical: 'critical',
  high: 'high',
  medium: 'medium',
  moderate: 'medium',
  low: 'low',
  info: 'info',
  informational: 'info',
};

export function mapSeverity(raw: unknown): Severity {
  if (typeof raw !== 'string') return 'medium';
  return SEVERITY_MAP[raw.toLowerCase()] ?? 'medium';
}

/* ------------------------------------------------------------------ */
/* Hosted transport — measured facts, not documented ones               */
/* ------------------------------------------------------------------ */

/** The hosted pipeline's path. Both known hosts serve the same API here. */
export const HOSTED_VERIFY_PATH = '/api/v1/forward';

/** Default env var holding the hosted key. Read by NAME; the value never leaves this process. */
export const DEFAULT_ASSAY_API_KEY_ENV = 'ASSAY_API_KEY';

/**
 * Wall-clock for one hosted call, and it scales with the file. Measured
 * 2026-08-26, one call per file:
 *
 *   three-line function   69.6s, 73.8s, 80.2s, 81.5s, 84.5s  (five calls)
 *   77-line real file     82.5s
 *   177-line real file    144.6s
 *
 * This constant is the FLOOR — what the smallest possible input costs — and it
 * is used to warn, never to promise. A mid-size file is comfortably past it, so
 * the "about N files" estimate below is an optimistic ceiling and says so.
 */
export const HOSTED_MEASURED_LATENCY_MS = 84_500;

/**
 * A stage whose whole budget is below this refuses the hosted transport at
 * configuration time (see `assayReviewerFromConfig`).
 *
 * The number is roughly 2x the measured floor above. The alternative — allow it
 * everywhere and let the existing timeout produce `inconclusive` — is uniform
 * but dishonest: at the stop-hook's 60s budget the hosted call cannot finish on
 * *any* input, so every turn would burn a full minute to reach a foregone
 * `inconclusive`, and pre-commit (120s, `inconclusiveBehavior: 'block'`) would
 * block every commit for the same reason. A configuration that can only ever
 * fail is a configuration error, and saying so costs nothing and takes no time.
 *
 * It is keyed on the budget rather than on a hard-coded list of stages so that
 * someone who deliberately raises `stages['pre-commit'].timeoutMs` gets what
 * they asked for instead of a refusal that no longer has a reason.
 */
export const HOSTED_MIN_TIMEOUT_MS = 180_000;

/**
 * The hosted pipeline's verdicts, and what each becomes.
 *
 *   FAIL     the claim about the code does NOT hold -> this IS the defect.
 *            `verification.status: 'verified'` — the pipeline ran a check and it
 *            came back against the code. Confidence follows the method: a
 *            formal check is deterministic ('high'), an LLM judgement is not
 *            ('medium').
 *   PARTIAL  the pipeline could not settle it — measured, its PARTIAL reasoning
 *            is dominated by "depends on db.query's implementation", i.e. it ran
 *            out of context rather than finding anything. Emitted, because some
 *            are real (an empty-string id producing syntactically invalid SQL),
 *            but as `status: 'unverified'` with `confidence: 'low'` so the
 *            stage's existing `minConfidence` floor decides whether they surface
 *            — stop-hook and its 'medium' floor drop them, `project` keeps them.
 *            No new knob; the one Gauntlet already has is the right one.
 *   PASS     the claim holds. Not a defect, so not a finding — dropped, and
 *            counted in a warning so "9 findings from 14 claims" is legible.
 *
 * An unrecognised verdict is dropped rather than guessed at, and said out loud.
 */
export type HostedVerdict = 'FAIL' | 'PARTIAL' | 'PASS';

interface HostedVerdictMapping {
  status: Verification['status'];
  confidence: Confidence;
}

/**
 * `verification_method` -> the core's provider-neutral method. Observed values
 * are 'formal' and 'llm'. Anything else means we do not know how the claim was
 * checked, so the finding must not claim it was verified: method 'none',
 * status 'unverified', confidence 'low'. Degrade down, never sideways.
 */
export function mapHostedVerification(
  verdict: string,
  method: string | undefined,
): (HostedVerdictMapping & { method: Verification['method'] }) | null {
  const v = verdict.toUpperCase();
  if (v === 'PASS') return null;
  if (v !== 'FAIL' && v !== 'PARTIAL') return null;

  const m = typeof method === 'string' ? method.toLowerCase() : '';
  if (m !== 'formal' && m !== 'llm') {
    return { method: 'none', status: 'unverified', confidence: 'low' };
  }
  if (v === 'PARTIAL') return { method: m, status: 'unverified', confidence: 'low' };
  return { method: m, status: 'verified', confidence: m === 'formal' ? 'high' : 'medium' };
}

/**
 * Assay's claim categories -> the core's review types.
 *
 * Gauntlet's own vocabulary is quality/security/adversarial/house-rules and
 * `type` is what finding identity keys its rule family on, so the mapping stays
 * inside that vocabulary rather than importing Assay's. Measured across two
 * runs the category set was stable — {security, correctness, edge-case,
 * error-handling, type-safety} both times — but which category a given claim
 * landed in was not, which is why nothing more specific than this is safe.
 */
export function mapHostedType(category: unknown): string {
  return typeof category === 'string' && category.toLowerCase() === 'security' ? 'security' : 'quality';
}

/** Remove a secret from anything about to be shown to a human or written to disk. */
export function redactSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret === '') return text;
  return text.split(secret).join('[redacted]');
}

/* ------------------------------------------------------------------ */
/* Assay's wire shapes — transcribed from real responses, not guessed. */
/* ------------------------------------------------------------------ */

interface AssayAnnotation {
  line?: number;
  severity?: string;
  message?: string;
  checkName?: string;
}

interface AssayFinding {
  checkName?: string;
  severity?: string;
  evidence?: string;
  suggestion?: string;
}

interface AssayResponse {
  mode?: string;
  findings?: AssayFinding[];
  annotations?: AssayAnnotation[];
  clean?: boolean;
  stats?: { unitsProcessed?: number; checksRun?: number; findings?: number; avgLatencyMs?: number };
  /**
   * Present only on the hosted 3-phase pipeline. Excluded from findings by
   * default — see `includeLearnedRules`.
   */
  learnedRuleFindings?: unknown[];
}

/* ------------------------------------------------------------------ */
/* The hosted pipeline's wire shape — transcribed from two live calls. */
/* ------------------------------------------------------------------ */

interface HostedClaim {
  id?: string;
  category?: string;
  severity?: string;
  description?: string;
  assertion?: string;
  testable?: boolean;
}

interface HostedVerificationItem {
  claimId?: string;
  verdict?: string;
  reasoning?: string;
  /**
   * PROSE, with a backticked code fragment embedded in it — never a snippet and
   * never a location: "Code line: `db.query(...)` - If id = \"1 OR 1=1\"...".
   * It is fed to `locateEvidence`, exactly like the local path's, and the
   * snippet that reaches the contract is always read back out of the bundle.
   */
  evidence?: string;
  verification_method?: string;
}

interface HostedRemediation {
  claimId?: string;
  title?: string;
  description?: string;
  action?: string;
  severity?: string;
  /** Markedly better prose than the local path's one-liner; becomes `suggestion`. */
  codeGuidance?: string;
}

export interface HostedForwardResponse {
  request_id?: string;
  claims?: { count?: number; items?: HostedClaim[] };
  verification?: {
    passed?: number;
    failed?: number;
    partial?: number;
    total?: number;
    items?: HostedVerificationItem[];
    formal?: {
      formally_verified?: number;
      llm_verified?: number;
      disagreements?: number;
      formal_overrides?: number;
    };
    learnedRuleFindings?: unknown[];
    learnedRuleCount?: number;
  };
  remediation?: { count?: number; items?: HostedRemediation[] };
  usage?: { input_tokens?: number; output_tokens?: number; duration_ms?: number; pipeline_calls?: number };
}

export interface HostedAssayOptions {
  /** Origin only; `/api/v1/forward` is appended. Validated before any call. */
  baseUrl: string;
  /**
   * The key VALUE, resolved from an env var by name in
   * `assayReviewerFromConfig`. It is used to build one Authorization header and
   * is scrubbed out of every message this backend produces. It is never put in
   * argv, never handed to a subprocess (there isn't one), and never logged.
   */
  apiKey: string;
  /** Injectable for tests: exercises the real request construction. */
  fetchFn?: typeof fetch;
}

export interface AssayReviewerOptions {
  /** argv for the Assay binary. Default: the `assay` on PATH, in MCP mode. */
  command?: string[];
  /** Which Assay tool to call. `stream_verify` is the only one returning lines. */
  tool?: string;
  /**
   * Assay's own learned-rule findings. Off by default, and that default is
   * evidence-based: a live call returned 48 of them for a three-line function,
   * with evidence strings containing literal `{line}` placeholders and an i18n
   * rule whose matches were the tokens "export", "function", "getUser", "id",
   * "string". They cannot be located in a file, so every one would be dropped
   * as invalid and would drag the whole review to inconclusive.
   */
  includeLearnedRules?: boolean;
  envAllowlist?: string[];
  maxOutputBytes?: number;
  killGraceMs?: number;
  /** Injectable for tests. */
  spawnFn?: typeof spawn;
  /** Injectable for tests: bypass the subprocess entirely. */
  transport?: (req: AssayRequest) => Promise<AssayResponse>;
  /** Present -> this reviewer talks to the hosted 3-phase pipeline instead. */
  hosted?: HostedAssayOptions;
  /** Injectable for tests: bypass the network entirely. */
  hostedTransport?: (req: AssayRequest) => Promise<HostedForwardResponse>;
}

export interface AssayRequest {
  code: string;
  language: string;
  filePath: string;
}

const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;

export class AssayReviewer implements Reviewer {
  readonly name = 'assay';

  /**
   * True for the LOCAL transport, and it is the one backend that earns it:
   * Assay's `checkName` comes from a fixed set of formal checks — "SQL template
   * literal injection" is the same string on every run, unlike an LLM that
   * renames the same defect between invocations. Its rule id is safe to fold
   * into finding identity.
   *
   * False for the HOSTED transport, and that is a measurement rather than
   * caution. Two calls with byte-identical source, 2026-08-26: 14 claims vs 12,
   * one description identical out of fourteen, and the verdict split moved from
   * 5 FAIL / 5 PARTIAL / 4 PASS to 2 / 4 / 6. Its claim ids (`CLAIM-001`) are a
   * per-request sequence. Folding any of that into identity would mean a
   * dismissal recorded today stops matching tomorrow, which is the exact failure
   * `normalizeRuleFamily` exists to prevent. The hosted path therefore emits no
   * `ruleId` at all and lets identity key on type + code anchor.
   */
  readonly ruleIdsAreStable: boolean;

  constructor(private readonly options: AssayReviewerOptions = {}) {
    this.ruleIdsAreStable = options.hosted === undefined && options.hostedTransport === undefined;
  }

  private get isHosted(): boolean {
    return this.options.hosted !== undefined || this.options.hostedTransport !== undefined;
  }

  async review(request: ReviewRequest, policy: StagePolicy): Promise<RawOutput> {
    const startedAt = Date.now();
    const warnings: string[] = [];
    const findings: Record<string, unknown>[] = [];
    const deadline = startedAt + policy.timeoutMs;

    const reviewable = request.bundle.files.filter(
      (f): f is BundleFile => f.status === 'present' && f.content.trim() !== '',
    );

    let skippedForLanguage = 0;
    let examined = 0;
    let timedOut = false;
    // Findings Assay really located but this adapter refused to cite. Counted,
    // not just warned about: see RawOutput.unreportableFindings.
    const dropped = { count: 0 };

    if (this.isHosted) {
      // Said before the run, not discovered after it. One hosted call per file
      // at a measured ~85s floor means a budget covers a small, knowable number
      // of files, and a sweep that stops halfway is a timeout, not a pass.
      const candidates = reviewable.filter((f) => languageFor(f.path) !== null).length;
      const affordable = Math.floor(policy.timeoutMs / HOSTED_MEASURED_LATENCY_MS);
      if (candidates > affordable) {
        warnings.push(
          `hosted assay costs at least ~${Math.round(HOSTED_MEASURED_LATENCY_MS / 1000)}s per file and more as files grow ` +
            '(measured: 84s for three lines, 145s for 177 lines); ' +
            `this stage's ${policy.timeoutMs}ms budget covers at most about ${affordable} file(s) but ${candidates} are in scope, ` +
            'so this review will very likely time out and be reported inconclusive',
        );
      }
    }

    for (const file of reviewable) {
      const language = languageFor(file.path);
      if (language === null) {
        skippedForLanguage++;
        continue;
      }

      if (Date.now() >= deadline) {
        // Out of budget with files left. This is a timeout, and the runner must
        // treat it as one: a partial sweep reported as complete is a clean
        // review that never happened.
        timedOut = true;
        break;
      }

      const req: AssayRequest = { code: file.content, language, filePath: file.path };
      const budgetMs = Math.max(1, deadline - Date.now());

      try {
        if (this.isHosted) {
          const hosted = await this.verifyFileHosted(req, budgetMs);
          examined++;
          findings.push(...this.hostedToFindings(hosted, file, warnings, dropped));
        } else {
          const local = await this.verifyFile(req, budgetMs, request.repoRoot);
          examined++;
          findings.push(...this.toFindings(local, file, warnings, dropped));
        }
      } catch (err) {
        warnings.push(
          this.redact(
            `assay could not verify ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        continue;
      }
    }

    if (skippedForLanguage > 0) {
      // Said out loud. A review that silently examined 2 of 40 files and
      // reported "clean" is the exact failure this whole project exists to stop.
      warnings.push(
        `assay examined ${examined} file(s); ${skippedForLanguage} were skipped because its formal checks do not cover that language`,
      );
    }
    if (examined === 0 && reviewable.length > 0 && !timedOut) {
      warnings.push('assay examined no files in this scope; the result is not evidence that the code is clean');
    }

    return {
      backend: this.name,
      stdout: JSON.stringify({ schemaVersion: SCHEMA_VERSION, findings }),
      stderr: '',
      exitCode: timedOut ? null : 0,
      timedOut,
      durationMs: Date.now() - startedAt,
      truncated: false,
      // Assay reads; it never writes to the worktree. Unlike an agent CLI, this
      // is a property of the tool, not something we had to photograph and diff.
      mutatedFiles: [],
      warnings,
      unreportableFindings: dropped.count,
    };
  }

  /* ---------------------------------------------------------------- */

  private async verifyFile(req: AssayRequest, budgetMs: number, cwd: string): Promise<AssayResponse> {
    if (this.options.transport) return this.options.transport(req);

    const argv = this.options.command ?? ['assay', 'mcp'];
    const payload = mcpSession(this.options.tool ?? DEFAULT_ASSAY_TOOL, {
      code: req.code,
      language: req.language,
    });

    const result = await runProcess({
      argv,
      cwd,
      env: buildEnv(process.env, this.options.envAllowlist ?? ASSAY_ENV_ALLOWLIST),
      stdin: payload,
      timeoutMs: budgetMs,
      killGraceMs: this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      spawnFn: this.options.spawnFn ?? spawn,
    });

    if (result.timedOut) throw new OperationalError(`assay timed out after ${budgetMs}ms`);
    return parseMcpResponse(result.stdout);
  }

  /** Scrub the hosted key out of anything a human or a report file will see. */
  private redact(text: string): string {
    return redactSecret(text, this.options.hosted?.apiKey);
  }

  /**
   * One hosted call. Straight HTTPS — no subprocess, so the key is never in
   * argv and never in a child's environment; it exists in this process and in
   * one Authorization header, and nowhere else.
   */
  private async verifyFileHosted(req: AssayRequest, budgetMs: number): Promise<HostedForwardResponse> {
    if (this.options.hostedTransport) return this.options.hostedTransport(req);

    const hosted = this.options.hosted;
    if (hosted === undefined) throw new OperationalError('hosted assay was invoked without a hosted configuration');

    const url = `${hosted.baseUrl.replace(/\/+$/, '')}${HOSTED_VERIFY_PATH}`;
    const doFetch = hosted.fetchFn ?? fetch;

    let response: Response;
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${hosted.apiKey}`,
        },
        body: JSON.stringify({ code: req.code, language: req.language }),
        signal: AbortSignal.timeout(budgetMs),
      });
    } catch (err) {
      // A DOMException named TimeoutError is the abort above firing, and a
      // timeout must read as one — the runner turns it into `inconclusive`
      // rather than letting a half-finished sweep look like a clean review.
      const name = err instanceof Error ? err.name : '';
      const detail = name === 'TimeoutError' ? `timed out after ${budgetMs}ms` : message(err);
      throw new OperationalError(this.redact(`hosted assay request failed: ${detail}`));
    }

    if (!response.ok) {
      const body = this.redact((await safeText(response)).slice(0, 400));
      throw new OperationalError(
        `hosted assay returned HTTP ${response.status}${body === '' ? '' : `: ${body}`}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await safeText(response));
    } catch (err) {
      throw new OperationalError(this.redact(`hosted assay response was not JSON: ${message(err)}`));
    }
    if (parsed === null || typeof parsed !== 'object') {
      throw new OperationalError('hosted assay response was not an object');
    }
    return parsed as HostedForwardResponse;
  }

  /**
   * The 3-phase payload -> RawFindings.
   *
   * Three phases, three jobs: `claims` supplies severity, category and title;
   * `verification` supplies the verdict, the method and the prose that gets
   * anchored; `remediation` supplies the suggestion. Nothing Assay-shaped goes
   * past this method — no claim, no verdict, no BAS, no remediation task.
   */
  private hostedToFindings(
    response: HostedForwardResponse,
    file: BundleFile,
    warnings: string[],
    dropped: { count: number },
  ): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const lines = file.content.split('\n');

    const learned = response.verification?.learnedRuleFindings?.length ?? 0;
    if (!this.options.includeLearnedRules && learned > 0) {
      warnings.push(
        `assay reported ${learned} learned-rule finding(s) for ${file.path}; ` +
          'excluded because their evidence is templated and cannot be located in the source ' +
          '(set assay.includeLearnedRules to include them)',
      );
    }

    const claims = new Map<string, HostedClaim>();
    for (const c of response.claims?.items ?? []) {
      if (typeof c.id === 'string') claims.set(c.id, c);
    }
    const remediations = new Map<string, HostedRemediation>();
    for (const r of response.remediation?.items ?? []) {
      if (typeof r.claimId === 'string' && !remediations.has(r.claimId)) remediations.set(r.claimId, r);
    }

    // FAIL before PARTIAL, deliberately. Several claims routinely anchor to the
    // same line of the same unit, and the core collapses same-identity
    // occurrences keeping the first — so the verified defect must be the one
    // that survives, not a low-confidence "it depends" about the same code.
    const items = [...(response.verification?.items ?? [])].sort(
      (a, b) => rankVerdict(a.verdict) - rankVerdict(b.verdict),
    );

    let passed = 0;
    let unmapped = 0;

    for (const item of items) {
      const verdict = typeof item.verdict === 'string' ? item.verdict.toUpperCase() : '';
      if (verdict === 'PASS') {
        passed++;
        continue;
      }
      const mapping = mapHostedVerification(verdict, item.verification_method);
      if (mapping === null) {
        unmapped++;
        dropped.count++;
        continue;
      }

      const claim = typeof item.claimId === 'string' ? claims.get(item.claimId) : undefined;
      const prose = typeof item.evidence === 'string' ? item.evidence : '';

      // No line hint exists on this path — the hosted payload carries no
      // annotations and no locations at all — so anchoring is fragment-only.
      const located = prose === '' ? null : locateEvidence(lines, prose);
      if (located === null) {
        dropped.count++;
        warnings.push(
          `assay claim "${claim?.description ?? item.claimId ?? 'unnamed'}" in ${file.path} ` +
            'could not be anchored to a line and was dropped',
        );
        continue;
      }

      const remediation = typeof item.claimId === 'string' ? remediations.get(item.claimId) : undefined;
      const title = claim?.description ?? claim?.assertion ?? 'assay claim';
      const verification: Verification = {
        method: mapping.method,
        status: mapping.status,
        details: `assay hosted: claim verdict ${verdict} via ${item.verification_method ?? 'an unreported method'}`,
      };

      out.push({
        // No ruleId. See `ruleIdsAreStable` — the hosted pipeline's claim ids
        // and descriptions do not reproduce, and an unstable rule family is
        // worse than none.
        type: mapHostedType(claim?.category),
        severity: mapSeverity(claim?.severity),
        title,
        claim: typeof item.reasoning === 'string' && item.reasoning !== '' ? item.reasoning : prose,
        evidence: {
          file: file.path,
          startLine: located.startLine,
          endLine: located.endLine,
          snippet: located.snippet,
        },
        verification,
        suggestion: remediation?.codeGuidance ?? remediation?.description ?? '',
        confidence: mapping.confidence,
      });
    }

    if (passed > 0) {
      warnings.push(
        `assay verified ${passed} claim(s) as PASS in ${file.path}; a passing claim is not a defect and was not reported`,
      );
    }
    if (unmapped > 0) {
      warnings.push(
        `assay returned ${unmapped} claim(s) in ${file.path} with a verdict this build does not recognise; they were dropped rather than guessed at`,
      );
    }

    return out;
  }

  /**
   * Assay output -> RawFindings, with every citation grounded in the file the
   * caller already holds.
   */
  private toFindings(
    response: AssayResponse,
    file: BundleFile,
    warnings: string[],
    dropped: { count: number },
  ): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const lines = file.content.split('\n');

    if (!this.options.includeLearnedRules && (response.learnedRuleFindings?.length ?? 0) > 0) {
      warnings.push(
        `assay reported ${response.learnedRuleFindings!.length} learned-rule finding(s) for ${file.path}; ` +
          'excluded because their evidence is templated and cannot be located in the source ' +
          '(set assay.includeLearnedRules to include them)',
      );
    }

    // Annotations carry a line hint; bare findings do not. Pair them by check
    // name so a finding keeps its hint where one exists.
    const hintByCheck = new Map<string, number>();
    for (const a of response.annotations ?? []) {
      if (typeof a.checkName === 'string' && typeof a.line === 'number') {
        if (!hintByCheck.has(a.checkName)) hintByCheck.set(a.checkName, a.line);
      }
    }

    const items: Array<{ checkName: string; severity: string; message: string; suggestion: string; hint?: number }> =
      [];

    for (const f of response.findings ?? []) {
      const checkName = typeof f.checkName === 'string' ? f.checkName : 'assay/unnamed-check';
      const entry: (typeof items)[number] = {
        checkName,
        severity: typeof f.severity === 'string' ? f.severity : 'medium',
        message: typeof f.evidence === 'string' ? f.evidence : checkName,
        suggestion: typeof f.suggestion === 'string' ? f.suggestion : '',
      };
      const hint = hintByCheck.get(checkName);
      if (hint !== undefined) entry.hint = hint;
      items.push(entry);
    }

    for (const item of items) {
      const located = locateEvidence(lines, item.message, item.hint);
      if (located === null) {
        // Refuse to invent a citation. A finding we cannot ground is a finding
        // Gauntlet would drop anyway; saying so here is more honest than
        // shipping a snippet that happens to validate.
        dropped.count++;
        warnings.push(
          `assay finding "${item.checkName}" in ${file.path} could not be anchored to a line and was dropped`,
        );
        continue;
      }

      out.push({
        ruleId: `assay/${slug(item.checkName)}`,
        type: 'security',
        severity: mapSeverity(item.severity),
        title: item.checkName,
        claim: item.message,
        evidence: {
          file: file.path,
          startLine: located.startLine,
          endLine: located.endLine,
          snippet: located.snippet,
        },
        // Assay's formal checks are static analysis that actually ran, which is
        // exactly what the core's optional verification structure is for.
        verification: {
          method: 'formal',
          status: 'verified',
          ...(response.mode !== undefined ? { details: `assay mode: ${response.mode}` } : {}),
        },
        suggestion: item.suggestion,
        // Formal checks do not guess. This is not a model's self-reported
        // confidence; it is a deterministic check that matched.
        confidence: 'high',
      });
    }

    return out;
  }
}

/* ------------------------------------------------------------------ */
/* Evidence anchoring                                                  */
/* ------------------------------------------------------------------ */

export interface LocatedEvidence {
  startLine: number;
  endLine: number;
  snippet: string;
}

/**
 * Turn Assay's prose into a real citation.
 *
 * Its `evidence` reads like "SQL query uses template literal interpolation:
 * `SELECT * FROM users WHERE id = ${" — a description, a colon, and a fragment
 * of the offending code that is frequently truncated mid-token. The fragment is
 * the only part that exists in the file, so:
 *
 *   1. pull the backticked fragment out of the message;
 *   2. find the longest prefix of it that appears in the file;
 *   3. fall back to the unit-start line hint when there is no fragment at all.
 *
 * The returned snippet is always taken from `lines`, never from the message.
 */
export function locateEvidence(
  lines: readonly string[],
  message: string,
  hintLine?: number,
): LocatedEvidence | null {
  for (const fragment of extractFragments(message)) {
    const found = findFragment(lines, fragment);
    if (found !== null) {
      return { startLine: found, endLine: found, snippet: lines[found - 1] ?? '' };
    }
  }

  // No locatable fragment. The unit-start hint is still a real line of this
  // file, so cite it rather than nothing — but only if it is in range.
  if (hintLine !== undefined && hintLine >= 1 && hintLine <= lines.length) {
    const text = lines[hintLine - 1] ?? '';
    if (text.trim() !== '') {
      return { startLine: hintLine, endLine: hintLine, snippet: text };
    }
  }

  return null;
}

/**
 * Every code fragment inside Assay's prose, most specific first.
 *
 * ALL of them, not the first one — and that is a bug fix, caught by a live
 * hosted run on 2026-08-26 that dropped its SQL-injection finding. Real prose
 * routinely carries several backticked runs, and nested backticks split into
 * more still: "Code line: `db.query(`SELECT * FROM users WHERE id = ${id}`)`"
 * yields `db.query(`, then the SQL, then `)`. Taking only the first meant one
 * short or paraphrased leading fragment ("`${id}`", below the 8-character
 * floor) discarded the whole finding even though a later fragment sat verbatim
 * in the file. Longest first, because a longer needle is a more specific match.
 *
 * The "…: <fragment>" tail is the last resort, for messages with no backticks
 * at all.
 */
export function extractFragments(message: string): string[] {
  const out: string[] = [];

  // Every run after the lead-in prose is a candidate. Deliberately NOT
  // "odd-indexed runs are the quoted ones": nested backticks break that parity
  // — "Code line: `db.query(`SELECT * FROM users`)`" puts the SQL, the only run
  // that matters, at an even index. A run that is really prose simply fails to
  // match anything in the file, which costs nothing; a code run that is never
  // tried costs the whole finding.
  const runs = message.split('`');
  for (let i = 1; i < runs.length; i++) {
    const run = runs[i]!.trim();
    if (run !== '' && !out.includes(run)) out.push(run);
  }

  // Backticks are not the only way it quotes code, and assuming they were cost
  // real findings. Measured on a 177-line real file, 2026-08-26: BOTH of its
  // non-PASS claims quoted their code in SINGLE quotes — "Code line: 'if
  // (binary === undefined) { ... }'" and "'this.size += chunk.byteLength'" —
  // so both were dropped and the review reported CLEAN. Quoted runs that are
  // really prose ("don't") cost nothing: a candidate only wins if an
  // 8-character prefix of it appears verbatim in the file.
  for (const quote of ["'", '"']) {
    const quoted = message.split(quote);
    for (let i = 1; i < quoted.length; i += 2) {
      const run = quoted[i]!.trim();
      if (run !== '' && !out.includes(run)) out.push(run);
    }
  }

  out.sort((a, b) => b.length - a.length);

  const colon = message.lastIndexOf(': ');
  if (colon !== -1) {
    const tail = message.slice(colon + 2).trim();
    if (tail !== '' && !out.includes(tail)) out.push(tail);
  }
  return out;
}

/**
 * Assay truncates fragments mid-token, so an exact match usually fails. Shrink
 * the needle from the right until it matches something, with a floor that keeps
 * it specific enough to mean anything.
 */
const MIN_FRAGMENT = 8;

function findFragment(lines: readonly string[], fragment: string): number | null {
  const needle = fragment.trim();
  for (let len = needle.length; len >= MIN_FRAGMENT; len--) {
    const probe = needle.slice(0, len);
    // A probe ending mid-whitespace matches too loosely to be worth trying.
    if (probe !== probe.trimEnd()) continue;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.includes(probe)) return i + 1;
    }
  }
  return null;
}

/** FAIL first, PARTIAL second, everything else last. See `hostedToFindings`. */
function rankVerdict(verdict: string | undefined): number {
  const v = typeof verdict === 'string' ? verdict.toUpperCase() : '';
  if (v === 'FAIL') return 0;
  if (v === 'PARTIAL') return 1;
  return 2;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A body that cannot be read is an empty body, not a crash on top of a crash. */
async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'unnamed-check'
  );
}

/* ------------------------------------------------------------------ */
/* MCP stdio                                                           */
/* ------------------------------------------------------------------ */

/**
 * A complete MCP session as one stdin payload. The server answers every request
 * it can read and exits when stdin closes, so there is no need to hold a
 * conversation — which also means no partially-drained pipe to leak.
 */
export function mcpSession(tool: string, args: Record<string, unknown>): string {
  return (
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'gauntlet', version: '0.1.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } },
    ]
      .map((m) => JSON.stringify(m))
      .join('\n') + '\n'
  );
}

/** Pull the tools/call result out of an MCP stdio transcript. */
export function parseMcpResponse(stdout: string): AssayResponse {
  let toolResult: unknown;

  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    let message: { id?: unknown; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      continue; // Servers are entitled to log; only JSON-RPC frames matter.
    }
    if (message.id !== 2) continue;
    if (message.error) {
      throw new OperationalError(`assay returned an error: ${message.error.message ?? 'unknown'}`);
    }
    toolResult = message.result;
  }

  if (toolResult === undefined) {
    throw new OperationalError('assay produced no response to the verification request');
  }

  const content = (toolResult as { content?: Array<{ type?: string; text?: string }> }).content;
  const text = content?.find((c) => typeof c.text === 'string')?.text;
  if (text === undefined) {
    throw new OperationalError('assay response carried no text content');
  }

  try {
    return JSON.parse(text) as AssayResponse;
  } catch (err) {
    throw new OperationalError(
      `assay response was not JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Build the reviewer from `gauntlet.json`'s `assay` block. */
export interface AssayConfig {
  command?: string[] | undefined;
  tool?: string | undefined;
  includeLearnedRules?: boolean | undefined;
  envAllowlist?: string[] | undefined;
  sendSource?: boolean | undefined;
  baseUrl?: string | undefined;
  /** NAME of the env var holding the hosted key. Never the key. */
  apiKeyEnv?: string | undefined;
}

/**
 * What the calling stage can afford, so a hosted configuration that cannot
 * possibly finish is refused here rather than discovered a minute later.
 */
export interface AssayRuntimeContext {
  stage?: Stage | undefined;
  timeoutMs?: number | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export function assayReviewerFromConfig(
  config: AssayConfig,
  context: AssayRuntimeContext = {},
): AssayReviewer {
  if (config.baseUrl !== undefined && config.sendSource !== true) {
    // The one refusal in this file that fires before anything else, and it is
    // deliberate. A hosted base URL means source leaves this machine; that has
    // to be said out loud in the config, not implied by having set a URL. It is
    // checked before the URL is even parsed, so no malformed-URL error can ever
    // preempt it, and long before anything reaches the network.
    throw new ConfigError(
      'assay.baseUrl sends your source code off this machine. Set assay.sendSource to true to confirm that, ' +
        'or remove assay.baseUrl to use the local Assay binary, which makes no network calls.',
    );
  }

  if (config.baseUrl === undefined) {
    return new AssayReviewer({
      ...(config.command !== undefined ? { command: config.command } : {}),
      ...(config.tool !== undefined ? { tool: config.tool } : {}),
      ...(config.includeLearnedRules !== undefined ? { includeLearnedRules: config.includeLearnedRules } : {}),
      ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
    });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(config.baseUrl);
  } catch {
    throw new ConfigError(`assay.baseUrl is not a valid URL: ${config.baseUrl}`);
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new ConfigError(
      `assay.baseUrl must be http or https, got "${parsedUrl.protocol}" — this is a network transport, not a file path`,
    );
  }

  // Budget check before credential check: a stage that can never finish should
  // say so whether or not a key happens to be exported here.
  const budget = context.timeoutMs;
  if (budget !== undefined && budget < HOSTED_MIN_TIMEOUT_MS) {
    throw new ConfigError(
      `the hosted Assay transport needs at least ${HOSTED_MIN_TIMEOUT_MS}ms per stage, but ` +
        `${context.stage ?? 'this stage'} allows ${budget}ms. One hosted call takes ~${Math.round(
          HOSTED_MEASURED_LATENCY_MS / 1000,
        )}s for a three-line function (measured), so this stage could only ever time out and report ` +
        'inconclusive. Use the local Assay binary here (remove assay.baseUrl), run the hosted transport at ' +
        `the branch or project stage, or raise stages.${context.stage ?? '<stage>'}.timeoutMs above ${HOSTED_MIN_TIMEOUT_MS}.`,
    );
  }

  const keyEnv = config.apiKeyEnv ?? DEFAULT_ASSAY_API_KEY_ENV;
  const apiKey = (context.env ?? process.env)[keyEnv];
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    // The NAME, never the value, and never a length or a prefix.
    throw new ConfigError(
      `the hosted Assay transport needs ${keyEnv} in the environment and it is not set. ` +
        'Export it (or point assay.apiKeyEnv at the variable that holds it); Gauntlet never stores or prints its value.',
    );
  }

  return new AssayReviewer({
    ...(config.includeLearnedRules !== undefined ? { includeLearnedRules: config.includeLearnedRules } : {}),
    hosted: { baseUrl: parsedUrl.toString(), apiKey: apiKey.trim() },
  });
}
