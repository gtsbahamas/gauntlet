/**
 * The verify backend: findings that come from resolving and running, not from
 * reading.
 *
 * Gauntlet's other code backends (`cli`, `assay`) hand source to a model and
 * ask what it thinks. That is useful and it is also the weaker half of an
 * asymmetry: the model reviewing the code is the same class of thing that
 * wrote the code, carrying the same forgotten constraints and the same
 * confident wrong priors. Measured on the hosted Assay transport 2026-08-26 —
 * two calls over byte-identical source returned 14 claims and 12, with
 * per-request claim ids that finding identity cannot key on.
 *
 * This backend answers a narrower set of questions and answers them the same
 * way every time, because a resolver, a compiler and a coverage instrument are
 * not opinions. It declares `ruleIdsAreStable`, and unlike an LLM backend it
 * can mean it.
 *
 * It does NOT declare `emitsRuntimeEvidence`, and should not: its findings are
 * anchored in real lines of real files, which is exactly the evidence the
 * runner already validates against the bundle. Runtime evidence is the escape
 * hatch for defects that live in no single line, and an oracle that can cite a
 * line has no business using it.
 */
import { SCHEMA_VERSION, type RawFinding } from '../core/schema.js';
import { ConfigError } from '../core/errors.js';
import type { CodeOracle, OracleContext, OracleResult } from '../verify/oracle.js';
import { oracleCrashed } from '../verify/oracle.js';
import type { ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';
import type { RawOutput, Reviewer } from './types.js';

export interface VerifyOptions {
  repoRoot: string;
  /**
   * Which oracles to run, in order. Injected rather than imported so the set is
   * a decision the caller makes and a test can replace wholesale.
   */
  oracles: readonly CodeOracle[];
}

export class VerifyReviewer implements Reviewer {
  readonly name = 'verify';
  /**
   * True, and meant. Every rule id below comes from a fixed, declared set —
   * `resolve/unknown-module`, `build/typecheck-failed` — and the same repository
   * in the same state produces the same one every run. That is the property
   * that lets the verdict memory key on the rule instead of on a code anchor,
   * so a dismissal survives the surrounding code moving.
   */
  readonly ruleIdsAreStable = true;

  constructor(private readonly opts: VerifyOptions) {}

  async review(request: ReviewRequest, policy: StagePolicy): Promise<RawOutput> {
    const started = Date.now();
    if (this.opts.oracles.length === 0) {
      throw new ConfigError(
        'the verify backend has no oracles enabled; set verify.oracles to at least one of ' +
          'resolve, build, coverage — a backend with nothing to check would report clean on everything',
      );
    }

    const findings: RawFinding[] = [];
    const warnings: string[] = [];
    let unreportable = 0;
    let mayMutate = false;

    // Deliberately sequential. Two oracles that each shell out to a typechecker
    // on the same worktree are two typecheckers competing for the same CPU and
    // the same build cache, and the stage budget is shared. Wall clock here is
    // dominated by whichever one runs the test suite, which parallelism does
    // not help.
    for (const oracle of this.opts.oracles) {
      const ctx: OracleContext = {
        repoRoot: this.opts.repoRoot,
        // Paths, not the bundle's contents. The bundle is capped and can be
        // truncated; an oracle resolves and runs against the real worktree,
        // where the file is whole. Deleted files are dropped — there is
        // nothing on disk to resolve, compile or cover.
        files: request.bundle.files.filter((f) => f.status === 'present').map((f) => f.path),
        timeoutMs: policy.timeoutMs,
      };

      let result: OracleResult;
      try {
        result = await oracle.run(ctx);
      } catch (err) {
        // An oracle that threw checked nothing, and "checked nothing" must
        // never arrive as "found nothing".
        result = oracleCrashed(oracle.name, err);
      }

      for (const f of result.findings) {
        if (!oracle.ruleIds.includes(f.ruleId ?? '')) {
          // An undeclared id is a typo or a drifted oracle, and either way it
          // is an id nobody can dismiss reliably. Refuse it as a gap rather
          // than let it into the memory.
          unreportable += 1;
          warnings.push(
            `${oracle.name} oracle emitted the undeclared rule id ${JSON.stringify(f.ruleId)}; ` +
              `declared ids are ${oracle.ruleIds.join(', ')}. Dropped, and counted as unchecked.`,
          );
          continue;
        }
        findings.push(f);
      }

      if (result.mayMutate === true) mayMutate = true;
      unreportable += result.unchecked.length;
      for (const u of result.unchecked) {
        warnings.push(`not checked by ${oracle.name}: ${u.what} — ${u.why}`);
      }
      warnings.push(...result.warnings);
    }

    return {
      backend: this.name,
      stdout: JSON.stringify({ schemaVersion: SCHEMA_VERSION, findings }),
      stderr: '',
      exitCode: 0,
      timedOut: false,
      durationMs: Date.now() - started,
      truncated: false,
      // Resolving and reading cannot write. Running a project's `build` script
      // can, and does — that script exists to produce an artifact. So this is
      // `[]` only when nothing that might write was run, and `null`
      // ("could not check", which the runner warns about) when something was.
      // Reporting `[]` unconditionally would be a false statement to the one
      // gate that enforces "a reviewer does not write".
      mutatedFiles: mayMutate ? null : [],
      warnings,
      unreportableFindings: unreportable,
    };
  }
}
