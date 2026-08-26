# Implementation plan

Mapped to the build order in [`build-brief.md`](./build-brief.md). One vertical
slice at a time; type check and tests run after each. Status is honest: a step is
only "done" if it has passing tests behind it.

## Status

| # | Step | Status | Where |
|---|---|---|---|
| 1 | project/package skeleton | done | `package.json`, `tsconfig.json`, `vitest.config.ts` |
| 2 | versioned schemas and contract validation | done | `src/core/schema.ts`, `src/core/contract.ts` |
| 3 | evidence validation | done | `src/core/evidence.ts` |
| 4 | finding identity and occurrence identity | done | `src/core/identity.ts` |
| 5 | verdict memory | done | `src/core/memory.ts` |
| 6 | context assembly | done | `src/core/context.ts` |
| 7 | stage policies | done | `src/core/policy.ts` |
| 8 | fake reviewer backend | done | `src/backends/fake.ts` |
| 9 | shared runner and report output | done | `src/core/runner.ts`, `src/output/` |
| 10 | CLI backend and process controls | done | `src/backends/cli.ts`, `presets.ts`, `prompt.ts`, `src/core/worktree.ts` |
| 11 | pre-commit trigger | done | `src/triggers/precommit.ts` |
| 12 | branch/CI trigger | done | `src/triggers/branch.ts` |
| 13 | stop-hook adapters | done | `src/triggers/stophook.ts` |
| 14 | project review command | done | `src/triggers/project.ts` |
| 15 | Assay backend | done | `src/backends/assay.ts` |
| 16 | `init`, `doctor`, docs, dogfood CI | done | `src/commands/init.ts`, `doctor.ts`, `.github/workflows/ci.yml` |
| 17 | hosted Assay transport | done | `src/backends/assay.ts` (`transport: 'hosted'`) |
| 18 | opt-in usage signal | done | `src/core/signal.ts`, `scripts/prove-silence.mjs` |
| 19 | publish, and the two pre-commit tenants | done | npm `gauntlet-review`, `src/commands/init.ts` (`--merge-precommit`) |

**Slice 1 is complete and closed:** the full pipeline runs deterministically on
the fake backend —

```
fake backend -> ReviewRequest/context -> extraction -> schema validation
  -> evidence validation -> identity -> memory filtering -> report
  -> gate decision -> exit code
```

208 tests pass; `tsc --noEmit` is clean.

**Slice 2 (step 10) is complete and closed:** the CLI backend runs a real agent
CLI as a contained subprocess. 252 tests pass, including 26 that drive genuine
Node subprocesses rather than a mocked `spawn` — process-group termination with a
verified-dead grandchild, output caps, environment allowlisting, worktree
mutation detection, and the repair round trip.

Verified against the live `claude` CLI on 2026-08-26 (not a fixture): it found
the SQL injection and the plaintext password comparison in a seeded repo, cited
evidence that validated `exact` against the bundle, exited 1, and left
`git status` empty.

**Slice 3 (steps 11-14) is complete and closed:** all four triggers are thin
adapters over the one runner. 299 tests pass; `tsc --noEmit` is clean.

Verified live on 2026-08-26, not only in fixtures:

- All four stages run against this repository and resolve four genuinely
  different scopes from one engine — stop-hook saw the uncommitted edits to
  `src/cli.ts` and `src/commands/review.ts`, pre-commit saw an empty index and
  never started a backend, branch saw the `HEAD~1` delta, project swept the
  whole tree.
- The stop-hook round trip in a scratch repository: blocked with
  `{"decision":"block","reason":...}` and exit 0, the reason's own dismiss
  command was run verbatim, and the identical turn then passed with an empty
  stdout.
- The generated pre-commit hook driven by real `git commit`: blocked the commit
  (nothing in `git log`), let it through under `GAUNTLET_SKIP=1`, and failed
  closed with the bypass printed when `gauntlet` was absent from `PATH`.
- `--format=github` emitted one workflow command per finding with `:` escaped
  as `%3A` in properties and newlines as `%0A` in the message, and wrote the
  summary table to `$GITHUB_STEP_SUMMARY`.

**Slice 4 (steps 15-16) is complete and closed:** the Assay backend, `init`,
`doctor`, the documentation, and CI that reviews Gauntlet at all four stages.
350 tests pass; `tsc --noEmit` is clean.

Verified live on 2026-08-26:

- The Assay backend against the real `assay` 0.33.2 binary in a seeded repo: it
  found the SQL injection, cited `src/user.ts:4-4` — the actual offending line,
  not Assay's unit-start hint of 3 — validated `exact` against the bundle, and
  mapped `verification: {method: formal, status: verified}` into the core
  structure. It warned that 1 of 3 files was skipped for language rather than
  implying it had checked them.
- `gauntlet doctor` on a repository configured for the `claude` CLI printed
  `credentials visible: ANTHROPIC_API_KEY (names only; values are never
  printed)` with zero occurrences of the value in its output.
- `gauntlet init` planned 4 creates on a fresh repository, then reported every
  one as `left unchanged` on the second run.
- Every step of the dogfood CI job was executed locally first: four stages green
  with annotations, blocking findings exit 1, malformed output exits 2 with
  `reviewOutcome: inconclusive`.


**Slice 5 (step 17) is complete and closed:** the hosted Assay transport runs
behind the same adapter as the local binary. Verified live on 2026-08-26 against
`api.tryassay.ai` and `api.trylucid.dev` — both answered `/api/v1/forward` 200
(84,499 ms and 81,475 ms), and real repository files, not fixtures, drove the
three corrections recorded below.

**Slice 6 (steps 18-19) is complete and closed:** one opt-in measurement, the
proof that off means silent, and the fix for a loop `init` was building in the
exact configuration the README recommends. `gauntlet-review` 0.2.2 is published
to npm; the signal sink is live at `https://seatrial.io/api/gauntlet/signal`.

Verified live on 2026-08-26:

- `scripts/prove-silence.mjs` runs the whole pipeline with telemetry off under a
  network probe that fails the run on any outbound socket. Off is silent, proven
  rather than asserted.
- The stop-hook recursion `init` created: a Stop hook in the repository fired
  the agent that the `cli` backend was running in that same repository, so every
  review started a second review inside itself. Measured against the live
  `claude` CLI, 69s of agent time became ~140s and every commit came back
  `inconclusive` and blocked, citing a file gauntlet had written itself.
  `GAUNTLET_ACTIVE=1` in every backend environment ends it: same repo, same
  command, 9s, clean, pass.
- `public.gauntlet_signal` was queried directly on 2026-08-26 and held 0 rows,
  which is the expected reading — telemetry is off by default. The row count,
  not the npm download count, is the measurement.

438 tests pass; `tsc --noEmit` is clean.


## What "done" means for the remaining steps

**10 — CLI backend.** `spawn` with an argument array, never a shell. Explicit
cwd, environment allowlist, stdin, output cap, timeout with a process-group kill,
and worktree status captured before and after so a mutating agent is detected.
Presets for Claude CLI, Codex CLI and Copilot CLI as config entries, not code
paths. The security test that asserts no `exec`/`shell: true` anywhere in `src/`
already guards this before it is written.

## Decisions taken during slice 1

Small choices the brief left open, recorded here rather than parked as questions.

**`evidenceStatus` is a first-class field on `Finding`.** The brief requires
recording whether evidence was exact, re-anchored, or unavailable, but its
`Finding` sketch had nowhere to put it. Adding a field is additive to the
contract; hiding it inside `verification` would have conflated "did the reviewer
verify this" with "did we find the code it cited."

**Invalid means dropped; unavailable means kept.** A fabricated path, an absent
snippet, or an empty snippet is invalid — the finding is dropped, counted in
`invalidFindingCount`, and the outcome is inconclusive. `unavailable` is reserved
for the one case where the evidence genuinely cannot be checked and that is not
the reviewer's fault: an explicitly represented deleted file.

**Blocking findings claim exit 1 even when the review is also inconclusive.** CI
must tell four states apart. When a run has both a real critical finding and an
unreadable one, the actionable half wins the exit code and the JSON still reports
`reviewOutcome: "inconclusive"`. An inconclusive review with nothing actionable
in it is exit 2 — "the reviewer failed", not "your code is bad."

**Identity confidence has three tiers, and the lowest one pins to a location.**
`high` (structural anchor, path-free, survives renames), `medium` (path plus a
substantial snippet), `low` (thin snippet with no anchor — the line range joins
the hash so a weak identity creates a new finding instead of inheriting an
unrelated dismissal). The brief asked for exactly this behaviour; the tiers are
how it is made legible.

**`minConfidence` filters findings out of the report rather than only out of
blocking.** Two knobs for one policy would be surprising. The count of what was
filtered always appears in `warnings`, so nothing disappears silently. Only the
stop-hook sets a floor above `low` by default.

**`stale` is schema-only in v1.** The brief permits deferring `reopened`/`stale`.
`reopened` fell out of latest-wins resolution for free, so it is implemented;
`stale` needs a lifecycle nobody has specified yet, so it parses, warns, and does
nothing.

**Symlinks are never followed.** The brief says not to follow them outside the
repository without explicit policy. v1 skips all of them and records why, because
distinguishing an inside-link from an outside-link is a race against the
filesystem, not a check.

**A model-supplied `ruleId` is discarded rather than trusted.** Found by running
the real thing: three live `claude` runs over one 9-line file named the same SQL
injection `security/sql-injection-string-interpolation` once and
`security/sql-injection` the next time, with byte-identical evidence. That alone
changed the logical id and lost a dismissal recorded ninety seconds earlier. The
`Reviewer` interface now carries `ruleIdsAreStable`, false by default; only a
backend that declares otherwise (a static analyzer, a formal checker) gets its
rule id into the hash. The same three runs are also the proof the rest works:
three different titles, one identical logical id.

**Backends can attach warnings to a report.** `RawOutput.warnings` exists so the
copilot preset — whose flags could not be read from an installed binary — says so
in every report that uses it, instead of failing mysteriously at commit time.

**The CLI arg parser accepts `--flag value`, not only `--flag=value`.** Also
found by using it: the terminal output tells people to run
`gauntlet dismiss <id> --reason "..."`, and that exact command was rejected.
Value-taking flags are declared explicitly so a boolean flag can never swallow
the next argument.

**The stop-hook scope includes untracked files.** `git diff HEAD` sees tracked
files only, so a turn whose whole contribution was a brand new file would have
been reviewed as an empty diff — the exact case an agent stop-hook exists for.
The turn-diff scope unions the tracked diff with
`git ls-files --others --exclude-standard`, and tolerates a repository with no
commits yet. Pre-commit deliberately does NOT do this: work left out of the index
is work the author chose not to commit.

**`gauntlet.json` rejects unknown keys.** A typo'd `backned` that silently
reviews with defaults is how a gate ends up doing nothing while looking
configured.

## Decisions taken during slice 3

**One stop-hook adapter serves both Claude Code and Codex CLI.** Not an
assumption — Codex's native binary embeds the JSON schemas for its own hooks,
and `stop.command.output` documents the compatibility in the `reason` field:
*"Claude requires `reason` when `decision` is `block`; we enforce that semantic
rule during output parsing rather than in the JSON schema."* Both hosts name the
event `Stop`, both send `cwd` / `session_id` / `transcript_path` /
`stop_hook_active`, and both reject a block carrying an empty reason. So the
adapter speaks the intersection and is tested against it.

**The adapter emits only `decision` and `reason`.** `systemMessage`, `continue`,
`stopReason` and `suppressOutput` exist in Codex's schema and are not verified on
Claude Code's Stop event. A field that is right on one host and unverified on the
other has no place in an adapter that claims to serve both. A non-blocking result
therefore says its piece on stderr and writes nothing to stdout.

**`stop_hook_active` is honoured before anything else.** Both hosts set it while
replaying a turn a hook already blocked. Reviewing again there is how an agent
session gets stuck bouncing off its own reviewer, so it short-circuits ahead of
even resolving the repository.

**Every stop-hook failure path allows the turn.** Not a repository, malformed
payload, unknown backend, reviewer that threw — all of them exit 0 with a note on
stderr. A reviewer that wedges an agent session is worse than one that misses a
finding, and the hook is not the only checkpoint.

**The pre-commit hook fails closed.** A gate that waves commits through when its
own binary is missing looks configured and does nothing, and nobody audits a
check they believe is running. It prints the bypass (`GAUNTLET_SKIP=1`,
`--no-verify`) on the way out, so a human is never stuck and the bypass is a
deliberate act that lands in shell history. `.git/hooks` is not cloned, so this
cannot ambush a contributor who never installed Gauntlet.

**The empty-scope short-circuit lives in the runner, not in each trigger.**
Surfaced by building these adapters: a commit that stages only ignored files, or
a turn that touched nothing reviewable, would spawn an agent and burn the whole
stage timeout to reach "clean". `runReview` now returns early when the bundle is
empty and says so in a warning, so an empty scope never quietly resembles a real
pass. Every trigger inherits it.

**`gauntlet.json` gained `fake.fixture`.** Found while proving the stop-hook end
to end: there was no way to make an installed hook demonstrate itself without a
real agent. Pinning a fixture is how someone confirms a fresh hook actually fires.
An unknown fixture name is a configuration error, not a silent default.

**`--format` replaces `--json`, which still works.** `--json` alongside a
conflicting `--format` is rejected rather than silently resolved, on the same
principle as the strict config parser: two flags disagreeing about output is a
mistake worth surfacing, not arbitrating.

**The project workflow inspects its exit code instead of swallowing it.** The
stage is report-only, but blanket-ignoring the exit status would hide exit 3 (bad
configuration) and exit 2 (the reviewer failed) along with the findings — the two
things a 3am scheduled sweep most needs to shout about.

## Decisions taken during slice 4

**The Assay backend calls the local binary over MCP stdio by default.**
Verified before writing a line of it: `assay assess` defaults to publishing at
`https://tryassay.ai`, and the hosted 3-phase pipeline took **84,697 ms for a
three-line function** — it cannot meet the stop-hook's 60-second budget, let
alone a pre-commit's. The local `stream_verify` path runs 52 formal checks at
0.2 ms per unit and sends nothing anywhere.

*Superseded in part by slice 5 (below): the hosted transport is now built, but
opt-in, and refused at exactly the stages the measurement said it cannot serve.*

**`assay.baseUrl` refuses to run without `assay.sendSource: true`.** Setting a
URL is not the same act as consenting to send your source somewhere. Making the
second one explicit costs one config line and removes an entire class of
surprise.

**Assay's line number is a hint, never a citation.** Measured across three
probes: a statement alone on line 1 reports 1, alone on line 3 reports 3, but a
function declared on line 1 whose SQL injection sits on line 5 reports **1**. The
number points at the enclosing unit. An adapter that trusted it positionally
would cite the wrong code, fail evidence validation, and turn every Assay review
inconclusive — silently, because the reports would still look like reports.

**The snippet always comes from the bundle, never from Assay.** Its `evidence`
is prose with a truncated fragment inside it ("...interpolation: `SELECT * FROM
users WHERE id = ${"). The adapter pulls the fragment, shrinks it until it
matches real source, and cites that. A finding it cannot anchor is dropped with
a warning rather than given an invented line.

**Learned-rule findings are off by default.** One live call returned 48 of them
for three lines of code, with `{line}` placeholders in the evidence and an i18n
rule whose matches were `export`, `function`, `getUser`, `id`, `string`. Every
one would be unanchorable, and 48 invalid findings would drag every review to
inconclusive.

**The hardened spawn moved to `src/backends/process.ts`.** The Assay backend
needed a contained subprocess and the CLI backend already had one. Two copies of
process containment is how the second quietly loses its no-shell guarantee or
its process-group kill. There is now exactly one spawn in the codebase, and the
security test guards that file.

**`init` never overwrites, and that is what makes it idempotent.** Existing
files are classified, reported, and left alone; `--force` is the only way past.
Running it twice writes nothing the second time, which is the property that
makes it safe inside a setup script.

**`init` writes a Claude Code hook and only prints instructions for Codex.**
Claude Code's `settings.json` hook shape was read from working hooks. No
comparable verified schema exists for Codex's hooks file — its `hooks.json`
references live in an import-from-other-agents path — so it gets instructions.
Same principle as the stop-hook adapter's field list: a config that looks
installed but is wrong is worse than none.

**`doctor` prints credential names, never values, and grades unknown as
unknown.** It is the command people paste into issues. It also refuses a shell
to resolve binaries — walking `PATH` itself — because "it's only doctor" is how
a no-shell rule stops meaning anything.

**The dogfood CI job runs the fake backend on purpose.** It proves the wiring:
four stages resolving real scopes over this repository's real history, the
documented exit codes, and `init` idempotency. A CI job that needs an agent
subscription is a job that gets skipped, and a skipped gate is not a gate. Two
steps exist solely to prove the gate can still say no — one asserts exit 1 on a
blocking finding, one asserts exit 2 and `inconclusive` on malformed output. If
either ever passes silently, every green run above it means nothing.

## Decisions taken during slice 5 (the hosted Assay transport)

**One hosted entry point, and it is straight HTTPS.** Two candidates existed and
looked like different products: the `franklabs-gateway` MCP tool
`franklabs_assay_verify`, and `lucid-mcp`, which had timed out on 4 of 4 attempts
while its own `lucid_health` reported "ok". Reading both clients settled it —
they POST the same `/api/v1/forward` API to two hosts, and the only difference
that mattered was a hard-coded `AbortSignal.timeout(60_000)` inside `lucid-mcp`
firing against a pipeline that takes ~85s. Probed directly, 2026-08-26: both
hosts answered `/api/v1/health` 200 (757 ms, 517 ms) and both answered a real
`/api/v1/forward` 200 — 84,499 ms against `api.tryassay.ai`, 81,475 ms against
`api.trylucid.dev`. So neither MCP server is a dependency and no subprocess is
spawned; Gauntlet calls the HTTP API itself with `fetch`, which also means the
API key never touches argv or a child environment.

**The hosted transport is refused where it could only ever time out.** ~85s is
the floor — that is a *three-line* function — against stage budgets of 60s
(stop-hook) and 120s (pre-commit). Allowing it there is uniform but dishonest:
every stop-hook turn would burn a minute to reach a foregone `inconclusive`, and
pre-commit's `inconclusiveBehavior: 'block'` would block every commit for the
same reason. It therefore raises a `ConfigError` (exit 3) when the stage budget
is under 180,000 ms. The check is keyed on the budget, not on a hard-coded stage
list, so raising `stages.<stage>.timeoutMs` deliberately is honoured.

**`PARTIAL` is emitted, not dropped, and carries its uncertainty in
`confidence`.** `FAIL` -> `status: 'verified'` (the check ran and came back
against the code) with `confidence: 'high'` for formal and `'medium'` for LLM.
`PARTIAL` -> `status: 'unverified'`, `confidence: 'low'`, so the stage's existing
`minConfidence` floor decides whether it surfaces — no new knob. `PASS` is not a
defect and is not reported, only counted in a warning. An unrecognised verdict is
dropped rather than guessed at.

**Hosted findings emit no rule id.** Measured across two calls on byte-identical
source: 14 claims vs 12, one description of fourteen identical, verdict split
5/5/4 vs 2/4/6. Claim ids are a per-request sequence. Folding any of it into
identity would break the dismissal memory the whole product rests on, so the
hosted reviewer reports `ruleIdsAreStable: false` and identity falls back to
type + code anchor.

**Anchoring tries every code fragment in the prose, not the first.** The hosted
evidence is prose with backticked fragments embedded in it, and nested backticks
split into several runs; taking only the first meant a short leading fragment
could discard a finding whose later fragment sat verbatim in the file. Candidates
are now tried longest-first, with the "…: <tail>" form as the last resort.

## Corrections found by running slice 5 against real files

Three things the 3-line fixture hid, all caught by putting real repo files
(`src/core/worktree.ts`, 77 lines; `src/backends/process.ts`, 177 lines) through
the live hosted pipeline on 2026-08-26.

**A backend that dropped what it found could report `clean`.** `process.ts` came
back with one critical FAIL and one PARTIAL; neither anchored; the report was
`reviewOutcome: "clean"`, `gateDecision: "pass"`, exit 0, with the loss recorded
only in prose warnings no gate reads. Reproduced deliberately with 11 critical
FAILs: still clean, still exit 0. `RawOutput` now carries
`unreportableFindings`, which the runner folds into `invalidFindingCount` — the
channel that already means "not evidence the code is fine". Any backend gets
this, not just Assay.

**It quotes code with single quotes as often as backticks.** Both of
`process.ts`'s non-PASS claims quoted their code in single quotes — "Code line:
'if (binary === undefined) { ... }'" — and a backtick-only extractor dropped
both. Quoted runs are now candidates too. Across seven live responses (43
non-PASS claims): 38 -> 40 anchored, both recovered are the real-file drops, at
the correct lines, no regressions and no snippet absent from source.

**Latency is not flat, and the shipped number was the floor.** 69.6-84.5s for a
three-line function, 82.5s for 77 lines, **144.6s** for 177 lines. The docs and
`gauntlet doctor` said "~85s per file"; they now say "at least ~85s, more as
files grow" and the per-stage file estimate reads as an optimistic ceiling. The
180,000ms refusal threshold is only ~1.2x a mid-size file, so branch (600s)
realistically covers about four such files, not seven.

**Finding collapse was a fixture artifact, and was NOT changed.** On the 3-line
file, 38 anchored claims collapsed to 12 findings, because every claim anchored
to the only code line. On the two real files, zero collapses occurred. Using the
claim `category` as `type` would have recovered 12 -> 20 on the fixture and 0 ->
0 on real code, while trading a stable rule family for one whose *assignment*
drifts between runs (the same defect was `edge-case` in one response and
`type-safety` in another) — paying in memory misses for a benefit that only
exists in a toy file. What did change is visibility: the runner's collapse
warning now names the finding it collapsed instead of printing a bare hash,
because a later dismissal lands on everything that merged.
