/**
 * Runtime evidence: the second kind, and the identity that goes with it.
 *
 * The motivating defect cannot be expressed as a source citation. A button's
 * handler is correct, its state is consumed, and the panel it reveals renders
 * 1,900px below the fold. There is no wrong line. The proof is a measurement,
 * so the contract has to be able to carry one — without becoming a way for a
 * code-reading backend to skip anchoring.
 */
import { describe, expect, it } from 'vitest';
import { computeIdentity } from '../../src/core/identity.js';
import { validateEvidence } from '../../src/core/evidence.js';
import {
  EvidenceSchema,
  evidenceLocation,
  evidenceScopePath,
  isRuntimeEvidence,
  type RawFinding,
  type RuntimeEvidence,
} from '../../src/core/schema.js';
import type { ReviewBundle } from '../../src/core/context.js';

const EMPTY_BUNDLE: ReviewBundle = { files: [], truncated: false, totalBytes: 0, omitted: [] };

function runtime(over: Partial<RuntimeEvidence> = {}): RuntimeEvidence {
  return {
    kind: 'runtime',
    route: '/import-cost',
    selector: '[data-testid="open-calculator"]',
    role: 'button',
    name: 'Open Calculator',
    effectClass: 'reveal',
    observed: 'trigger y=312, effect y=2459, viewport 600, scrollTop 0->0, intersectionRatio 0',
    ...over,
  };
}

function finding(ev: RuntimeEvidence): RawFinding {
  return {
    type: 'dead-affordance',
    severity: 'high',
    title: 'Open Calculator reveals nothing a user can see',
    claim: 'The calculator mounts ~1,900px below the fold and nothing scrolls to it.',
    evidence: ev,
    suggestion: 'Scroll it into view, render it at the trigger, or make it a modal.',
    confidence: 'high',
  };
}

describe('the contract carries a measurement', () => {
  it('parses runtime evidence and tells it apart from source', () => {
    const parsed = EvidenceSchema.parse(runtime());
    expect(isRuntimeEvidence(parsed)).toBe(true);
    const source = EvidenceSchema.parse({
      file: 'src/user.ts',
      startLine: 4,
      endLine: 4,
      snippet: 'const row = db.query(sql);',
    });
    expect(isRuntimeEvidence(source)).toBe(false);
  });

  it('validates without a file bundle, and says observed rather than exact', () => {
    const result = validateEvidence(finding(runtime()), EMPTY_BUNDLE, '/repo');
    expect(result.valid).toBe(true);
    // `exact` is a claim about a file. Saying it here would be a lie, and it is
    // also what tells a reader which findings were watched vs read.
    if (result.valid) expect(result.status).toBe('observed');
  });

  it('rejects a runtime claim with nothing measured', () => {
    const result = validateEvidence(finding(runtime({ observed: '   ' })), EMPTY_BUNDLE, '/repo');
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toMatch(/no measurement/);
  });

  it('renders a location a human can act on', () => {
    expect(evidenceLocation(runtime())).toBe('/import-cost · button "Open Calculator"');
    expect(evidenceScopePath(runtime())).toBe('/import-cost');
  });
});

describe('identity survives the thing most likely to move', () => {
  const idOf = (ev: RuntimeEvidence): string =>
    computeIdentity({ type: 'dead-affordance', evidence: ev }).id;

  it('is unchanged when the measurement changes', () => {
    // The whole subject matter is "the effect landed where nobody could see
    // it". A viewport resize, a font swap, one extra paragraph above — the
    // numbers move every run. Hashing them means a dismissal recorded on a
    // laptop stops matching on a monitor.
    const before = idOf(runtime());
    const after = idOf(
      runtime({
        observed: 'trigger y=140, effect y=4980, viewport 1080, scrollTop 0->0, intersectionRatio 0',
        viewport: { width: 1920, height: 1080 },
      }),
    );
    expect(after).toBe(before);
  });

  it('is unchanged when the selector changes but the promise does not', () => {
    expect(idOf(runtime({ selector: 'button.calc-toggle' }))).toBe(idOf(runtime()));
  });

  it('changes when the control is renamed, because that is a different promise', () => {
    expect(idOf(runtime({ name: 'Show pricing' }))).not.toBe(idOf(runtime()));
  });

  it('changes across routes, because the same label is a different control', () => {
    expect(idOf(runtime({ route: '/quote' }))).not.toBe(idOf(runtime()));
  });

  it('changes when the declared promise changes', () => {
    expect(idOf(runtime({ effectClass: 'navigate' }))).not.toBe(idOf(runtime()));
  });

  it('never collides with a source finding of the same rule family', () => {
    const rt = computeIdentity({ type: 'dead-affordance', evidence: runtime() });
    const srcId = computeIdentity({
      type: 'dead-affordance',
      evidence: { file: 'src/Import.tsx', startLine: 12, endLine: 12, snippet: 'onClick={open}' },
    });
    expect(rt.id).not.toBe(srcId.id);
  });

  it('pins an unnamed control to its selector instead of merging every icon button', () => {
    // Two different icon-only buttons on one route would otherwise hash
    // identically and one dismissal would silence both.
    const a = computeIdentity({ type: 'dead-affordance', evidence: runtime({ name: '+', selector: '#add' }) });
    const b = computeIdentity({ type: 'dead-affordance', evidence: runtime({ name: '+', selector: '#remove' }) });
    expect(a.confidence).toBe('medium');
    expect(a.id).not.toBe(b.id);
  });

  it('carries high confidence when the control says what it does', () => {
    expect(computeIdentity({ type: 'dead-affordance', evidence: runtime() }).confidence).toBe('high');
  });
});
