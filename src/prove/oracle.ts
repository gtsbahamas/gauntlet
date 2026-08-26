/**
 * The perceptibility oracle.
 *
 * `prove-every-action` asks one question — after pressing a control, could a
 * human standing at the screen tell? Its original check was:
 *
 *     const r = el.getBoundingClientRect();
 *     inView: r.top >= 0 && r.top <= innerHeight
 *
 * which passes on things nobody can see. `display: none` returns an all-zero
 * rect, so `top` is 0, so `0 >= 0 && 0 <= 600` is true: an element that was
 * never rendered reports as in view. It also ignores width and height, ignores
 * the horizontal axis entirely, ignores opacity and visibility, ignores
 * ancestor clipping, and counts one pixel at the bottom edge as a full reveal.
 *
 * Every one of those is a way to press a control, measure it, and call it
 * proven while the user sees nothing.
 *
 * This module ships the replacement as a source string, because it has to run
 * inside the page. It is deliberately dependency-free, side-effect-free and
 * synchronous: it must not scroll, focus, or otherwise change what it measures.
 */

/**
 * The smallest visible extent, in CSS px, that still counts as showing the
 * thing. A 4px-tall strip of a full-width panel is thousands of square pixels
 * and cannot be read, so area is the wrong unit — extent in BOTH axes is the
 * right one. Elements genuinely smaller than this (a 16px icon) are judged
 * against their own size instead.
 */
export const MIN_LEGIBLE_EXTENT_PX = 12;
export const MIN_EFFECTIVE_OPACITY = 0.1;

/** What the in-page probe returns. Mirrored exactly by ORACLE_SOURCE. */
export interface Perceptibility {
  found: boolean;
  rect: { top: number; left: number; width: number; height: number };
  viewport: { width: number; height: number };
  /** Fraction of the element's own area that falls inside the viewport, 0..1. */
  visibleRatio: number;
  /** Visible area in CSS pixels after viewport and ancestor clipping. */
  visiblePx: number;
  /** Visible extent per axis after clipping — the units legibility actually depends on. */
  visible: { width: number; height: number };
  display: string;
  visibility: string;
  /** Opacity multiplied down the ancestor chain — a transparent parent hides a solid child. */
  effectiveOpacity: number;
  /** True when an ancestor's overflow clips the element out of its own box. */
  clippedByAncestor: boolean;
  /** True when something else paints on top at the centre of the visible region. */
  occludedBy: string | null;
  scrollY: number;
}

export type PerceptibilityVerdict =
  | 'perceptible'
  | 'not-rendered'
  | 'zero-size'
  | 'transparent'
  | 'clipped'
  | 'occluded'
  | 'outside-viewport'
  | 'sliver';

export interface OracleResult {
  verdict: PerceptibilityVerdict;
  perceptible: boolean;
  reason: string;
  measurement: Perceptibility;
}

/**
 * Classify a measurement. Pure, so it is unit-testable without a browser while
 * the measuring half is proven once against a real one.
 *
 * Order matters: report the FIRST reason a human could not see it, because that
 * is the one to fix. An element that is `display: none` is also zero-size and
 * also outside the viewport, and saying "outside the viewport" would send
 * someone to add a scroll that will never help.
 */
export function classify(m: Perceptibility): OracleResult {
  const r = (verdict: PerceptibilityVerdict, reason: string): OracleResult => ({
    verdict,
    perceptible: verdict === 'perceptible',
    reason,
    measurement: m,
  });

  if (!m.found) return r('not-rendered', 'no element matched the selector after the press');
  if (m.display === 'none') return r('not-rendered', 'display: none — never laid out');
  if (m.visibility === 'hidden' || m.visibility === 'collapse') {
    return r('not-rendered', `visibility: ${m.visibility}`);
  }
  if (m.rect.width <= 0 || m.rect.height <= 0) {
    return r('zero-size', `laid out at ${m.rect.width}x${m.rect.height} — occupies no space`);
  }
  if (m.effectiveOpacity < MIN_EFFECTIVE_OPACITY) {
    return r('transparent', `effective opacity ${m.effectiveOpacity} (self and ancestors)`);
  }
  if (m.clippedByAncestor && m.visiblePx <= 0) {
    return r('clipped', "clipped out of view by an ancestor's overflow");
  }
  if (m.visiblePx <= 0) {
    const where =
      m.rect.top > m.viewport.height
        ? `${Math.round(m.rect.top - m.viewport.height)}px below the fold`
        : m.rect.top + m.rect.height < 0
          ? `${Math.round(-(m.rect.top + m.rect.height))}px above the viewport`
          : m.rect.left + m.rect.width < 0
            ? `${Math.round(-(m.rect.left + m.rect.width))}px left of the viewport`
            : `${Math.round(m.rect.left - m.viewport.width)}px right of the viewport`;
    return r('outside-viewport', `rendered ${where}, and nothing scrolled to it`);
  }
  if (m.occludedBy !== null) {
    return r('occluded', `covered at its centre by ${m.occludedBy}`);
  }
  // Judge each axis against the element's own size, so a 16px icon is not
  // failed for being 16px while a 4px strip of a 40px panel is.
  const needH = Math.min(MIN_LEGIBLE_EXTENT_PX, m.rect.height);
  const needW = Math.min(MIN_LEGIBLE_EXTENT_PX, m.rect.width);
  if (m.visible.height < needH || m.visible.width < needW) {
    return r(
      'sliver',
      `only ${Math.round(m.visible.width)}x${Math.round(m.visible.height)} of a ` +
        `${Math.round(m.rect.width)}x${Math.round(m.rect.height)} element is on screen — ` +
        'an edge peeking in is not a reveal',
    );
  }
  return r(
    'perceptible',
    `${Math.round(m.visibleRatio * 100)}% on screen at y=${Math.round(m.rect.top)} of ${m.viewport.height}`,
  );
}

/** One line, in the units the user experiences. This becomes RuntimeEvidence.observed. */
export function describeMeasurement(m: Perceptibility, triggerTop?: number): string {
  const parts = [
    triggerTop === undefined ? null : `trigger y=${Math.round(triggerTop)}`,
    `effect y=${Math.round(m.rect.top)}`,
    `size ${Math.round(m.rect.width)}x${Math.round(m.rect.height)}`,
    `viewport ${m.viewport.width}x${m.viewport.height}`,
    `visible ${Math.round(m.visible.width)}x${Math.round(m.visible.height)} (${Math.round(m.visibleRatio * 100)}%)`,
    `opacity ${m.effectiveOpacity}`,
    m.clippedByAncestor ? 'clipped by ancestor' : null,
    m.occludedBy === null ? null : `occluded by ${m.occludedBy}`,
    `scrollY ${m.scrollY}`,
  ].filter((p): p is string => p !== null);
  return parts.join(', ');
}

/**
 * The probe, as source to evaluate in the page. Takes a CSS selector, returns a
 * `Perceptibility`. Measures only — it never scrolls, focuses or mutates,
 * because a probe that changes the page has measured a different page.
 */
export const ORACLE_SOURCE = `(function (sel) {
  var el = document.querySelector(sel);
  var vw = window.innerWidth, vh = window.innerHeight;
  var blank = {
    found: false,
    rect: { top: 0, left: 0, width: 0, height: 0 },
    viewport: { width: vw, height: vh },
    visibleRatio: 0, visiblePx: 0, visible: { width: 0, height: 0 },
    display: 'none', visibility: 'hidden', effectiveOpacity: 0,
    clippedByAncestor: false, occludedBy: null, scrollY: window.scrollY
  };
  if (!el) return blank;

  var cs = getComputedStyle(el);
  var r = el.getBoundingClientRect();

  // Opacity is multiplicative down the tree: a solid child of a transparent
  // parent is invisible, and the child's own computed opacity says 1.
  var op = 1, n = el;
  while (n && n.nodeType === 1) {
    var o = parseFloat(getComputedStyle(n).opacity);
    if (!isNaN(o)) op *= o;
    n = n.parentElement;
  }

  // Intersect with the viewport AND with every clipping ancestor. An element
  // inside an overflow:hidden box that has scrolled past is invisible even
  // though its own rect sits happily inside the viewport.
  var box = { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
  var clipped = false;
  var a = el.parentElement;
  while (a && a.nodeType === 1) {
    var acs = getComputedStyle(a);
    var ox = acs.overflowX, oy = acs.overflowY;
    if (ox !== 'visible' || oy !== 'visible') {
      var ar = a.getBoundingClientRect();
      var nt = Math.max(box.top, ar.top), nl = Math.max(box.left, ar.left);
      var nr = Math.min(box.right, ar.right), nb = Math.min(box.bottom, ar.bottom);
      if (nt !== box.top || nl !== box.left || nr !== box.right || nb !== box.bottom) clipped = true;
      box = { top: nt, left: nl, right: nr, bottom: nb };
    }
    a = a.parentElement;
  }
  var vt = Math.max(box.top, 0), vl = Math.max(box.left, 0);
  var vb = Math.min(box.bottom, vh), vr = Math.min(box.right, vw);
  var vwPx = Math.max(0, vr - vl), vhPx = Math.max(0, vb - vt);
  var visiblePx = vwPx * vhPx;
  var ownPx = Math.max(0, r.width) * Math.max(0, r.height);

  // Occlusion: ask the browser what actually paints at the centre of whatever
  // part of the element is on screen. A DOM diff cannot see a modal backdrop.
  var occludedBy = null;
  if (visiblePx > 0 && cs.display !== 'none' && cs.visibility === 'visible') {
    var top = document.elementFromPoint(vl + vwPx / 2, vt + vhPx / 2);
    if (top && top !== el && !el.contains(top) && !top.contains(el)) {
      occludedBy = top.tagName.toLowerCase() +
        (top.id ? '#' + top.id : '') +
        (top.className && typeof top.className === 'string' && top.className.trim()
          ? '.' + top.className.trim().split(/\\s+/).join('.') : '');
    }
  }

  return {
    found: true,
    rect: { top: r.top, left: r.left, width: r.width, height: r.height },
    viewport: { width: vw, height: vh },
    visibleRatio: ownPx > 0 ? visiblePx / ownPx : 0,
    visiblePx: visiblePx,
    visible: { width: vwPx, height: vhPx },
    display: cs.display,
    visibility: cs.visibility,
    effectiveOpacity: Math.round(op * 1000) / 1000,
    clippedByAncestor: clipped,
    occludedBy: occludedBy,
    scrollY: window.scrollY
  };
})`;

/** The check this replaces. Kept so the fixture run can show the difference. */
export const NAIVE_SOURCE = `(function (sel) {
  var el = document.querySelector(sel);
  if (!el) return { inView: false };
  var r = el.getBoundingClientRect();
  return { top: Math.round(r.top), viewport: window.innerHeight,
           inView: r.top >= 0 && r.top <= window.innerHeight };
})`;
