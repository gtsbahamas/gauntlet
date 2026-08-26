import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendVerdict,
  applyMemory,
  loadMemory,
  newRecordIdsInChange,
} from '../../src/core/memory.js';
import type { Finding, VerdictRecord } from '../../src/core/schema.js';
import { cleanupRepos, makeRepo } from '../fixtures/repo.js';

afterEach(cleanupRepos);

const NOW = new Date('2026-08-25T12:00:00.000Z');

function finding(over: Partial<Finding> = {}): Finding {
  return {
    schemaVersion: 1,
    id: 'f_abc123',
    occurrenceId: 'o_def456',
    ruleId: 'llm/quality-general',
    type: 'quality',
    severity: 'medium',
    title: 'Unchecked value',
    claim: 'It is used without a guard.',
    evidence: { file: 'src/user.ts', startLine: 4, endLine: 4, snippet: 'const row = q();' },
    suggestion: 'Guard it.',
    confidence: 'high',
    evidenceStatus: 'exact',
    ...over,
  };
}

function record(over: Partial<VerdictRecord> = {}): VerdictRecord {
  return {
    schemaVersion: 1,
    recordId: 'r1',
    findingId: 'f_abc123',
    verdict: 'dismissed',
    reason: 'intentional: id is an internal integer',
    by: 'ty',
    at: '2026-08-20T10:00:00.000Z',
    stage: 'pre-commit',
    scope: 'repository',
    ...over,
  };
}

describe('memory round trip', () => {
  it('appends and reads back a verdict', () => {
    const repo = makeRepo({});
    const file = path.join(repo, '.gauntlet/memory.jsonl');
    const written = appendVerdict(file, {
      findingId: 'f_abc123',
      verdict: 'dismissed',
      reason: 'false positive',
      by: 'ty',
      stage: 'pre-commit',
    });
    const { records, warnings } = loadMemory(file);
    expect(warnings).toHaveLength(0);
    expect(records).toHaveLength(1);
    expect(records[0]?.recordId).toBe(written.recordId);
    expect(records[0]?.reason).toBe('false positive');
  });

  it('appends without rewriting: earlier records survive a second write', () => {
    const repo = makeRepo({});
    const file = path.join(repo, '.gauntlet/memory.jsonl');
    appendVerdict(file, { findingId: 'f_one', verdict: 'dismissed', reason: 'a', by: 'ty', stage: 's' });
    appendVerdict(file, { findingId: 'f_two', verdict: 'fixed', reason: 'b', by: 'ty', stage: 's' });
    expect(loadMemory(file).records.map((r) => r.findingId)).toEqual(['f_one', 'f_two']);
  });

  it('treats a missing memory file as empty memory, not as an error', () => {
    const repo = makeRepo({});
    const { records, warnings } = loadMemory(path.join(repo, '.gauntlet/memory.jsonl'));
    expect(records).toHaveLength(0);
    expect(warnings).toHaveLength(0);
  });

  it('skips a corrupt line individually and keeps the good ones', () => {
    const repo = makeRepo({
      '.gauntlet/memory.jsonl': [
        JSON.stringify(record()),
        'this is not json at all',
        JSON.stringify({ recordId: 'r9', findingId: 'f_x' }),
        JSON.stringify(record({ recordId: 'r2', findingId: 'f_other' })),
        '',
      ].join('\n'),
    });
    const { records, warnings } = loadMemory(path.join(repo, '.gauntlet/memory.jsonl'));
    expect(records.map((r) => r.recordId)).toEqual(['r1', 'r2']);
    expect(warnings).toHaveLength(2);
    expect(warnings.join(' ')).toMatch(/not valid JSON/);
    expect(warnings.join(' ')).toMatch(/verdict schema/);
  });

  it('survives git conflict markers left in the memory file', () => {
    const repo = makeRepo({
      '.gauntlet/memory.jsonl': [
        '<<<<<<< HEAD',
        JSON.stringify(record({ recordId: 'ours' })),
        '=======',
        JSON.stringify(record({ recordId: 'theirs', findingId: 'f_theirs' })),
        '>>>>>>> feature-branch',
        '',
      ].join('\n'),
    });
    const { records, warnings } = loadMemory(path.join(repo, '.gauntlet/memory.jsonl'));
    // Both sides of the merge survive: a JSONL log under git merges as a union.
    expect(records.map((r) => r.recordId).sort()).toEqual(['ours', 'theirs']);
    expect(warnings.join(' ')).toMatch(/conflict marker/);
  });

  it('resolves duplicate record ids deterministically', () => {
    const line = JSON.stringify(record());
    const repo = makeRepo({ '.gauntlet/memory.jsonl': `${line}\n${line}\n` });
    expect(loadMemory(path.join(repo, '.gauntlet/memory.jsonl')).records).toHaveLength(1);
  });

  it('refuses to write a record with no reason', () => {
    const repo = makeRepo({});
    expect(() =>
      appendVerdict(path.join(repo, '.gauntlet/memory.jsonl'), {
        findingId: 'f_abc123',
        verdict: 'dismissed',
        reason: '',
        by: 'ty',
        stage: 'pre-commit',
      }),
    ).toThrow();
  });

  it('creates .gauntlet/ and writes nowhere else', () => {
    const repo = makeRepo({});
    appendVerdict(path.join(repo, '.gauntlet/memory.jsonl'), {
      findingId: 'f_abc123',
      verdict: 'dismissed',
      reason: 'x',
      by: 'ty',
      stage: 'pre-commit',
    });
    expect(fs.readdirSync(repo)).toEqual(['.gauntlet']);
  });
});

describe('applying memory to findings', () => {
  it('suppresses a dismissed finding', () => {
    const result = applyMemory([finding()], { records: [record()], now: NOW });
    expect(result.kept).toHaveLength(0);
    expect(result.suppressed).toHaveLength(1);
  });

  it('suppresses an accepted-risk finding', () => {
    const result = applyMemory([finding()], { records: [record({ verdict: 'accepted-risk' })], now: NOW });
    expect(result.suppressed).toHaveLength(1);
  });

  it('leaves an unrelated finding alone', () => {
    const result = applyMemory([finding({ id: 'f_other' })], { records: [record()], now: NOW });
    expect(result.kept).toHaveLength(1);
  });

  it('reports a finding again when its dismissal has expired', () => {
    const result = applyMemory([finding()], {
      records: [record({ expiresAt: '2026-08-24T00:00:00.000Z' })],
      now: NOW,
    });
    expect(result.kept).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/expired/);
  });

  it('honours a dismissal that has not expired yet', () => {
    const result = applyMemory([finding()], {
      records: [record({ expiresAt: '2026-09-30T00:00:00.000Z' })],
      now: NOW,
    });
    expect(result.suppressed).toHaveLength(1);
  });

  it('takes the most recent verdict when several exist', () => {
    const result = applyMemory([finding()], {
      records: [
        record({ recordId: 'old', verdict: 'dismissed', at: '2026-08-01T00:00:00.000Z' }),
        record({ recordId: 'new', verdict: 'reopened', at: '2026-08-22T00:00:00.000Z' }),
      ],
      now: NOW,
    });
    expect(result.kept).toHaveLength(1);
  });

  it('never silently favours dismissal when verdicts conflict at the same instant', () => {
    const result = applyMemory([finding()], {
      records: [
        record({ recordId: 'a', verdict: 'dismissed' }),
        record({ recordId: 'b', verdict: 'reopened' }),
      ],
      now: NOW,
    });
    expect(result.kept).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/conflicting verdicts/);
  });

  it('reports a finding marked fixed that has come back', () => {
    const result = applyMemory([finding()], { records: [record({ verdict: 'fixed' })], now: NOW });
    expect(result.kept).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/fixed .* but is present again/);
  });

  it('documents stale as a schema-only verb in v1', () => {
    const result = applyMemory([finding()], { records: [record({ verdict: 'stale' })], now: NOW });
    expect(result.kept).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/does not act on stale/);
  });
});

describe('verdict scopes', () => {
  it('suppresses by path prefix', () => {
    const result = applyMemory([finding()], {
      records: [record({ scope: 'path', path: 'src' })],
      now: NOW,
    });
    expect(result.suppressed).toHaveLength(1);
  });

  it('does not let a path scope reach a sibling directory', () => {
    const result = applyMemory([finding()], {
      records: [record({ scope: 'path', path: 'srcx' })],
      now: NOW,
    });
    expect(result.kept).toHaveLength(1);
  });

  it('suppresses by rule family across different findings', () => {
    const result = applyMemory([finding({ id: 'f_totally_different' })], {
      records: [record({ scope: 'rule', ruleId: 'llm/quality-general' })],
      now: NOW,
    });
    expect(result.suppressed).toHaveLength(1);
  });

  it('suppresses only the named occurrence when scoped to one', () => {
    const same = applyMemory([finding()], {
      records: [record({ scope: 'occurrence', occurrenceId: 'o_def456' })],
      now: NOW,
    });
    expect(same.suppressed).toHaveLength(1);

    const moved = applyMemory([finding({ occurrenceId: 'o_elsewhere' })], {
      records: [record({ scope: 'occurrence', occurrenceId: 'o_def456' })],
      now: NOW,
    });
    expect(moved.kept).toHaveLength(1);
  });
});

describe('memory trust boundaries', () => {
  it('refuses a dismissal introduced by the change under review', () => {
    const result = applyMemory([finding()], {
      records: [record({ recordId: 'introduced-by-this-pr' })],
      now: NOW,
      newRecordIds: new Set(['introduced-by-this-pr']),
      protectMemory: true,
    });
    expect(result.kept).toHaveLength(1);
    expect(result.launderingAttempted).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/dismiss its own finding/);
  });

  it('accepts the same dismissal when it predates the change', () => {
    const result = applyMemory([finding()], {
      records: [record({ recordId: 'from-main' })],
      now: NOW,
      newRecordIds: new Set(['introduced-by-this-pr']),
      protectMemory: true,
    });
    expect(result.suppressed).toHaveLength(1);
    expect(result.launderingAttempted).toBe(false);
  });

  it('refuses a blanket rule dismissal of a security finding', () => {
    const result = applyMemory([finding({ type: 'security', ruleId: 'security/sql-injection' })], {
      records: [record({ scope: 'rule', ruleId: 'security/sql-injection' })],
      now: NOW,
      strictSecurityDismissals: true,
    });
    expect(result.kept).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/dismiss it explicitly/);
  });

  it('still allows an explicit repository-scoped dismissal of a security finding', () => {
    const result = applyMemory([finding({ type: 'security' })], {
      records: [record()],
      now: NOW,
      strictSecurityDismissals: true,
    });
    expect(result.suppressed).toHaveLength(1);
  });
});

describe('detecting records added by the change under review', () => {
  it('returns only the ids the head added', () => {
    const base = `${JSON.stringify(record({ recordId: 'a' }))}\n`;
    const head = `${base}${JSON.stringify(record({ recordId: 'b' }))}\n`;
    expect([...(newRecordIdsInChange(base, head) ?? [])]).toEqual(['b']);
  });

  it('treats every record as new when the base has no memory file', () => {
    const head = `${JSON.stringify(record({ recordId: 'b' }))}\n`;
    expect([...(newRecordIdsInChange('', head) ?? [])]).toEqual(['b']);
  });

  it('answers null when the base cannot be read, rather than guessing', () => {
    expect(newRecordIdsInChange(null, 'anything')).toBeNull();
  });
});
