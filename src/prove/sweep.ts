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
import { ORACLE_SOURCE, classify, type Perceptibility } from './oracle.js';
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
  | 'scroll-into-view'
  | 'scroll-state'
  | 'effect-within-trigger'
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

interface ScrollState {
  y: number;
  landedOn: string;
}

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
    // "Can a person see this?", not "does it occupy space?". A
    // visibility:hidden or opacity:0 element still has client rects, so a
    // rects-only test calls a closed menu panel visible, sees it still visible
    // after the reveal, and finds no effect at all. Measured 2026-08-27
    // against a CSS-only hover menu: the panel goes visibility:hidden;opacity:0
    // -> visible;opacity:1, which is how most tasteful menus animate, and the
    // sweep reported the trigger UNKNOWN. Same miss for a click-driven menu
    // built the same way — hover was only how it was noticed.
    var vis = 'hid';
    if (e.getClientRects().length > 0) {
      var cs0 = getComputedStyle(e);
      vis = (cs0.visibility === 'hidden' || Number(cs0.opacity) <= 0.05) ? 'hid' : 'vis';
    }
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
    // The same question the marking asked, asked the same way. Without it an
    // element recorded as 'hid' because it is visibility:hidden, and STILL
    // visibility:hidden, would be reported as newly appeared purely on the
    // strength of having a box.
    var csNow = getComputedStyle(e);
    if (csNow.visibility === 'hidden' || Number(csNow.opacity) <= 0.05) continue;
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

/**
 * Is the thing that changed the control itself, or part of it?
 *
 * Asked only on the hover path, and it is the difference between finding a
 * menu and finding a hover style. Nearly every link on the web changes its own
 * appearance under a pointer — an underline slides in, a colour deepens, an
 * arrow nudges — and none of that is evidence that the link works. Measured on
 * brazilnut.ai 2026-08-27: Pricing, Security, Log in and Get Started all came
 * back "measured (hover)" on the strength of their own hover styling, which
 * says a link highlights, not that it goes anywhere.
 *
 * A real menu is somewhere else in the document: a sibling panel, a portal at
 * the end of <body>. So an effect inside the trigger disqualifies the rescue.
 * The click path deliberately allows the opposite — a copy button that goes
 * COPY -> COPIED is itself the effect — because a press changing the control
 * IS the feedback, while a pointer changing it is just the cursor arriving.
 */
const EFFECT_WITHIN_TRIGGER_SOURCE = `(function (triggerSel) {
  var t = document.querySelector(triggerSel);
  var e = document.querySelector('[data-gauntlet-effect="1"]');
  if (!t || !e) return false;
  return e === t || t.contains(e);
})`;

const CLEAR_EFFECT_SOURCE = `(function () {
  var e = document.querySelector('[data-gauntlet-effect="1"]');
  if (e) e.removeAttribute('data-gauntlet-effect');
  return true;
})`;

const LOCATION_SOURCE = `(function () { return location.pathname + location.search; })`;

/**
 * Where the page is scrolled to, and what is in front of the reader there.
 *
 * Scroll is the perceptible effect the rest of this file cannot see. Every
 * other probe compares an element to its former self — mounted, hidden,
 * retitled, resized — and a scroll changes none of those: every element keeps
 * its size, its text and its visibility, and only the viewport moves.
 *
 * Measured on brazilnut.ai 2026-08-27, and it is the worst kind of miss. Its
 * nav buttons (Features, Integrations, Use Cases) scroll the page from 0 to
 * ~1900px and land the reader on the section they name. Nothing appeared, so
 * the effect finder returned null; `<html>` flips `lenis` to `lenis-scrolling`
 * while doing it, so the state-flip check fired; and three controls that work
 * perfectly were reported as high-severity dead affordances. A sweep that
 * invents defects gets switched off, and then it catches nothing at all.
 */
/**
 * Put the trigger where the click is about to put it, before the baseline is
 * read.
 *
 * The driver scrolls an element into view as part of clicking it, so a
 * baseline captured beforehand belongs to a different scroll position than the
 * one the click starts from. On a control near the foot of a long page that
 * gap is thousands of pixels, and every one of them would be attributed to the
 * click. Doing it here makes `from` the truth and leaves the driver's own
 * scroll-into-view with nothing left to do.
 */
const SCROLL_INTO_VIEW_SOURCE = `(function (s) {
  var e = document.querySelector(s);
  if (e) e.scrollIntoView({ block: 'center', inline: 'center' });
  return true;
})`;

export const SCROLL_STATE_SOURCE = `(function () {
  var y = window.scrollY || document.documentElement.scrollTop || 0;
  var mid = document.elementFromPoint(
    Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
  return {
    y: Math.round(y),
    landedOn: mid ? (mid.innerText || mid.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) : ''
  };
})`;

/**
 * Below this, it is a reflow or a sticky header settling, not a journey across
 * the page. Above it, a person watched the screen move.
 */
const SCROLL_THRESHOLD_PX = 40;
/** ~2.4s of settling: longer than any smooth scroll worth watching. */
const SCROLL_SETTLE_MS = 150;
const SCROLL_SETTLE_TRIES = 16;
/**
 * How long a control gets to start scrolling before we accept that it never
 * will. Measured motion began between 150ms and 300ms after the click; this is
 * paid only on the path where nothing visible happened, which is already the
 * suspicious one.
 */
const SCROLL_START_WINDOW_MS = 700;

const TRIGGER_TOP_SOURCE = `(function (sel) {
  var e = document.querySelector(sel);
  return e ? Math.round(e.getBoundingClientRect().top) : null;
})`;

/**
 * Names the sweep refuses to press.
 *
 * Everything else in this file is about measuring honestly. This is the one
 * part that is about not doing damage, and it was missing entirely: measured
 * 2026-08-27, the sweep pressed all 34 controls on brazilnut.ai and every
 * control on a signed-in dashboard at tryassay.ai without once asking what a
 * control does. There was no list of any kind. And a click that will not land
 * is retried once — so a "Delete account" it happened to enumerate would have
 * been pressed twice, against a live tenant, by a tool whose whole claim is
 * that it is safe to point at a running application.
 *
 * Matching is word-boundary and case-insensitive against the accessible name,
 * because the name is all the sweep knows about a control before pressing it.
 * That is a blunt instrument on purpose: it cannot tell the "Cancel" that
 * closes a dialog from the "Cancel" that ends a subscription, and it does not
 * try. The two costs are not the same size. A false positive is one control
 * named in `unmeasured` with a one-line reason, which a human overrules in
 * seconds; a false negative is an email sent, a row gone, or a card charged,
 * and nobody overrules that.
 *
 * Grouped by what pressing one costs:
 *   data that does not come back   delete remove destroy wipe drop overwrite
 *                                  terminate reset restore
 *   money that leaves              pay charge buy purchase checkout refund
 *                                  transfer withdraw
 *   something a person receives    send resend publish unpublish submit
 *   access, ended                  deactivate disable cancel revoke unsubscribe
 *                                  disconnect unlink uninstall archive
 *   a decision that is one-way     approve reject decline merge confirm
 *   the session itself             sign out signout log out logout
 *
 * That last group is the one this list was missing, and a live run found it:
 * sweeping tryassay.ai's signed-in dashboard 2026-08-27, the sweep pressed
 * "Sign Out". Nothing was destroyed, and it was still the worst press of the
 * run — the sweep re-navigates before every single control, so from that point
 * on every reload landed on a login page and every remaining measurement was
 * taken against a different application than the one under review. A guard
 * that only asks "does this delete data" misses it, because ending the session
 * costs nothing except the truth of everything measured afterwards.
 *
 * `confirm` is the deliberate over-reach: it is the second half of every
 * destructive dialog and of every harmless one, and the name cannot say which
 * question it answers. `resend` and `unpublish` are here because word-boundary
 * matching cannot reach them from `send` and `publish` — the boundary that
 * saves "Dropdown" from `drop` also hides "Resend invoice" from `send`.
 *
 * The limit worth stating: it reads the name and nothing else. A link labelled
 * "Manage" whose href is /account/delete is not caught, and no list of names
 * can catch it.
 */
export const DESTRUCTIVE_PATTERNS: readonly string[] = [
  'delete', 'remove', 'destroy', 'wipe', 'drop', 'overwrite', 'terminate', 'reset', 'restore',
  'pay', 'charge', 'buy', 'purchase', 'checkout', 'refund', 'transfer', 'withdraw',
  'send', 'resend', 'publish', 'unpublish', 'submit',
  'deactivate', 'disable', 'cancel', 'revoke', 'unsubscribe', 'disconnect', 'unlink',
  'uninstall', 'archive',
  'approve', 'reject', 'decline', 'merge', 'confirm',
  'sign out', 'signout', 'log out', 'logout',
];

/**
 * Which pattern a name matches, or null.
 *
 * `\b` is attached only where the pattern's own edge is a word character, so a
 * caller-supplied pattern that begins or ends in punctuation still matches
 * something rather than nothing. Everything is escaped first: `avoid` arrives
 * from a config file, and a stray `(` in it has to be a bracket rather than an
 * unterminated group that throws in the middle of a sweep.
 *
 * Blank patterns are dropped. An empty string compiles to a regex that matches
 * every name, which would guard the entire page while looking like a typo — and
 * a guard that silently skips everything reports a page with no controls, which
 * this backend already treats as the most suspicious result there is.
 */
export function destructivePattern(name: string, extra: readonly string[] = []): string | null {
  for (const p of [...DESTRUCTIVE_PATTERNS, ...extra]) {
    const pattern = p.trim();
    if (pattern === '') continue;
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const left = /^\w/.test(pattern) ? '\\b' : '';
    const right = /\w$/.test(pattern) ? '\\b' : '';
    if (new RegExp(`${left}${escaped}${right}`, 'i').test(name)) return pattern;
  }
  return null;
}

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
  /**
   * Extra control names to refuse, ADDED to `DESTRUCTIVE_PATTERNS` and never
   * replacing them. A caller who knows their own app has a "Fire the cannon"
   * button has told us about that button; they have not thereby declared the
   * other thirty-five words safe, and reading their list as a replacement would
   * turn one piece of local knowledge into a silently disarmed guard.
   */
  avoid?: readonly string[];
  /**
   * Press the guarded controls anyway. Default false, and the default is the
   * point — this exists for a throwaway staging tenant nobody minds losing,
   * where the guard is the only thing standing between the sweep and the
   * controls most worth measuring.
   *
   * It is not recorded in the report, because `ProveReport` has nowhere honest
   * to record it: every field there is a claim about a control, and this is a
   * claim about the run. Faking one by pushing a synthetic entry into
   * `unmeasured` would inflate the denominator the rest of this file exists to
   * keep true.
   */
  pressDestructive?: boolean;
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

    // The last point at which nothing has been done to this control yet.
    //
    // Everything below here touches it: the navigate branch hovers it, and the
    // measured path marks the page and clicks for real. So the question "should
    // this be pressed at all" has to be answered here, above all of it — a
    // guard that ran next to `driver.click` would already have rested the
    // pointer on "Cancel subscription" and fired whatever mouseenter is wired
    // to it.
    //
    // Checked BELOW the disabled branch on purpose, and that is the one place
    // it deliberately does not apply. A control the page itself refuses cannot
    // be fired, so measuring its perceptibility presses nothing; guarding it
    // would delete a real verdict — a visible refusal is a design decision this
    // sweep is supposed to confirm — and shrink the denominator for no safety.
    const avoided = opts.pressDestructive === true ? null : destructivePattern(a.name, opts.avoid);
    if (avoided !== null) {
      unmeasured.push({
        selector: a.selector,
        role: a.role,
        name: a.name,
        reason:
          `refused to press it: the name matches the destructive pattern "${avoided}". ` +
          'The sweep presses for real, against the running application, and retries once when a ' +
          'click will not land — so this control would have fired twice. It is named here rather ' +
          'than dropped, because an unpressed control and a passing one must never read alike. ' +
          'Set prove.pressDestructive to sweep it anyway.',
      });
      continue;
    }

    if (effectClass === 'navigate' && opts.followNavigation !== true) {
      // Before naming it unmeasured, ask the other question. A top-level nav
      // item is an <a href> that ALSO opens a mega-menu on mouseenter, and the
      // menu is a real, measurable effect on this very surface. Reporting
      // "navigates away, not measured" on a control whose visible job is to
      // open a panel in front of you is a false unmeasured — it shrinks the
      // denominator on exactly the controls a marketing site has most of.
      // Measured on brazilnut.ai: Features, Integrations and Use Cases.
      const hovered = await hoverRescue(driver, reload, a.selector);
      if (hovered !== null) {
        affordances.push({
          selector: a.selector,
          role: a.role,
          name: a.name,
          effectClass: 'reveal',
          activation: 'hover',
          ...(hovered.triggerTop !== null ? { triggerTop: hovered.triggerTop } : {}),
          measurement: hovered.measurement,
        });
        continue;
      }
      unmeasured.push({
        selector: a.selector,
        role: a.role,
        name: a.name,
        reason:
          `navigates to ${a.href ?? 'another location'}; following it would end this surface's sweep` +
          `${hoverRescueAvailable(driver) ? ' (hovering it revealed nothing perceptible either)' : ''}`,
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
    await driver.evaluate(probe('scroll-into-view', SCROLL_INTO_VIEW_SOURCE, a.selector));
    const scrollBefore = await settledScroll(driver, null);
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

    // Did the page move? Asked here — after the effect finder has run and
    // BEFORE its answer is used — because when both are true the scroll is the
    // effect and the element the finder picked is debris the scroll created.
    //
    // Measured on brazilnut.ai 2026-08-27, which fades sections in as they
    // scroll into view. Click "Features", the page travels 1918px, and a dozen
    // sections go from opacity 0 to opacity 1 on the way past. The finder does
    // what it is told and returns the largest of them — a section far below
    // the fold — the oracle measures it at `outside-viewport`, and a nav
    // button that works perfectly becomes a high-severity finding. Six of
    // them, on one page.
    //
    // Placed after the finder rather than before it for a second reason: the
    // finder takes a few hundred milliseconds to walk the document, and a
    // smooth scroll does not start until ~300ms after the click. Reading the
    // position before that walk sees a stationary page.
    const scrollNow = await driver.evaluate<ScrollState>(
      probe('scroll-state', SCROLL_STATE_SOURCE),
    );
    if (Math.abs((scrollNow?.y ?? 0) - (scrollBefore?.y ?? 0)) > SCROLL_THRESHOLD_PX) {
      const settled = await settledScroll(driver, scrollBefore?.y ?? 0);
      await driver.evaluate(probe('clear-effect', CLEAR_EFFECT_SOURCE));
      affordances.push({
        selector: a.selector,
        role: a.role,
        name: a.name,
        effectClass,
        ...(triggerTop !== null ? { triggerTop } : {}),
        scrolled: {
          from: scrollBefore?.y ?? 0,
          to: settled?.y ?? 0,
          ...(settled?.landedOn ? { landedOn: settled.landedOn } : {}),
        },
      });
      continue;
    }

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

      // Did the page move? Asked BEFORE the state-flip check, and the order is
      // the whole fix: a smooth-scroll library flips a class on <html> while
      // it scrolls, so a working scroll-to-section button trips the state-flip
      // check and is reported as a dead affordance. Scroll is a real,
      // large, perceptible effect and it has to be looked for first.
      const scrollAfter = await settledScroll(driver, scrollBefore?.y ?? 0);
      const moved = Math.abs((scrollAfter?.y ?? 0) - (scrollBefore?.y ?? 0));
      if (moved > SCROLL_THRESHOLD_PX) {
        affordances.push({
          selector: a.selector,
          role: a.role,
          name: a.name,
          effectClass,
          ...(triggerTop !== null ? { triggerTop } : {}),
          scrolled: {
            from: scrollBefore?.y ?? 0,
            to: scrollAfter?.y ?? 0,
            ...(scrollAfter?.landedOn ? { landedOn: scrollAfter.landedOn } : {}),
          },
        });
        continue;
      }

      // READ the state-flip evidence now, while the page still carries the
      // marking the click was measured against — and DECIDE with it further
      // down. The two have to be separated, because the hover rescue below
      // reloads the page, and a reload throws away every `data-gauntlet-pre`
      // attribute. Ask the state question after that and it inspects an
      // unmarked document, finds nothing anywhere, and reports "no state
      // changed" about a page it never compared to anything.
      //
      // That regression deleted the finding this whole check exists for.
      // seatrial.io/install still flips details.open on a disclosure whose
      // body sits at opacity 1 and height 213 in both states — verified by
      // hand 2026-08-27, at the moment the sweep had stopped reporting it.
      const flipped = await driver.evaluate<string[]>(probe('state-flip', STATE_FLIP_SOURCE));

      // Does it open on hover instead? Decided BEFORE the state flip, and the
      // order is a deliberate choice between two ways to be wrong.
      //
      // Judge on state first and a menu that opens on pointer-over and shuts
      // again on the press — a real and common shape — becomes a
      // high-severity dead-affordance finding, because the class it toggles on
      // the way shut is a state change nobody could see. Judge on hover first
      // and a genuinely dead control that happens to show a tooltip could be
      // passed on the strength of the tooltip.
      //
      // A false FAIL is worse than a missed one: a sweep that invents defects
      // gets switched off, and then it catches nothing at all. So hover wins,
      // the effect is labelled `hover` so no reader is misled about what
      // produced it, and the tooltip case is written down as a limitation
      // rather than traded for the worse error.
      const hovered = await hoverRescue(driver, reload, a.selector);
      if (hovered !== null) {
        affordances.push({
          selector: a.selector,
          role: a.role,
          name: a.name,
          effectClass,
          activation: 'hover',
          ...(hovered.triggerTop !== null ? { triggerTop: hovered.triggerTop } : {}),
          measurement: hovered.measurement,
        });
        continue;
      }

      // Nothing appeared on a click OR a hover. Whether that is a FAIL or an
      // honest UNKNOWN turns on one question: did the click do ANYTHING? If
      // state flipped and the user could not tell, that is not "we could not
      // measure it" — it is precisely the defect, and calling it unknown would
      // be the under-reporting this whole thing exists to stop.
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
        reason: hoverRescueAvailable(driver)
          ? 'nothing became visible and no state changed after a real click, and hovering it revealed nothing perceptible either; the effect could not be identified, so it is UNKNOWN rather than proven'
          : 'nothing became visible and no state changed after a real click; the effect could not be identified, so it is UNKNOWN rather than proven. This driver cannot hover, so a control that opens on mouseenter would look exactly like this',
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
 * Read the scroll position once it has stopped moving — and do not mistake
 * "has not started yet" for "is not going to".
 *
 * That mistake is the whole reason this function exists twice over. A
 * smooth-scroll library does not move on the click; it moves a beat later and
 * then eases in for a second or more. Measured on brazilnut.ai 2026-08-27,
 * clicking its header nav: 0px at 150ms, 45px at 300ms, 1086px at 600ms,
 * 1656px at 1000ms, 1914px at 2000ms.
 *
 * A settle loop that returns as soon as two consecutive reads agree therefore
 * returns 0 — it samples twice inside the first 400ms, sees no movement both
 * times, and calls the page stationary. Three working controls fell through to
 * UNKNOWN on exactly that. So movement away from the baseline has to be
 * observed before the two-equal-reads rule is allowed to apply at all, and
 * until it is, the loop keeps watching for a bounded window.
 */
async function settledScroll(driver: UiDriver, baselineY: number | null): Promise<ScrollState> {
  const read = (): Promise<ScrollState> =>
    driver.evaluate<ScrollState>(probe('scroll-state', SCROLL_STATE_SOURCE));

  let last = await read();
  // `null` baseline means "just tell me where it comes to rest" — used for the
  // baseline reading itself, which follows an instant scroll-into-view and has
  // no earlier position to have moved away from. Waiting out the start window
  // there would double the cost of every control in the sweep for nothing.
  let moving = baselineY === null || Math.abs((last?.y ?? 0) - baselineY) > 0;
  const startedBy = Date.now() + SCROLL_START_WINDOW_MS;

  for (let i = 0; i < SCROLL_SETTLE_TRIES; i++) {
    await new Promise((r) => setTimeout(r, SCROLL_SETTLE_MS));
    const next = await read();

    if (!moving) {
      if (Math.abs((next?.y ?? 0) - (baselineY as number)) > 0) {
        moving = true;
      } else if (Date.now() > startedBy) {
        // It had its chance to start and did not. The page is where it was.
        return next;
      }
      last = next;
      continue;
    }

    if (next?.y === last?.y) return next;
    last = next;
  }
  // Still easing when the budget ran out. The last reading is the closest
  // thing to the resting position available, and it is already far enough from
  // the baseline for the caller's threshold to be answered honestly.
  return last;
}

/**
 * Can this driver hover at all?
 *
 * Asked so the sweep can say WHICH kind of blind it is being. "Nothing
 * happened" and "nothing happened and I cannot hover" are different claims,
 * and only one of them is about the page.
 */
function hoverRescueAvailable(driver: UiDriver): boolean {
  return typeof driver.hover === 'function';
}

/**
 * The second question, asked only when the first one came back empty.
 *
 * A control that opens on `mouseenter` is invisible to a click-only sweep in
 * the worst way: it looks exactly like a dead handler. Two shapes produce it —
 * a top-level nav item that is an `<a href>` AND a mega-menu trigger, and a
 * trigger that opens on hover then toggles shut again on the click. Both are
 * everywhere on marketing sites and both would be reported as unmeasured.
 *
 * It reloads first, for the same reason every press does: the failed click may
 * have left the page in a state that would make the hover's effect
 * unmeasurable, and a rescue attempt that inherits the wreckage of the attempt
 * it is rescuing proves nothing.
 */
async function hoverRescue(
  driver: UiDriver,
  reload: () => Promise<void>,
  selector: string,
): Promise<{
  measurement: NonNullable<ProveReport['affordances'][number]['measurement']>;
  triggerTop: number | null;
} | null> {
  const hover = driver.hover?.bind(driver);
  if (hover === undefined) return null;

  await reload();
  const triggerTop = await driver.evaluate<number | null>(
    probe('trigger-top', TRIGGER_TOP_SOURCE, selector),
  );
  // Scroll it into view BEFORE marking the page, exactly as the click path
  // does. The driver scrolls to an element as part of reaching it, and on a
  // site with scroll-triggered fades that scroll is itself a large visible
  // change: sections at opacity 0 come to opacity 1 on the way past. Mark
  // first and every one of them is recorded as having appeared because of the
  // control. Measured on brazilnut.ai 2026-08-27 — footer links came back
  // "measured (hover)" on the strength of fades the sweep had caused itself,
  // which is a false PASS, and a false PASS is a finding quietly deleted.
  await driver.evaluate(probe('scroll-into-view', SCROLL_INTO_VIEW_SOURCE, selector));
  await settledScroll(driver, null);
  await driver.evaluate(probe('mark-before', MARK_BEFORE_SOURCE));

  try {
    await hover(selector);
  } catch {
    // A hover that cannot be delivered is not a finding about the page. The
    // caller falls back to naming the control unmeasured, which is the truth.
    return null;
  }

  const effectSelector = await driver.evaluate<string | null>(
    probe('find-effect', FIND_EFFECT_SOURCE, selector),
  );
  if (effectSelector === null) return null;

  // A hover that only changed the control's own appearance found a hover
  // style, not a menu, and proves nothing about what the control does.
  const withinTrigger = await driver.evaluate<boolean>(
    probe('effect-within-trigger', EFFECT_WITHIN_TRIGGER_SOURCE, selector),
  );
  if (withinTrigger) {
    await driver.evaluate(probe('clear-effect', CLEAR_EFFECT_SOURCE));
    return null;
  }

  const measurement = await measure(driver, effectSelector);
  await driver.evaluate(probe('clear-effect', CLEAR_EFFECT_SOURCE));

  // A rescue may only PASS a control. It may never fail one.
  //
  // This is the rule that keeps a speculative probe from manufacturing
  // defects, and it was learned the expensive way: brazilnut.ai's two "Start
  // Predicting" buttons are plain <a href="/signup">, which promise to
  // navigate and nothing else. Hovering one moved something by a few pixels,
  // the finder returned that as the effect, the oracle measured it at 261x0
  // and classified `zero-size`, and a working signup link became a
  // high-severity finding. The control never promised anything on hover.
  //
  // So an imperceptible hover result means the rescue simply did not apply,
  // and the caller falls back to the honest reason it already had.
  if (!classify(measurement as Perceptibility).perceptible) return null;
  return { measurement, triggerTop };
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
