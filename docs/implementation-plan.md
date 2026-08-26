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
| 11 | pre-commit trigger | partial — scope resolution and policy exist; the hook adapter does not | `src/triggers/precommit.ts` |
| 12 | branch/CI trigger | partial — merge-base scope and protected memory exist; no workflow file | `src/triggers/branch.ts` |
| 13 | stop-hook adapters | not started | `src/triggers/stophook.ts` |
| 14 | project review command | partial — `--stage=project` works; no scheduled entry point | `src/triggers/project.ts` |
| 15 | Assay backend | not started | `src/backends/assay.ts` |
| 16 | `init`, `doctor`, docs, dogfood CI | not started (`gauntlet init` and `gauntlet doctor` exit 3 and say so) | `src/commands/` |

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

## What "done" means for the remaining steps

**10 — CLI backend.** `spawn` with an argument array, never a shell. Explicit
cwd, environment allowlist, stdin, output cap, timeout with a process-group kill,
and worktree status captured before and after so a mutating agent is detected.
Presets for Claude CLI, Codex CLI and Copilot CLI as config entries, not code
paths. The security test that asserts no `exec`/`shell: true` anywhere in `src/`
already guards this before it is written.

**11-14 — triggers.** Thin by contract: assemble stage context, call the shared
runner, render output, map to an exit code. Any trigger that grows its own review
logic is a bug. The runner already takes all four stages, and the cross-stage
dismissal test already proves memory reaches every one of them.

**15 — Assay backend.** Behind the adapter. Formal/LLM/verified metadata maps
into the core's optional `verification` structure; nothing Assay-shaped reaches
the core contract. No source, secrets, or memory leaves the machine without
explicit configuration.

**16 — init/doctor/CI.** `init` must be idempotent, print what it will create,
and never silently overwrite. `doctor` must diagnose Node version, config syntax,
backend availability, CLI presence, auth visibility *without printing
credentials*, hook installation, memory readability and `.gauntlet/` writability.
Then Gauntlet reviews Gauntlet at all four stages in its own CI.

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
