/**
 * The backend seam. Everything provider-specific lives behind this interface —
 * the core never calls a model, and never learns what a model is.
 */
import type { ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';

export interface RawOutput {
  backend: string;
  model?: string;
  stdout: string;
  stderr: string;
  /** null when the backend is not a process. */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** The backend hit its output cap and the tail was discarded. */
  truncated: boolean;
  /**
   * Files the backend changed in the worktree, or null when mutation could not
   * be checked. "Gauntlet did not edit" must never be confused with "the
   * invoked agent could not edit".
   */
  mutatedFiles: string[] | null;
  /** Backend-level notes the report should carry (unverified preset, etc). */
  warnings?: readonly string[];
}

export interface Reviewer {
  readonly name: string;
  /**
   * True only when this backend's ruleIds are reproducible across runs — a
   * static analyzer or a formal checker. A model that invents a rule name each
   * time must leave this false (the default) so finding identity is derived
   * from code anchors instead.
   */
  readonly ruleIdsAreStable?: boolean;
  review(request: ReviewRequest, policy: StagePolicy): Promise<RawOutput>;
}

/**
 * A repair attempt after a parse/validation failure. Backends that cannot take
 * a second turn simply do not implement it.
 */
export interface RepairableReviewer extends Reviewer {
  repair(
    request: ReviewRequest,
    policy: StagePolicy,
    previous: { output: RawOutput; error: string },
  ): Promise<RawOutput>;
}

export function isRepairable(reviewer: Reviewer): reviewer is RepairableReviewer {
  return typeof (reviewer as RepairableReviewer).repair === 'function';
}
