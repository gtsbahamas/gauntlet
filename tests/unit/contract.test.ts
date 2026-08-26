import { describe, expect, it } from 'vitest';
import { extractPayload, validateRawReport } from '../../src/core/contract.js';

const REPORT = {
  schemaVersion: 1,
  findings: [
    {
      type: 'quality',
      severity: 'medium',
      title: 'Unchecked value',
      claim: 'The value is used without a guard.',
      evidence: { file: 'src/user.ts', startLine: 3, endLine: 4, snippet: 'const row = db.query(sql);' },
      suggestion: 'Guard it.',
      confidence: 'high',
    },
  ],
};

const json = JSON.stringify(REPORT, null, 2);

describe('extraction: lenient about where the payload is', () => {
  it('reads a bare JSON response', () => {
    const result = extractPayload(json);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('raw');
  });

  it('reads JSON wrapped in prose before and after', () => {
    const result = extractPayload(`Here is my review.\n\n${json}\n\nHope that helps!`);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload).toEqual(REPORT);
  });

  it('reads JSON inside a labelled fence', () => {
    const result = extractPayload(`Report:\n\n\`\`\`json\n${json}\n\`\`\``);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('fenced');
  });

  it('reads a fence that appears at the end after a summary', () => {
    const result = extractPayload(`Summary: one issue found.\n\n\`\`\`\n${json}\n\`\`\`\n\nDone.`);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload).toEqual(REPORT);
  });

  it('reads an unterminated fence (the reviewer ran out of turn)', () => {
    const result = extractPayload(`\`\`\`json\n${json}\n`);
    expect(result.ok).toBe(true);
  });

  it('does not treat the same payload found two ways as two payloads', () => {
    // The fence scan and the brace scan both find this one. It is still one report.
    const result = extractPayload(`prose\n\`\`\`json\n${json}\n\`\`\`\nmore prose`);
    expect(result.ok).toBe(true);
  });
});

describe('extraction: strict about ambiguity and damage', () => {
  it('rejects two competing payloads rather than guessing', () => {
    const other = JSON.stringify({ schemaVersion: 1, findings: [] });
    const result = extractPayload(`${json}\n\nOn reflection:\n\n${other}`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('competing');
      expect(result.message).toMatch(/competing/);
    }
  });

  it('reports a truncated payload as malformed, not as absent', () => {
    const result = extractPayload(json.slice(0, 120));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed');
  });

  it('reports syntactically broken JSON as malformed', () => {
    const result = extractPayload('{"schemaVersion": 1, "findings": [ {"type": , "severity": }] }');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed');
  });

  it('reports empty output as no-payload', () => {
    const result = extractPayload('   \n  ');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no-payload');
  });

  it('reports prose with no report at all as no-payload', () => {
    const result = extractPayload('The code looks fine to me, no issues.');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no-payload');
  });

  it('ignores braces inside JSON strings when scanning', () => {
    const withBraces = JSON.stringify({
      schemaVersion: 1,
      findings: [
        {
          ...REPORT.findings[0],
          claim: 'template `${id}` is interpolated {like this}',
        },
      ],
    });
    const result = extractPayload(`prose ${withBraces} prose`);
    expect(result.ok).toBe(true);
  });
});

describe('validation: strict, per finding', () => {
  it('accepts a well-formed report', () => {
    const result = validateRawReport(REPORT);
    expect(result.findings).toHaveLength(1);
    expect(result.invalid).toHaveLength(0);
  });

  it('keeps valid findings when a sibling is invalid', () => {
    const result = validateRawReport({
      schemaVersion: 1,
      findings: [REPORT.findings[0], { type: 'quality', severity: 'catastrophic' }],
    });
    expect(result.findings).toHaveLength(1);
    expect(result.invalid).toHaveLength(1);
    expect(result.invalid[0]?.index).toBe(1);
  });

  it('rejects a line range that is not ordered', () => {
    const result = validateRawReport({
      schemaVersion: 1,
      findings: [{ ...REPORT.findings[0], evidence: { ...REPORT.findings[0]!.evidence, startLine: 9, endLine: 3 } }],
    });
    expect(result.findings).toHaveLength(0);
    expect(result.invalid[0]?.message).toMatch(/endLine/);
  });

  it('rejects a non-positive line number', () => {
    const result = validateRawReport({
      schemaVersion: 1,
      findings: [{ ...REPORT.findings[0], evidence: { ...REPORT.findings[0]!.evidence, startLine: 0 } }],
    });
    expect(result.findings).toHaveLength(0);
  });

  it('accepts a finding with no ruleId (freeform LLM findings have none)', () => {
    const result = validateRawReport(REPORT);
    expect(result.findings[0]?.ruleId).toBeUndefined();
  });

  it('warns when the payload omits schemaVersion but still reads it', () => {
    const result = validateRawReport({ findings: REPORT.findings });
    expect(result.findings).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/schemaVersion/);
  });

  it('rejects an envelope that is not a report', () => {
    const result = validateRawReport({ results: [] });
    expect(result.invalid[0]?.index).toBe(-1);
  });
});
