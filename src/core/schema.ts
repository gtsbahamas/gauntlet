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
export const EVIDENCE_STATUSES = ['exact', 'reanchored', 'unavailable'] as const;

export type Severity = (typeof SEVERITIES)[number];
export type Confidence = (typeof CONFIDENCES)[number];
export type Stage = (typeof STAGES)[number];
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];
export type GateDecision = (typeof GATE_DECISIONS)[number];
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export const EvidenceSchema = z
  .object({
    file: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    snippet: z.string(),
  })
  .refine((e) => e.endLine >= e.startLine, {
    message: 'evidence.endLine must be >= evidence.startLine',
    path: ['endLine'],
  });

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
export type Verification = z.infer<typeof VerificationSchema>;
export type RawFinding = z.infer<typeof RawFindingSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type Report = z.infer<typeof ReportSchema>;
export type VerdictRecord = z.infer<typeof VerdictRecordSchema>;
