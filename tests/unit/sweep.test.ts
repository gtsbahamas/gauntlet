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
  /** What a HOVER reveals, when a click reveals nothing. A mega-menu trigger. */
  hoverEffect?: unknown | null;
  /** Where the press scrolls the page to. A scroll-to-section nav button. */
  scrollsTo?: number;
  /** The hover effect is the control's own styling, not a menu elsewhere. */
  hoverEffectIsSelf?: boolean;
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
  hovers: string[] = [];
  private clickFailures = new Map<string, number>();
  private current: Control | undefined;
  /** Set while the last interaction was a hover, so find-effect answers for it. */
  private viaHover = false;
  /** Whether mark-before has run since the last navigation. */
  private marked = false;

  constructor(private readonly controls: Control[], private readonly path = '/surface') {}

  goto(): Promise<void> {
    this.navigations++;
    // A real navigation throws away every data-gauntlet-pre attribute the
    // marking wrote, so the state comparison has nothing left to compare
    // against. Modelling that is not pedantry: without it the double answers
    // the state probe from a script regardless of whether the page was ever
    // marked, and a reload inserted between the marking and the question looks
    // completely fine here while deleting findings against real pages.
    this.marked = false;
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
    this.viaHover = false;
    return Promise.resolve();
  }

  hover(selector: string): Promise<void> {
    this.hovers.push(selector);
    this.current = this.bySelector(selector);
    this.viaHover = true;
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
        this.marked = true;
        return Promise.resolve(42 as T);
      case 'find-effect': {
        const eff = this.viaHover ? this.current?.hoverEffect : this.current?.effect;
        return Promise.resolve(
          (eff === null || eff === undefined ? null : '[data-gauntlet-effect="1"]') as T,
        );
      }
      case 'clear-effect':
      case 'scroll-into-view':
        return Promise.resolve(true as T);
      case 'effect-within-trigger':
        return Promise.resolve((this.current?.hoverEffectIsSelf === true) as T);
      case 'state-flip':
        // An unmarked page cannot answer this. Returning the script's answer
        // anyway is how a reload between the marking and the question passes a
        // test and loses a finding in production.
        return Promise.resolve((this.marked ? (this.current?.stateChanged ?? []) : []) as T);
      case 'location':
        return Promise.resolve(this.path as T);
      case 'trigger-top':
        return Promise.resolve(312 as T);
      case 'scroll-state':
        return Promise.resolve({
          y: this.clicks.length > 0 ? (this.current?.scrollsTo ?? 0) : 0,
          landedOn: this.current?.scrollsTo === undefined ? '' : 'Everything you need',
        } as T);
      case 'oracle':
        return Promise.resolve(
          ((this.viaHover ? this.current?.hoverEffect : this.current?.effect) ?? VISIBLE) as T,
        );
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

describe('a control that opens on hover', () => {
  it('is measured rather than reported UNKNOWN', async () => {
    // The shape a click-only sweep cannot see: the trigger swallows the click
    // (or toggles open-then-shut on it) and responds to a pointer resting on
    // it. Without the rescue this is indistinguishable from a dead handler.
    const d = new ScriptedDriver([{ name: 'Features', effect: null, hoverEffect: VISIBLE }]);
    const r = await sweep({ driver: d, url });

    expect(r.unmeasured ?? []).toHaveLength(0);
    expect(r.affordances).toHaveLength(1);
    expect(r.affordances[0]?.activation).toBe('hover');
    expect(d.hovers).toHaveLength(1);
  });

  it('rescues a nav item that would otherwise be skipped as navigating away', async () => {
    // brazilnut.ai's Features / Integrations / Use Cases: each is an <a href>
    // AND a mega-menu trigger. Named unmeasured before this, they are three of
    // the most important controls on the page.
    const nav = [
      { name: 'Features', href: '/features', effect: null, hoverEffect: VISIBLE },
      { name: 'Integrations', href: '/integrations', effect: null, hoverEffect: VISIBLE },
      { name: 'Use Cases', href: '/use-cases', effect: null, hoverEffect: VISIBLE },
    ];
    const r = await sweep({ driver: new ScriptedDriver(nav), url });

    expect(r.affordanceCount).toBe(3);
    expect(r.unmeasured ?? []).toHaveLength(0);
    expect(r.affordances).toHaveLength(3);
    // The effect is a revealed panel on THIS surface, not the navigation the
    // href advertises, and the report says which.
    expect(r.affordances.map((a) => a.effectClass)).toEqual(['reveal', 'reveal', 'reveal']);
    expect(r.affordances.every((a) => a.activation === 'hover')).toBe(true);
  });

  it('still names a nav item unmeasured when hovering reveals nothing either', async () => {
    const d = new ScriptedDriver([{ name: 'Docs', href: '/docs', effect: null, hoverEffect: null }]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances).toHaveLength(0);
    expect(r.unmeasured?.[0]?.reason).toMatch(/hovering it revealed nothing perceptible either/);
  });

  it('reloads before the hover, so the failed click cannot poison the rescue', async () => {
    // A rescue attempt that inherits the wreckage of the attempt it is
    // rescuing proves nothing: the click may have left an overlay that would
    // make the hover's effect measure as occluded.
    const d = new ScriptedDriver([{ name: 'Features', effect: null, hoverEffect: VISIBLE }]);
    await sweep({ driver: d, url });

    // One opening navigation, one before the click, one before the hover.
    expect(d.navigations).toBe(3);
  });

  it('says the driver cannot hover, rather than blaming the page', async () => {
    // "Nothing happened" and "nothing happened and I cannot hover" are
    // different claims, and only one of them is about the page.
    class NoHover extends ScriptedDriver {
      override hover = undefined as unknown as (s: string) => Promise<void>;
    }
    const d = new NoHover([{ name: 'Features', effect: null, hoverEffect: VISIBLE }]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances).toHaveLength(0);
    expect(r.unmeasured?.[0]?.reason).toMatch(/cannot hover/);
  });

  it('does not hover a control whose click already produced an effect', async () => {
    // The rescue is a fallback, not an extra measurement on every control. A
    // sweep that hovers everything doubles its runtime for nothing.
    const d = new ScriptedDriver([{ name: 'Open menu', effect: VISIBLE, hoverEffect: VISIBLE }]);
    await sweep({ driver: d, url });
    expect(d.hovers).toHaveLength(0);
  });

  it('rescues a menu that opens on hover and shuts again on the click', async () => {
    // Verified live 2026-08-27 by scripts/prove-hover.mjs. The sweep's click
    // moves the pointer on (opening the panel) and then presses (shutting it),
    // so the page looks untouched and the only trace is the class the handler
    // toggled — an invisible state change. Judged on that alone, a working
    // menu is a high-severity dead-affordance finding.
    const d = new ScriptedDriver([
      { name: 'Toggle', effect: null, stateChanged: ['span#toggleitem'], hoverEffect: VISIBLE },
    ]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances[0]?.stateFlip).toBeUndefined();
    expect(r.affordances[0]?.activation).toBe('hover');
  });

  it('still reports the state flip when hovering reveals nothing', async () => {
    // seatrial.io/install: a <summary> flips details.open while the content it
    // claims to disclose is already on screen in both states. Hovering a
    // <summary> reveals nothing, so the rescue declines and the finding — the
    // whole reason the state-flip check exists — survives the reordering.
    const d = new ScriptedDriver([
      { name: 'On Cursor or Codex instead?', role: 'summary', effect: null, stateChanged: ['details'] },
    ]);
    const r = await sweep({ driver: d, url });

    expect(d.hovers).toHaveLength(1);
    expect(r.affordances[0]?.stateFlip?.changed).toEqual(['details']);
  });
});

describe('a control that scrolls the page', () => {
  it('is proven, not reported as a dead affordance', async () => {
    // brazilnut.ai 2026-08-27. Its nav buttons scroll from 0 to ~1900px and
    // land the reader on the section they name. Every other probe here
    // compares an element to its former self, and a scroll changes none of
    // those — so this was three high-severity findings against three controls
    // that work perfectly.
    const d = new ScriptedDriver([{ name: 'Features', effect: null, scrollsTo: 1918 }]);
    const r = await sweep({ driver: d, url });

    expect(r.unmeasured ?? []).toHaveLength(0);
    expect(r.affordances).toHaveLength(1);
    expect(r.affordances[0]?.scrolled?.to).toBe(1918);
    expect(r.affordances[0]?.scrolled?.landedOn).toBe('Everything you need');
  });

  it('is checked BEFORE the state flip, because smooth scrolling flips a class', async () => {
    // lenis puts `lenis-scrolling` on <html> while it animates. Ask the
    // state-flip question first and a working button becomes a finding.
    const d = new ScriptedDriver([
      { name: 'Features', effect: null, scrollsTo: 1918, stateChanged: ['html'] },
    ]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances[0]?.stateFlip).toBeUndefined();
    expect(r.affordances[0]?.scrolled?.to).toBe(1918);
  });

  it('ignores a nudge too small for a person to have watched', async () => {
    // A sticky header settling is not a journey across the page.
    const d = new ScriptedDriver([
      { name: 'Inert', effect: null, scrollsTo: 12, stateChanged: ['details'] },
    ]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances[0]?.scrolled).toBeUndefined();
    expect(r.affordances[0]?.stateFlip?.changed).toEqual(['details']);
  });
});

describe('the hover rescue may only pass a control, never fail one', () => {
  it('falls back to the honest reason when the hover effect is imperceptible', async () => {
    // brazilnut.ai's two "Start Predicting" buttons are plain <a href="/signup">.
    // They promise to navigate and nothing else. Hovering one nudged something
    // by a few pixels, the finder returned it, the oracle measured 261x0 and
    // classified `zero-size` — and a working signup link became a
    // high-severity finding invented entirely by a speculative probe.
    const invisible = { ...(VISIBLE as Record<string, unknown>), visible: { width: 261, height: 0 } };
    const d = new ScriptedDriver([
      { name: 'Start Predicting', href: '/signup', effect: null, hoverEffect: invisible },
    ]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances).toHaveLength(0);
    expect(r.unmeasured?.[0]?.reason).toMatch(/navigates to \/signup/);
    expect(r.unmeasured?.[0]?.reason).toMatch(/nothing perceptible/);
  });

  it('still passes a control whose hover effect is genuinely on screen', async () => {
    const d = new ScriptedDriver([
      { name: 'Features', href: '/features', effect: null, hoverEffect: VISIBLE },
    ]);
    const r = await sweep({ driver: d, url });
    expect(r.affordances[0]?.activation).toBe('hover');
  });
});

describe('the scroll probe survives being a string inside a string', () => {
  it('collapses whitespace without eating every letter s', async () => {
    // A `\s` written inside a TypeScript template literal is not an escape —
    // it collapses to a bare `s`, so `/\s+/g` silently becomes `/s+/g` and the
    // landing text comes back as "everything you need to predict, under tand".
    // The probe still runs, still returns a string, and is wrong in a way no
    // type checker can see. Evaluating the real source is the only test that
    // catches it.
    const { SCROLL_STATE_SOURCE } = await import('../../src/prove/sweep.js');
    const doc = {
      documentElement: { scrollTop: 0 },
      elementFromPoint: () => ({ innerText: 'sessions   across\n  seas', textContent: '' }),
    };
    const run = new Function('window', 'document', `return (${SCROLL_STATE_SOURCE})();`) as (
      w: unknown,
      d: unknown,
    ) => { y: number; landedOn: string };

    const out = run({ scrollY: 0, innerWidth: 100, innerHeight: 100 }, doc);
    expect(out.landedOn).toBe('sessions across seas');
  });
});

describe('a smooth scroll is waited out, not photographed mid-flight', () => {
  it('reads the position after it stops moving', async () => {
    // brazilnut.ai's header nav travels ~1900px over about a second. Read
    // 120ms after the click it has moved a few pixels, lands under the
    // threshold, and three working controls fall through to UNKNOWN — while
    // the footer's anchor links, which jump instantly, are caught correctly.
    // A defect that depends on how fast the effect is comes and goes.
    class Animating extends ScriptedDriver {
      private reads = 0;
      override evaluate<T>(e: string): Promise<T> {
        if (probeNameOf(e) === 'scroll-state') {
          if (this.clicks.length === 0) return Promise.resolve({ y: 0, landedOn: '' } as T);
          // The real trace, measured on brazilnut.ai: nothing at all for the
          // first two readings, THEN motion. A settle loop that stops as soon
          // as two consecutive reads agree returns 0 right here and calls a
          // control that scrolls two thousand pixels a dead affordance.
          const track = [0, 0, 45, 1086, 1656, 1854, 1914, 1918, 1918];
          const y = track[Math.min(this.reads++, track.length - 1)] as number;
          return Promise.resolve({ y, landedOn: 'Everything you need' } as T);
        }
        return super.evaluate<T>(e);
      }
    }
    const d = new Animating([{ name: 'Features', effect: null }]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances).toHaveLength(1);
    expect(r.affordances[0]?.scrolled?.to).toBe(1918);
  });
});

describe('a hover style is not a menu', () => {
  it('refuses to pass a link on the strength of its own hover styling', async () => {
    // brazilnut.ai 2026-08-27: Pricing, Security, Log in and Get Started each
    // came back "measured (hover)" because an underline slid in under the
    // pointer. That says the link highlights. It says nothing about whether it
    // goes anywhere — and a false PASS is a finding quietly deleted.
    const d = new ScriptedDriver([
      { name: 'Pricing', href: '/pricing', effect: null, hoverEffect: VISIBLE, hoverEffectIsSelf: true },
    ]);
    const r = await sweep({ driver: d, url });

    expect(r.affordances).toHaveLength(0);
    expect(r.unmeasured?.[0]?.reason).toMatch(/navigates to \/pricing/);
  });

  it('still passes a panel that lives outside the trigger', async () => {
    const d = new ScriptedDriver([
      { name: 'Products', effect: null, hoverEffect: VISIBLE, hoverEffectIsSelf: false },
    ]);
    const r = await sweep({ driver: d, url });
    expect(r.affordances[0]?.activation).toBe('hover');
  });
});

describe('a state flip survives the hover rescue', () => {
  it('is still reported after a failed rescue reloaded the page', async () => {
    // The rescue navigates, and a navigation throws away every
    // data-gauntlet-pre attribute the marking wrote. Ask the state question
    // afterwards and it compares an unmarked document against nothing, finds
    // nothing anywhere, and reports "no state changed" about a page it never
    // looked at. Verified by hand on seatrial.io/install 2026-08-27: the
    // disclosure still flips details.open over a body at opacity 1 and height
    // 213 in both states, at the moment the sweep had gone quiet about it.
    const d = new ScriptedDriver([
      { name: 'On Cursor or Codex instead?', role: 'summary', effect: null, stateChanged: ['details'] },
    ]);
    const r = await sweep({ driver: d, url });

    expect(d.hovers).toHaveLength(1);
    expect(r.unmeasured ?? []).toHaveLength(0);
    expect(r.affordances[0]?.stateFlip?.changed).toEqual(['details']);
  });
});

describe('a control that can do something irreversible', () => {
  it('is refused and named, and the benign control beside it is still measured', async () => {
    // Measured 2026-08-27: the sweep pressed all 34 controls on brazilnut.ai
    // and every control on a signed-in dashboard at tryassay.ai, with no list
    // of any kind between it and them — and a click that will not land is
    // retried, so a "Delete account" would have been pressed twice.
    const d = new ScriptedDriver([
      { name: 'Delete account', effect: VISIBLE },
      { name: 'Open Calculator', effect: VISIBLE },
    ]);
    const r = await sweep({ driver: d, url });

    expect(d.clicks).toEqual(['[data-gauntlet-af="1"]']);
    expect(r.affordances.map((a) => a.name)).toEqual(['Open Calculator']);

    const refused = (r.unmeasured ?? []).find((u) => u.name === 'Delete account');
    expect(refused?.reason).toMatch(/refused to press it/);
    expect(refused?.reason).toMatch(/"delete"/);
    // Named, never dropped: the denominator still accounts for both controls,
    // so the review is inconclusive rather than reading clean.
    expect(r.affordanceCount).toBe(2);
    expect(r.affordances.length + (r.unmeasured?.length ?? 0)).toBe(2);
  });

  it('adds a caller pattern to the defaults instead of replacing them', async () => {
    // A caller who names their own dangerous button has told us about that
    // button. They have not declared the other thirty-five words safe.
    const d = new ScriptedDriver([
      { name: 'Fire the cannon', effect: VISIBLE },
      { name: 'Delete account', effect: VISIBLE },
      { name: 'Open Calculator', effect: VISIBLE },
    ]);
    const r = await sweep({ driver: d, url, avoid: ['fire the cannon'] });

    expect(d.clicks).toEqual(['[data-gauntlet-af="2"]']);
    const reasons = (r.unmeasured ?? []).map((u) => u.reason).join(' | ');
    expect(reasons).toMatch(/"fire the cannon"/);
    expect(reasons).toMatch(/"delete"/);
  });

  it('ignores a blank caller pattern rather than guarding the whole page', async () => {
    // An empty string compiles to a regex that matches every name. Left in, one
    // stray comma in a config array skips every control on the page and reports
    // a surface with nothing on it — which is the disguise this backend treats
    // as its most suspicious result.
    const d = new ScriptedDriver([{ name: 'Open Calculator', effect: VISIBLE }]);
    const r = await sweep({ driver: d, url, avoid: ['', '   '] });

    expect(d.clicks).toHaveLength(1);
    expect(r.affordances).toHaveLength(1);
  });

  it('presses it when the caller has switched the guard off', async () => {
    const d = new ScriptedDriver([{ name: 'Delete account', effect: VISIBLE }]);
    const r = await sweep({ driver: d, url, pressDestructive: true });

    expect(d.clicks).toEqual(['[data-gauntlet-af="0"]']);
    expect(r.affordances).toHaveLength(1);
    expect(r.unmeasured ?? []).toHaveLength(0);
  });

  it('refuses before the hover rescue, not after it', async () => {
    // The navigate branch reaches for the hover rescue before anything else
    // touches the control. A guard sitting next to driver.click would already
    // have rested the pointer on "Cancel subscription" and fired whatever
    // mouseenter is wired to it before deciding not to press.
    const d = new ScriptedDriver([
      { name: 'Cancel subscription', href: '/billing/cancel', effect: null, hoverEffect: VISIBLE },
    ]);
    const r = await sweep({ driver: d, url });

    expect(d.hovers).toHaveLength(0);
    expect(d.clicks).toHaveLength(0);
    expect(r.unmeasured?.[0]?.reason).toMatch(/"cancel"/);
  });

  it('matches on word boundaries, so a dropdown is not a DROP', async () => {
    // The blunt instrument has to be blunt in one direction only. A substring
    // test would take "Dropdown menu" out of the denominator on the strength of
    // four letters, and a guard that skips ordinary controls gets switched off.
    const d = new ScriptedDriver([{ name: 'Dropdown menu', effect: VISIBLE }]);
    const r = await sweep({ driver: d, url });

    expect(d.clicks).toHaveLength(1);
    expect(r.affordances).toHaveLength(1);
  });

  it('leaves a disabled destructive control as the refusal it already is', async () => {
    // The one place the guard deliberately does not apply. The page refuses
    // this control and says why, so nothing is pressed to measure it — guarding
    // it would delete a real verdict and shrink the denominator for no safety.
    const d = new ScriptedDriver([
      { name: 'Delete account', disabled: true, disabledReason: 'owners only' },
    ]);
    const r = await sweep({ driver: d, url });

    expect(d.clicks).toHaveLength(0);
    expect(r.affordances).toHaveLength(1);
    expect(r.affordances[0]?.effectClass).toBe('refuse');
    expect(r.affordances[0]?.refusedReason).toBe('owners only');
  });
});

describe('a control that ends the session', () => {
  it('is refused, because signing out invalidates every later measurement', async () => {
    // Found live on tryassay.ai's signed-in dashboard 2026-08-27: the sweep
    // pressed "Sign Out". Nothing was destroyed and it was still the worst
    // press of the run. The sweep re-navigates before every control, so from
    // that point every reload landed on a login page and every remaining
    // measurement described a different application than the one under review.
    // A guard that only asks "does this delete data" does not catch it.
    const d = new ScriptedDriver([
      { name: 'Sign Out', effect: VISIBLE },
      { name: 'Log out', effect: VISIBLE },
      { name: 'Reports', effect: VISIBLE },
    ]);
    const r = await sweep({ driver: d, url });

    expect(d.clicks).toHaveLength(1);
    expect(r.affordances.map((a) => a.name)).toEqual(['Reports']);
    const refused = (r.unmeasured ?? []).map((u) => u.name);
    expect(refused).toEqual(['Sign Out', 'Log out']);
  });
});
