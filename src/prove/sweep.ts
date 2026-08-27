/**
 * The sweep: Gauntlet reviewing a UI.
 *
 * This is `prove-every-action` Phases 1-4 as code rather than as instructions
 * to a model, which matters because every one of the four ways it was observed
 * to miss is a discipline failure, not a knowledge failure:
 *
 *   never enumerated   -> the denominator is captured before anything is
 *                         pressed, and everything not measured is named
 *   called proven      -> the oracle decides, not a rect check
 *   re-reported        -> the report goes to the verdict memory
 *   never ran          -> it is a backend, so the four checkpoints reach it
 *
 * Two further defects, both found by running an ad-hoc version of this against
 * seatrial.io/install on 2026-08-26, are fixed here permanently rather than
 * left as advice a future run can forget: state is restored between presses,
 * and the trigger is never measured as a stand-in for the effect.
 */
import { ORACLE_SOURCE } from './oracle.js';
import { DriverError, type UiDriver } from './driver.js';
import type { ProveReport } from '../backends/prove.js';
import type { EffectClass } from '../core/schema.js';

/**
 * Every probe is tagged with what it is for.
 *
 * Without this they are indistinguishable: the affordance selector
 * (`[data-gauntlet-af="0"]`) is interpolated into the trigger, effect and
 * oracle expressions, so a driver inspecting the string sees the inventory
 * probe every time. Any driver that logs, caches, filters or replays what it
 * evaluates needs to know which probe it is being handed — and so does a test
 * double, which is how this was found.
 */
export type ProbeName =
  | 'inventory'
  | 'mark-before'
  | 'find-effect'
  | 'clear-effect'
  | 'state-flip'
  | 'location'
  | 'trigger-top'
  | 'oracle';

export function probe(name: ProbeName, source: string, arg?: unknown): string {
  const call = arg === undefined ? '()' : `(${JSON.stringify(arg)})`;
  return `/*gauntlet:probe=${name}*/(${source})${call}`;
}

/** Read the tag back off an expression. Drivers and test doubles use this. */
export function probeNameOf(expression: string): ProbeName | null {
  const m = /^\/\*gauntlet:probe=([a-z-]+)\*\//.exec(expression);
  return m === null ? null : (m[1] as ProbeName);
}

/** Between measurements while waiting for a transition to finish. */
const MEASURE_SETTLE_MS = 150;
/** ~1.5s of settling. Longer than any tasteful CSS transition, shorter than a wait a person notices. */
const MEASURE_SETTLE_TRIES = 10;

const AFFORDANCE_SELECTOR =
  'button, a[href], [role=button], [role=tab], [role=menuitem], [role=switch], [role=checkbox], summary, [onclick]';

interface Inventoried {
  idx: number;
  selector: string;
  role: string;
  name: string;
  href: string | null;
  disabled: boolean;
  disabledReason: string | null;
}

/**
 * Tag every affordance with a stable selector and read its accessible name.
 * Runs after every navigation, because a reload throws the tags away.
 */
const INVENTORY_SOURCE = `(function (sel) {
  var els = [].slice.call(document.querySelectorAll(sel));
  return els.map(function (e, i) {
    e.setAttribute('data-gauntlet-af', String(i));
    var name = (e.getAttribute('aria-label') || e.getAttribute('title') ||
                e.innerText || e.value || '').replace(/\\s+/g, ' ').trim();
    var disabled = e.disabled === true || e.getAttribute('aria-disabled') === 'true';
    return {
      idx: i,
      selector: '[data-gauntlet-af="' + i + '"]',
      role: e.getAttribute('role') || e.tagName.toLowerCase(),
      name: name.slice(0, 80),
      href: e.getAttribute('href'),
      disabled: disabled,
      // A refusal counts only when the user can SEE why. A control disabled
      // with nothing said is a dead end, not a refusal.
      disabledReason: disabled
        ? (e.getAttribute('title') || e.getAttribute('aria-description') ||
           e.getAttribute('data-reason') || null)
        : null
    };
  });
})`;

/**
 * Mark the page as it stands, so that after the press we can tell what is new
 * or newly visible. Both matter: a reveal may mount an element or may unhide
 * one that was always in the DOM.
 */
const MARK_BEFORE_SOURCE = `(function () {
  var all = [].slice.call(document.querySelectorAll('*'));
  all.forEach(function (e) {
    var r = e.getBoundingClientRect();
    var vis = e.getClientRects().length > 0 ? 'vis' : 'hid';
    // Signature, not just visibility: an effect is any perceptible change, and
    // the most common one on a real page is text swapping in place. Measured on
    // seatrial.io/install: the copy button goes COPY -> COPIED, mounts nothing,
    // hides nothing, and a newly-visible-elements-only finder calls it UNKNOWN.
    // The fourth field is state: attributes that encode a control's condition
    // without necessarily changing anything visible. A disclosure whose open
    // attribute flips while its content was already on screen is what this catches,
    // and it is invisible to every other field here.
    var st = [e.hasAttribute('open') ? '1' : '0',
              e.getAttribute('aria-expanded') || '',
              e.getAttribute('aria-selected') || '',
              e.getAttribute('aria-checked') || '',
              e.getAttribute('aria-pressed') || '',
              e.getAttribute('data-state') || '',
              e.className && typeof e.className === 'string' ? e.className : ''].join(',');
    e.setAttribute('data-gauntlet-pre',
      vis + '|' + (e.textContent || '').length + '|' +
      Math.round(r.width) + 'x' + Math.round(r.height) + '|' + st);
  });
  return all.length;
})`;

/**
 * The effect: the most noticeable perceptible change, in the order a person
 * registers one — something appeared, something now says a different thing,
 * something changed shape.
 *
 * All three are needed. Measured on seatrial.io/install: the copy button swaps
 * COPY -> COPIED, mounting nothing and hiding nothing, so a finder that only
 * looks for newly-visible elements reports UNKNOWN on a control that works.
 *
 * Returning null is still a real answer. The trigger is NEVER offered as a
 * fallback — a menu panel legitimately covers the button that opened it, so
 * measuring the trigger reports `occluded` on a control that works perfectly.
 * Measured on the same page, that shortcut produced two false findings of four.
 */
const FIND_EFFECT_SOURCE = `(function (triggerSel) {
  var trigger = document.querySelector(triggerSel);
  var all = [].slice.call(document.querySelectorAll('*'));

  function depth(e) { var d = 0; while (e.parentElement) { d++; e = e.parentElement; } return d; }
  function pick(e) { e.setAttribute('data-gauntlet-effect', '1'); return '[data-gauntlet-effect="1"]'; }

  var appeared = null, appearedArea = 0;
  var retitled = null, retitledDepth = -1;
  var resized = null, resizedDelta = 0;

  for (var i = 0; i < all.length; i++) {
    var e = all[i];
    if (e.getClientRects().length === 0) continue;
    // An ANCESTOR of the trigger is never the effect: its textContent changes
    // whenever any descendant's does, so it would swallow the real one. The
    // trigger ITSELF is eligible, and must be — a copy button that goes
    // COPY -> COPIED is a perceptible effect that happens nowhere else.
    if (trigger && e !== trigger && e.contains(trigger)) continue;

    var pre = e.getAttribute('data-gauntlet-pre');
    var r = e.getBoundingClientRect();
    var area = r.width * r.height;

    if (pre === null) {                      // mounted since the press
      if (area > appearedArea) { appearedArea = area; appeared = e; }
      continue;
    }
    var parts = pre.split('|');
    if (parts[0] === 'hid') {                // was in the DOM, now shown
      if (area > appearedArea) { appearedArea = area; appeared = e; }
      continue;
    }
    if (String((e.textContent || '').length) !== parts[1]) {
      // Deepest wins: every ancestor's textContent changed too, and the label
      // that actually swapped is the thing a person saw.
      var d = depth(e);
      if (d > retitledDepth) { retitledDepth = d; retitled = e; }
      continue;
    }
    var wh = (parts[2] || '').split('x');
    var dw = Math.abs(Math.round(r.width) - Number(wh[0] || 0));
    var dh = Math.abs(Math.round(r.height) - Number(wh[1] || 0));
    if (dw + dh > 8) {                       // ignore sub-pixel and hairline reflow
      if (dw + dh > resizedDelta) { resizedDelta = dw + dh; resized = e; }
    }
  }

  // Order is what a person notices first: something arrived, then something
  // said a different thing, then something changed shape.
  if (appeared) return pick(appeared);
  if (retitled) return pick(retitled);
  if (resized) return pick(resized);
  return null;
})`;

/**
 * Did anything change its STATE while changing nothing a person could see?
 *
 * This is `prove-every-action` shape 2, and it is the one shape that looks
 * identical to "the handler is dead" from outside. Found live on
 * seatrial.io/install: a <summary> labelled "On Cursor or Codex instead? →"
 * flips details.open, while the Cursor config block it claims to disclose was
 * already on screen at full opacity in both states. The promise was fulfilled
 * before the click, so the click cannot fulfil it.
 */
const STATE_FLIP_SOURCE = `(function () {
  var changed = [];
  var all = [].slice.call(document.querySelectorAll('*'));
  for (var i = 0; i < all.length && changed.length < 5; i++) {
    var e = all[i];
    var pre = e.getAttribute('data-gauntlet-pre');
    if (pre === null) continue;
    var parts = pre.split('|');
    if (parts.length < 4) continue;
    var st = [e.hasAttribute('open') ? '1' : '0',
              e.getAttribute('aria-expanded') || '',
              e.getAttribute('aria-selected') || '',
              e.getAttribute('aria-checked') || '',
              e.getAttribute('aria-pressed') || '',
              e.getAttribute('data-state') || '',
              e.className && typeof e.className === 'string' ? e.className : ''].join(',');
    if (st !== parts.slice(3).join('|')) {
      changed.push(e.tagName.toLowerCase() + (e.id ? '#' + e.id : ''));
    }
  }
  return changed;
})`;

const CLEAR_EFFECT_SOURCE = `(function () {
  var e = document.querySelector('[data-gauntlet-effect="1"]');
  if (e) e.removeAttribute('data-gauntlet-effect');
  return true;
})`;

const LOCATION_SOURCE = `(function () { return location.pathname + location.search; })`;

const TRIGGER_TOP_SOURCE = `(function (sel) {
  var e = document.querySelector(sel);
  return e ? Math.round(e.getBoundingClientRect().top) : null;
})`;

export interface SweepOptions {
  driver: UiDriver;
  url: string;
  /** The route as it should appear in evidence and identity. Defaults to the page's path. */
  route?: string;
  /**
   * Drive controls that navigate away. Off by default: following one ends the
   * sweep of THIS surface, and a half-swept surface reported as swept is the
   * failure this whole thing exists to stop. Off means they are named as
   * unmeasured, which is honest; it does not mean they vanish.
   */
  followNavigation?: boolean;
  /** Journey verdict, supplied by whoever drove Phase 5. */
  journey?: ProveReport['journey'];
  maxAffordances?: number;
}

function promiseFor(a: Inventoried): EffectClass {
  if (a.disabled) return 'refuse';
  if (a.href !== null && a.href !== '' && !a.href.startsWith('#')) return 'navigate';
  return 'reveal';
}

export async function sweep(opts: SweepOptions): Promise<ProveReport> {
  const { driver, url } = opts;

  const reload = async (): Promise<void> => {
    await driver.goto(url);
    await driver.evaluate(probe('inventory', INVENTORY_SOURCE, AFFORDANCE_SELECTOR));
  };

  await driver.goto(url);
  const inventory = await driver.evaluate<Inventoried[]>(probe('inventory', INVENTORY_SOURCE, AFFORDANCE_SELECTOR));
  if (!Array.isArray(inventory)) {
    throw new DriverError(`driver ${driver.name} returned no affordance inventory for ${url}`);
  }

  const route = opts.route ?? (await driver.evaluate<string>(probe('location', LOCATION_SOURCE)));

  // Phase 1: the denominator is fixed HERE, before anything is pressed, and
  // every later decision either measures one of these or names why it did not.
  const affordanceCount = inventory.length;
  const budget = opts.maxAffordances ?? affordanceCount;

  const affordances: ProveReport['affordances'] = [];
  const unmeasured: NonNullable<ProveReport['unmeasured']> = [];

  for (const a of inventory) {
    if (affordances.length + unmeasured.length >= budget) {
      unmeasured.push({
        selector: a.selector,
        ...(a.role !== '' ? { role: a.role } : {}),
        ...(a.name !== '' ? { name: a.name } : {}),
        reason: `sweep budget of ${budget} affordances reached before this one`,
      });
      continue;
    }

    const effectClass = promiseFor(a);

    // Phase 2: a control nobody can turn into a promise is a finding, not a
    // skip — but it is a UX finding, and this pass measures effects.
    if (a.name === '') {
      unmeasured.push({
        selector: a.selector,
        role: a.role,
        reason: 'no accessible name: the promise it makes cannot be stated, so the result cannot be judged',
      });
      continue;
    }

    if (a.disabled) {
      if (a.disabledReason === null) {
        unmeasured.push({
          selector: a.selector,
          role: a.role,
          name: a.name,
          reason: 'disabled with no stated reason — a dead end, not a refusal (prove-every-action Phase 2)',
        });
        continue;
      }
      await reload();
      affordances.push({
        selector: a.selector,
        role: a.role,
        name: a.name,
        effectClass: 'refuse',
        refusedReason: a.disabledReason,
        measurement: await measure(driver, a.selector),
      });
      continue;
    }

    if (effectClass === 'navigate' && opts.followNavigation !== true) {
      unmeasured.push({
        selector: a.selector,
        role: a.role,
        name: a.name,
        reason: `navigates to ${a.href ?? 'another location'}; following it would end this surface's sweep`,
      });
      continue;
    }

    // The cascade fix. One control's effect poisons every later measurement:
    // measured on seatrial.io/install, an opened menu's full-screen backdrop
    // made the next two controls report `occluded`, and half that run's
    // findings were the sweep's own doing. A sweep that manufactures false
    // FAILs gets switched off, and then it catches nothing at all.
    await reload();

    const triggerTop = await driver.evaluate<number | null>(
      probe('trigger-top', TRIGGER_TOP_SOURCE, a.selector),
    );
    await driver.evaluate(probe('mark-before', MARK_BEFORE_SOURCE));

    try {
      await driver.click(a.selector);
    } catch {
      // Retry once: handlers can be unwired for a moment after mount.
      try {
        await driver.click(a.selector);
      } catch (err) {
        unmeasured.push({
          selector: a.selector,
          role: a.role,
          name: a.name,
          reason: `a real click could not be delivered twice running: ${(err as Error).message}`,
        });
        continue;
      }
    }

    const effectSelector = await driver.evaluate<string | null>(
      probe('find-effect', FIND_EFFECT_SOURCE, a.selector),
    );

    if (effectSelector === null) {
      // Nothing became visible. That is not automatically a defect — it may
      // have navigated, mutated, or fired a request — but it is not a reveal
      // that this pass can measure, and calling it proven would be the exact
      // failure being fixed.
      const now = await driver.evaluate<string>(probe('location', LOCATION_SOURCE));
      if (now !== route) {
        unmeasured.push({
          selector: a.selector,
          role: a.role,
          name: a.name,
          reason: `navigated to ${now} instead of revealing anything on ${route}`,
        });
        continue;
      }

      // Nothing perceptible happened. Whether that is a FAIL or an honest
      // UNKNOWN turns on one question: did the click do ANYTHING? If state
      // flipped and the user could not tell, that is not "we could not
      // measure it" — it is precisely the defect, and calling it unknown
      // would be the under-reporting this whole thing exists to stop.
      const flipped = await driver.evaluate<string[]>(probe('state-flip', STATE_FLIP_SOURCE));
      if (Array.isArray(flipped) && flipped.length > 0) {
        affordances.push({
          selector: a.selector,
          role: a.role,
          name: a.name,
          effectClass,
          ...(triggerTop !== null ? { triggerTop } : {}),
          stateFlip: {
            changed: flipped,
            detail:
              `state changed on ${flipped.join(', ')} and nothing became visible, ` +
              'moved, or said anything different',
          },
        });
        continue;
      }

      unmeasured.push({
        selector: a.selector,
        role: a.role,
        name: a.name,
        reason:
          'nothing became visible and no state changed after a real click; the effect could not be identified, so it is UNKNOWN rather than proven',
      });
      continue;
    }

    const measurement = await measure(driver, effectSelector);
    await driver.evaluate(probe('clear-effect', CLEAR_EFFECT_SOURCE));

    affordances.push({
      selector: a.selector,
      role: a.role,
      name: a.name,
      effectClass,
      ...(triggerTop !== null ? { triggerTop } : {}),
      measurement,
    });
  }

  return {
    route,
    affordanceCount,
    affordances,
    unmeasured,
    ...(opts.journey !== undefined ? { journey: opts.journey } : {}),
  };
}

/**
 * Measure, and keep measuring until the number stops moving.
 *
 * A single reading taken a fixed delay after the press catches CSS transitions
 * mid-flight and reports them as defects. Measured on brazilnut.ai 2026-08-26:
 * a scroll-reveal section read `opacity 0.029` and classified `transparent`,
 * while at rest it is opacity 0 and fully revealed it is opacity 1. Neither
 * number is 0.029 — that was the fade, photographed halfway.
 *
 * A false FAIL is worse than a missed one. A sweep that invents defects gets
 * switched off, and then it catches nothing at all.
 */
async function measure(
  driver: UiDriver,
  selector: string,
): Promise<NonNullable<ProveReport['affordances'][number]['measurement']>> {
  type M = NonNullable<ProveReport['affordances'][number]['measurement']>;
  const read = (): Promise<M> => driver.evaluate<M>(probe('oracle', ORACLE_SOURCE, selector));
  const key = (m: M): string =>
    `${m.effectiveOpacity}|${Math.round(m.rect.top)}|${Math.round(m.rect.width)}x${Math.round(m.rect.height)}|${Math.round(m.visible.width)}x${Math.round(m.visible.height)}`;

  let last = await read();
  let lastKey = key(last);
  let stable = 0;

  for (let i = 0; i < MEASURE_SETTLE_TRIES; i++) {
    await new Promise((r) => setTimeout(r, MEASURE_SETTLE_MS));
    const next = await read();
    const nextKey = key(next);
    if (nextKey === lastKey) {
      stable++;
      if (stable >= 2) return next;
    } else {
      stable = 0;
    }
    last = next;
    lastKey = nextKey;
  }
  // Still moving. The last reading is the closest thing to the resting state
  // available, and the caller's verdict carries whatever it says.
  return last;
}
