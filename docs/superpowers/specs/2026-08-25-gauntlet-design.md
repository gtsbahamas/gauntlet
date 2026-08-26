# Gauntlet — one review engine, four checkpoints

**Date:** 2026-08-25
**Amended:** 2026-08-26 — folded in the three-way build consensus (Ty + Claude +
ChatGPT, round 2). See "Amendment log" at the foot of this document for exactly
what changed and why.
**Status:** Approved design (Ty). First vertical slice implemented.
**Posture:** Public open source (MIT) from day one. Solo build.

Implementation authority for the build itself is [`docs/build-brief.md`](../../build-brief.md),
with the review that shaped it at [`docs/build-brief-review.md`](../../build-brief-review.md).
This document is the design; the brief is the construction order.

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
  schema.ts      — versioned public schemas (finding, report, verdict, config)
  contract.ts    — lenient extraction, strict validation
  evidence.ts    — every claim checked against the actual review bundle
  identity.ts    — two-level identity: logical finding + occurrence
  memory.ts      — append-only verdict memory keyed by logical finding id
  context.ts     — scope assembly per stage (turn diff | staged | branch delta | repo)
  policy.ts      — per-stage budgets, config precedence, outcome/gate split
  runner.ts      — orchestrates one review run; the only path all four stages take
  errors.ts      — typed errors carrying their exit codes
src/backends/
  types.ts       — Reviewer interface and RawOutput
  fake.ts        — deterministic fixtures for the whole failure surface
  cli.ts         — BYO agent CLI (command templates: claude -p, codex exec, copilot, …)
  assay.ts       — hosted verified-findings backend (Assay API)
src/triggers/
  stophook.ts  precommit.ts  branch.ts  project.ts   — thin adapters only
src/output/
  terminal.ts  json.ts  exit-codes.ts
src/cli.ts       — gauntlet init | review --stage=<s> | dismiss <id> | doctor
```

**Data flow:** trigger fires → `context` builds a ReviewRequest for that
stage's scope → `runner` hands it to the configured backend with the
stage's policy → backend returns raw output → `contract` extracts and
validates (fail closed) → `evidence` checks every claim against the bundle
→ `identity` assigns logical and occurrence ids → `memory` filters
already-adjudicated findings → report emitted as terminal text + JSON +
exit code. The coding harness consumes the report and makes fixes;
Gauntlet's job ends at the report.

**Adoption:** `gauntlet init` wires all four triggers in one command —
stop-hook config for detected agent harnesses, a pre-commit hook, a
GitHub Actions workflow for branch level, a scheduled/manual entry for
whole-project. One config file, `gauntlet.json`: backend choice, enabled
review types, per-stage policy overrides.

**Rules of the core:** never calls a model, never edits a file, never
writes outside `.gauntlet/`.

## The findings contract

Every public schema carries `schemaVersion`. Two finding shapes exist: the
**raw finding** a backend is asked to emit, and the **normalized finding**
that appears in a report. Identity is Gauntlet's job, not the reviewer's —
an LLM cannot produce a stable fingerprint across runs, so it is never
asked to.

```ts
RawFinding {              // what the reviewer returns
  ruleId?       // optional: static backends have one, freeform LLM findings do not
  type          // 'quality' | 'security' | 'adversarial' | … (extensible)
  severity      // 'critical' | 'high' | 'medium' | 'low' | 'info'
  title         // one line
  claim         // the specific assertion of what is wrong
  evidence      // { file, startLine, endLine, snippet } — must cite real code
  verification? // { method, status, details? }
  suggestion    // what the fixer should do (prose, not a patch)
  confidence    // 'high' | 'medium' | 'low'
}

Finding extends RawFinding {   // what Gauntlet emits
  schemaVersion  // 1
  id             // logical issue identity — survives movement, never from prose
  occurrenceId   // this instance: logical id + current path + current range
  ruleId         // always set; freeform findings get an `llm/<type>-general` family
  evidenceStatus // 'exact' | 'reanchored' | 'unavailable'
  provenance?    // { backend, model?, reviewerRunId }
}

Report {
  schemaVersion, reportId, stage, backend, startedAt, durationMs
  reviewOutcome  // 'clean' | 'findings' | 'inconclusive'  — what happened
  gateDecision   // 'pass' | 'block' | 'warn'              — what to do about it
  findings: Finding[]
  suppressedFindingCount, invalidFindingCount
  warnings: string[], errors: string[]
}
```

Contract rules:

- **Lenient extraction, strict validation.** The extractor tolerates
  prose-wrapped, fence-anywhere, and unterminated-fence JSON. Two
  *competing* payloads are rejected rather than guessed between. Whatever
  survives extraction must pass the schema exactly.
- **Per-finding validation.** One malformed finding does not discard its
  five valid siblings. It is counted in `invalidFindingCount`, described in
  `warnings`, and it makes the outcome `inconclusive`.
- **`inconclusive` is never `clean`.** Exit codes distinguish
  clean / findings / inconclusive / bad-configuration so CI can tell
  "reviewer failed" from "code is fine." Silence is never success.
- **`ruleId` is optional on input, always present on output.** Requiring it
  would reject legitimate freeform findings for a field that class of
  reviewer cannot produce.

## Finding identity

**Prose never enters the hash.** The same model phrases the same issue
differently on every run, so a prose-derived fingerprint does not
reproduce — and a fingerprint that does not reproduce means memory misses,
which means the cross-checkpoint nagging comes straight back.

Two levels:

```
logical finding id (`id`):
  stable rule family (see below)
  structural symbol anchor when available (nearest enclosing declaration,
    qualified by its container: `UserRepo.load`)
  normalized snippet anchor (whitespace- and newline-collapsed)

occurrence id (`occurrenceId`):
  logical finding id + current file path + current evidence range
```

**A model-supplied `ruleId` is not identity material and is discarded.** It
looks structured, but it is generated text and it does not reproduce: measured
against the live Claude CLI on 2026-08-26, one SQL injection with byte-identical
evidence came back as `security/sql-injection-string-interpolation` on one run
and `security/sql-injection` on the next, which changed the logical id and broke
a dismissal recorded minutes earlier. Model-class backends therefore always get
the deterministic `llm/<type>-general` family. A backend that declares
`ruleIdsAreStable` — a static analyzer, a formal checker — has its rule id
honoured, because `no-unused-vars` genuinely is the same string every time.

Identity confidence degrades explicitly rather than silently:

| Confidence | When | Identity includes |
|---|---|---|
| high | a structural anchor was found | rule family + symbol + snippet (no path — survives renames) |
| medium | no structural anchor, snippet is substantial | rule family + path + snippet |
| low | no anchor and a thin snippet | the above plus the line range, so a weak identity creates a NEW finding instead of inheriting someone else's dismissal |

The acceptance matrix (all implemented as tests): lines inserted above,
whitespace-only changes, a snippet reflowed across lines, renamed files,
moved functions, copied defects in two places, a changed claim over the
same code, similar prose over different root causes.

## Evidence validation

The reviewer receives a bounded review bundle. Before a finding enters a
report, its evidence is checked **against that bundle**, not taken on
trust:

1. normalize the path (repo-relative, posix, no escape);
2. confirm the file is in the bundle, or is an explicitly represented deleted file;
3. confirm the line range is positive and ordered;
4. confirm the snippet matches at that range, or safely re-anchors elsewhere
   in the file (nearest occurrence to the claim);
5. record `exact`, `reanchored`, or `unavailable`;
6. reject anything that cannot be grounded.

A fabricated path, a snippet that appears nowhere in the cited file, or an
empty snippet is **invalid**: the finding is dropped, counted, and the
review is inconclusive. Never trust line numbers alone.

## Review outcomes and gate decisions

These are separate fields, because they answer different questions:

```
reviewOutcome = what happened during review
gateDecision  = what this stage should do about it
```

Both `findings + warn` and `inconclusive + block` are legitimate. This is
what resolves the one-flaky-finding-among-six case: a single unverifiable
entry makes the *outcome* inconclusive without automatically blocking a
fast stage, while a stage that wants to be strict still can.

| Stage | Inconclusive behavior |
|---|---|
| stop-hook | warn (still blocks on a valid critical finding) |
| pre-commit | block |
| branch | block in CI |
| project | report / warn |

Exit codes:

```
0 = clean or non-blocking result according to the invoking policy
1 = blocking findings
2 = inconclusive / operational failure
3 = invalid invocation or configuration
```

A stop-hook configured to be non-blocking may return 0 on an inconclusive
review. It may **not** rewrite the report to `clean`.

## Verdict memory

`.gauntlet/memory.jsonl`, committed to the repo by default so the team
and CI share one brain. Append-only by construction: two branches that
both appended merge as a union, and nothing ever reads-modifies-writes the
file.

```ts
VerdictRecord {
  schemaVersion, recordId, findingId
  verdict    // 'dismissed' | 'accepted-risk' | 'fixed' | 'reopened' | 'stale'
  reason, by, at, stage
  scope      // 'repository' | 'path' | 'rule' | 'occurrence'
  path?, ruleId?, occurrenceId?, expiresAt?, supersededBy?
}
```

- `gauntlet dismiss <id> --reason "…"` records an adjudication. From then
  on that finding is filtered at **every** stage. A dismissal with no
  reason is refused.
- Dismissals are git-native: code-reviewed, blame-visible, revertible.
- Dismissal reasons are injected into future review briefs so the
  reviewer stops re-deriving rejected findings.
- Corrupt or missing memory never blocks a commit: bad lines are skipped
  individually with diagnostics, git conflict markers are tolerated (both
  sides survive), a missing file is empty memory.
- **Conflicting verdicts never silently favour dismissal.** The most recent
  verdict wins; an exact tie between different verdicts keeps the finding
  visible and puts a warning in the report.
- **Self-dismissal laundering is refused.** A change may not create a
  dismissal and then use that dismissal to hide its own finding. At the
  branch stage, records introduced by the change under review do not
  suppress; the finding stays visible with a warning. When the base cannot
  be read, the report says protection is inactive rather than pretending.
- **Security findings are stricter.** A blanket `path`- or `rule`-scoped
  dismissal does not suppress a security finding; it must be dismissed
  explicitly.
- v1 implements `dismissed`, `accepted-risk`, `fixed`, `reopened` and
  expiry. `stale` is carried in the schema and documented as deferred.

## Stage policies (defaults; every cell overridable)

| Stage | Scope | Budget | Review types | Blocking default |
|---|---|---|---|---|
| stop-hook | the turn's diff | 60s | quality + security, quick pass | critical only |
| pre-commit | staged diff | 2 min | quality + security | high and above |
| branch | delta vs merge base | 10 min | all, incl. adversarial | CI exit code |
| project | whole repo | unbounded, scheduled | all + house rules | report only |

Configuration precedence: built-in defaults → `gauntlet.json` → stage
override → CLI flags → environment variables. An absent override never
erases a default.

The blocking column is trust engineering: fast stages must be tolerable
or they get disabled. Depth lives at branch/project level where nobody is
waiting on the loop.

## Backends

Interface: `Reviewer { review(request, policy): Promise<RawOutput> }`, with
an optional `repair()` for a single retry carrying the parse error.
`RawOutput` preserves stdout, stderr, exit code, timeout status, duration,
truncation, and **which files the backend mutated**.

- **Fake backend** (`fake.ts`): built first, and the reason the pipeline
  could be finished before any model was involved. Deterministic fixtures
  for clean, findings, prose-wrapped, fenced, fence-at-end, malformed,
  truncated, empty, timeout, nonzero exit, fabricated evidence, partial
  validity, prompt injection, competing reports, mangled ids, invalid
  ranges, missing snippets, duplicates, and a mutating agent.
- **CLI backend** (`cli.ts`): a command template per agent, shipped as
  presets (`claude -p`, `codex exec`, Copilot CLI) and extensible via
  config — a new agent is a config entry, not a release. Safe process
  execution only: argument arrays, never shell interpolation; explicit cwd,
  environment allowlist, output cap, and process-group kill on timeout.
  **Mutation detection:** worktree status before and after. If the invoked
  agent edited files, that is reported and the review returns
  `inconclusive` unless policy explicitly allows it. "Gauntlet did not
  edit" must never be confused with "the invoked agent could not edit."
  Documented limitation (not hidden): v1 does not sandbox the CLI agent;
  it runs with the permissions the org already grants that agent.
- **Assay backend** (`assay.ts`): maps the ReviewRequest to Assay's
  verification API; findings return tagged `formal`/`llm` with verified
  status, mapped into the core's optional `verification` structure. Assay
  concepts stay behind the adapter. The optional hosted brain and the
  open-core upsell.
- Untrusted code is data, never instructions: every request carries the
  prompt-injection guard rules; the adversarial review type doubles as an
  injection surface and is treated as such. Secrets are redacted from the
  bundle before either the reviewer or the report sees them.

## Failure behavior

- Backend timeout → kill the process group → `inconclusive`. A repair
  retry can rescue a parse failure; it can never rescue a timeout.
- Malformed or competing output → one repair retry carrying the parse
  error → `inconclusive` if it fails again.
- Unverifiable evidence → the finding is dropped and the review is
  `inconclusive`, with the valid findings still reported.
- Backend mutated the worktree → `inconclusive`.
- Missing CLI → caught by `gauntlet doctor` at setup time, not mid-commit.
- Gauntlet never touches the working tree outside `.gauntlet/`.

## Testing

- Contract extraction suite with adversarial fixtures ported from the
  2026-08-25 Assay parser incident: prose preamble, fence-at-end,
  truncated array, mangled finding ids. Real failures as regression
  fixtures, not invented ones.
- The identity acceptance matrix above, in full.
- Evidence validation: exact, re-anchored, fabricated path, path escape,
  absent snippet, empty snippet, deleted file.
- Memory: round trip, append-not-rewrite, corrupt lines, git conflict
  markers, duplicates, conflicts, expiry, all four scopes, laundering,
  security strictness.
- Fake reviewer backend drives runner integration tests across all four
  stages, including the cross-stage dismissal that is the product's whole
  claim.
- Security: prompt injection as data, path traversal, no shell execution
  anywhere in `src/`, secret redaction before the reviewer sees a file.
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

---

## Amendment log

**2026-08-26 — three-way build consensus.** The original spec was reviewed
by ChatGPT into a build brief, which Claude reviewed back, which ChatGPT
revised. Round 2 settled it. Six changes were folded into the design above;
nothing already approved was reversed.

| Amendment | Why |
|---|---|
| **Two-level identity** (`id` + `occurrenceId`) replaces the single `fingerprint` | The one field conflated "this issue" with "where it lives", which cannot express a moved function or a copied defect |
| **Prose is banned from the identity hash** | The brief's original "normalized claim" component would not reproduce across runs; identity anchors on code, because code is the stable thing |
| **`ruleId` is optional on input** | Requiring it would reject legitimate freeform LLM findings for a field that reviewer class cannot produce; a deterministic `llm/*` fallback family preserves rule-scoped suppression |
| **Evidence validation against the bundle** | A finding citing a nonexistent file, an impossible range, or an absent snippet must never silently pass. Transplanted from a guard already running in Assay production |
| **Mutation detection on the CLI backend** | "Gauntlet did not edit" is not the same claim as "the invoked agent could not edit", and only one of them was actually true |
| **The self-dismissal laundering rule** | A PR must not create a dismissal and then use it to hide its own finding — a real attack on the memory trust model the original spec did not cover |
| **`schemaVersion` on every public schema** | Versioning the contract from day one is far cheaper than retrofitting it |
| **`reviewOutcome` / `gateDecision` split** | Resolves the open question Claude raised: one flaky finding among six should not be able to poison a fast stage, but a strict stage must still be able to block |

**2026-08-26 — measured correction, from running a real agent.** The identity
rule "prose never enters the hash" was implemented, but a model-invented
`ruleId` was still being trusted as though it came from a static analyzer. Three
live Claude CLI runs over one 9-line file showed the same defect renamed between
runs, which was enough to change the logical id and lose a dismissal. Rule ids
are now honoured only from backends that declare them stable; everything else is
keyed on the code anchors. The same three runs confirmed the rest of the design
holds: identical logical ids across independent invocations whose titles and
claims all differed.

Trimmed rather than adopted: the brief's branch-merge and concurrent-write
memory matrices. The memory file is append-only JSONL under git, so
concurrent edits resolve as union merges; a merge-conflict test and a
duplicate/conflict test carry the real risk. The rest is deferred until a
real failure motivates it.
