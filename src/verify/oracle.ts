/**
 * The code-oracle seam.
 *
 * An oracle answers a question about code by RUNNING or RESOLVING something,
 * never by reading it and forming an opinion. That distinction is the whole
 * reason this module exists, and it is worth stating plainly because the
 * alternative is the industry default:
 *
 *   A model that reviews code inherits the failure mode of the model that
 *   wrote it. Same context window, same forgotten constraints, same confident
 *   wrong priors. It is hallucination verifying hallucination, and it fails in
 *   the worst available direction — a fluent, well-argued finding about a
 *   defect that is not there. A false FAIL gets the tool switched off, and a
 *   tool that is switched off catches nothing at all.
 *
 * Generation is under-determined; discrimination is bounded. An oracle stays on
 * the bounded side: given this artifact and this claim, does the claim hold —
 * decided by a resolver, a compiler, or an instrumented run. That is why a
 * `verify` finding may set `ruleIdsAreStable`, which no LLM backend can
 * honestly claim: the same input produces the same rule id every time, so the
 * verdict memory can key on it.
 *
 * The prove backend is the same idea aimed at a browser. This is its sibling
 * for the repository.
 */
import type { RawFinding } from '../core/schema.js';

export interface OracleContext {
  repoRoot: string;
  /**
   * The files in scope for this stage. An oracle MAY look outside them —
   * resolving an import means reading the package it points at — but it should
   * only report findings anchored in these, or a pre-commit review starts
   * failing on code the commit never touched.
   */
  files: readonly string[];
  /** The stage's whole budget. An oracle that overruns it is a hung commit. */
  timeoutMs: number;
}

/**
 * Something the oracle could not check, and why.
 *
 * Not a courtesy field. An oracle that cannot run — no coverage output, no
 * typechecker installed, a file in a language it does not parse — and says
 * nothing is indistinguishable in a summary from an oracle that ran and found
 * nothing. That is the exact shape of a false clean, so every gap is counted
 * into `unreportableFindings` and the review comes back `inconclusive`.
 */
export interface Unchecked {
  /** What went unchecked, in the reader's terms. */
  what: string;
  /** Why, specifically enough to act on. */
  why: string;
}

export interface OracleResult {
  findings: RawFinding[];
  unchecked: Unchecked[];
  warnings: string[];
  /**
   * This oracle ran something that may have written to the worktree.
   *
   * Resolving imports and reading a coverage summary cannot; running a
   * project's `build` script emphatically can, because producing the
   * deployable artifact is the entire purpose of that script. The distinction
   * has to travel back out, because `RawOutput.mutatedFiles` is not a
   * formality — the runner refuses a review whose backend edited the worktree,
   * and a backend that ran a build while reporting `[]` would walk straight
   * past the one gate that enforces "a reviewer does not write".
   *
   * `null` there means "could not be checked", which the runner surfaces as a
   * warning. That is the honest answer here: this oracle knows a build might
   * have written, and does not know what.
   */
  mayMutate?: boolean;
}

export interface CodeOracle {
  /** Stable, lowercase, used as the config key and the rule-id prefix. */
  readonly name: string;
  /**
   * Every rule id this oracle can emit. Declared rather than discovered so the
   * set is reviewable, documentable, and testable — and so a typo in an emitted
   * id is a test failure rather than a finding nobody can dismiss twice.
   */
  readonly ruleIds: readonly string[];
  run(ctx: OracleContext): Promise<OracleResult>;
}

/** An oracle that blew up is a gap in coverage, never a pass. */
export function oracleCrashed(name: string, err: unknown): OracleResult {
  return {
    findings: [],
    unchecked: [
      {
        what: `everything the ${name} oracle would have checked`,
        why: `it threw: ${err instanceof Error ? err.message : String(err)}`,
      },
    ],
    warnings: [],
  };
}
