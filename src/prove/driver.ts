/**
 * The browser seam.
 *
 * Gauntlet drives a UI, but it does not ship a browser. That is the same
 * decision as BYO reviewer backend, for the same reason: a review harness with
 * a 300MB transitive dependency is a review harness nobody installs, and a
 * governed environment cannot approve it. What Gauntlet owns is the part with
 * the judgement in it — enumerate, declare, restore, press, measure, classify —
 * because that is where every miss this was built to fix actually lives.
 *
 * Four required methods. Anything that can navigate, evaluate a string of JS,
 * and click a selector can be a driver: Chrome over CDP, an existing cmux
 * session, a remote grid. The algorithm above it never learns which.
 *
 * `hover` is the one optional method, and optional on purpose. A driver that
 * cannot hover is not broken — it just cannot rescue a hover-activated control
 * from being reported UNKNOWN, and the sweep says so in the reason rather than
 * pretending the control was measured. Making it required would have forced
 * every existing driver and test double to grow a method they have no use for.
 */
export interface UiDriver {
  readonly name: string;
  goto(url: string): Promise<void>;
  /** Evaluate an expression in the page and return its JSON value. */
  evaluate<T>(expression: string): Promise<T>;
  /** A real click at the element's position — not a synthetic dispatchEvent. */
  click(selector: string): Promise<void>;
  /**
   * Move the pointer over the element and leave it there.
   *
   * Optional. Present so that a control which opens on `mouseenter` — every
   * desktop mega-menu ever built — can be measured instead of reported as
   * "nothing changed". A driver without it makes the sweep honest about the
   * gap rather than silently widening the denominator.
   */
  hover?(selector: string): Promise<void>;
  /** Type into the focused element. Optional: only the step runner needs it. */
  type?(selector: string, text: string): Promise<void>;
  close(): Promise<void>;
}

export class DriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriverError';
  }
}
