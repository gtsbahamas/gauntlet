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
  /**
   * Findings the backend located but could NOT emit — most often because their
   * evidence could not be grounded in the bundle, so citing them would mean
   * inventing a line.
   *
   * It exists because dropping them silently is a false clean. Measured
   * 2026-08-26: a hosted Assay run over a 177-line file returned one critical
   * FAIL and one PARTIAL, both unanchorable, and the report came back
   * `reviewOutcome: "clean"`, `gateDecision: "pass"`, exit 0 — with the losses
   * recorded only in prose warnings that no gate reads. The runner folds this
   * into `invalidFindingCount`, which is already the "we could not validate
   * what the reviewer said, so this is not evidence the code is fine" channel.
   */
  unreportableFindings?: number;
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
  /**
   * True only for a backend that actually RAN the software and measured it — a
   * browser prover, an instrumented harness. Such a backend may emit
   * `kind: 'runtime'` evidence, which Gauntlet cannot check against the file
   * bundle because the defect is a behaviour, not a line.
   *
   * It defaults false, and the runner rejects runtime evidence from any backend
   * that leaves it false. Without that gate, "I could not anchor this" becomes
   * the escape hatch from anchoring: a model that failed to ground a finding
   * would relabel it `runtime` and walk straight past the validator that exists
   * precisely to catch invented file paths.
   */
  readonly emitsRuntimeEvidence?: boolean;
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
