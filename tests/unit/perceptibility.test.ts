/**
 * The perceptibility oracle, guarded against real measurements.
 *
 * `perceptibility-measured.json` was captured from Chrome driving
 * `tests/fixtures/perceptibility.html` on 2026-08-26 — every number in it is a
 * real `getBoundingClientRect` / `getComputedStyle` / `elementFromPoint` result,
 * not a hand-written plausible one. Measuring needs a browser; classifying does
 * not, so the classifier is pinned here and runs in CI on every commit.
 *
 * The `naiveInView` field is what `prove-every-action`'s original one-line check
 * returned for the same element. Eight of the nine cases are invisible to a
 * human; the naive check passed seven of them.
 */
import { describe, expect, it } from 'vitest';
import { classify, describeMeasurement, type Perceptibility } from '../../src/prove/oracle.js';
import measured from '../fixtures/perceptibility-measured.json' with { type: 'json' };

interface Case {
  selector: string;
  naiveInView: boolean;
  measurement: Perceptibility;
}
const CASES = measured as unknown as Record<string, Case>;

const EXPECTED: Record<string, { perceptible: boolean; verdict: string }> = {
  'honestly visible': { perceptible: true, verdict: 'perceptible' },
  'display:none': { perceptible: false, verdict: 'not-rendered' },
  'zero-size': { perceptible: false, verdict: 'zero-size' },
  'opacity:0 on an ancestor': { perceptible: false, verdict: 'transparent' },
  'behind an overlay': { perceptible: false, verdict: 'occluded' },
  'clipped by ancestor overflow': { perceptible: false, verdict: 'clipped' },
  'off-screen to the left': { perceptible: false, verdict: 'outside-viewport' },
  'a 4px sliver at the bottom edge': { perceptible: false, verdict: 'sliver' },
  'below the fold (the specimen)': { perceptible: false, verdict: 'outside-viewport' },
};

describe('classification of real browser measurements', () => {
  for (const [label, expected] of Object.entries(EXPECTED)) {
    it(`${label} -> ${expected.verdict}`, () => {
      const c = CASES[label];
      expect(c, `missing captured case: ${label}`).toBeDefined();
      const result = classify(c!.measurement);
      expect(result.verdict).toBe(expected.verdict);
      expect(result.perceptible).toBe(expected.perceptible);
      expect(result.reason.length).toBeGreaterThan(0);
    });
  }
});

describe('what the old check would have said', () => {
  it('passed seven things a human cannot see', () => {
    const falsePasses = Object.entries(CASES).filter(
      ([label, c]) => c.naiveInView && EXPECTED[label]?.perceptible === false,
    );
    // This is the "pressed it and called it proven" failure, counted.
    expect(falsePasses.map(([l]) => l).sort()).toEqual([
      'a 4px sliver at the bottom edge',
      'behind an overlay',
      'clipped by ancestor overflow',
      'display:none',
      'off-screen to the left',
      'opacity:0 on an ancestor',
      'zero-size',
    ]);
  });

  it('agreed only on the specimen it was written for, and on the control', () => {
    const agree = Object.entries(CASES).filter(
      ([label, c]) => c.naiveInView === (EXPECTED[label]?.perceptible ?? false),
    );
    expect(agree.map(([l]) => l).sort()).toEqual([
      'below the fold (the specimen)',
      'honestly visible',
    ]);
  });

  it('reads display:none as being at the top of the viewport', () => {
    // The mechanism: an unrendered element has an all-zero rect, so `top` is 0,
    // so `0 >= 0 && 0 <= innerHeight` is true. Nothing was rendered at all.
    const c = CASES['display:none']!;
    expect(c.naiveInView).toBe(true);
    expect(c.measurement.rect.top).toBe(0);
    expect(c.measurement.display).toBe('none');
  });
});

describe('reasons are ordered by what to fix first', () => {
  it('calls display:none unrendered rather than off-screen', () => {
    // It is also zero-size and also outside the viewport. Reporting the latter
    // would send someone to add a scroll that can never help.
    expect(classify(CASES['display:none']!.measurement).verdict).toBe('not-rendered');
  });

  it('reports a missing element rather than guessing from an empty rect', () => {
    const absent = classify({
      ...CASES['display:none']!.measurement,
      found: false,
    });
    expect(absent.verdict).toBe('not-rendered');
    expect(absent.reason).toMatch(/no element matched/);
  });
});

describe('the measurement string that becomes evidence', () => {
  it('carries the units a person experiences, not a boolean', () => {
    const s = describeMeasurement(CASES['below the fold (the specimen)']!.measurement, 312);
    expect(s).toMatch(/trigger y=312/);
    expect(s).toMatch(/effect y=\d+/);
    expect(s).toMatch(/viewport \d+x\d+/);
    expect(s).toMatch(/scrollY \d+/);
  });

  it('names occlusion by the thing doing the covering', () => {
    const s = describeMeasurement(CASES['behind an overlay']!.measurement);
    expect(s).toMatch(/occluded by div\.cover/);
  });
});
