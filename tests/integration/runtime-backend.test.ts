/**
 * Runtime evidence through the whole runner: the trust gate that keeps it from
 * becoming an escape hatch, and the memory behaviour that is the entire reason
 * for putting a browser prover behind this contract in the first place.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { runReview } from '../../src/core/runner.js';
import { buildReviewRequest } from '../../src/core/context.js';
import { STAGE_DEFAULTS } from '../../src/core/policy.js';
import { SCHEMA_VERSION, type RuntimeEvidence, type VerdictRecord } from '../../src/core/schema.js';
import type { RawOutput, Reviewer } from '../../src/backends/types.js';
import type { ReviewRequest } from '../../src/core/context.js';
import type { StagePolicy } from '../../src/core/policy.js';
import { cleanupRepos, makeRepo, SAMPLE_FILES } from '../fixtures/repo.js';
import { rt } from '../helpers/evidence.js';

afterEach(cleanupRepos);

const MEASURED = 'trigger y=312, effect y=2459, viewport 600, scrollTop 0->0, intersectionRatio 0';
const MOVED = 'trigger y=140, effect y=4980, viewport 1080, scrollTop 0->0, intersectionRatio 0';

function evidence(observed: string): RuntimeEvidence {
  return {
    kind: 'runtime',
    route: '/import-cost',
    selector: '[data-testid="open-calculator"]',
    role: 'button',
    name: 'Open Calculator',
    effectClass: 'reveal',
    observed,
  };
}

function payload(observed: string): string {
  return JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    findings: [
      {
        type: 'dead-affordance',
        severity: 'high',
        title: 'Open Calculator reveals nothing a user can see',
        claim: 'The calculator mounts far below the fold and nothing scrolls to it.',
        evidence: evidence(observed),
        suggestion: 'Render it at the trigger, scroll to it, or make it a modal.',
        confidence: 'high',
      },
    ],
  });
}

/** Stands in for a browser prover: it ran the app, so it may measure. */
class ProverStub implements Reviewer {
  readonly name = 'prove-stub';
  readonly emitsRuntimeEvidence = true;
  constructor(private readonly observed: string = MEASURED) {}
  review(_r: ReviewRequest, _p: StagePolicy): Promise<RawOutput> {
    return Promise.resolve(out(payload(this.observed)));
  }
}

/** Stands in for a code reader that emits a measurement it never took. */
class CodeReaderStub implements Reviewer {
  readonly name = 'reads-code-only';
  review(_r: ReviewRequest, _p: StagePolicy): Promise<RawOutput> {
    return Promise.resolve(out(payload(MEASURED)));
  }
}

function out(stdout: string): RawOutput {
  return {
    backend: 'stub',
    stdout,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    truncated: false,
    mutatedFiles: [],
  };
}

function request(repoRoot: string): ReviewRequest {
  return buildReviewRequest({
    repoRoot,
    stage: 'pre-commit',
    policy: STAGE_DEFAULTS['pre-commit'],
    reviewerRunId: 'run-1',
    explicitFiles: ['src/user.ts'],
  });
}

describe('the trust gate', () => {
  it('accepts a measurement from a backend that ran the software', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const report = await runReview({
      request: request(repo),
      reviewer: new ProverStub(),
      policy: STAGE_DEFAULTS['pre-commit'],
    });
    expect(report.reviewOutcome).toBe('findings');
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.evidenceStatus).toBe('observed');
    expect(rt(report.findings[0]?.evidence).name).toBe('Open Calculator');
    expect(report.invalidFindingCount).toBe(0);
  });

  it('refuses the same payload from a backend that only reads code', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const report = await runReview({
      request: request(repo),
      reviewer: new CodeReaderStub(),
      policy: STAGE_DEFAULTS['pre-commit'],
    });
    expect(report.findings).toHaveLength(0);
    // And critically it is NOT clean. A dropped finding is still a finding, so
    // the gate must not read this as evidence the code is fine.
    expect(report.invalidFindingCount).toBe(1);
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.warnings.join(' ')).toMatch(/does not declare emitsRuntimeEvidence/);
  });
});

describe('a dismissal survives the layout moving', () => {
  it('suppresses the same control after every number in the measurement changed', async () => {
    const repo = makeRepo(SAMPLE_FILES);

    const first = await runReview({
      request: request(repo),
      reviewer: new ProverStub(MEASURED),
      policy: STAGE_DEFAULTS['pre-commit'],
    });
    const findingId = first.findings[0]!.id;

    const record: VerdictRecord = {
      schemaVersion: SCHEMA_VERSION,
      recordId: 'rec-1',
      findingId,
      verdict: 'dismissed',
      reason: 'deliberate: the panel is meant to be reached by scrolling',
      by: 'ty',
      at: new Date('2026-08-26T00:00:00Z').toISOString(),
      stage: 'pre-commit',
      scope: 'repository',
    };

    // Second run: different viewport, different font metrics, everything moved.
    // This is the run where a coordinate-hashed identity would produce a new id
    // and re-nag with a decision that was already made.
    const second = await runReview({
      request: request(repo),
      reviewer: new ProverStub(MOVED),
      policy: STAGE_DEFAULTS['pre-commit'],
      memoryRecords: [record],
    });

    expect(second.findings).toHaveLength(0);
    expect(second.suppressedFindingCount).toBe(1);
    expect(second.reviewOutcome).toBe('clean');
  });

  it('does not silence a different control that was never dismissed', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const first = await runReview({
      request: request(repo),
      reviewer: new ProverStub(),
      policy: STAGE_DEFAULTS['pre-commit'],
    });

    class Renamed extends ProverStub {
      override review(): Promise<RawOutput> {
        const body = JSON.parse(payload(MEASURED)) as {
          findings: Array<{ evidence: RuntimeEvidence }>;
        };
        body.findings[0]!.evidence.name = 'Show pricing';
        return Promise.resolve(out(JSON.stringify(body)));
      }
    }

    const record: VerdictRecord = {
      schemaVersion: SCHEMA_VERSION,
      recordId: 'rec-1',
      findingId: first.findings[0]!.id,
      verdict: 'dismissed',
      reason: 'deliberate',
      by: 'ty',
      at: new Date('2026-08-26T00:00:00Z').toISOString(),
      stage: 'pre-commit',
      scope: 'repository',
    };

    const second = await runReview({
      request: request(repo),
      reviewer: new Renamed(),
      policy: STAGE_DEFAULTS['pre-commit'],
      memoryRecords: [record],
    });
    expect(second.findings).toHaveLength(1);
  });
});
