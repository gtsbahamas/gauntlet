# Gauntlet — one review engine, four checkpoints

**Date:** 2026-08-25
**Status:** Approved design (Ty), pre-implementation
**Posture:** Public open source (MIT) from day one. Solo build.

## The problem

Review today happens at four disconnected points — an agent's stop-hook, a
pre-commit hook, a branch/PR review, a whole-project audit — each its own
tool with its own config, its own output format, and no shared memory. The
same finding nags at every checkpoint; a dismissal at one is invisible to
the rest; and every tool invents its own findings format, so nothing
downstream can consume any of them uniformly.

## The concept

Gauntlet is a minimal, provider-agnostic review harness: **one review
engine invoked at four trigger points**. It analyzes code and returns
findings. It never writes code, never applies fixes — the coding harness
that receives the report does that. Separation of duties is the product:
a reviewer that cannot edit cannot rationalize its own fixes, and a
read-only tool is what governed environments can actually approve.

Three properties are load-bearing:

1. **Finding identity with memory.** A finding dismissed once, with a
   reason, stays dismissed at every stage forever. Four separate tools
   structurally cannot do this; it is the unified harness's reason to
   exist.
2. **A strict findings contract.** The reviewer-to-fixer handoff is where
   these systems die (proven in production 2026-08-25: correct verdicts
   lost for weeks to a fence-parsing bug). Extraction is lenient;
   validation is strict; failure is loud.
3. **BYO reviewer.** The core never calls a model. Reviews run on the
   agent CLI and subscription the user already has, or on the hosted
   Assay backend.

## Architecture (Approach A — "the Conductor", approved)

One TypeScript package, Node 20+, published to npm as the `gauntlet` CLI.
Dependencies near zero (schema validation and little else).

```
src/core/
  contract.ts    — finding + report schemas; lenient extraction, strict validation
  memory.ts      — verdict memory keyed by fingerprint
  context.ts     — scope assembly per stage (turn diff | staged | branch delta | repo)
  policy.ts      — per-stage budgets: time, review types, blocking behavior
  runner.ts      — orchestrates one review run
src/backends/
  cli.ts         — BYO agent CLI (command templates: claude -p, codex exec, copilot, …)
  assay.ts       — hosted verified-findings backend (Assay API)
src/triggers/
  stophook.ts  precommit.ts  branch.ts  project.ts   — thin adapters only
src/cli.ts       — gauntlet init | review --stage=<s> | dismiss <id> | doctor
```

**Data flow:** trigger fires → `context` builds a ReviewRequest for that
stage's scope → `runner` hands it to the configured backend with the
stage's policy → backend returns raw output → `contract` validates
(fail closed) → `memory` filters already-adjudicated findings → report
emitted as terminal text + JSON + exit code. The coding harness consumes
the report and makes fixes; Gauntlet's job ends at the report.

**Adoption:** `gauntlet init` wires all four triggers in one command —
stop-hook config for detected agent harnesses, a pre-commit hook, a
GitHub Actions workflow for branch level, a scheduled/manual entry for
whole-project. One config file, `gauntlet.json`: backend choice, enabled
review types, per-stage policy overrides.

**Rules of the core:** never calls a model, never edits a file, never
writes outside `.gauntlet/`.

## The findings contract

```ts
Finding {
  fingerprint   // stable identity: type + normalized file path + snippet anchor
  type          // 'quality' | 'security' | 'adversarial' | … (extensible)
  severity      // 'critical' | 'high' | 'medium' | 'low' | 'info'
  title         // one line
  claim         // the specific assertion of what is wrong
  evidence      // { file, line, snippet } — must cite real code
  suggestion    // what the fixer should do (prose, not a patch)
  confidence    // 'high' | 'medium' | 'low'
}
Report {
  findings: Finding[]
  stage, backend, durationMs
  outcome: 'clean' | 'findings' | 'inconclusive'
}
```

Contract rules:

- **Fingerprints anchor on content, not line numbers.** Line numbers
  shift on every edit; snippet anchoring is what lets identity survive
  (lesson from Assay's snippet re-anchor fix, live in prod).
- **Lenient extraction, strict validation.** The extractor tolerates
  prose-wrapped, fence-anywhere, and truncated JSON. Whatever survives
  extraction must pass the schema exactly, or the run is `inconclusive`.
- **`inconclusive` is never `clean`.** Exit codes distinguish
  clean / findings / inconclusive so CI can tell "reviewer failed" from
  "code is fine." Silence is never success.

## Verdict memory

`.gauntlet/memory.jsonl`, committed to the repo by default so the team
and CI share one brain:

```
{ fingerprint, verdict: 'dismissed'|'accepted'|'fixed', reason, by, at, stage }
```

- `gauntlet dismiss <id> --reason "…"` records an adjudication. From then
  on that finding is filtered at **every** stage.
- Dismissals are git-native: code-reviewed, blame-visible, revertible.
- Dismissal reasons are injected into future review briefs so the
  reviewer stops re-deriving rejected findings.
- Corrupt or missing memory never blocks a commit: warn, treat as empty,
  continue. A resilient gate gets trusted; an annoying one gets
  uninstalled.

## Stage policies (defaults; every cell overridable)

| Stage | Scope | Budget | Review types | Blocking default |
|---|---|---|---|---|
| stop-hook | the turn's diff | ~60s | quality + security, quick pass | report only; block on critical |
| pre-commit | staged diff | ~2 min | quality + security | block on high+ |
| branch | delta vs base branch | ~10 min | all, incl. adversarial | CI exit code |
| project | whole repo | unbounded, scheduled | all + house rules | report only |

The blocking column is trust engineering: fast stages must be tolerable
or they get disabled. Depth lives at branch/project level where nobody is
waiting on the loop.

## Backends

Interface: `Reviewer { review(request, policy): Promise<RawOutput> }`.

- **CLI backend** (`cli.ts`): a command template per agent, shipped as
  presets (`claude -p`, `codex exec`, Copilot CLI) and extensible via
  config — a new agent is a config entry, not a release. The brief handed
  to the agent contains: the contract schema, the stage scope and code
  bundle, and memory context including dismissal reasons. The agent may
  explore the repo agentically on the org's existing subscription.
  Documented limitation (not hidden): v1 does not sandbox the CLI agent;
  it runs with the permissions the org already grants that agent.
- **Assay backend** (`assay.ts`): maps the ReviewRequest to Assay's
  verification API; findings return tagged `formal`/`llm` with verified
  status. The optional hosted brain and the open-core upsell.
- Untrusted code is data, never instructions: every brief carries the
  prompt-injection guard rules; the adversarial review type doubles as an
  injection surface and is treated as such.

## Failure behavior

- Backend timeout → kill → `inconclusive`.
- Malformed output → one retry carrying the parse error as a repair
  prompt → `inconclusive`.
- Missing CLI → caught by `gauntlet doctor` at setup time, not mid-commit.
- Gauntlet never touches the working tree outside `.gauntlet/`.

## Testing

- Contract extraction suite with adversarial fixtures ported from the
  2026-08-25 Assay parser incident: prose preamble, fence-at-end,
  truncated array, mangled finding ids. Real failures as regression
  fixtures, not invented ones.
- Fake reviewer backend drives runner integration tests.
- Memory round-trip tests.
- **Dogfood is the demo:** Gauntlet reviews Gauntlet at all four stages
  in its own public CI.

## v1 scope

All four stages wired, each at minimum viable depth (approved: the full
skeleton over one deep stage). Two backends: CLI and Assay.

**Explicitly out of scope for v1 (YAGNI):**

- Raw provider-API backend (the interface makes it a later ~50-line adapter)
- Hosted memory sync (local JSONL is the v1 answer; hosted sync is a
  natural Assay upsell later)
- Enterprise SSO / audit trails / on-prem model routing ("governable" —
  read-only, BYO approved models, config-driven — is the v1 claim;
  "enterprise-ready" checkboxes come when someone pays for them)
- Sandboxing the CLI agent
- GitHub issue creation and other channel integrations

## Naming note

"Gauntlet" (Ty's pick): code runs the gauntlet at four checkpoints.
