# Gauntlet

**One review engine, four checkpoints.** A provider-neutral code review harness
that runs at your agent's stop-hook, your pre-commit hook, your branch CI, and
your whole-project audit — and remembers, across all four, what you already
decided.

MIT. Node 20+. Near-zero dependencies.

> **Status: it reviews real code with a real agent.** The pipeline and the BYO
> agent-CLI backend are built and tested; verified end to end against the live
> `claude` CLI. The Assay backend, the trigger adapters (pre-commit hook, CI
> workflow, stop-hook config), and `init`/`doctor` are not built yet — they exit
> 3 and say so. See [`docs/implementation-plan.md`](docs/implementation-plan.md)
> for exactly what is and is not done.

## Why

Review happens at four disconnected points, each with its own tool, its own
output format, and no shared memory. The same finding nags at every checkpoint. A
dismissal at one is invisible to the rest. Gauntlet is one engine invoked at all
four, with one findings contract and one verdict memory.

It **analyzes**. It never writes fixes, never edits source, and never writes
outside `.gauntlet/`. A reviewer that cannot edit cannot rationalize its own
fixes — and a read-only tool is what a governed environment can actually approve.

## Try the pipeline

```bash
npm install
npm test              # 252 tests
npm run typecheck
npm run build

# Drive the whole pipeline with the fake backend
node dist/cli.js review --stage=project --fixture=findings --json
node dist/cli.js review --stage=pre-commit --fixture=critical-finding   # exits 1
node dist/cli.js review --stage=pre-commit --fixture=malformed          # exits 2, never "clean"

# Then dismiss one and watch it disappear from every stage
node dist/cli.js dismiss <finding-id> --reason "the id is internal, never user input"
```

## Use a real reviewer

Point Gauntlet at the coding agent you already pay for. Presets ship for the
CLIs whose flags were read from their own `--help`; anything else is an argv
array you supply.

```json
{ "version": 1, "backend": "cli", "cli": { "provider": "claude" } }
```

| Provider | Invocation | Verified |
|---|---|---|
| `claude` | `claude --print --output-format text --disallowedTools Edit,Write,…` | yes |
| `codex` | `codex exec --sandbox read-only --skip-git-repo-check --color never -` | yes |
| `copilot` | `copilot -p` | **no** — flags unread; the report says so on every run |
| custom | your own `cli.command` argv array | — |

```bash
node dist/cli.js review --stage=pre-commit --file src/login.ts
```

What the child process gets: the prompt on **stdin** (never argv, which shows up
in `ps`), an **allowlisted environment** rather than yours, its own **process
group** so a timeout kills anything it spawned, a **capped** stdout, and a
worktree **photographed before and after**. If it edits a file, the review is
`inconclusive` and the report names the file.

## Commands

```
gauntlet review --stage=<stop-hook|pre-commit|branch|project> [options]
gauntlet dismiss <finding-id> --reason "<why>" [--scope=…] [--expires=…]
gauntlet init      (not implemented yet)
gauntlet doctor    (not implemented yet)
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | clean, or a non-blocking result according to the invoking stage's policy |
| 1 | blocking findings |
| 2 | inconclusive review or operational failure |
| 3 | invalid invocation or configuration |

CI can tell all four apart. That is the point: "the reviewer crashed" and "your
code is fine" must never produce the same exit code.

## The two fields people conflate

```
reviewOutcome  what happened during the review   clean | findings | inconclusive
gateDecision   what this stage does about it     pass  | block    | warn
```

They are separate on purpose. One unverifiable finding among six makes the
*outcome* inconclusive without forcing a fast stage to block; a strict stage can
still block on it. A non-blocking stop-hook may exit 0 on an inconclusive review
— it may **not** rewrite the report to `clean`.

## Verdict memory

`gauntlet dismiss <id> --reason "…"` appends one auditable record to
`.gauntlet/memory.jsonl`. From then on, that finding is filtered at **every**
stage. The file is committed, so the team and CI share one brain; it is
append-only JSONL, so two branches that both appended merge as a union.

Guardrails that are not optional:

- A dismissal with no reason is refused.
- Conflicting verdicts never silently favour dismissal — the finding stays
  visible with a warning.
- A change may not create a dismissal and then use it to hide its own finding.
  At the branch stage, records introduced by the change under review do not
  suppress.
- Security findings are not suppressed by blanket path- or rule-scoped
  dismissals.
- Corrupt memory never blocks a commit: bad lines are skipped with diagnostics,
  git conflict markers are tolerated, a missing file is empty memory.

## Finding identity

A finding's logical `id` survives lines inserted above it, reformatting, a
renamed file, and a moved function — because it is anchored on the enclosing
symbol and the normalized code, never on the reviewer's prose. Its
`occurrenceId` says where that issue currently lives, so one defect copied into
two places is one issue with two occurrences.

Measured, not asserted. Three independent live `claude` runs over the same file:

```
run A  f_e35231e1f1873e22  "Password check compares plaintext values with ==="
run B  f_e35231e1f1873e22  "Password comparison uses non-constant-time equality"
run C  f_e35231e1f1873e22  "Password comparison uses non-constant-time equality"
```

Three different titles. One id. That is what a dismissal has to survive.

A model's own `ruleId` is deliberately thrown away, for the same reason its prose
is: in those runs one SQL injection was named `security/sql-injection` on one
pass and `security/sql-injection-string-interpolation` on another. A backend that
declares `ruleIdsAreStable` — a static analyzer — keeps its rule id.

When identity confidence is low, Gauntlet creates a *new* finding rather than
letting a weak match inherit someone else's dismissal.

## Evidence is checked, not trusted

Every finding's evidence is validated against the actual review bundle: the path
must resolve inside the repo and be in the bundle, the range must be positive and
ordered, and the snippet must match — or safely re-anchor to where it really is.
A fabricated path, or a snippet that appears nowhere in the cited file, is
discarded and the review is marked inconclusive. Valid findings in the same
report are still emitted.

## Trust boundaries (stated plainly)

- **Repository content is untrusted data.** Every request carries explicit
  prompt-injection guard rules. Source, comments, docs, fixtures and file names
  are treated as an injection surface.
- **Secrets are redacted** from the bundle before the reviewer or the report sees
  them. Redaction is best-effort pattern matching, not a guarantee.
- **Gauntlet does not sandbox your CLI agent.** An invoked agent runs with the
  permissions your organisation already grants it. Gauntlet contains what it can
  — no shell, argv arrays only, an allowlisted environment, its own process
  group, a killed group on timeout — and it detects worktree mutations and
  returns `inconclusive`. But "Gauntlet did not edit" is not the same claim as
  "the agent could not edit", and only the first one is ours to make. The
  `codex` preset asks that CLI for its own `read-only` sandbox; the `claude`
  preset denies the edit tools. Neither is a substitute for a real sandbox.
- **Gauntlet does not guarantee your code is safe.** It is a review harness with
  evidence checks and policy controls. It finds what the configured reviewer
  finds.

## Configuration

`gauntlet.json`, versioned. Precedence: built-in defaults → `gauntlet.json` →
stage override → CLI flags → environment variables.

```json
{
  "version": 1,
  "backend": "fake",
  "reviewTypes": ["quality", "security"],
  "ignore": ["node_modules/**", "dist/**", "coverage/**"],
  "stages": {
    "stop-hook": { "blockingSeverity": "critical" },
    "pre-commit": { "blockingSeverity": "high", "inconclusiveBehavior": "block" }
  }
}
```

Unknown keys are rejected. A typo that silently reviews with defaults is how a
gate ends up doing nothing while looking configured.

## Documents

- [`docs/superpowers/specs/2026-08-25-gauntlet-design.md`](docs/superpowers/specs/2026-08-25-gauntlet-design.md) — the design
- [`docs/build-brief.md`](docs/build-brief.md) — the implementation authority
- [`docs/build-brief-review.md`](docs/build-brief-review.md) — the review that shaped it
- [`docs/implementation-plan.md`](docs/implementation-plan.md) — build order, status, and decisions taken
