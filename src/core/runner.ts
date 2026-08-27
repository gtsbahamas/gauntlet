/**
 * The shared runner. All four checkpoints call this and nothing else — that is
 * what makes a dismissal at one checkpoint visible at every other one.
 *
 * The pipeline, in order, exactly as specified:
 *   1  capture raw output
 *   2  locate the canonical structured payload
 *   3  reject multiple competing payloads
 *   4  parse JSON
 *   5  validate the schema
 *   6  validate evidence against the actual review context
 *   7  normalize identity and occurrence identity
 *   8  apply memory
 *   9  calculate review outcome
 *   10 calculate gate decision
 *   11 emit the report
 *   12 (caller) return the documented exit code
 *
 * A timeout, a missing backend, a malformed response, a failed evidence check or
 * any operational failure is never `clean`. A repair retry can rescue a parse
 * failure; it can never rescue a timeout.
 */
import { randomUUID } from 'node:crypto';
import { extractPayload, validateRawReport } from './contract.js';
import type { ReviewRequest } from './context.js';
import { validateEvidence } from './evidence.js';
import { computeIdentity } from './identity.js';
import { applyMemory, type MemoryResult } from './memory.js';
import {
  computeGateDecision,
  computeReviewOutcome,
  meetsConfidence,
  type StagePolicy,
} from './policy.js';
import {
  SCHEMA_VERSION,
  evidenceLocation,
  evidenceSortKey,
  isRuntimeEvidence,
  type Finding,
  type RawFinding,
  type Report,
  type VerdictRecord,
} from './schema.js';
import type { RawOutput, Reviewer } from '../backends/types.js';
import { isRepairable } from '../backends/types.js';

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'] as const;

export interface RunOptions {
  request: ReviewRequest;
  reviewer: Reviewer;
  policy: StagePolicy;
  memoryRecords?: readonly VerdictRecord[];
  memoryWarnings?: readonly string[];
  /** Record ids added by the change under review; null when it could not be determined. */
  newRecordIds?: ReadonlySet<string> | null;
  now?: () => Date;
  reportId?: string;
}

export async function runReview(opts: RunOptions): Promise<Report> {
  const now = opts.now ?? ((): Date => new Date());
  const startedAt = now();
  const warnings: string[] = [...opts.request.warnings, ...(opts.memoryWarnings ?? [])];
  const errors: string[] = [];

  const finish = (
    findings: Finding[],
    invalidFindingCount: number,
    suppressedFindingCount: number,
    operationalFailure: boolean,
    launderingAttempted = false,
  ): Report => {
    const outcome = computeReviewOutcome({ findings, invalidFindingCount, operationalFailure });
    const gate = computeGateDecision({
      outcome,
      findings,
      policy: opts.policy,
      launderingAttempted,
    });
    return {
      schemaVersion: SCHEMA_VERSION,
      reportId: opts.reportId ?? randomUUID(),
      stage: opts.request.stage,
      backend: opts.reviewer.name,
      startedAt: startedAt.toISOString(),
      durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
      reviewOutcome: outcome,
      gateDecision: gate,
      findings,
      suppressedFindingCount,
      invalidFindingCount,
      warnings,
      errors,
    };
  };

  // 0 — nothing to review is not a reason to start an agent. Every trigger hits
  // this: a commit that stages only ignored files, a turn that touched nothing
  // reviewable. Spawning a backend to look at an empty bundle burns the stage's
  // whole timeout to reach the same answer.
  //
  // But "empty" has two causes and only one of them is clean:
  //
  //   - Nothing was ASKED FOR. An empty diff, a commit of ignored files. The
  //     reviewer had no question to answer, and passing is correct.
  //   - What was asked for DID NOT RESOLVE. Files named with --file that do not
  //     exist, a glob quoted so the shell never expanded it, a directory since
  //     renamed, an ignore list that ate the whole repository. Here the reviewer
  //     WAS asked to look at something specific and found nothing there.
  //
  // Conflating them is a false clean of the exact kind this tool exists to
  // stop. Measured 2026-08-27: `--file 'src/**/*.py'` quoted, so unexpanded,
  // returned clean / pass / exit 0 at the pre-commit stage — a gate that waves
  // through every commit, silently, for as long as the typo survives. The prove
  // backend already refuses this (zero affordances is inconclusive, never
  // clean); the code path did not.
  if (opts.request.bundle.files.length === 0) {
    const asked = opts.request.changedFiles.length;
    const unresolved =
      (opts.request.scope.kind === 'explicit' && asked > 0) ||
      opts.request.scope.kind === 'repository';

    if (unresolved) {
      errors.push(
        opts.request.scope.kind === 'explicit'
          ? `the ${asked} file(s) named did not resolve to anything reviewable: ${opts.request.changedFiles.slice(0, 5).join(', ')}${asked > 5 ? `, +${asked - 5} more` : ''}. A review of nothing is not a clean review.`
          : 'the repository scope resolved to zero reviewable files — check the ignore list. A review of nothing is not a clean review.',
      );
      return finish([], 0, 0, true);
    }

    warnings.push('no files in scope; the reviewer backend was not invoked');
    return finish([], 0, 0, false);
  }

  // 1 — capture raw output.
  let output: RawOutput;
  try {
    output = await opts.reviewer.review(opts.request, opts.policy);
  } catch (err) {
    errors.push(`backend ${opts.reviewer.name} failed: ${err instanceof Error ? err.message : String(err)}`);
    return finish([], 0, 0, true);
  }

  // Backend notes are surfaced before any early return: a run that timed out
  // still needs to say it was using an unverified preset.
  warnings.push(...(output.warnings ?? []));

  if (output.timedOut) {
    errors.push(
      `backend ${opts.reviewer.name} timed out after ${opts.policy.timeoutMs}ms; a timeout is never a clean review`,
    );
    return finish([], 0, 0, true);
  }

  if (output.mutatedFiles !== null && output.mutatedFiles.length > 0 && !opts.policy.allowFileMutations) {
    errors.push(
      `backend ${opts.reviewer.name} modified ${output.mutatedFiles.length} file(s) in the worktree (${output.mutatedFiles.slice(0, 5).join(', ')}); review is inconclusive`,
    );
    return finish([], 0, 0, true);
  }
  if (output.mutatedFiles === null) {
    warnings.push('worktree mutation could not be verified for this backend');
  }
  if (output.truncated) {
    warnings.push('backend output hit the size cap and was truncated');
  }

  // 2-4 — locate the canonical payload and parse it, with at most one repair.
  let extraction = extractPayload(output.stdout);
  if (!extraction.ok && opts.policy.retries > 0 && isRepairable(opts.reviewer)) {
    warnings.push(`first reviewer response was unusable (${extraction.reason}); requested one repair`);
    try {
      const repaired = await opts.reviewer.repair(opts.request, opts.policy, {
        output,
        error: extraction.message,
      });
      if (repaired.timedOut) {
        errors.push(`repair attempt timed out; review is inconclusive`);
        return finish([], 0, 0, true);
      }
      output = repaired;
      extraction = extractPayload(repaired.stdout);
    } catch (err) {
      errors.push(`repair attempt failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!extraction.ok) {
    const detail =
      output.exitCode !== null && output.exitCode !== 0
        ? ` (backend exited ${output.exitCode}: ${output.stderr.trim().slice(0, 200)})`
        : '';
    errors.push(`could not read a report from ${opts.reviewer.name}: ${extraction.message}${detail}`);
    return finish([], 0, 0, true);
  }
  warnings.push(...extraction.warnings);

  if (output.exitCode !== null && output.exitCode !== 0) {
    warnings.push(`backend exited ${output.exitCode} but produced a readable report; using it`);
  }

  // 5 — strict schema validation, per finding.
  const validation = validateRawReport(extraction.payload);
  warnings.push(...validation.warnings);
  let invalidCount = validation.invalid.length;

  // Findings the backend could not emit count the same as findings we could not
  // validate: both mean the report in hand is not evidence that the code is
  // fine. Without this a backend that dropped everything it found reports
  // `clean` and exits 0, with the loss visible only in a prose warning.
  const unreportable = output.unreportableFindings ?? 0;
  if (unreportable > 0) {
    invalidCount += unreportable;
    warnings.push(
      `backend ${opts.reviewer.name} located ${unreportable} finding(s) it could not report; ` +
        'the review is inconclusive rather than clean, because an ungrounded finding is still a finding',
    );
  }
  for (const bad of validation.invalid) {
    warnings.push(
      bad.index < 0
        ? `discarded report: ${bad.message}`
        : `discarded finding #${bad.index}: ${bad.message}`,
    );
  }

  // 6-7 — evidence validation, then identity.
  const normalized: Finding[] = [];
  const seenOccurrences = new Set<string>();

  for (const raw of validation.findings) {
    // The trust gate. Runtime evidence skips the bundle check by design, which
    // makes it the obvious escape hatch for a model that could not ground a
    // finding: relabel it `runtime` and walk past the validator that exists to
    // catch invented file paths. Only a backend that actually ran the software
    // may use it, and saying so is an explicit property on the backend, not
    // something inferred from the payload it produced.
    if (isRuntimeEvidence(raw.evidence) && opts.reviewer.emitsRuntimeEvidence !== true) {
      invalidCount++;
      warnings.push(
        `discarded finding "${raw.title}": backend ${opts.reviewer.name} emitted runtime evidence ` +
          'but does not declare emitsRuntimeEvidence; only a backend that ran the software may ' +
          'skip source anchoring',
      );
      continue;
    }

    const result = validateEvidence(raw, opts.request.bundle, opts.request.repoRoot);
    if (!result.valid) {
      invalidCount++;
      warnings.push(`discarded unverifiable finding "${raw.title}": ${result.reason}`);
      continue;
    }
    warnings.push(...result.notes);

    const validated = result.evidence;
    const bundleFile = isRuntimeEvidence(validated)
      ? undefined
      : opts.request.bundle.files.find((f) => f.path === validated.file);
    const identity = computeIdentity({
      type: raw.type,
      ruleId: raw.ruleId,
      evidence: result.evidence,
      fileContent: bundleFile?.status === 'present' ? bundleFile.content : undefined,
      ruleIdsAreStable: opts.reviewer.ruleIdsAreStable ?? false,
    });

    if (seenOccurrences.has(identity.occurrenceId)) {
      // Name it. A bare hash reads as housekeeping; the title is what tells the
      // reader whether a genuinely different defect just merged into another
      // one — which matters, because a later dismissal lands on all of them.
      warnings.push(
        `collapsed "${raw.title}" into an existing finding (${identity.id}) at ` +
          `${evidenceLocation(result.evidence)} — same rule family, same subject`,
      );
      continue;
    }
    seenOccurrences.add(identity.occurrenceId);

    normalized.push(buildFinding(raw, result.evidence, result.status, identity, output, opts));
  }

  // 8 — confidence floor, then memory.
  const belowConfidence = normalized.filter((f) => !meetsConfidence(f, opts.policy.minConfidence));
  if (belowConfidence.length > 0) {
    warnings.push(
      `${belowConfidence.length} finding(s) below the ${opts.policy.minConfidence} confidence floor for this stage were not reported`,
    );
  }
  const aboveConfidence = normalized.filter((f) => meetsConfidence(f, opts.policy.minConfidence));

  let memory: MemoryResult = {
    kept: aboveConfidence,
    suppressed: [],
    warnings: [],
    launderingAttempted: false,
  };
  if ((opts.memoryRecords ?? []).length > 0) {
    memory = applyMemory(aboveConfidence, {
      records: opts.memoryRecords ?? [],
      now: startedAt,
      ...(opts.newRecordIds ? { newRecordIds: opts.newRecordIds } : {}),
      protectMemory: opts.policy.protectMemory,
      strictSecurityDismissals: opts.policy.strictSecurityDismissals,
    });
    warnings.push(...memory.warnings);
  }
  if (opts.policy.protectMemory && opts.newRecordIds === null) {
    warnings.push(
      'could not determine which memory records this change introduced; same-change dismissal protection is not active',
    );
  }

  const ordered = memory.kept.sort(compareFindings);
  const capped = ordered.slice(0, opts.policy.maxFindings);
  if (ordered.length > capped.length) {
    warnings.push(
      `report capped at ${opts.policy.maxFindings} finding(s); ${ordered.length - capped.length} more were omitted`,
    );
  }

  // 9-11 — outcome, gate, report.
  return finish(capped, invalidCount, memory.suppressed.length, false, memory.launderingAttempted);
}

function buildFinding(
  raw: RawFinding,
  evidence: Finding['evidence'],
  evidenceStatus: Finding['evidenceStatus'],
  identity: ReturnType<typeof computeIdentity>,
  output: RawOutput,
  opts: RunOptions,
): Finding {
  const verification: Finding['verification'] =
    raw.verification ??
    (evidenceStatus === 'unavailable'
      ? { method: 'none', status: 'unverified', details: 'evidence could not be checked against the bundle' }
      : undefined);

  return {
    schemaVersion: SCHEMA_VERSION,
    id: identity.id,
    occurrenceId: identity.occurrenceId,
    ruleId: identity.ruleFamily,
    type: raw.type,
    severity: raw.severity,
    title: raw.title,
    claim: raw.claim,
    evidence,
    ...(verification !== undefined ? { verification } : {}),
    suggestion: raw.suggestion,
    confidence: raw.confidence,
    evidenceStatus,
    provenance: {
      backend: output.backend,
      ...(output.model !== undefined ? { model: output.model } : {}),
      reviewerRunId: opts.request.reviewerRunId,
    },
  };
}

function compareFindings(a: Finding, b: Finding): number {
  const sa = SEVERITY_ORDER.indexOf(a.severity);
  const sb = SEVERITY_ORDER.indexOf(b.severity);
  if (sa !== sb) return sa - sb;
  const [ka, pa, la] = evidenceSortKey(a.evidence);
  const [kb, pb, lb] = evidenceSortKey(b.evidence);
  if (ka !== kb) return ka < kb ? -1 : 1;
  if (pa !== pb) return pa < pb ? -1 : 1;
  return la - lb;
}
