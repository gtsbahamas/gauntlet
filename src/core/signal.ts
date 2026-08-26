/**
 * Opt-in usage signal.
 *
 * One question is worth measuring: **is the verdict memory load-bearing?** A
 * first dismissal only means someone tried the tool. A *second* dismissal,
 * weeks later, from the same install, means they are curating a memory they
 * intend to keep relying on. So every dismissal event carries its own ordinal
 * and the days since that install's first one, and the discriminator survives
 * even if individual events are lost in transit.
 *
 * Everything else in this file exists to make that measurement one nobody has
 * to take on faith:
 *
 * - **Off by default, and off is silent.** With telemetry off this module makes
 *   no network call, creates no files, and mints no identifier. There is
 *   nothing to disable because nothing was started.
 * - **Consent belongs to the person, not the repository.** It lives in the
 *   user's own state file. Committing a config file cannot opt a contributor
 *   in. A repository *can* forbid telemetry outright (`telemetry.allowed:
 *   false`) — it may tighten, never compel.
 * - **The payload is a closed set.** Every field is a count, a timestamp, a
 *   random install id, or a value from a fixed list defined in this repository's
 *   own source. Nothing derived from source, paths, titles, rule ids,
 *   dismissal reasons or repository names can reach it, because no such value
 *   is ever passed in — the enum clamps below are what make that a property of
 *   the code rather than a promise in a README.
 * - **What was sent stays readable.** Each payload is appended to a local
 *   ledger, so "show me exactly what you sent" is `cat`, not trust.
 * - **It cannot change a verdict.** Every failure path is swallowed. A gate
 *   that blocks a commit because a beacon timed out would be indefensible.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  GATE_DECISIONS,
  REVIEW_OUTCOMES,
  STAGES,
  VERDICTS,
  VERDICT_SCOPES,
  type GateDecision,
  type ReviewOutcome,
  type Stage,
  type Verdict,
  type VerdictScope,
} from './schema.js';
import { VERSION } from './version.js';

/** Payload schema version. Bumped when a field is added, removed or re-meant. */
export const SIGNAL_PAYLOAD_VERSION = 1 as const;

/**
 * Where an enabled install reports to. Overridable per repository
 * (`telemetry.endpoint`) and per shell (`GAUNTLET_TELEMETRY_ENDPOINT`) so this
 * is self-hostable rather than a hard-wired phone number.
 */
export const DEFAULT_SIGNAL_ENDPOINT = 'https://seatrial.io/api/gauntlet/signal';

/** A beacon is not worth a second of a pre-commit hook, let alone a hung one. */
export const SIGNAL_TIMEOUT_MS = 2_000;

export const STATE_FILE = 'telemetry.json';
export const LEDGER_FILE = 'sent.jsonl';

/** Backends clamp to this list: `config.backend` is a free string a user wrote. */
const KNOWN_BACKENDS = ['fake', 'cli', 'assay'] as const;
/** `dismiss --stage=<anything>` is also a free string. Same treatment. */
const KNOWN_DISMISSAL_STAGES = [...STAGES, 'manual'] as const;

export type SignalEvent = 'review' | 'dismissal';

interface CommonPayload {
  v: typeof SIGNAL_PAYLOAD_VERSION;
  event: SignalEvent;
  installId: string;
  gauntletVersion: string;
  at: string;
}

export interface ReviewPayload extends CommonPayload {
  event: 'review';
  stage: Stage;
  backend: (typeof KNOWN_BACKENDS)[number] | 'other';
  outcome: ReviewOutcome;
  gate: GateDecision;
  findings: number;
  /** Findings the verdict memory suppressed on this run: memory doing its job. */
  suppressed: number;
}

export interface DismissalPayload extends CommonPayload {
  event: 'dismissal';
  stage: (typeof KNOWN_DISMISSAL_STAGES)[number] | 'other';
  verdict: Verdict;
  scope: VerdictScope;
  /** 1 for this install's first ever dismissal, 2 for the second, and so on. */
  ordinal: number;
  /** Whole days between this install's first dismissal and this one. */
  daysSinceFirst: number;
}

export type SignalPayload = ReviewPayload | DismissalPayload;

/** The user-scoped consent record. Absent means "never asked, so no". */
export interface TelemetryState {
  version: 1;
  enabled: boolean;
  /** Only present while enabled. Opting out deletes it. */
  installId?: string;
  enabledAt?: string;
  dismissals?: number;
  firstDismissalAt?: string;
}

export interface TelemetryEnv {
  env?: NodeJS.ProcessEnv;
  /** Override for tests, and for anyone who keeps state somewhere unusual. */
  stateDir?: string;
  now?: () => Date;
}

export interface TelemetryConfig {
  /** A repository may forbid telemetry. It cannot switch it on. */
  allowed?: boolean | undefined;
  endpoint?: string | undefined;
}

export function stateDir(opts: TelemetryEnv = {}): string {
  if (opts.stateDir !== undefined) return opts.stateDir;
  const env = opts.env ?? process.env;
  const override = env['GAUNTLET_HOME'];
  if (override !== undefined && override !== '') return override;
  return path.join(os.homedir(), '.gauntlet');
}

export function statePath(opts: TelemetryEnv = {}): string {
  return path.join(stateDir(opts), STATE_FILE);
}

export function ledgerPath(opts: TelemetryEnv = {}): string {
  return path.join(stateDir(opts), LEDGER_FILE);
}

/** Never throws, never creates anything. An unreadable state file means "off". */
export function readState(opts: TelemetryEnv = {}): TelemetryState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(statePath(opts), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<TelemetryState>;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const state: TelemetryState = { version: 1, enabled: parsed.enabled === true };
    if (typeof parsed.installId === 'string' && parsed.installId !== '') state.installId = parsed.installId;
    if (typeof parsed.enabledAt === 'string') state.enabledAt = parsed.enabledAt;
    if (typeof parsed.dismissals === 'number' && Number.isFinite(parsed.dismissals)) {
      state.dismissals = Math.max(0, Math.floor(parsed.dismissals));
    }
    if (typeof parsed.firstDismissalAt === 'string') state.firstDismissalAt = parsed.firstDismissalAt;
    return state;
  } catch {
    return null;
  }
}

function writeState(state: TelemetryState, opts: TelemetryEnv = {}): void {
  const dir = stateDir(opts);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(statePath(opts), `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf8',
    // The install id is not a secret, but it is nobody else's business either.
    mode: 0o600,
  });
}

export interface EnableResult {
  state: TelemetryState;
  path: string;
  /** False when it was already on, so the caller can say so instead of lying. */
  changed: boolean;
}

/** `gauntlet telemetry on`. Mints the install id here and nowhere else. */
export function enableTelemetry(opts: TelemetryEnv = {}): EnableResult {
  const now = (opts.now ?? (() => new Date()))();
  const existing = readState(opts);
  if (existing?.enabled === true && existing.installId !== undefined) {
    return { state: existing, path: statePath(opts), changed: false };
  }
  const state: TelemetryState = {
    version: 1,
    enabled: true,
    installId: randomUUID(),
    enabledAt: now.toISOString(),
    dismissals: 0,
  };
  writeState(state, opts);
  return { state, path: statePath(opts), changed: true };
}

/**
 * `gauntlet telemetry off`. Deletes the install id and the counters rather than
 * parking them: an opt-out that keeps your identifier on disk is not an opt-out.
 * Re-enabling later mints a new id, so the history genuinely does not resume.
 */
export function disableTelemetry(opts: TelemetryEnv = {}): EnableResult {
  const existing = readState(opts);
  const state: TelemetryState = { version: 1, enabled: false };
  writeState(state, opts);
  return { state, path: statePath(opts), changed: existing?.enabled === true };
}

export type TelemetryReason =
  | 'do-not-track'
  | 'env-off'
  | 'repo-forbids'
  | 'env-on'
  | 'opted-in'
  | 'not-opted-in';

export interface TelemetryDecision {
  enabled: boolean;
  reason: TelemetryReason;
  installId?: string;
  endpoint: string;
}

/**
 * Precedence, most authoritative first. Every rule that can appear above the
 * opt-in is a rule that turns it *off*: an install can always be silenced by
 * the machine it runs on, and a repository can always forbid it.
 */
export function telemetryDecision(config: TelemetryConfig | undefined, opts: TelemetryEnv = {}): TelemetryDecision {
  const env = opts.env ?? process.env;
  const endpoint =
    env['GAUNTLET_TELEMETRY_ENDPOINT'] ?? config?.endpoint ?? DEFAULT_SIGNAL_ENDPOINT;

  const dnt = env['DO_NOT_TRACK'];
  if (dnt !== undefined && dnt !== '' && dnt !== '0') {
    return { enabled: false, reason: 'do-not-track', endpoint };
  }
  const flag = env['GAUNTLET_TELEMETRY'];
  if (flag === '0' || flag === 'false' || flag === 'off') {
    return { enabled: false, reason: 'env-off', endpoint };
  }
  if (config?.allowed === false) {
    return { enabled: false, reason: 'repo-forbids', endpoint };
  }

  const state = readState(opts);
  if (flag === '1' || flag === 'true' || flag === 'on') {
    // An explicit env opt-in still needs an id to report under. Minting it here
    // is the one place state is created without `telemetry on` being typed, and
    // it happens only because someone set the variable on purpose.
    const installId = state?.installId ?? enableTelemetry(opts).state.installId!;
    return { enabled: true, reason: 'env-on', installId, endpoint };
  }
  if (state?.enabled === true && state.installId !== undefined) {
    return { enabled: true, reason: 'opted-in', installId: state.installId, endpoint };
  }
  return { enabled: false, reason: 'not-opted-in', endpoint };
}

/**
 * The reviewer that actually ran, reduced to its family.
 *
 * The name on a report is `fake`, `assay`, or `cli:<provider>` — and that last
 * one is only as closed as whatever provider string was configured. Taking the
 * part before the colon reports which kind of backend ran without carrying a
 * configured name off the machine, and anything unrecognised is `other`.
 */
function clampBackend(name: string | undefined): ReviewPayload['backend'] {
  const family = (name ?? '').split(':')[0] ?? '';
  return (KNOWN_BACKENDS as readonly string[]).includes(family)
    ? (family as ReviewPayload['backend'])
    : 'other';
}

function clampDismissalStage(name: string | undefined): DismissalPayload['stage'] {
  return (KNOWN_DISMISSAL_STAGES as readonly string[]).includes(name ?? '')
    ? (name as DismissalPayload['stage'])
    : 'other';
}

function clampEnum<T extends string>(allowed: readonly T[], value: string | undefined, fallback: T): T {
  return (allowed as readonly string[]).includes(value ?? '') ? (value as T) : fallback;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Record a dismissal against this install's own counter and return the payload.
 * The counter lives with the consent, not in the repository's memory file: two
 * people dismissing in one shared repo are two installs, and "their second
 * dismissal" is a statement about a person, not about a file.
 *
 * Returns null when telemetry is off — and, importantly, writes nothing.
 */
export function recordDismissal(
  input: { verdict: string; scope: string; stage: string | undefined },
  config: TelemetryConfig | undefined,
  opts: TelemetryEnv = {},
): { payload: DismissalPayload; endpoint: string } | null {
  const decision = telemetryDecision(config, opts);
  if (!decision.enabled || decision.installId === undefined) return null;

  const now = (opts.now ?? (() => new Date()))();
  const state = readState(opts) ?? { version: 1 as const, enabled: true, installId: decision.installId };
  const ordinal = (state.dismissals ?? 0) + 1;
  const firstDismissalAt = state.firstDismissalAt ?? now.toISOString();

  const first = Date.parse(firstDismissalAt);
  const daysSinceFirst = Number.isFinite(first)
    ? Math.max(0, Math.floor((now.getTime() - first) / DAY_MS))
    : 0;

  try {
    writeState(
      {
        ...state,
        version: 1,
        enabled: true,
        installId: decision.installId,
        dismissals: ordinal,
        firstDismissalAt,
      },
      opts,
    );
  } catch {
    // A read-only home must not cost the user their dismissal. The event is
    // still reported; only the ordinal stops advancing, and an ordinal that
    // repeats is visibly wrong rather than silently wrong.
  }

  return {
    endpoint: decision.endpoint,
    payload: {
      v: SIGNAL_PAYLOAD_VERSION,
      event: 'dismissal',
      installId: decision.installId,
      gauntletVersion: VERSION,
      at: now.toISOString(),
      stage: clampDismissalStage(input.stage),
      verdict: clampEnum(VERDICTS, input.verdict, 'dismissed'),
      scope: clampEnum(VERDICT_SCOPES, input.scope, 'repository'),
      ordinal,
      daysSinceFirst,
    },
  };
}

/** Build a review payload, or null when telemetry is off. Writes nothing. */
export function reviewPayload(
  input: { stage: string; backend: string | undefined; outcome: string; gate: string; findings: number; suppressed: number },
  config: TelemetryConfig | undefined,
  opts: TelemetryEnv = {},
): { payload: ReviewPayload; endpoint: string } | null {
  const decision = telemetryDecision(config, opts);
  if (!decision.enabled || decision.installId === undefined) return null;
  const now = (opts.now ?? (() => new Date()))();
  return {
    endpoint: decision.endpoint,
    payload: {
      v: SIGNAL_PAYLOAD_VERSION,
      event: 'review',
      installId: decision.installId,
      gauntletVersion: VERSION,
      at: now.toISOString(),
      stage: clampEnum(STAGES, input.stage, 'project'),
      backend: clampBackend(input.backend),
      outcome: clampEnum(REVIEW_OUTCOMES, input.outcome, 'inconclusive'),
      gate: clampEnum(GATE_DECISIONS, input.gate, 'warn'),
      findings: Math.max(0, Math.floor(input.findings)),
      suppressed: Math.max(0, Math.floor(input.suppressed)),
    },
  };
}

/** Append to the local ledger so "what did you send?" is answerable offline. */
function appendLedger(payload: SignalPayload, opts: TelemetryEnv): void {
  try {
    fs.mkdirSync(stateDir(opts), { recursive: true });
    fs.appendFileSync(ledgerPath(opts), `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* a ledger that cannot be written is not worth a failed command */
  }
}

export interface SendOptions extends TelemetryEnv {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Post one payload. Resolves `true` only when the endpoint accepted it.
 *
 * This function never throws and never rejects. It is called from a commit
 * gate; the worst outcome it is allowed to produce is a missing datapoint.
 */
export async function sendSignal(
  payload: SignalPayload,
  endpoint: string,
  opts: SendOptions = {},
): Promise<boolean> {
  appendLedger(payload, opts);
  const doFetch = opts.fetchFn ?? fetch;
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': `gauntlet/${VERSION}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts.timeoutMs ?? SIGNAL_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * The whole path for a review, in one call that cannot fail loudly. Callers on
 * the gate path use this instead of the pieces so there is exactly one place
 * where a telemetry error could ever escape — and it doesn't.
 */
export async function signalReview(
  input: Parameters<typeof reviewPayload>[0],
  config: TelemetryConfig | undefined,
  opts: SendOptions = {},
): Promise<boolean> {
  try {
    const built = reviewPayload(input, config, opts);
    if (built === null) return false;
    return await sendSignal(built.payload, built.endpoint, opts);
  } catch {
    return false;
  }
}

export async function signalDismissal(
  input: Parameters<typeof recordDismissal>[0],
  config: TelemetryConfig | undefined,
  opts: SendOptions = {},
): Promise<boolean> {
  try {
    const built = recordDismissal(input, config, opts);
    if (built === null) return false;
    return await sendSignal(built.payload, built.endpoint, opts);
  } catch {
    return false;
  }
}

/** Human-readable state, for `gauntlet telemetry status` and `doctor`. */
export function telemetryStatus(config: TelemetryConfig | undefined, opts: TelemetryEnv = {}): string {
  const decision = telemetryDecision(config, opts);
  const state = readState(opts);
  const lines: string[] = [];
  const why: Record<TelemetryReason, string> = {
    'do-not-track': 'off — DO_NOT_TRACK is set in this environment',
    'env-off': 'off — GAUNTLET_TELEMETRY is set to off in this environment',
    'repo-forbids': 'off — this repository sets telemetry.allowed: false in gauntlet.json',
    'env-on': 'ON — GAUNTLET_TELEMETRY is set to on in this environment',
    'opted-in': 'ON — you ran `gauntlet telemetry on`',
    'not-opted-in': 'off — the default. Nothing has been sent and no install id exists.',
  };
  lines.push(`telemetry: ${why[decision.reason]}`);
  lines.push(`state file: ${statePath(opts)}${state === null ? ' (does not exist)' : ''}`);
  if (decision.enabled) {
    lines.push(`install id: ${decision.installId}`);
    lines.push(`endpoint:   ${decision.endpoint}`);
    lines.push(`dismissals recorded by this install: ${state?.dismissals ?? 0}`);
    lines.push(`everything sent is appended to ${ledgerPath(opts)}`);
  }
  lines.push('');
  lines.push('Turn it on:  gauntlet telemetry on');
  lines.push('Turn it off: gauntlet telemetry off');
  return lines.join('\n');
}
