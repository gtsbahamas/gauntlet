/**
 * The sweep algorithm, against a scripted driver.
 *
 * The point of these is not that the code runs. It is that the two defects
 * found by hand on seatrial.io/install on 2026-08-26 — measuring through a
 * previous control's overlay, and measuring the trigger when the effect could
 * not be found — are now impossible rather than warned about. Advice in a
 * markdown file is forgotten by the next run; a test is not.
 */
import { describe, expect, it } from 'vitest';
import { sweep } from '../../src/prove/sweep.js';
import { probeNameOf } from '../../src/prove/sweep.js';
import type { UiDriver } from '../../src/prove/driver.js';
import measured from '../fixtures/perceptibility-measured.json' with { type: 'json' };

const M = measured as unknown as Record<string, { measurement: unknown }>;
const VISIBLE = M['honestly visible']!.measurement;

interface Control {
  name: string;
  role?: string;
  href?: string | null;
  disabled?: boolean;
  disabledReason?: string | null;
  /** null = nothing became visible after the press. */
  effect?: unknown | null;
  /** Elements whose state changed while nothing became perceptible. */
  stateChanged?: string[];
  clickThrows?: number;
}

/**
 * A driver that answers the four in-page probes from a script. It also records
 * navigations, which is how the cascade test proves state was restored.
 */
class ScriptedDriver implements UiDriver {
  readonly name = 'scripted';
  navigations = 0;
  clicks: string[] = [];
  private clickFailures = new Map<string, number>();
  private current: Control | undefined;

  constructor(private readonly controls: Control[], private readonly path = '/surface') {}

  goto(): Promise<void> {
    this.navigations++;
    return Promise.resolve();
  }

  click(selector: string): Promise<void> {
    const c = this.bySelector(selector);
    const left = this.clickFailures.get(selector) ?? c?.clickThrows ?? 0;
    if (left > 0) {
      this.clickFailures.set(selector, left - 1);
      return Promise.reject(new Error('element not interactable'));
    }
    this.clicks.push(selector);
    this.current = c;
    return Promise.resolve();
  }

  evaluate<T>(expression: string): Promise<T> {
    // Dispatch on the probe tag, not on substrings. The affordance selector is
    // interpolated into most of these expressions, so a substring match sees
    // the inventory probe every time — which is exactly the flaw that made the
    // sweep's probes untaggable, and how it was found.
    switch (probeNameOf(expression)) {
      case 'inventory':
        return Promise.resolve(
          this.controls.map((c, i) => ({
            idx: i,
            selector: `[data-gauntlet-af="${i}"]`,
            role: c.role ?? 'button',
            name: c.name,
            href: c.href ?? null,
            disabled: c.disabled === true,
            disabledReason: c.disabledReason ?? null,
          })) as T,
        );
      case 'mark-before':
        return Promise.resolve(42 as T);
      case 'find-effect': {
        const eff = this.current?.effect;
        return Promise.resolve(
          (eff === null || eff === undefined ? null : '[data-gauntlet-effect="1"]') as T,
        );
      }
      case 'clear-effect':
        return Promise.resolve(true as T);
      case 'state-flip':
        return Promise.resolve((this.current?.stateChanged ?? []) as T);
      case 'location':
        return Promise.resolve(this.path as T);
      case 'trigger-top':
        return Promise.resolve(312 as T);
      case 'oracle':
        return Promise.resolve((this.current?.effect ?? VISIBLE) as T);
      default:
        throw new Error(`untagged probe reached the driver: ${expression.slice(0, 60)}`);
    }
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  private bySelector(sel: string): Control | undefined {
    const m = /data-gauntlet-af="(\d+)"/.exec(sel);
    return m ? this.controls[Number(m[1])] : undefined;
  }
}

const url = 'https://example.invalid/surface';

describe('the denominator is fixed before anything is pressed', () => {
  it('accounts for every affordance as measured or named', async () => {
    const d = new ScriptedDriver([
      { name: 'Open Calculator', effect: VISIBLE },
      { name: '', role: 'button' },
      { name: 'Docs', href: '/docs' },
      { name: 'Delete', disabled: true, disabledReason: 'owners only' },
      { name: 'Archive', disabled: true },
    ]);
    const r = await sweep({ driver: d, url });

    expect(r.affordanceCount).toBe(5);
    expect(r.affordances.length + (r.unmeasured?.length ?? 0)).toBe(5);
    const reasons = (r.unmeasured ?? []).map((u) => u.reason).join(' | ');
    expect(reasons).toMatch(/no accessible name/);
    expect(reasons).toMatch(/would end this surface's sweep/);
    // Disabled WITH a visible reason is a refusal; disabled with none is a dead end.
    expect(reasons).toMatch(/disabled with no stated reason/);
    expect(r.affordances.filter((a) => a.effectClass === 'refuse')).toHaveLength(1);
  });

  it('names what a budget cut off instead of shrinking the denominator', async () => {
    const d = new ScriptedDriver(
      Array.from({ length: 6 }, (_, i) => ({ name: `Control ${i}`, effect: VISIBLE })),
    );
    const r = await sweep({ driver: d, url, maxAffordances: 2 });
    expect(r.affordanceCount).toBe(6);
    expect(r.affordances).toHaveLength(2);
    expect(r.unmeasured).toHaveLength(4);
    expect(r.unmeasured?.[0]?.reason).toMatch(/budget of 2/);
  });
});

describe('state is restored between presses', () => {
  it('re-navigates before every press, so one effect cannot poison the next', async () => {
    // The seatrial.io/install cascade: press #1 opened a menu whose backdrop
    // covered the viewport, and the next two controls were measured through it.
    const d = new ScriptedDriver([
      { name: 'Open menu', effect: VISIBLE },
      { name: 'Copy install command', effect: VISIBLE },
      { name: 'On Cursor or Codex instead?', effect: VISIBLE },
    ]);
    await sweep({ driver: d, url });

    // One opening navigation, then one before each of the three presses.
    expect(d.navigations).toBe(4);
    expect(d.clicks).toHaveLength(3);
  });
});

describe('the trigger is never measured as a stand-in for the effect', () => {
  it('records UNKNOWN when nothing became visible and no state moved', async () => {
    const d = new ScriptedDriver([{ name: 'Open menu', effect: null }]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances).toHaveLength(0);
    expect(r.unmeasured?.[0]?.reason).toMatch(/UNKNOWN rather than proven/);
  });

  it('reports a FAIL, not UNKNOWN, when state moved and nothing was perceptible', async () => {
    // seatrial.io/install, live: a <summary> flips details.open while the
    // content it claims to disclose is already on screen in both states.
    // Calling that UNKNOWN would under-report the exact defect being hunted.
    const d = new ScriptedDriver([
      { name: 'On Cursor or Codex instead?', role: 'summary', effect: null, stateChanged: ['details'] },
    ]);
    const r = await sweep({ driver: d, url });

    expect(r.unmeasured ?? []).toHaveLength(0);
    expect(r.affordances).toHaveLength(1);
    expect(r.affordances[0]?.stateFlip?.changed).toEqual(['details']);
    expect(r.affordances[0]?.measurement).toBeUndefined();
  });

  it('says so when the press navigated away instead of revealing', async () => {
    class Navigating extends ScriptedDriver {
      private pressed = false;
      override click(sel: string): Promise<void> {
        this.pressed = true;
        return super.click(sel);
      }
      override evaluate<T>(e: string): Promise<T> {
        if (probeNameOf(e) === 'location' && this.pressed) return Promise.resolve('/elsewhere' as T);
        return super.evaluate<T>(e);
      }
    }
    const d = new Navigating([{ name: 'Continue', effect: null }]);
    const r = await sweep({ driver: d, url });
    expect(r.unmeasured?.[0]?.reason).toMatch(/navigated to \/elsewhere/);
  });
});

describe('a click that will not land', () => {
  it('retries once, then names it rather than dropping it', async () => {
    const d = new ScriptedDriver([{ name: 'Flaky', effect: VISIBLE, clickThrows: 1 }]);
    const r = await sweep({ driver: d, url });
    expect(r.affordances).toHaveLength(1);

    const dead = new ScriptedDriver([{ name: 'Dead', effect: VISIBLE, clickThrows: 9 }]);
    const r2 = await sweep({ driver: dead, url });
    expect(r2.affordances).toHaveLength(0);
    expect(r2.unmeasured?.[0]?.reason).toMatch(/twice running/);
  });
});

describe('navigation controls', () => {
  it('drives them only when explicitly asked', async () => {
    const controls = [{ name: 'Docs', href: '/docs', effect: VISIBLE }];
    const off = await sweep({ driver: new ScriptedDriver(controls), url });
    expect(off.affordances).toHaveLength(0);

    const on = await sweep({ driver: new ScriptedDriver(controls), url, followNavigation: true });
    expect(on.affordances).toHaveLength(1);
    expect(on.affordances[0]?.effectClass).toBe('navigate');
  });
});
