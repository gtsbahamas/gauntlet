/**
 * Evidence validation.
 *
 * Never trust line numbers alone, and never accept a fabricated path or snippet
 * merely because the JSON was valid. A model that hallucinates a file will
 * hallucinate a plausible line range to go with it.
 *
 * Three outcomes:
 *   exact       — the snippet is where the reviewer said it is
 *   reanchored  — the snippet exists in that file, at a different line range
 *   unavailable — the file is a deleted file explicitly represented in the bundle
 * anything else is invalid: the finding is dropped and the review is inconclusive.
 */
import type { ReviewBundle, BundleFile } from './context.js';
import { normalizeRepoPath } from './context.js';
import type { Evidence, EvidenceStatus, RawFinding } from './schema.js';

export type EvidenceResult =
  | { valid: true; status: EvidenceStatus; evidence: Evidence; notes: string[] }
  | { valid: false; reason: string };

interface NormalizedLine {
  text: string;
  lineNo: number;
}

/** Whitespace-insensitive, blank-line-insensitive view of source. */
function normalizeLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

function normalizedLines(content: string): NormalizedLine[] {
  const out: NormalizedLine[] = [];
  content.split('\n').forEach((line, i) => {
    const text = normalizeLine(line);
    if (text !== '') out.push({ text, lineNo: i + 1 });
  });
  return out;
}

function normalizedNeedle(snippet: string): string[] {
  return stripLineGutter(snippet)
    .split('\n')
    .map(normalizeLine)
    .filter((l) => l !== '');
}

const GUTTER = /^\s*\d{1,6}\s*[|:]\s?/;

/**
 * Reviewers are shown the bundle with a `  12| ` line-number gutter so they can
 * cite ranges accurately, and some of them copy the gutter into the snippet.
 * Strip it — but only when EVERY non-empty line carries one, so a genuine line
 * of source that happens to start with `12|` is never mangled.
 */
export function stripLineGutter(snippet: string): string {
  const lines = snippet.split('\n');
  const populated = lines.filter((l) => l.trim() !== '');
  if (populated.length === 0) return snippet;
  if (!populated.every((l) => GUTTER.test(l))) return snippet;
  return lines.map((l) => (l.trim() === '' ? l : l.replace(GUTTER, ''))).join('\n');
}

/** The literal source at a resolved range, so a report never shows a transcription. */
function sourceAt(file: BundleFile, startLine: number, endLine: number): string {
  return file.content
    .split('\n')
    .slice(startLine - 1, endLine)
    .join('\n');
}

function findAll(haystack: NormalizedLine[], needle: string[]): Array<{ start: number; end: number }> {
  const hits: Array<{ start: number; end: number }> = [];
  if (needle.length === 0 || haystack.length < needle.length) return hits;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j]!.text !== needle[j]!) {
        match = false;
        break;
      }
    }
    if (match) hits.push({ start: haystack[i]!.lineNo, end: haystack[i + needle.length - 1]!.lineNo });
  }
  return hits;
}

function sliceNormalized(file: BundleFile, startLine: number, endLine: number): string[] {
  const lines = file.content.split('\n');
  if (startLine > lines.length) return [];
  return lines
    .slice(startLine - 1, Math.min(endLine, lines.length))
    .map(normalizeLine)
    .filter((l) => l !== '');
}

function sameLines(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function validateEvidence(
  finding: RawFinding,
  bundle: ReviewBundle,
  repoRoot: string,
): EvidenceResult {
  const rel = normalizeRepoPath(repoRoot, finding.evidence.file);
  if (rel === null) {
    return { valid: false, reason: `evidence path resolves outside the repository: ${finding.evidence.file}` };
  }

  const file = bundle.files.find((f) => f.path === rel);
  if (!file) {
    return { valid: false, reason: `evidence cites a file that is not in the review bundle: ${rel}` };
  }

  if (file.status === 'deleted') {
    return {
      valid: true,
      status: 'unavailable',
      evidence: { ...finding.evidence, file: rel, snippet: stripLineGutter(finding.evidence.snippet) },
      notes: [`evidence for ${rel} cannot be checked: the file is deleted in this change`],
    };
  }

  const needle = normalizedNeedle(finding.evidence.snippet);
  if (needle.length === 0) {
    return { valid: false, reason: `evidence for ${rel} has an empty snippet; a claim with no snippet cannot be grounded` };
  }

  const claimed = sliceNormalized(file, finding.evidence.startLine, finding.evidence.endLine);
  if (claimed.length > 0 && sameLines(claimed, needle)) {
    return {
      valid: true,
      status: 'exact',
      evidence: {
        ...finding.evidence,
        file: rel,
        // Substitute the real source. The reviewer's transcription may differ in
        // whitespace or carry a line-number gutter, and identity hashes this.
        snippet: sourceAt(file, finding.evidence.startLine, finding.evidence.endLine),
      },
      notes: [],
    };
  }

  const hits = findAll(normalizedLines(file.content), needle);
  if (hits.length === 0) {
    return {
      valid: false,
      reason: `evidence snippet does not appear anywhere in ${rel} (claimed lines ${finding.evidence.startLine}-${finding.evidence.endLine})`,
    };
  }

  // Re-anchor to the occurrence nearest the claimed location: a reviewer that is
  // merely stale about line numbers is usually only stale by a little.
  const best = hits.reduce((a, b) =>
    Math.abs(a.start - finding.evidence.startLine) <= Math.abs(b.start - finding.evidence.startLine) ? a : b,
  );
  const notes = [
    `evidence re-anchored in ${rel}: claimed ${finding.evidence.startLine}-${finding.evidence.endLine}, found ${best.start}-${best.end}`,
  ];
  if (hits.length > 1) {
    notes.push(`snippet occurs ${hits.length} times in ${rel}; anchored to the nearest occurrence`);
  }

  return {
    valid: true,
    status: 'reanchored',
    evidence: {
      ...finding.evidence,
      file: rel,
      startLine: best.start,
      endLine: best.end,
      snippet: sourceAt(file, best.start, best.end),
    },
    notes,
  };
}
