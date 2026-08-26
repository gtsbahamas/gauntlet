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
 * Transport is the local Assay binary over MCP stdio, spawned through the same
 * hardened process layer as the CLI backend. That default sends nothing over the
 * network: `assay assess` publishes to tryassay.ai unless told not to, and this
 * adapter deliberately does not use that path.
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ConfigError, OperationalError } from '../core/errors.js';
import type { BundleFile, ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';
import { SCHEMA_VERSION, type Severity } from '../core/schema.js';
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
   * True, and this is the one backend that earns it. Assay's `checkName` comes
   * from a fixed set of formal checks — "SQL template literal injection" is the
   * same string on every run, unlike an LLM that renames the same defect between
   * invocations. So its rule id is safe to fold into finding identity.
   */
  readonly ruleIdsAreStable = true;

  constructor(private readonly options: AssayReviewerOptions = {}) {}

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

      let response: AssayResponse;
      try {
        response = await this.verifyFile(
          { code: file.content, language, filePath: file.path },
          Math.max(1, deadline - Date.now()),
          request.repoRoot,
        );
      } catch (err) {
        warnings.push(
          `assay could not verify ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      examined++;
      findings.push(...this.toFindings(response, file, warnings));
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

  /**
   * Assay output -> RawFindings, with every citation grounded in the file the
   * caller already holds.
   */
  private toFindings(
    response: AssayResponse,
    file: BundleFile,
    warnings: string[],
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
  const fragment = extractFragment(message);

  if (fragment !== null) {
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

/** The backticked code fragment inside Assay's prose, if there is one. */
function extractFragment(message: string): string | null {
  const backticked = message.match(/`([^`]+)`?/);
  if (backticked?.[1] !== undefined && backticked[1].trim() !== '') return backticked[1];

  // Some messages use "…: <fragment>" with no backticks at all.
  const colon = message.lastIndexOf(': ');
  if (colon !== -1) {
    const tail = message.slice(colon + 2).trim();
    if (tail !== '') return tail;
  }
  return null;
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
}

export function assayReviewerFromConfig(config: AssayConfig): AssayReviewer {
  if (config.baseUrl !== undefined && config.sendSource !== true) {
    // The one refusal in this file, and it is deliberate. A hosted base URL
    // means source leaves this machine; that has to be said out loud in the
    // config, not implied by having set a URL.
    throw new ConfigError(
      'assay.baseUrl sends your source code off this machine. Set assay.sendSource to true to confirm that, ' +
        'or remove assay.baseUrl to use the local Assay binary, which makes no network calls.',
    );
  }
  if (config.baseUrl !== undefined) {
    throw new ConfigError(
      'the hosted Assay transport (assay.baseUrl) is not implemented in this build; use the local Assay binary',
    );
  }

  return new AssayReviewer({
    ...(config.command !== undefined ? { command: config.command } : {}),
    ...(config.tool !== undefined ? { tool: config.tool } : {}),
    ...(config.includeLearnedRules !== undefined ? { includeLearnedRules: config.includeLearnedRules } : {}),
    ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
  });
}
