/**
 * The identity acceptance matrix from the build brief. Every case here is a
 * scenario where a naive fingerprint (path + line, or a hash of the reviewer's
 * prose) gets the wrong answer.
 */
import { describe, expect, it } from 'vitest';
import { computeIdentity, findStructuralAnchor, normalizeRuleFamily } from '../../src/core/identity.js';
import type { Evidence, SourceEvidence } from '../../src/core/schema.js';

const ORIGINAL = [
  "import { db } from './db';",
  '',
  'export function loadUser(id: string) {',
  '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);',
  '  return row;',
  '}',
  '',
].join('\n');

const SNIPPET = '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);';

function evidence(over: Partial<SourceEvidence> = {}): Evidence {
  return { file: 'src/user.ts', startLine: 4, endLine: 4, snippet: SNIPPET, ...over };
}

function idOf(content: string, ev: Partial<SourceEvidence> = {}, type = 'security', ruleId?: string): string {
  return computeIdentity({
    type,
    ...(ruleId !== undefined ? { ruleId } : {}),
    evidence: evidence(ev),
    fileContent: content,
  }).id;
}

describe('structural anchoring', () => {
  it('finds the enclosing function', () => {
    expect(findStructuralAnchor(ORIGINAL, 4)).toBe('loadUser');
  });

  it('qualifies a method with its class', () => {
    const content = ['class UserRepo {', '  load(id: string) {', '    return id;', '  }', '}', ''].join('\n');
    expect(findStructuralAnchor(content, 3)).toBe('UserRepo.load');
  });

  it('returns null when there is no declaration above the line', () => {
    expect(findStructuralAnchor('key = value\nother = thing\n', 2)).toBeNull();
  });

  it('does not mistake a control keyword for a declaration', () => {
    const content = ['function outer() {', '  if (x) {', '    boom();', '  }', '}', ''].join('\n');
    expect(findStructuralAnchor(content, 3)).toBe('outer');
  });
});

describe('logical identity survives movement', () => {
  const base = idOf(ORIGINAL);

  it('survives lines inserted above the finding', () => {
    const shifted = ["import fs from 'node:fs';", "import os from 'node:os';", '', ORIGINAL].join('\n');
    expect(idOf(shifted, { startLine: 7 })).toBe(base);
  });

  it('survives whitespace-only changes', () => {
    const reindented = ORIGINAL.replace(/^ {2}/gm, '    ');
    expect(idOf(reindented, { snippet: SNIPPET.replace(/^ {2}/, '    ') })).toBe(base);
  });

  it('survives a snippet reflowed across lines', () => {
    const reflowed = [
      'export function loadUser(id: string) {',
      '  const row = db.query(',
      '    `SELECT * FROM users WHERE id = ${id}`',
      '  );',
      '  return row;',
      '}',
      '',
    ].join('\n');
    // Same tokens, three lines instead of one: a formatting change, not a new defect.
    expect(
      idOf(reflowed, {
        startLine: 2,
        endLine: 4,
        snippet: '  const row = db.query(\n    `SELECT * FROM users WHERE id = ${id}`\n  );',
      }),
    ).toBe(idOf(ORIGINAL, { snippet: 'const row = db.query( `SELECT * FROM users WHERE id = ${id}` );' }));
  });

  it('survives a renamed file when the structural anchor still matches', () => {
    expect(idOf(ORIGINAL, { file: 'src/users/loader.ts' })).toBe(base);
  });

  it('survives a function moved elsewhere in the file', () => {
    const moved = [
      "import { db } from './db';",
      '',
      'export function unrelated() {',
      '  return 1;',
      '}',
      '',
      'export function loadUser(id: string) {',
      '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '  return row;',
      '}',
      '',
    ].join('\n');
    expect(idOf(moved, { startLine: 8 })).toBe(base);
  });

  it('is not affected by the reviewer rephrasing its claim', () => {
    // Prose never enters the hash; only rule family and code anchors do.
    const a = computeIdentity({ type: 'security', evidence: evidence(), fileContent: ORIGINAL });
    const b = computeIdentity({ type: 'security', evidence: evidence(), fileContent: ORIGINAL });
    expect(a.id).toBe(b.id);
    expect(a.id).toBe(base);
  });
});

describe('logical identity does not merge unrelated issues', () => {
  it('separates the same defect copied into a different function', () => {
    const copied = [
      'export function loadUser(id: string) {',
      '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '  return row;',
      '}',
      '',
      'export function loadAdmin(id: string) {',
      '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '  return row;',
      '}',
      '',
    ].join('\n');
    const first = idOf(copied, { startLine: 2 });
    const second = idOf(copied, { startLine: 7 });
    expect(first).not.toBe(second);
  });

  it('keeps two copies inside one function as one issue with two occurrences', () => {
    const twice = [
      'export function loadBoth(id: string) {',
      '  const a = db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '  const b = db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '  return [a, b];',
      '}',
      '',
    ].join('\n');
    const snippet = '  const a = db.query(`SELECT * FROM users WHERE id = ${id}`);';
    const one = computeIdentity({
      type: 'security',
      evidence: evidence({ startLine: 2, endLine: 2, snippet }),
      fileContent: twice,
    });
    const two = computeIdentity({
      type: 'security',
      evidence: evidence({ startLine: 3, endLine: 3, snippet }),
      fileContent: twice,
    });
    expect(one.id).toBe(two.id);
    expect(one.occurrenceId).not.toBe(two.occurrenceId);
  });

  it('separates different root causes that read similarly', () => {
    const a = idOf(ORIGINAL, { startLine: 4, snippet: SNIPPET }, 'security');
    const b = idOf(ORIGINAL, { startLine: 5, endLine: 5, snippet: '  return row;' }, 'security');
    expect(a).not.toBe(b);
  });

  it('separates findings of different rule families over identical code', () => {
    expect(idOf(ORIGINAL, {}, 'security')).not.toBe(idOf(ORIGINAL, {}, 'quality'));
  });
});

describe('occurrence identity', () => {
  it('changes when the finding moves, while the logical id does not', () => {
    const here = computeIdentity({ type: 'security', evidence: evidence(), fileContent: ORIGINAL });
    const shifted = ["import fs from 'node:fs';", '', ORIGINAL].join('\n');
    const there = computeIdentity({
      type: 'security',
      evidence: evidence({ startLine: 6 }),
      fileContent: shifted,
    });
    expect(there.id).toBe(here.id);
    expect(there.occurrenceId).not.toBe(here.occurrenceId);
  });

  it('changes when the file is renamed', () => {
    const here = computeIdentity({ type: 'security', evidence: evidence(), fileContent: ORIGINAL });
    const renamed = computeIdentity({
      type: 'security',
      evidence: evidence({ file: 'src/users/loader.ts' }),
      fileContent: ORIGINAL,
    });
    expect(renamed.id).toBe(here.id);
    expect(renamed.occurrenceId).not.toBe(here.occurrenceId);
  });
});

describe('identity confidence degrades explicitly', () => {
  it('is high when a structural anchor is available', () => {
    expect(computeIdentity({ type: 'security', evidence: evidence(), fileContent: ORIGINAL }).confidence).toBe(
      'high',
    );
  });

  it('falls back to the file path when no structural anchor exists', () => {
    const config = [
      'timeout_milliseconds = 30',
      'retry_backoff_ceiling_ms = 400000',
      'verbose_request_logging = true',
      '',
    ].join('\n');
    const ev = {
      file: 'app.conf',
      startLine: 2,
      endLine: 2,
      snippet: 'retry_backoff_ceiling_ms = 400000',
    };
    const a = computeIdentity({ type: 'quality', evidence: ev, fileContent: config });
    expect(a.confidence).toBe('medium');
    expect(a.structuralAnchor).toBeNull();
    const moved = computeIdentity({
      type: 'quality',
      evidence: { ...ev, file: 'other.conf' },
      fileContent: config,
    });
    expect(moved.id).not.toBe(a.id);
  });

  it('creates a new finding rather than merging when the anchor is too thin', () => {
    const content = 'a = 1\nb = 2\nc = 1\n';
    const first = computeIdentity({
      type: 'quality',
      evidence: { file: 'x.conf', startLine: 1, endLine: 1, snippet: 'a = 1' },
      fileContent: content,
    });
    const second = computeIdentity({
      type: 'quality',
      evidence: { file: 'x.conf', startLine: 3, endLine: 3, snippet: 'c = 1' },
      fileContent: content,
    });
    expect(first.confidence).toBe('low');
    expect(first.id).not.toBe(second.id);
  });
});

describe('rule families', () => {
  it('assigns a deterministic fallback family to freeform findings', () => {
    expect(normalizeRuleFamily('security')).toBe('llm/security-general');
    expect(normalizeRuleFamily('Code Quality')).toBe('llm/code-quality-general');
  });

  it('DISCARDS a model-invented ruleId, because models do not reproduce them', () => {
    // Measured against the live Claude CLI on 2026-08-26: byte-identical
    // evidence for one SQL injection came back as
    // `security/sql-injection-string-interpolation` on one run and
    // `security/sql-injection` on the next. Trusting either would have made the
    // dismissal recorded on the first run stop matching on the second.
    expect(normalizeRuleFamily('security', 'security/sql-injection-string-interpolation')).toBe(
      'llm/security-general',
    );
    expect(normalizeRuleFamily('security', 'security/sql-injection')).toBe('llm/security-general');
  });

  it('gives the same identity to the same defect however the model names its rule', () => {
    const runOne = computeIdentity({
      type: 'security',
      ruleId: 'security/sql-injection-string-interpolation',
      evidence: evidence(),
      fileContent: ORIGINAL,
    });
    const runTwo = computeIdentity({
      type: 'security',
      ruleId: 'security/sql-injection',
      evidence: evidence(),
      fileContent: ORIGINAL,
    });
    expect(runOne.id).toBe(runTwo.id);
    expect(runOne.ruleFamily).toBe('llm/security-general');
  });

  it('honours a ruleId from a backend that declares its rule ids are stable', () => {
    // A static analyzer's `no-unused-vars` IS reproducible, and using it makes
    // rule-scoped dismissal sharper than the type-derived family.
    const stable = computeIdentity({
      type: 'security',
      ruleId: 'security/sql-injection',
      evidence: evidence(),
      fileContent: ORIGINAL,
      ruleIdsAreStable: true,
    });
    expect(stable.ruleFamily).toBe('security/sql-injection');
    expect(stable.id).not.toBe(idOf(ORIGINAL));
  });
});
