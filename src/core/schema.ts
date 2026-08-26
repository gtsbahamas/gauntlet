/**
 * The public data contract. Every public schema carries `schemaVersion`.
 *
 * Two finding shapes exist deliberately:
 *
 *   RawFinding — what a reviewer backend is asked to emit. It has no identity
 *                fields, because identity is Gauntlet's job, not the reviewer's:
 *                an LLM cannot produce a stable fingerprint across runs.
 *   Finding    — the normalized, validated finding that appears in a Report.
 *                Gauntlet adds `id`, `occurrenceId`, `evidenceStatus`, and the
 *                `ruleId` fallback family.
 *
 * Extraction is lenient (see contract.ts). Validation here is strict.
 */
import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export const STAGES = ['stop-hook', 'pre-commit', 'branch', 'project'] as const;
export const REVIEW_OUTCOMES = ['clean', 'findings', 'inconclusive'] as const;
export const GATE_DECISIONS = ['pass', 'block', 'warn'] as const;
/** Was the cited evidence found exactly where the reviewer said it was? */
export const EVIDENCE_STATUSES = ['exact', 'reanchored', 'unavailable', 'observed'] as const;

/**
 * What a control was promised to do. Mirrors the effect classes in the
 * `prove-every-action` skill, because a runtime finding IS a broken promise and
 * the promise class is what tells a reader how to fix it.
 */
export const EFFECT_CLASSES = ['navigate', 'mutate', 'reveal', 'network', 'refuse'] as const;
export type EffectClass = (typeof EFFECT_CLASSES)[number];

export type Severity = (typeof SEVERITIES)[number];
export type Confidence = (typeof CONFIDENCES)[number];
export type Stage = (typeof STAGES)[number];
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];
export type GateDecision = (typeof GATE_DECISIONS)[number];
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

/**
 * Evidence comes in two kinds, and they are grounded by different means.
 *
 * `source` is a citation into the reviewed code. Gauntlet checks it against the
 * bundle, because a model that hallucinates a file hallucinates a line range to
 * match. This is the original and remains the default: `kind` is optional here
 * so every backend, fixture and report written before runtime evidence existed
 * parses unchanged.
 *
 * `runtime` is a measurement taken while the software was running — a control
 * was pressed and what a human could perceive was measured. It CANNOT be
 * checked against a file bundle, because the defect is usually not in any one
 * line: the specimen that motivated this is a button whose handler is perfect,
 * whose state is consumed, and whose panel renders 1,900px below the fold. No
 * source citation expresses that. The proof is the measurement.
 *
 * That difference is a trust boundary, not a formality — see
 * `Reviewer.emitsRuntimeEvidence`. A backend that only reads code may not emit
 * runtime evidence, or "I could not anchor this" becomes a way to skip
 * anchoring.
 */
export const SourceEvidenceSchema = z
  .object({
    kind: z.literal('source').optional(),
    file: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    snippet: z.string(),
  })
  .refine((e) => e.endLine >= e.startLine, {
    message: 'evidence.endLine must be >= evidence.startLine',
    path: ['endLine'],
  });

export const RuntimeEvidenceSchema = z.object({
  kind: z.literal('runtime'),
  /** The route the surface was at. Part of identity: same control, two routes, two promises. */
  route: z.string().min(1),
  /** How the control was located. Diagnostic only — deliberately NOT part of identity. */
  selector: z.string().min(1),
  /** ARIA role or element role: button, link, tab, menuitem, switch, checkbox. */
  role: z.string().min(1),
  /** The accessible name — the words a human reads on the control. */
  name: z.string().min(1),
  /** The promise that was declared BEFORE pressing, per prove-every-action Phase 2. */
  effectClass: z.enum(EFFECT_CLASSES),
  /**
   * The measurement, verbatim, in the units the user experiences. Not prose
   * about the measurement: "trigger y=312, effect y=2459, viewport 600,
   * scrollTop 0->0, intersectionRatio 0".
   */
  observed: z.string().min(1),
  viewport: z
    .object({ width: z.number().int().positive(), height: z.number().int().positive() })
    .optional(),
});

/** Runtime first: it carries a required discriminator, source's is optional. */
export const EvidenceSchema = z.union([RuntimeEvidenceSchema, SourceEvidenceSchema]);

export type SourceEvidence = z.infer<typeof SourceEvidenceSchema>;
export type RuntimeEvidence = z.infer<typeof RuntimeEvidenceSchema>;

export function isRuntimeEvidence(e: z.infer<typeof EvidenceSchema>): e is RuntimeEvidence {
  return (e as { kind?: string }).kind === 'runtime';
}

export const VerificationSchema = z.object({
  method: z.enum(['static', 'test', 'trace', 'formal', 'llm', 'none']),
  status: z.enum(['verified', 'unverified', 'failed']),
  details: z.string().optional(),
});

/** What a backend emits. `ruleId` is optional: freeform LLM findings have none. */
export const RawFindingSchema = z.object({
  ruleId: z.string().min(1).optional(),
  type: z.string().min(1),
  severity: z.enum(SEVERITIES),
  title: z.string().min(1),
  claim: z.string().min(1),
  evidence: EvidenceSchema,
  verification: VerificationSchema.optional(),
  suggestion: z.string(),
  confidence: z.enum(CONFIDENCES),
});

/** The envelope a backend must return (after lenient extraction). */
export const RawReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION).optional(),
  findings: z.array(z.unknown()),
});

export const FindingSchema = RawFindingSchema.extend({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** Logical issue identity. Survives line movement. Never derived from prose. */
  id: z.string().min(1),
  /** Identity of this occurrence: logical id + current path + current location. */
  occurrenceId: z.string().min(1),
  /** Always present after normalization; freeform findings get an `llm/*` family. */
  ruleId: z.string().min(1),
  evidenceStatus: z.enum(EVIDENCE_STATUSES),
  provenance: z
    .object({
      backend: z.string().min(1),
      model: z.string().optional(),
      reviewerRunId: z.string().min(1),
    })
    .optional(),
});

export const ReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  reportId: z.string().min(1),
  stage: z.enum(STAGES),
  backend: z.string().min(1),
  startedAt: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  reviewOutcome: z.enum(REVIEW_OUTCOMES),
  gateDecision: z.enum(GATE_DECISIONS),
  findings: z.array(FindingSchema),
  suppressedFindingCount: z.number().int().nonnegative(),
  invalidFindingCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  errors: z.array(z.string()),
});

export const VERDICTS = ['dismissed', 'accepted-risk', 'fixed', 'reopened', 'stale'] as const;
export const VERDICT_SCOPES = ['repository', 'path', 'rule', 'occurrence'] as const;
export type Verdict = (typeof VERDICTS)[number];
export type VerdictScope = (typeof VERDICT_SCOPES)[number];

export const VerdictRecordSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  recordId: z.string().min(1),
  findingId: z.string().min(1),
  verdict: z.enum(VERDICTS),
  reason: z.string().min(1),
  by: z.string().min(1),
  at: z.string().min(1),
  stage: z.string().min(1),
  scope: z.enum(VERDICT_SCOPES),
  path: z.string().optional(),
  ruleId: z.string().optional(),
  occurrenceId: z.string().optional(),
  expiresAt: z.string().optional(),
  supersededBy: z.string().optional(),
});

export type Evidence = z.infer<typeof EvidenceSchema>;

/**
 * Where a finding lives, in one string, for either kind of evidence. Reports,
 * annotations and warnings all need this and none of them should be branching
 * on `kind` themselves.
 */
export function evidenceLocation(e: Evidence): string {
  return isRuntimeEvidence(e) ? `${e.route} \u00b7 ${e.role} "${e.name}"` : `${e.file}:${e.startLine}`;
}

/**
 * Sort key. Runtime findings sort by route then control name; source findings by
 * path then line. The leading tag keeps the two families in stable blocks
 * instead of interleaving a route with a file path.
 */
export function evidenceSortKey(e: Evidence): [string, string, number] {
  return isRuntimeEvidence(e)
    ? ['1-runtime', `${e.route}\u0000${e.name}`, 0]
    : ['0-source', e.file, e.startLine];
}

/** Location with a full range where one exists. Used where a report has room. */
export function evidenceRange(e: Evidence): string {
  return isRuntimeEvidence(e)
    ? `${e.route} \u00b7 ${e.role} "${e.name}" \u00b7 ${e.effectClass}`
    : `${e.file}:${e.startLine}-${e.endLine}`;
}

/** The path-like namespace a verdict with `scope: "path"` matches against. */
export function evidenceScopePath(e: Evidence): string {
  return isRuntimeEvidence(e) ? e.route : e.file;
}
export type Verification = z.infer<typeof VerificationSchema>;
export type RawFinding = z.infer<typeof RawFindingSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type Report = z.infer<typeof ReportSchema>;
export type VerdictRecord = z.infer<typeof VerdictRecordSchema>;
