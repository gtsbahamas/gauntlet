/**
 * The prove backend end to end: a proof report goes in, findings with runtime
 * evidence come out of the same pipeline that handles code findings — and the
 * three ways a browser sweep quietly shrinks its own denominator all come back
 * `inconclusive` instead of `clean`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { review } from '../../src/commands/review.js';
import { dismiss } from '../../src/commands/dismiss.js';
import { cleanupRepos, makeRepo, SAMPLE_FILES } from '../fixtures/repo.js';
import { rt } from '../helpers/evidence.js';
import type { Stage } from '../../src/core/schema.js';
import measured from '../fixtures/perceptibility-measured.json' with { type: 'json' };

afterEach(cleanupRepos);

interface Case { measurement: unknown }
const M = measured as unknown as Record<string, Case>;

const VISIBLE = M['honestly visible']!.measurement;
const BELOW_FOLD = M['below the fold (the specimen)']!.measurement;
const OCCLUDED = M['behind an overlay']!.measurement;

function affordance(name: string, m: unknown, over: Record<string, unknown> = {}): unknown {
  return {
    selector: `[data-t="${name}"]`,
    role: 'button',
    name,
    effectClass: 'reveal',
    measurement: m,
    triggerTop: 312,
    ...over,
  };
}

function writeReport(repoRoot: string, body: Record<string, unknown>): void {
  const dir = path.join(repoRoot, '.gauntlet');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'proof-report.json'), JSON.stringify(body));
}

function config(repoRoot: string): void {
  fs.writeFileSync(
    path.join(repoRoot, 'gauntlet.json'),
    JSON.stringify({ version: 1, backend: 'prove' }),
  );
}

async function run(body: Record<string, unknown>, repo?: string, stage: Stage = 'project') {
  const repoRoot = repo ?? makeRepo(SAMPLE_FILES);
  config(repoRoot);
  writeReport(repoRoot, body);
  const result = await review({ repoRoot, stage, explicitFiles: ['src/user.ts'] });
  return { ...result, repoRoot };
}

describe('a measurement becomes a finding', () => {
  it('reports the control a human could not see and passes the one they could', async () => {
    const { report } = await run({
      route: '/import-cost',
      affordanceCount: 2,
      affordances: [
        affordance('Open Calculator', BELOW_FOLD),
        affordance('Show Summary', VISIBLE),
      ],
      journey: { name: 'get a landed cost', verdict: 'proven' },
    });

    expect(report.findings).toHaveLength(1);
    const f = report.findings[0]!;
    expect(f.title).toMatch(/Open Calculator/);
    expect(f.ruleId).toBe('runtime/outside-viewport');
    expect(f.evidenceStatus).toBe('observed');
    expect(rt(f.evidence).route).toBe('/import-cost');
    expect(rt(f.evidence).observed).toMatch(/trigger y=312/);
    expect(report.invalidFindingCount).toBe(0);
  });

  it('names the shape, so the fix differs per shape', async () => {
    const { report } = await run({
      route: '/checkout',
      affordanceCount: 1,
      affordances: [affordance('Apply Coupon', OCCLUDED)],
      journey: { name: 'pay', verdict: 'proven' },
    });
    expect(report.findings[0]?.ruleId).toBe('runtime/occluded');
    expect(report.findings[0]?.suggestion).toMatch(/stacking order/);
  });

  it('leaves a deliberate refusal alone when the reason is visible', async () => {
    const { report, exitCode } = await run({
      route: '/admin',
      affordanceCount: 1,
      affordances: [
        affordance('Delete tenant', BELOW_FOLD, { refusedReason: 'disabled: owners only, tooltip shown' }),
      ],
      journey: { name: 'view tenants', verdict: 'proven' },
    });
    expect(report.findings).toHaveLength(0);
    expect(report.reviewOutcome).toBe('clean');
    expect(exitCode).toBe(0);
  });
});

describe('the denominator cannot be silently shrunk', () => {
  it('counts an unmeasured control instead of reporting clean', async () => {
    const { report } = await run({
      route: '/settings',
      affordanceCount: 2,
      affordances: [affordance('Save', VISIBLE)],
      unmeasured: [{ selector: '#danger', reason: 'behind a tab that was never opened' }],
      journey: { name: 'save settings', verdict: 'proven' },
    });
    expect(report.findings).toHaveLength(0);
    // Every control that WAS measured passed. It is still not clean.
    expect(report.invalidFindingCount).toBe(1);
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.warnings.join(' ')).toMatch(/never opened/);
  });

  it('catches a sweep that lists fewer controls than it says it found', async () => {
    // The 12-of-40 failure: the summary looks complete because the 28 were
    // never mentioned in either list.
    const { report } = await run({
      route: '/dashboard',
      affordanceCount: 40,
      affordances: [affordance('Refresh', VISIBLE)],
      journey: { name: 'read the dashboard', verdict: 'proven' },
    });
    expect(report.invalidFindingCount).toBe(39);
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.warnings.join(' ')).toMatch(/appear in neither the measured nor the unmeasured list/);
  });

  it('refuses to call a surface proven when its call to action was never driven', async () => {
    const { report } = await run({
      route: '/coach-preview',
      affordanceCount: 1,
      affordances: [affordance('Quick start chip', VISIBLE)],
      // No journey: the chip filled the composer and nobody pressed Send.
    });
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(1);
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.warnings.join(' ')).toMatch(/controls are parts, the call to action is the machine/);
  });

  it('fails the whole surface when the journey died, though every control passed', async () => {
    // The seatrial coach-preview miss, as a test: 988 presses, every chip
    // demonstrably prefilled the composer, nobody ever pressed Send.
    const body = {
      route: '/coach-preview',
      affordanceCount: 1,
      affordances: [affordance('Quick start chip', VISIBLE)],
      journey: { name: 'send the first message and get an answer', verdict: 'failed', stage: 'send' },
    };

    const audit = await run(body);
    expect(audit.report.findings).toHaveLength(1);
    expect(audit.report.findings[0]?.severity).toBe('critical');
    expect(audit.report.findings[0]?.ruleId).toBe('runtime/journey-failed');
    // The project stage is an audit: blockingSeverity is 'none', so it reports
    // rather than blocks. Reporting the critical is the whole job here.
    expect(audit.exitCode).toBe(0);

    // At a gate that does block, the same report stops the commit.
    const gated = await run(body, undefined, 'pre-commit');
    expect(gated.exitCode).toBe(1);
    expect(gated.report.gateDecision).toBe('block');
  });

  it('accepts a journey deliberately not driven, with its reason on the record', async () => {
    const { report, exitCode } = await run({
      route: '/billing',
      affordanceCount: 1,
      affordances: [affordance('Pay now', VISIBLE)],
      journey: { name: 'take a payment', verdict: 'blocked', detail: 'live card, no test mode' },
    });
    expect(report.reviewOutcome).toBe('clean');
    expect(report.warnings.join(' ')).toMatch(/live card, no test mode/);
    expect(exitCode).toBe(0);
  });
});

describe('an empty sweep is not a clean one', () => {
  it('refuses to accept zero affordances as zero to check', async () => {
    const { report } = await run({
      route: '/spa',
      affordanceCount: 0,
      affordances: [],
      journey: { name: 'use the app', verdict: 'proven' },
    });
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(1);
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.warnings.join(' ')).toMatch(/ran before the app rendered/);
  });
});

describe('the memory the sweep never had', () => {
  it('stops re-reporting a control after it is dismissed, across runs', async () => {
    const repoRoot = makeRepo(SAMPLE_FILES);
    const body = {
      route: '/import-cost',
      affordanceCount: 1,
      affordances: [affordance('Open Calculator', BELOW_FOLD)],
      journey: { name: 'get a landed cost', verdict: 'proven' },
    };
    const first = await run(body, repoRoot);
    expect(first.report.findings).toHaveLength(1);

    dismiss({
      repoRoot,
      findingId: first.report.findings[0]!.id,
      reason: 'deliberate: the panel is reached by scrolling, and that is the design',
      by: 'ty',
      stage: 'project',
    });

    const second = await run(body, repoRoot);
    expect(second.report.findings).toHaveLength(0);
    expect(second.report.suppressedFindingCount).toBe(1);
    expect(second.report.reviewOutcome).toBe('clean');
  });
});
