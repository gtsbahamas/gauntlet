/**
 * Branch / CI trigger.
 *
 * Two renderers and a workflow. The renderers turn a Report into the two things
 * GitHub actually shows a reviewer: inline annotations on the changed lines of
 * the diff, and a job summary. Findings that live only in a run log are findings
 * nobody reads.
 *
 * Escaping follows the actions/toolkit convention (`escapeData` for the message,
 * `escapeProperty` for `key=value` properties). Getting it wrong degrades an
 * annotation's rendering; it cannot corrupt the review, which is why the JSON
 * report — not this file — remains the machine-readable output.
 */
import { isBlocking, type StagePolicy } from '../core/policy.js';
import {
  evidenceLocation,
  evidenceRange,
  isRuntimeEvidence,
  type Finding,
  type Report,
} from '../core/schema.js';

export type AnnotationLevel = 'error' | 'warning' | 'notice';

/** Message body: percent first, or it would double-escape the others. */
function escapeData(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Property values additionally escape the delimiters of the command itself. */
function escapeProperty(value: string): string {
  return escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function annotationLevel(finding: Finding, policy: StagePolicy): AnnotationLevel {
  if (isBlocking(finding, policy.blockingSeverity)) return 'error';
  return finding.severity === 'info' ? 'notice' : 'warning';
}

/**
 * One workflow command per finding. The message carries the claim, the fix and
 * the dismissal id, because an annotation the reader cannot act on just moves
 * the argument somewhere else.
 */
export function renderAnnotation(finding: Finding, policy: StagePolicy): string {
  const level = annotationLevel(finding, policy);
  // A runtime finding has no file to annotate. GitHub attaches a file-less
  // annotation to the workflow run instead of to a line, which is the honest
  // rendering: pointing it at the JSX that renders the control would blame a
  // line that is not wrong. The location still reaches the reader in the body.
  const props = (
    isRuntimeEvidence(finding.evidence)
      ? [`title=${escapeProperty(`gauntlet ${finding.severity}: ${finding.title}`)}`]
      : [
          `file=${escapeProperty(finding.evidence.file)}`,
          `line=${finding.evidence.startLine}`,
          `endLine=${finding.evidence.endLine}`,
          `title=${escapeProperty(`gauntlet ${finding.severity}: ${finding.title}`)}`,
        ]
  ).join(',');

  const body = [
    finding.claim,
    finding.suggestion.trim() === '' ? '' : `fix: ${finding.suggestion}`,
    `rule: ${finding.ruleId}`,
    finding.evidenceStatus === 'exact' ? '' : `evidence: ${finding.evidenceStatus}`,
    `dismiss: gauntlet dismiss ${finding.id} --reason "..."`,
  ]
    .filter((line) => line !== '')
    .join('\n');

  return `::${level} ${props}::${escapeData(body)}`;
}

export function renderAnnotations(report: Report, policy: StagePolicy): string {
  const lines = report.findings.map((f) => renderAnnotation(f, policy));

  // Errors are not attached to a file: an inconclusive review is a fact about
  // the run, not about a line of code. Without this, a review that failed
  // outright would annotate nothing and read as a clean pass.
  for (const error of report.errors) {
    lines.push(`::error title=${escapeProperty('gauntlet: review error')}::${escapeData(error)}`);
  }

  return lines.join('\n');
}

const OUTCOME_ICON: Record<Report['reviewOutcome'], string> = {
  clean: '✅',
  findings: '⚠️',
  inconclusive: '❓',
};

/** Markdown for `$GITHUB_STEP_SUMMARY`. */
export function renderJobSummary(report: Report): string {
  const lines: string[] = [
    `## ${OUTCOME_ICON[report.reviewOutcome]} Gauntlet — ${report.stage}`,
    '',
    `**Outcome:** \`${report.reviewOutcome}\` · **Gate:** \`${report.gateDecision}\` · ` +
      `**Backend:** \`${report.backend}\` · ${report.durationMs}ms`,
    '',
  ];

  if (report.findings.length === 0) {
    lines.push(
      report.suppressedFindingCount > 0
        ? `No new findings (${report.suppressedFindingCount} previously adjudicated).`
        : 'No findings.',
    );
  } else {
    lines.push('| Severity | Finding | Location | Rule |', '| --- | --- | --- | --- |');
    for (const f of report.findings) {
      const location = `\`${evidenceLocation(f.evidence)}\``;
      lines.push(
        `| ${f.severity} | ${escapeCell(f.title)} | ${location} | \`${escapeCell(f.ruleId)}\` |`,
      );
    }
    lines.push('', '<details><summary>Details and how to dismiss</summary>', '');
    for (const f of report.findings) {
      lines.push(
        `#### ${f.severity.toUpperCase()} — ${f.title}`,
        '',
        `\`${evidenceRange(f.evidence)}\``,
        '',
        f.claim,
        '',
      );
      if (f.suggestion.trim() !== '') lines.push(`**Fix:** ${f.suggestion}`, '');
      lines.push('```', `gauntlet dismiss ${f.id} --reason "..."`, '```', '');
    }
    lines.push('</details>');
  }

  if (report.errors.length > 0) {
    lines.push('', '### Errors', '');
    for (const e of report.errors) lines.push(`- ${escapeCell(e)}`);
  }

  if (report.invalidFindingCount > 0) {
    lines.push(
      '',
      `> ${report.invalidFindingCount} finding(s) could not be validated against the reviewed code. ` +
        'This review is inconclusive, not clean.',
    );
  }

  if (report.warnings.length > 0) {
    lines.push('', '<details><summary>Warnings</summary>', '');
    for (const w of report.warnings) lines.push(`- ${escapeCell(w)}`);
    lines.push('', '</details>');
  }

  return lines.join('\n');
}

/** A pipe inside a table cell ends the cell. Newlines end the row. */
function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export const BRANCH_WORKFLOW_PATH = '.github/workflows/gauntlet-branch.yml';

/**
 * `fetch-depth: 0` is load-bearing, not boilerplate: without full history there
 * is no merge base, and the branch scope silently degrades to diffing against
 * whatever shallow tip exists.
 */
export function branchWorkflow(options: { backend?: string } = {}): string {
  const backend = options.backend ?? 'cli';
  return `name: gauntlet (branch)

on:
  pull_request:
  push:
    branches-ignore: [main, master]

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          # Full history: the branch stage needs a real merge base. A shallow
          # clone silently degrades the scope to the wrong diff.
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Install gauntlet
        run: npm install -g gauntlet-review

      - name: Review branch delta
        run: |
          gauntlet review \\
            --stage=branch \\
            --backend=${backend} \\
            --base=origin/\${{ github.base_ref || github.event.repository.default_branch }} \\
            --format=github

      - name: Upload report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: gauntlet-report
          path: .gauntlet/last-report.json
          if-no-files-found: ignore
`;
}
