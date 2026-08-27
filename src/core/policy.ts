/**
 * Stage policies, configuration precedence, and the outcome/gate split.
 *
 * The split is the important part:
 *   reviewOutcome  what happened during the review
 *   gateDecision   what this stage should do about it
 *
 * They are separate fields because one flaky finding among six should not be
 * able to turn a sound review into a blocked commit, and a non-blocking
 * stop-hook must be able to pass without anyone rewriting `inconclusive` to
 * `clean`.
 */
import { z } from 'zod';
import { StepsSchema } from '../prove/steps.js';
import { ConfigError } from './errors.js';
import {
  SEVERITIES,
  CONFIDENCES,
  STAGES,
  type Confidence,
  type Finding,
  type GateDecision,
  type ReviewOutcome,
  type Severity,
  type Stage,
} from './schema.js';

export type BlockingSeverity = Severity | 'none';
export type InconclusiveBehavior = 'pass' | 'warn' | 'block';

export interface StagePolicy {
  stage: Stage;
  timeoutMs: number;
  reviewTypes: string[];
  minConfidence: Confidence;
  blockingSeverity: BlockingSeverity;
  /** Repair retries after a parse/validation failure. A retry never rescues a timeout. */
  retries: number;
  inconclusiveBehavior: InconclusiveBehavior;
  ignore: string[];
  maxFileBytes: number;
  maxBundleBytes: number;
  maxFindings: number;
  /** Refuse dismissals introduced by the change under review. */
  protectMemory: boolean;
  strictSecurityDismissals: boolean;
  /** If the backend edits the worktree: false makes that inconclusive. */
  allowFileMutations: boolean;
}

const SEVERITY_RANK: Record<Severity, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};
const CONFIDENCE_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

export const DEFAULT_IGNORE = [
  'node_modules/**',
  'dist/**',
  'build/**',
  'coverage/**',
  '.git/**',
  '.gauntlet/**',
  '**/*.min.js',
  '**/*.lock',
  'pnpm-lock.yaml',
  'package-lock.json',
];

const BASE: Omit<StagePolicy, 'stage'> = {
  timeoutMs: 120_000,
  reviewTypes: ['quality', 'security'],
  minConfidence: 'low',
  blockingSeverity: 'high',
  retries: 1,
  inconclusiveBehavior: 'warn',
  ignore: DEFAULT_IGNORE,
  maxFileBytes: 256 * 1024,
  maxBundleBytes: 1024 * 1024,
  maxFindings: 100,
  protectMemory: false,
  strictSecurityDismissals: true,
  allowFileMutations: false,
};

export const STAGE_DEFAULTS: Record<Stage, StagePolicy> = {
  'stop-hook': {
    ...BASE,
    stage: 'stop-hook',
    timeoutMs: 60_000,
    minConfidence: 'medium',
    blockingSeverity: 'critical',
    inconclusiveBehavior: 'warn',
    maxFindings: 20,
  },
  'pre-commit': {
    ...BASE,
    stage: 'pre-commit',
    timeoutMs: 120_000,
    blockingSeverity: 'high',
    inconclusiveBehavior: 'block',
    maxFindings: 50,
  },
  branch: {
    ...BASE,
    stage: 'branch',
    timeoutMs: 600_000,
    reviewTypes: ['quality', 'security', 'adversarial'],
    blockingSeverity: 'high',
    inconclusiveBehavior: 'block',
    protectMemory: true,
    maxBundleBytes: 4 * 1024 * 1024,
  },
  project: {
    ...BASE,
    stage: 'project',
    timeoutMs: 3_600_000,
    reviewTypes: ['quality', 'security', 'adversarial', 'house-rules'],
    blockingSeverity: 'none',
    inconclusiveBehavior: 'warn',
    maxBundleBytes: 16 * 1024 * 1024,
    maxFindings: 500,
  },
};

const PolicyOverrideSchema = z
  .object({
    timeoutMs: z.number().int().positive().optional(),
    reviewTypes: z.array(z.string().min(1)).optional(),
    minConfidence: z.enum(CONFIDENCES).optional(),
    blockingSeverity: z.enum([...SEVERITIES, 'none']).optional(),
    retries: z.number().int().min(0).max(3).optional(),
    inconclusiveBehavior: z.enum(['pass', 'warn', 'block']).optional(),
    ignore: z.array(z.string().min(1)).optional(),
    maxFileBytes: z.number().int().positive().optional(),
    maxBundleBytes: z.number().int().positive().optional(),
    maxFindings: z.number().int().positive().optional(),
    protectMemory: z.boolean().optional(),
    strictSecurityDismissals: z.boolean().optional(),
    allowFileMutations: z.boolean().optional(),
  })
  .strict();

export const ConfigSchema = z
  .object({
    version: z.literal(1),
    backend: z.string().min(1).default('fake'),
    reviewTypes: z.array(z.string().min(1)).optional(),
    ignore: z.array(z.string().min(1)).optional(),
    memoryPath: z.string().min(1).optional(),
    // partialRecord, not record: a config may override one stage without
    // being forced to spell out the other three.
    stages: z.partialRecord(z.enum(STAGES), PolicyOverrideSchema).optional(),
    cli: z
      .object({
        provider: z.string().min(1).optional(),
        /** Explicit argv. There is no shell, so this is a list, never a string. */
        command: z.array(z.string().min(1)).min(1).optional(),
        promptVia: z.enum(['stdin', 'arg']).optional(),
        model: z.string().min(1).optional(),
        /** Extra environment variable NAMES (never values) to pass through. */
        envAllowlist: z.array(z.string().min(1)).optional(),
        maxOutputBytes: z.number().int().positive().optional(),
        killGraceMs: z.number().int().positive().optional(),
        /** Paths an agent is expected to touch (its own scratch dir, etc). */
        mutationIgnore: z.array(z.string().min(1)).optional(),
        allowFileMutations: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /**
     * Fake-backend settings. Not only a test seam: this is how someone
     * confirms a freshly installed hook actually fires — pin a fixture, make a
     * commit, and see the gate react without paying for a real agent.
     */
    fake: z.object({ fixture: z.string().min(1).optional() }).strict().optional(),
    assay: z
      .object({
        /** argv for the Assay binary. Default: `assay mcp` from PATH. */
        command: z.array(z.string().min(1)).min(1).optional(),
        /** Which Assay tool to call; only stream_verify returns line hints. */
        tool: z.string().min(1).optional(),
        /** Assay's learned rules. Off by default: their evidence is templated. */
        includeLearnedRules: z.boolean().optional(),
        envAllowlist: z.array(z.string().min(1)).optional(),
        /**
         * Hosted transport: the 3-phase claims/verification/remediation
         * pipeline at `<baseUrl>/api/v1/forward`. Requires sendSource, because
         * it is source egress, and a stage budget that can actually hold it.
         */
        baseUrl: z.string().min(1).optional(),
        /** Explicit acknowledgement that source leaves this machine. */
        sendSource: z.boolean().optional(),
        /** NAME of the env var holding the hosted key. Never the key itself. */
        apiKeyEnv: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    /**
     * Prove backend: findings measured in a running app rather than read out of
     * code. Gauntlet does not drive a browser — whatever did writes a report and
     * this points at it.
     */
    prove: z
      .object({
        /** Drive mode: the URL Gauntlet sweeps itself. */
        url: z.string().min(1).optional(),
        /** How the route appears in evidence and identity. Defaults to the page's path. */
        route: z.string().min(1).optional(),
        /**
         * Follow controls that navigate away. Off by default: following one
         * ends the sweep of THIS surface, and a half-swept surface reported as
         * swept is the failure the prove backend exists to stop.
         */
        followNavigation: z.boolean().optional(),
        /** Cap the sweep. What it cuts off is NAMED, never silently dropped. */
        maxAffordances: z.number().int().positive().optional(),
        /** Where Chrome's DevTools endpoint listens. Default http://127.0.0.1:9222. */
        cdpEndpoint: z.string().min(1).optional(),
        /**
         * Drive a tab that is already open, matched by a substring of its URL,
         * instead of opening a fresh one. Rarely wanted: the default opens its
         * own tab in the same profile, which already inherits whatever session
         * the person is signed into.
         */
        attachToUrl: z.string().min(1).optional(),
        /**
         * Steps to run once, before the sweep, to reach a signed-in surface.
         *
         * There is no place here to put a password, by construction — a fill
         * step names an environment variable and the value is read at the
         * moment it is typed. Feed it from wherever secrets live:
         * `PW="$(creds use my-login)" gauntlet review --backend prove`.
         */
        auth: z
          .strictObject({
            steps: StepsSchema,
            /**
             * A selector that only a signed-in page shows. Checked against the
             * target URL first; if it is there, the login steps are skipped.
             * Without it, every run after the first fails on a browser profile
             * that kept its cookies — and a run that never swept reports zero
             * findings, which looks exactly like a clean page.
             */
            alreadyIn: z.string().min(1).optional(),
          })
          .optional(),
        /**
         * Phase 5. The page's actual job, driven after every control has been
         * measured. A surface whose every control passes while its call to
         * action was never driven is not proven, and without this the prove
         * backend can only ever say so — it cannot fix it.
         */
        journey: z
          .strictObject({ name: z.string().min(1), steps: StepsSchema })
          .optional(),
        /**
         * Extra control names the sweep must refuse to press, added to its
         * built-in list rather than replacing it.
         *
         * The sweep is a write-capable actor against a live application, which
         * is easy to forget because it cannot touch the worktree. Measured
         * 2026-08-27: it pressed 34 controls on one marketing page and every
         * control on a live authenticated dashboard, and it retries a failed
         * click once. Aimed at a real app with no guard, it presses "Delete".
         */
        avoid: z.array(z.string().min(1)).optional(),
        /**
         * Press destructive-looking controls anyway. Default false, and the
         * default is the safe one on purpose. Turn it on only against a tenant
         * you are willing to lose.
         */
        pressDestructive: z.boolean().optional(),
        /** Ingest mode: a proof report produced elsewhere. */
        reportPath: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    /**
     * The verify backend: oracles that answer by resolving and running rather
     * than by reading and opining.
     *
     * Every command below is an argv ARRAY, never a string. There is exactly
     * one spawn in this codebase (`backends/process.ts`) and it runs without a
     * shell, so a config file cannot smuggle a pipeline, a redirect or a `;`
     * into a command — a `gauntlet.json` arrives from a repository, and a
     * repository is untrusted data.
     */
    verify: z
      .strictObject({
        /**
         * Which oracles run, in order. Omitted means all of them: a verify
         * backend silently running one check would report clean on the two it
         * never made.
         */
        oracles: z.array(z.enum(['resolve', 'build', 'coverage'])).min(1).optional(),
        build: z
          .strictObject({
            /** e.g. ["npm", "run", "typecheck"] */
            typecheck: z.array(z.string().min(1)).min(1).optional(),
            /** e.g. ["npm", "run", "build"] */
            build: z.array(z.string().min(1)).min(1).optional(),
            /** Environment names passed through; nothing else reaches the child. */
            envAllowlist: z.array(z.string().min(1)).optional(),
          })
          .optional(),
        coverage: z
          .strictObject({
            /** The command that produces a coverage summary, e.g. ["npm","run","test:coverage"]. */
            command: z.array(z.string().min(1)).min(1).optional(),
            /** Istanbul-format summary. Default coverage/coverage-summary.json. */
            summaryPath: z.string().min(1).optional(),
            envAllowlist: z.array(z.string().min(1)).optional(),
          })
          .optional(),
        resolve: z
          .strictObject({
            /**
             * Module specifiers to accept without resolving — a bundler alias,
             * a virtual module, anything that exists only at build time.
             * Everything skipped is NAMED in the report, never silently passed.
             */
            ignore: z.array(z.string().min(1)).optional(),
          })
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * Opt-in usage signal. Note what is *absent*: there is no way to switch it
     * on from here. Consent is user-scoped, so a committed config cannot opt a
     * contributor in — `allowed: false` lets a repository forbid it outright,
     * and that is the only direction this key moves.
     */
    telemetry: z
      .object({
        allowed: z.literal(false).optional(),
        endpoint: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type GauntletConfig = z.infer<typeof ConfigSchema>;
export type PolicyOverride = z.infer<typeof PolicyOverrideSchema>;

export function parseConfig(raw: unknown): GauntletConfig {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new ConfigError(
      `gauntlet.json is invalid: ${first ? `${first.path.join('.') || '(root)'}: ${first.message}` : 'unknown error'}`,
    );
  }
  return result.data;
}

function envOverride(env: NodeJS.ProcessEnv): PolicyOverride {
  const out: Record<string, unknown> = {};
  const timeout = env['GAUNTLET_TIMEOUT_MS'];
  if (timeout !== undefined) {
    const n = Number(timeout);
    if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`GAUNTLET_TIMEOUT_MS must be a positive integer, got "${timeout}"`);
    out['timeoutMs'] = n;
  }
  const blocking = env['GAUNTLET_BLOCKING_SEVERITY'];
  if (blocking !== undefined) out['blockingSeverity'] = blocking;
  const minConf = env['GAUNTLET_MIN_CONFIDENCE'];
  if (minConf !== undefined) out['minConfidence'] = minConf;
  const inconclusive = env['GAUNTLET_INCONCLUSIVE'];
  if (inconclusive !== undefined) out['inconclusiveBehavior'] = inconclusive;
  const result = PolicyOverrideSchema.safeParse(out);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new ConfigError(
      `environment override invalid: ${first ? `${first.path.join('.')}: ${first.message}` : 'unknown error'}`,
    );
  }
  return result.data;
}

export interface ResolvePolicyOptions {
  stage: Stage;
  config?: GauntletConfig | undefined;
  flags?: PolicyOverride | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

/** Precedence: built-in defaults -> gauntlet.json -> stage override -> CLI flags -> env. */
export function resolvePolicy(opts: ResolvePolicyOptions): StagePolicy {
  const base = STAGE_DEFAULTS[opts.stage];
  if (base === undefined) throw new ConfigError(`unknown stage: ${String(opts.stage)}`);

  const rootLevel: PolicyOverride = {};
  if (opts.config?.reviewTypes) rootLevel.reviewTypes = opts.config.reviewTypes;
  if (opts.config?.ignore) rootLevel.ignore = opts.config.ignore;

  const stageLevel = opts.config?.stages?.[opts.stage] ?? {};
  const flags = opts.flags ?? {};
  const env = opts.env ? envOverride(opts.env) : {};

  return {
    ...mergeDefined(base, rootLevel, stageLevel, flags, env),
    stage: opts.stage,
  };
}

/**
 * Merge overrides left to right, ignoring keys whose value is `undefined`.
 * A plain spread would let an explicitly-undefined key erase a default, which
 * is how "the flag I did not pass" silently becomes "no timeout".
 */
function mergeDefined(base: StagePolicy, ...overrides: PolicyOverride[]): StagePolicy {
  const out: Record<string, unknown> = { ...base };
  for (const override of overrides) {
    for (const [key, value] of Object.entries(override)) {
      if (value !== undefined) out[key] = value;
    }
  }
  return out as unknown as StagePolicy;
}

export function meetsConfidence(finding: Finding, min: Confidence): boolean {
  return CONFIDENCE_RANK[finding.confidence] >= CONFIDENCE_RANK[min];
}

export function isBlocking(finding: Finding, blockingSeverity: BlockingSeverity): boolean {
  if (blockingSeverity === 'none') return false;
  return SEVERITY_RANK[finding.severity] >= SEVERITY_RANK[blockingSeverity];
}

export interface OutcomeInput {
  findings: readonly Finding[];
  invalidFindingCount: number;
  operationalFailure: boolean;
}

export function computeReviewOutcome(input: OutcomeInput): ReviewOutcome {
  if (input.operationalFailure) return 'inconclusive';
  // Fail closed: a report that contained findings we could not validate is not
  // evidence that the code is fine.
  if (input.invalidFindingCount > 0) return 'inconclusive';
  return input.findings.length > 0 ? 'findings' : 'clean';
}

export interface GateInput {
  outcome: ReviewOutcome;
  findings: readonly Finding[];
  policy: StagePolicy;
  launderingAttempted?: boolean;
}

export function computeGateDecision(input: GateInput): GateDecision {
  // Valid blocking findings block regardless of what else went wrong.
  if (input.findings.some((f) => isBlocking(f, input.policy.blockingSeverity))) return 'block';

  if (input.outcome === 'inconclusive') {
    switch (input.policy.inconclusiveBehavior) {
      case 'block':
        return 'block';
      case 'warn':
        return 'warn';
      case 'pass':
        return input.launderingAttempted === true ? 'warn' : 'pass';
    }
  }

  if (input.launderingAttempted === true) return 'warn';
  return input.findings.length > 0 ? 'warn' : 'pass';
}
