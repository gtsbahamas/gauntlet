import { describe, expect, it } from 'vitest';
import {
  computeGateDecision,
  computeReviewOutcome,
  isBlocking,
  meetsConfidence,
  parseConfig,
  resolvePolicy,
  STAGE_DEFAULTS,
} from '../../src/core/policy.js';
import { ConfigError } from '../../src/core/errors.js';
import { exitCodeForReport } from '../../src/output/exit-codes.js';
import type { Finding, Report } from '../../src/core/schema.js';

function finding(over: Partial<Finding> = {}): Finding {
  return {
    schemaVersion: 1,
    id: 'f_1',
    occurrenceId: 'o_1',
    ruleId: 'llm/quality-general',
    type: 'quality',
    severity: 'medium',
    title: 't',
    claim: 'c',
    evidence: { file: 'src/a.ts', startLine: 1, endLine: 1, snippet: 'x' },
    suggestion: 's',
    confidence: 'high',
    evidenceStatus: 'exact',
    ...over,
  };
}

function report(over: Partial<Report> = {}): Report {
  return {
    schemaVersion: 1,
    reportId: 'r1',
    stage: 'pre-commit',
    backend: 'fake',
    startedAt: '2026-08-25T00:00:00.000Z',
    durationMs: 1,
    reviewOutcome: 'clean',
    gateDecision: 'pass',
    findings: [],
    suppressedFindingCount: 0,
    invalidFindingCount: 0,
    warnings: [],
    errors: [],
    ...over,
  };
}

describe('stage defaults', () => {
  it('gives each stage the budget and blocking behaviour from the design', () => {
    expect(STAGE_DEFAULTS['stop-hook'].timeoutMs).toBe(60_000);
    expect(STAGE_DEFAULTS['stop-hook'].blockingSeverity).toBe('critical');
    expect(STAGE_DEFAULTS['pre-commit'].blockingSeverity).toBe('high');
    expect(STAGE_DEFAULTS.branch.reviewTypes).toContain('adversarial');
    expect(STAGE_DEFAULTS.project.blockingSeverity).toBe('none');
  });

  it('turns on same-change dismissal protection at the branch stage', () => {
    expect(STAGE_DEFAULTS.branch.protectMemory).toBe(true);
    expect(STAGE_DEFAULTS['pre-commit'].protectMemory).toBe(false);
  });
});

describe('configuration precedence', () => {
  const config = parseConfig({
    version: 1,
    backend: 'fake',
    reviewTypes: ['quality'],
    stages: { 'pre-commit': { blockingSeverity: 'critical', timeoutMs: 30_000 } },
  });

  it('applies gauntlet.json over built-in defaults', () => {
    expect(resolvePolicy({ stage: 'pre-commit', config }).reviewTypes).toEqual(['quality']);
  });

  it('applies the stage override over the root config', () => {
    expect(resolvePolicy({ stage: 'pre-commit', config }).blockingSeverity).toBe('critical');
    expect(resolvePolicy({ stage: 'branch', config }).blockingSeverity).toBe('high');
  });

  it('applies CLI flags over the stage override', () => {
    const policy = resolvePolicy({ stage: 'pre-commit', config, flags: { timeoutMs: 5_000 } });
    expect(policy.timeoutMs).toBe(5_000);
  });

  it('applies environment variables over CLI flags', () => {
    const policy = resolvePolicy({
      stage: 'pre-commit',
      config,
      flags: { timeoutMs: 5_000 },
      env: { GAUNTLET_TIMEOUT_MS: '9000' },
    });
    expect(policy.timeoutMs).toBe(9_000);
  });

  it('never lets an absent override erase a default', () => {
    const policy = resolvePolicy({ stage: 'branch', config, flags: {}, env: {} });
    expect(policy.timeoutMs).toBe(STAGE_DEFAULTS.branch.timeoutMs);
  });

  it('rejects an unknown key in gauntlet.json instead of ignoring it', () => {
    expect(() => parseConfig({ version: 1, backned: 'cli' })).toThrow(ConfigError);
  });

  it('rejects a bad environment override loudly', () => {
    expect(() => resolvePolicy({ stage: 'branch', env: { GAUNTLET_TIMEOUT_MS: 'soon' } })).toThrow(ConfigError);
    expect(() => resolvePolicy({ stage: 'branch', env: { GAUNTLET_BLOCKING_SEVERITY: 'sometimes' } })).toThrow(
      ConfigError,
    );
  });
});

describe('severity and confidence thresholds', () => {
  it('blocks at or above the configured severity', () => {
    expect(isBlocking(finding({ severity: 'critical' }), 'high')).toBe(true);
    expect(isBlocking(finding({ severity: 'high' }), 'high')).toBe(true);
    expect(isBlocking(finding({ severity: 'medium' }), 'high')).toBe(false);
  });

  it('never blocks when blocking is off', () => {
    expect(isBlocking(finding({ severity: 'critical' }), 'none')).toBe(false);
  });

  it('applies the confidence floor', () => {
    expect(meetsConfidence(finding({ confidence: 'low' }), 'medium')).toBe(false);
    expect(meetsConfidence(finding({ confidence: 'high' }), 'medium')).toBe(true);
  });
});

describe('review outcome', () => {
  it('is clean only when nothing was found and nothing went wrong', () => {
    expect(computeReviewOutcome({ findings: [], invalidFindingCount: 0, operationalFailure: false })).toBe('clean');
  });

  it('is findings when valid findings exist', () => {
    expect(computeReviewOutcome({ findings: [finding()], invalidFindingCount: 0, operationalFailure: false })).toBe(
      'findings',
    );
  });

  it('is never clean when a finding could not be validated', () => {
    expect(computeReviewOutcome({ findings: [], invalidFindingCount: 1, operationalFailure: false })).toBe(
      'inconclusive',
    );
  });

  it('is never clean after an operational failure', () => {
    expect(computeReviewOutcome({ findings: [], invalidFindingCount: 0, operationalFailure: true })).toBe(
      'inconclusive',
    );
  });
});

describe('gate decision is separate from review outcome', () => {
  it('passes a clean review', () => {
    expect(computeGateDecision({ outcome: 'clean', findings: [], policy: STAGE_DEFAULTS['pre-commit'] })).toBe('pass');
  });

  it('warns on findings below the blocking severity', () => {
    expect(
      computeGateDecision({
        outcome: 'findings',
        findings: [finding({ severity: 'low' })],
        policy: STAGE_DEFAULTS['pre-commit'],
      }),
    ).toBe('warn');
  });

  it('blocks on findings at the blocking severity', () => {
    expect(
      computeGateDecision({
        outcome: 'findings',
        findings: [finding({ severity: 'high' })],
        policy: STAGE_DEFAULTS['pre-commit'],
      }),
    ).toBe('block');
  });

  it('lets a stop-hook warn on an inconclusive review instead of blocking the turn', () => {
    expect(
      computeGateDecision({ outcome: 'inconclusive', findings: [], policy: STAGE_DEFAULTS['stop-hook'] }),
    ).toBe('warn');
  });

  it('blocks an inconclusive review at pre-commit', () => {
    expect(
      computeGateDecision({ outcome: 'inconclusive', findings: [], policy: STAGE_DEFAULTS['pre-commit'] }),
    ).toBe('block');
  });

  it('still blocks on a valid critical finding at the stop-hook, inconclusive or not', () => {
    expect(
      computeGateDecision({
        outcome: 'inconclusive',
        findings: [finding({ severity: 'critical' })],
        policy: STAGE_DEFAULTS['stop-hook'],
      }),
    ).toBe('block');
  });

  it('warns when a change tried to dismiss its own finding, even on a clean gate', () => {
    expect(
      computeGateDecision({
        outcome: 'clean',
        findings: [],
        policy: STAGE_DEFAULTS.branch,
        launderingAttempted: true,
      }),
    ).toBe('warn');
  });

  it('reports only at the project stage, whatever the severity', () => {
    expect(
      computeGateDecision({
        outcome: 'findings',
        findings: [finding({ severity: 'critical' })],
        policy: STAGE_DEFAULTS.project,
      }),
    ).toBe('warn');
  });
});

describe('exit codes', () => {
  it('0 for a clean pass', () => {
    expect(exitCodeForReport(report(), STAGE_DEFAULTS['pre-commit'])).toBe(0);
  });

  it('1 for a blocking gate', () => {
    expect(
      exitCodeForReport(report({ reviewOutcome: 'findings', gateDecision: 'block' }), STAGE_DEFAULTS['pre-commit']),
    ).toBe(1);
  });

  it('2 for an inconclusive review', () => {
    expect(
      exitCodeForReport(report({ reviewOutcome: 'inconclusive', gateDecision: 'warn' }), STAGE_DEFAULTS['stop-hook']),
    ).toBe(2);
  });

  it('0 for an inconclusive review the stage was told not to block on, without rewriting the report', () => {
    const nonBlocking = { ...STAGE_DEFAULTS['stop-hook'], inconclusiveBehavior: 'pass' as const };
    const r = report({ reviewOutcome: 'inconclusive', gateDecision: 'pass' });
    expect(exitCodeForReport(r, nonBlocking)).toBe(0);
    // The report still says what happened. Only the exit code was softened.
    expect(r.reviewOutcome).toBe('inconclusive');
  });

  it('1 when blocking findings coexist with an unreadable one', () => {
    // The review is inconclusive AND has a real critical finding. The finding
    // is the actionable half, so it claims the exit code; the JSON still says
    // inconclusive.
    const r = report({
      reviewOutcome: 'inconclusive',
      gateDecision: 'block',
      findings: [finding({ severity: 'critical' })],
      invalidFindingCount: 1,
    });
    expect(exitCodeForReport(r, STAGE_DEFAULTS['pre-commit'])).toBe(1);
  });

  it('2 when an inconclusive review blocks with nothing actionable in it', () => {
    expect(
      exitCodeForReport(
        report({ reviewOutcome: 'inconclusive', gateDecision: 'block', invalidFindingCount: 1 }),
        STAGE_DEFAULTS['pre-commit'],
      ),
    ).toBe(2);
  });

  it('0 for findings that only warn', () => {
    expect(
      exitCodeForReport(report({ reviewOutcome: 'findings', gateDecision: 'warn' }), STAGE_DEFAULTS.project),
    ).toBe(0);
  });
});
