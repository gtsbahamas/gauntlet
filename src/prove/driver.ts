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
 * Four methods. Anything that can navigate, evaluate a string of JS, and click
 * a selector can be a driver: Chrome over CDP, an existing cmux session, a
 * remote grid. The algorithm above it never learns which.
 */
export interface UiDriver {
  readonly name: string;
  goto(url: string): Promise<void>;
  /** Evaluate an expression in the page and return its JSON value. */
  evaluate<T>(expression: string): Promise<T>;
  /** A real click at the element's position — not a synthetic dispatchEvent. */
  click(selector: string): Promise<void>;
  close(): Promise<void>;
}

export class DriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriverError';
  }
}
