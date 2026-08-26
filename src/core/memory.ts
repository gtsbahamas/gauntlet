/**
 * Verdict memory: `.gauntlet/memory.jsonl`, committed to the repo so local runs
 * and CI share one brain.
 *
 * Append-only by construction. Nothing in this module ever reads the file,
 * mutates it in memory and writes it back — that read-modify-write shape loses
 * records whenever two runs overlap, and it is exactly what makes a JSONL log
 * under git safe: two branches that both appended merge as a union.
 *
 * Corrupt input never blocks a commit. A bad line is skipped with a diagnostic,
 * a missing file is an empty memory, and git conflict markers are tolerated so a
 * half-merged memory file degrades instead of exploding.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { VerdictRecordSchema, SCHEMA_VERSION, type Finding, type VerdictRecord, evidenceScopePath } from './schema.js';

export const DEFAULT_MEMORY_PATH = '.gauntlet/memory.jsonl';

const CONFLICT_MARKER = /^(<{7}|={7}|>{7}|\|{7})/;

export interface LoadedMemory {
  records: VerdictRecord[];
  warnings: string[];
}

export function loadMemory(memoryFile: string): LoadedMemory {
  const warnings: string[] = [];
  let raw: string;
  try {
    raw = fs.readFileSync(memoryFile, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      warnings.push(`memory unreadable at ${memoryFile} (${code ?? 'unknown'}); continuing with empty memory`);
    }
    return { records: [], warnings };
  }

  const records: VerdictRecord[] = [];
  const seen = new Set<string>();
  raw.split('\n').forEach((line, i) => {
    const text = line.trim();
    if (text === '') return;
    if (CONFLICT_MARKER.test(text)) {
      warnings.push(
        `memory line ${i + 1} is a git conflict marker; both sides of the merge are being read as records`,
      );
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      warnings.push(`memory line ${i + 1} is not valid JSON; skipped`);
      return;
    }
    const result = VerdictRecordSchema.safeParse(parsed);
    if (!result.success) {
      warnings.push(
        `memory line ${i + 1} does not match the verdict schema; skipped (${result.error.issues[0]?.message ?? 'invalid'})`,
      );
      return;
    }
    if (seen.has(result.data.recordId)) {
      // Exact duplicates are the normal result of a union merge. Deterministic
      // resolution: first occurrence wins, later identical ids are dropped.
      return;
    }
    seen.add(result.data.recordId);
    records.push(result.data);
  });

  return { records, warnings };
}

export interface NewVerdict {
  findingId: string;
  verdict: VerdictRecord['verdict'];
  reason: string;
  by: string;
  stage: string;
  scope?: VerdictRecord['scope'];
  path?: string;
  ruleId?: string;
  occurrenceId?: string;
  expiresAt?: string;
  at?: string;
  recordId?: string;
}

export function appendVerdict(memoryFile: string, input: NewVerdict): VerdictRecord {
  const record: VerdictRecord = VerdictRecordSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    recordId: input.recordId ?? randomUUID(),
    findingId: input.findingId,
    verdict: input.verdict,
    reason: input.reason,
    by: input.by,
    at: input.at ?? new Date().toISOString(),
    stage: input.stage,
    scope: input.scope ?? 'repository',
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.ruleId !== undefined ? { ruleId: input.ruleId } : {}),
    ...(input.occurrenceId !== undefined ? { occurrenceId: input.occurrenceId } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  });
  fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
  fs.appendFileSync(memoryFile, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

const SUPPRESSING: ReadonlySet<VerdictRecord['verdict']> = new Set(['dismissed', 'accepted-risk']);

function matchesScope(record: VerdictRecord, finding: Finding): boolean {
  switch (record.scope) {
    case 'repository':
      return record.findingId === finding.id;
    case 'occurrence':
      return record.findingId === finding.id && record.occurrenceId === finding.occurrenceId;
    case 'path': {
      if (record.path === undefined) return false;
      const p = record.path.replace(/\/+$/, '');
      // Source evidence matches by repo path, runtime evidence by route. They
      // cannot collide: a route starts with "/", a repo-relative path does not.
      const f = evidenceScopePath(finding.evidence);
      return f === p || f.startsWith(`${p}/`);
    }
    case 'rule':
      return record.ruleId !== undefined && record.ruleId === finding.ruleId;
    default:
      return false;
  }
}

function isExpired(record: VerdictRecord, now: Date): boolean {
  if (record.expiresAt === undefined) return false;
  const ts = Date.parse(record.expiresAt);
  return Number.isFinite(ts) && ts <= now.getTime();
}

/** Deterministic ordering: newest timestamp wins; recordId breaks exact ties. */
function byRecency(a: VerdictRecord, b: VerdictRecord): number {
  const ta = Date.parse(a.at);
  const tb = Date.parse(b.at);
  const va = Number.isFinite(ta) ? ta : 0;
  const vb = Number.isFinite(tb) ? tb : 0;
  if (va !== vb) return vb - va;
  return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
}

export interface ApplyMemoryOptions {
  records: readonly VerdictRecord[];
  now?: Date;
  /**
   * Records introduced by the very change under review. In protected mode a
   * pull request may not create a dismissal and then use it to hide its own
   * finding.
   */
  newRecordIds?: ReadonlySet<string>;
  protectMemory?: boolean;
  /** Security findings refuse blanket path/rule dismissals. */
  strictSecurityDismissals?: boolean;
}

export interface SuppressedFinding {
  finding: Finding;
  record: VerdictRecord;
}

export interface MemoryResult {
  kept: Finding[];
  suppressed: SuppressedFinding[];
  warnings: string[];
  /** True when a same-change dismissal was refused; stages may downgrade the gate. */
  launderingAttempted: boolean;
}

export function applyMemory(findings: readonly Finding[], opts: ApplyMemoryOptions): MemoryResult {
  const now = opts.now ?? new Date();
  const newRecordIds = opts.newRecordIds ?? new Set<string>();
  const protect = opts.protectMemory ?? false;
  const strictSecurity = opts.strictSecurityDismissals ?? true;

  const kept: Finding[] = [];
  const suppressed: SuppressedFinding[] = [];
  const warnings: string[] = [];
  let launderingAttempted = false;

  for (const finding of findings) {
    const candidates = opts.records.filter((r) => matchesScope(r, finding)).sort(byRecency);
    if (candidates.length === 0) {
      kept.push(finding);
      continue;
    }

    const winner = candidates[0]!;
    const tied = candidates.filter((r) => r.at === winner.at);
    if (tied.length > 1 && new Set(tied.map((r) => r.verdict)).size > 1) {
      warnings.push(
        `finding ${finding.id} has conflicting verdicts recorded at ${winner.at} (${[...new Set(tied.map((r) => r.verdict))].join(', ')}); keeping it visible`,
      );
      kept.push(finding);
      continue;
    }

    if (winner.verdict === 'fixed') {
      warnings.push(
        `finding ${finding.id} was recorded as fixed on ${winner.at} but is present again; reporting it`,
      );
      kept.push(finding);
      continue;
    }

    if (winner.verdict === 'reopened') {
      kept.push(finding);
      continue;
    }

    if (winner.verdict === 'stale') {
      // Schema-supported, behaviour deferred to a later version by design.
      warnings.push(`finding ${finding.id} is marked stale; v1 does not act on stale verdicts`);
      kept.push(finding);
      continue;
    }

    if (!SUPPRESSING.has(winner.verdict)) {
      kept.push(finding);
      continue;
    }

    if (isExpired(winner, now)) {
      warnings.push(
        `dismissal of ${finding.id} expired at ${winner.expiresAt ?? 'unknown'}; the finding is visible again`,
      );
      kept.push(finding);
      continue;
    }

    if (protect && newRecordIds.has(winner.recordId)) {
      launderingAttempted = true;
      warnings.push(
        `dismissal ${winner.recordId} for ${finding.id} was introduced by the change under review; refusing to let a change dismiss its own finding`,
      );
      kept.push(finding);
      continue;
    }

    if (strictSecurity && finding.type === 'security' && (winner.scope === 'rule' || winner.scope === 'path')) {
      warnings.push(
        `security finding ${finding.id} is not suppressed by a ${winner.scope}-scoped dismissal; dismiss it explicitly`,
      );
      kept.push(finding);
      continue;
    }

    suppressed.push({ finding, record: winner });
  }

  return { kept, suppressed, warnings, launderingAttempted };
}

/**
 * Record ids added to the memory file by the change under review. Used to block
 * same-change dismissal laundering. Returns null when the base cannot be read
 * (a shallow clone, a new file) — callers treat null as "cannot verify".
 */
export function newRecordIdsInChange(baseContent: string | null, headContent: string): Set<string> | null {
  if (baseContent === null) return null;
  const ids = (content: string): Set<string> => {
    const out = new Set<string>();
    for (const line of content.split('\n')) {
      const text = line.trim();
      if (text === '' || CONFLICT_MARKER.test(text)) continue;
      try {
        const parsed = JSON.parse(text) as { recordId?: unknown };
        if (typeof parsed.recordId === 'string') out.add(parsed.recordId);
      } catch {
        /* ignore unparseable lines; loadMemory reports them */
      }
    }
    return out;
  };
  const base = ids(baseContent);
  const head = ids(headContent);
  const added = new Set<string>();
  for (const id of head) if (!base.has(id)) added.add(id);
  return added;
}
