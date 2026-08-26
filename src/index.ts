/** Public API. The JSON report is the contract; these exports are the library form of it. */
export * from './core/schema.js';
export * from './core/errors.js';
export { extractPayload, validateRawReport } from './core/contract.js';
export type { ExtractionResult, ContractValidation } from './core/contract.js';
export { validateEvidence } from './core/evidence.js';
export type { EvidenceResult } from './core/evidence.js';
export { computeIdentity, findStructuralAnchor, normalizeRuleFamily, snippetAnchor } from './core/identity.js';
export type { Identity, IdentityConfidence, IdentityInput } from './core/identity.js';
export {
  DEFAULT_MEMORY_PATH,
  appendVerdict,
  applyMemory,
  loadMemory,
  newRecordIdsInChange,
} from './core/memory.js';
export type { ApplyMemoryOptions, MemoryResult, SuppressedFinding } from './core/memory.js';
export {
  buildBundle,
  buildReviewRequest,
  CONTRACT_INSTRUCTIONS,
  isIgnored,
  normalizeRepoPath,
  PROMPT_INJECTION_GUARD_RULES,
  redact,
  resolveScope,
  walkRepository,
} from './core/context.js';
export type { BundleFile, ReviewBundle, ReviewRequest, ScopeKind } from './core/context.js';
export {
  computeGateDecision,
  computeReviewOutcome,
  ConfigSchema,
  DEFAULT_IGNORE,
  isBlocking,
  meetsConfidence,
  parseConfig,
  resolvePolicy,
  STAGE_DEFAULTS,
} from './core/policy.js';
export type { GauntletConfig, PolicyOverride, StagePolicy } from './core/policy.js';
export { runReview } from './core/runner.js';
export type { RunOptions } from './core/runner.js';
export { FakeReviewer, FAKE_FIXTURES } from './backends/fake.js';
export { CliReviewer, buildEnv } from './backends/cli.js';
export type { CliReviewerOptions } from './backends/cli.js';
export { CLI_PRESETS, BASE_ENV_ALLOWLIST, resolvePreset } from './backends/presets.js';
export type { CliPreset, PromptTransport } from './backends/presets.js';
export { buildReviewerPrompt } from './backends/prompt.js';
export {
  chainedPreCommitScript,
  collisionNote,
  identifyPreCommitHook,
  preCommitScript,
  CHAINED_HOOK_PATH,
  DEFAULT_SKIP_ENV,
  GAUNTLET_CHAIN_MARKER,
  GAUNTLET_HOOK_MARKER,
  KNOWN_HOOKS,
  PRE_COMMIT_HOOK_PATH,
} from './triggers/precommit.js';
export type { ChainedPreCommitOptions, HookIdentity, KnownHook, PreCommitScriptOptions } from './triggers/precommit.js';
export { snapshotWorktree, diffSnapshots } from './core/worktree.js';
export type { WorktreeSnapshot } from './core/worktree.js';
export type { FakeFixture, FakeReviewerOptions } from './backends/fake.js';
export { isRepairable } from './backends/types.js';
export type { RawOutput, RepairableReviewer, Reviewer } from './backends/types.js';
export { review, loadConfig } from './commands/review.js';
export type { ReviewOptions, ReviewResult } from './commands/review.js';
export { dismiss } from './commands/dismiss.js';
export type { DismissOptions } from './commands/dismiss.js';
export { exitCodeForReport } from './output/exit-codes.js';
export { toJson } from './output/json.js';
export { renderTerminal } from './output/terminal.js';
export { VERSION } from './core/version.js';
export {
  DEFAULT_SIGNAL_ENDPOINT,
  SIGNAL_PAYLOAD_VERSION,
  SIGNAL_TIMEOUT_MS,
  disableTelemetry,
  enableTelemetry,
  ledgerPath,
  readState,
  recordDismissal,
  reviewPayload,
  sendSignal,
  signalDismissal,
  signalReview,
  statePath,
  stateDir,
  telemetryDecision,
  telemetryStatus,
} from './core/signal.js';
export type {
  DismissalPayload,
  ReviewPayload,
  SendOptions,
  SignalEvent,
  SignalPayload,
  TelemetryConfig,
  TelemetryDecision,
  TelemetryEnv,
  TelemetryReason,
  TelemetryState,
} from './core/signal.js';
export { runCli } from './cli.js';
