import { describe, expect, it } from 'vitest';
import { validateEvidence } from '../../src/core/evidence.js';
import type { ReviewBundle } from '../../src/core/context.js';
import type { RawFinding } from '../../src/core/schema.js';
import { SAMPLE_FILES } from '../fixtures/repo.js';
import { src } from '../helpers/evidence.js';
import type { SourceEvidence } from '../../src/core/schema.js';

const REPO = '/repo';

function bundle(extra: Partial<ReviewBundle> = {}): ReviewBundle {
  return {
    files: [
      {
        path: 'src/user.ts',
        content: SAMPLE_FILES['src/user.ts']!,
        lineCount: SAMPLE_FILES['src/user.ts']!.split('\n').length,
        status: 'present',
      },
      {
        path: 'src/removed.ts',
        content: '',
        lineCount: 0,
        status: 'deleted',
      },
    ],
    totalBytes: 100,
    truncated: false,
    omitted: [],
    ...extra,
  };
}

function finding(over: Partial<SourceEvidence> = {}): RawFinding {
  return {
    type: 'security',
    severity: 'high',
    title: 'SQL built by interpolation',
    claim: 'The id is interpolated straight into the query.',
    evidence: {
      file: 'src/user.ts',
      startLine: 4,
      endLine: 4,
      snippet: '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);',
      ...over,
    },
    suggestion: 'Parameterize the query.',
    confidence: 'high',
  };
}

describe('evidence validation', () => {
  it('accepts a snippet that is exactly where the reviewer said it is', () => {
    const result = validateEvidence(finding(), bundle(), REPO);
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.status).toBe('exact');
  });

  it('tolerates whitespace and indentation differences', () => {
    const result = validateEvidence(
      finding({ snippet: 'const row = db.query(`SELECT * FROM users WHERE id = ${id}`);' }),
      bundle(),
      REPO,
    );
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.status).toBe('exact');
  });

  it('re-anchors a snippet whose line numbers are stale', () => {
    const result = validateEvidence(finding({ startLine: 40, endLine: 41 }), bundle(), REPO);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.status).toBe('reanchored');
      expect(src(result.evidence).startLine).toBe(4);
      expect(result.notes.join(' ')).toMatch(/re-anchored/);
    }
  });

  it('rejects a fabricated file path', () => {
    const result = validateEvidence(finding({ file: 'src/hallucinated.ts' }), bundle(), REPO);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/not in the review bundle/);
  });

  it('rejects a path that escapes the repository', () => {
    const result = validateEvidence(finding({ file: '../../etc/passwd' }), bundle(), REPO);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/outside the repository/);
  });

  it('rejects a snippet that appears nowhere in the cited file', () => {
    const result = validateEvidence(
      finding({ snippet: 'const totallyMadeUp = neverWritten();' }),
      bundle(),
      REPO,
    );
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/does not appear anywhere/);
  });

  it('rejects an empty snippet: a claim with no snippet cannot be grounded', () => {
    const result = validateEvidence(finding({ snippet: '   ' }), bundle(), REPO);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/empty snippet/);
  });

  it('marks evidence unavailable for an explicitly deleted file instead of rejecting it', () => {
    const result = validateEvidence(
      finding({ file: 'src/removed.ts', snippet: 'anything at all' }),
      bundle(),
      REPO,
    );
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.status).toBe('unavailable');
  });

  it('normalizes an absolute path back to a repo-relative one', () => {
    const result = validateEvidence(finding({ file: '/repo/src/user.ts' }), bundle(), REPO);
    expect(result.valid).toBe(true);
    if (result.valid) expect(src(result.evidence).file).toBe('src/user.ts');
  });

  it('normalizes a ./-prefixed path', () => {
    const result = validateEvidence(finding({ file: './src/user.ts' }), bundle(), REPO);
    expect(result.valid).toBe(true);
    if (result.valid) expect(src(result.evidence).file).toBe('src/user.ts');
  });

  it('anchors to the occurrence nearest the claimed location when a snippet repeats', () => {
    const repeated = ['a();', 'dup();', 'b();', 'dup();', 'c();', ''].join('\n');
    const b: ReviewBundle = {
      files: [{ path: 'src/r.ts', content: repeated, lineCount: 6, status: 'present' }],
      totalBytes: 10,
      truncated: false,
      omitted: [],
    };
    const result = validateEvidence(
      finding({ file: 'src/r.ts', startLine: 5, endLine: 5, snippet: 'dup();' }),
      b,
      REPO,
    );
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(src(result.evidence).startLine).toBe(4);
      expect(result.notes.join(' ')).toMatch(/occurs 2 times/);
    }
  });

  it('validates a multi-line snippet against a multi-line range', () => {
    const result = validateEvidence(
      finding({
        startLine: 3,
        endLine: 6,
        snippet: [
          'export function loadUser(id: string) {',
          '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);',
          '  return row;',
          '}',
        ].join('\n'),
      }),
      bundle(),
      REPO,
    );
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.status).toBe('exact');
  });
});
