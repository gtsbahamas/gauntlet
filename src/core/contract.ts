/**
 * Extraction and contract validation.
 *
 * Rule of the house: extraction is lenient, validation is strict, failure is loud.
 * Reviewers wrap JSON in prose, in fences, in fences inside prose, and sometimes
 * truncate it. We tolerate all of that when locating the payload — and then hold
 * whatever we found to the exact schema.
 *
 * We deliberately reject *competing* payloads (two different reports in one
 * output) rather than guessing which one the reviewer meant.
 */
import { RawFindingSchema, RawReportSchema, type RawFinding } from './schema.js';

export type ExtractionFailure = 'no-payload' | 'malformed' | 'competing';

export type ExtractionResult =
  | { ok: true; payload: unknown; source: 'raw' | 'fenced' | 'embedded'; warnings: string[] }
  | { ok: false; reason: ExtractionFailure; message: string };

interface Candidate {
  text: string;
  source: 'raw' | 'fenced' | 'embedded';
}

const FENCE_RE = /```(?:[a-zA-Z0-9_-]*)?[ \t]*\r?\n([\s\S]*?)(?:```|$)/g;

/** Scan for balanced top-level `{...}` runs, ignoring braces inside JSON strings. */
function scanBalancedObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          out.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  // An unterminated object is the truncation case; hand back the tail so the
  // caller can report a parse error instead of silently finding nothing.
  if (depth > 0 && start >= 0) out.push(text.slice(start));
  return out;
}

function looksLikeReport(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { findings?: unknown }).findings)
  );
}

export function extractPayload(raw: string): ExtractionResult {
  const text = raw ?? '';
  if (text.trim() === '') {
    return { ok: false, reason: 'no-payload', message: 'reviewer produced no output' };
  }

  const candidates: Candidate[] = [];

  const trimmed = text.trim();
  if (trimmed.startsWith('{')) candidates.push({ text: trimmed, source: 'raw' });

  FENCE_RE.lastIndex = 0;
  for (let m = FENCE_RE.exec(text); m !== null; m = FENCE_RE.exec(text)) {
    const body = m[1];
    if (body && body.trim() !== '') candidates.push({ text: body.trim(), source: 'fenced' });
  }

  for (const obj of scanBalancedObjects(text)) {
    candidates.push({ text: obj.trim(), source: 'embedded' });
  }

  const accepted = new Map<string, Candidate>();
  const parseErrors: string[] = [];
  let sawShapedButUnparseable = false;

  for (const cand of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cand.text);
    } catch (err) {
      if (/"findings"/.test(cand.text)) {
        sawShapedButUnparseable = true;
        parseErrors.push(err instanceof Error ? err.message : String(err));
      }
      continue;
    }
    if (!looksLikeReport(parsed)) continue;
    // Canonical form dedups the same payload found by several strategies
    // (a fenced block is also found by the brace scan).
    const key = JSON.stringify(parsed);
    if (!accepted.has(key)) accepted.set(key, { text: cand.text, source: cand.source });
  }

  if (accepted.size > 1) {
    return {
      ok: false,
      reason: 'competing',
      message: `reviewer emitted ${accepted.size} competing report payloads; refusing to guess which is canonical`,
    };
  }

  if (accepted.size === 0) {
    if (sawShapedButUnparseable) {
      return {
        ok: false,
        reason: 'malformed',
        message: `structured payload found but could not be parsed: ${parseErrors[0] ?? 'unknown parse error'}`,
      };
    }
    return {
      ok: false,
      reason: 'no-payload',
      message: 'no structured report payload found in reviewer output',
    };
  }

  const [key, only] = [...accepted.entries()][0]!;
  const warnings: string[] = [];
  if (only.source !== 'raw') {
    warnings.push(`report payload was recovered from ${only.source} output, not returned directly`);
  }
  return { ok: true, payload: JSON.parse(key), source: only.source, warnings };
}

export interface ContractValidation {
  findings: RawFinding[];
  invalid: Array<{ index: number; message: string }>;
  warnings: string[];
}

/**
 * Strict per-finding validation. One bad finding does not discard the rest —
 * it is counted, reported, and (upstream) makes the outcome inconclusive.
 */
export function validateRawReport(payload: unknown): ContractValidation {
  const envelope = RawReportSchema.safeParse(payload);
  if (!envelope.success) {
    return {
      findings: [],
      invalid: [{ index: -1, message: `report envelope invalid: ${issueSummary(envelope.error)}` }],
      warnings: [],
    };
  }

  const findings: RawFinding[] = [];
  const invalid: ContractValidation['invalid'] = [];
  const warnings: string[] = [];

  if (envelope.data.schemaVersion === undefined) {
    warnings.push('report payload omitted schemaVersion; assuming 1');
  }

  envelope.data.findings.forEach((candidate, index) => {
    const parsed = RawFindingSchema.safeParse(candidate);
    if (parsed.success) findings.push(parsed.data);
    else invalid.push({ index, message: issueSummary(parsed.error) });
  });

  return { findings, invalid, warnings };
}

function issueSummary(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .slice(0, 4)
    .map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('; ');
}
