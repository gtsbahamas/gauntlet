/**
 * The exit-code contract. Stable, documented, and the only thing CI reads.
 *
 *   0 = clean or non-blocking result according to the invoking policy
 *   1 = blocking findings
 *   2 = inconclusive / operational failure
 *   3 = invalid invocation or configuration
 *
 * A stop-hook configured to be non-blocking may return 0 on an inconclusive
 * review. It may NOT rewrite the report to `clean` — the report still says
 * inconclusive, and the JSON still carries the errors.
 */
import {
  EXIT_BLOCKED,
  EXIT_INCONCLUSIVE,
  EXIT_OK,
  type ExitCode,
} from '../core/errors.js';
import { isBlocking, type StagePolicy } from '../core/policy.js';
import type { Report } from '../core/schema.js';

export function exitCodeForReport(report: Report, policy: StagePolicy): ExitCode {
  // Order matters. CI has to tell four things apart: clean, blocking findings,
  // an inconclusive review, and a bad configuration. Real blocking findings are
  // the most actionable signal, so they claim exit 1 even when something else
  // in the same run was also unreadable. An inconclusive review with nothing
  // actionable in it is exit 2 - "the reviewer failed", not "your code is bad".
  if (report.findings.some((f) => isBlocking(f, policy.blockingSeverity))) return EXIT_BLOCKED;
  if (report.reviewOutcome === 'inconclusive') {
    return policy.inconclusiveBehavior === 'pass' ? EXIT_OK : EXIT_INCONCLUSIVE;
  }
  return report.gateDecision === 'block' ? EXIT_BLOCKED : EXIT_OK;
}

export { EXIT_OK, EXIT_BLOCKED, EXIT_INCONCLUSIVE };
export { EXIT_INVALID_USAGE } from '../core/errors.js';
export type { ExitCode };
