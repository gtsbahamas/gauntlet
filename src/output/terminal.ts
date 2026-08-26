/**
 * Terminal rendering. A presentation layer only — every fact shown here comes
 * from the JSON report, and nothing is softened on the way out. An inconclusive
 * review says "inconclusive" in the first line, because a gate that hides its
 * own failures is a gate nobody should trust.
 */
import { evidenceRange, isRuntimeEvidence, type Finding, type Report } from '../core/schema.js';

const SEVERITY_LABEL: Record<Finding['severity'], string> = {
  critical: 'CRITICAL',
  high: 'HIGH',
  medium: 'MEDIUM',
  low: 'LOW',
  info: 'INFO',
};

const OUTCOME_LABEL: Record<Report['reviewOutcome'], string> = {
  clean: 'clean',
  findings: 'findings',
  inconclusive: 'INCONCLUSIVE',
};

const GATE_LABEL: Record<Report['gateDecision'], string> = {
  pass: 'pass',
  block: 'BLOCK',
  warn: 'warn',
};

export interface TerminalOptions {
  verbose?: boolean;
  maxWarnings?: number;
}

export function renderTerminal(report: Report, options: TerminalOptions = {}): string {
  const maxWarnings = options.maxWarnings ?? (options.verbose === true ? Number.MAX_SAFE_INTEGER : 8);
  const lines: string[] = [];

  lines.push(
    `gauntlet ${report.stage} - ${OUTCOME_LABEL[report.reviewOutcome]} / gate ${GATE_LABEL[report.gateDecision]} ` +
      `(${report.backend}, ${report.durationMs}ms)`,
  );

  if (report.findings.length === 0 && report.errors.length === 0) {
    lines.push(
      report.suppressedFindingCount > 0
        ? `no new findings (${report.suppressedFindingCount} previously adjudicated)`
        : 'no findings',
    );
  }

  for (const finding of report.findings) {
    lines.push('');
    lines.push(`${SEVERITY_LABEL[finding.severity]}  ${finding.title}`);
    lines.push(
      `  ${evidenceRange(finding.evidence)}` +
        `  [${finding.ruleId}] ${finding.id}` +
        (finding.evidenceStatus === 'exact' ? '' : `  (evidence ${finding.evidenceStatus})`),
    );
    lines.push(`  ${finding.claim}`);
    if (finding.suggestion.trim() !== '') lines.push(`  fix: ${finding.suggestion}`);
    if (options.verbose === true) {
      // Runtime findings carry a measurement instead of a snippet; both are
      // "the raw thing behind the claim", so verbose prints whichever exists.
      const raw = isRuntimeEvidence(finding.evidence)
        ? finding.evidence.observed
        : finding.evidence.snippet;
      for (const rawLine of raw.split('\n')) {
        lines.push(`  | ${rawLine}`);
      }
    }
    lines.push(`  dismiss: gauntlet dismiss ${finding.id} --reason "..."`);
  }

  if (report.errors.length > 0) {
    lines.push('');
    for (const error of report.errors) lines.push(`error: ${error}`);
  }

  if (report.warnings.length > 0) {
    lines.push('');
    const shown = report.warnings.slice(0, maxWarnings);
    for (const warning of shown) lines.push(`warning: ${warning}`);
    if (report.warnings.length > shown.length) {
      lines.push(`warning: ...and ${report.warnings.length - shown.length} more (use --verbose)`);
    }
  }

  if (report.invalidFindingCount > 0) {
    lines.push('');
    lines.push(
      `${report.invalidFindingCount} finding(s) could not be validated against the reviewed code; ` +
        'this review is inconclusive, not clean.',
    );
  }

  return lines.join('\n');
}
