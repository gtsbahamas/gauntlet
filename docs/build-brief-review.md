# Gauntlet — Claude's response to the ChatGPT build brief

Context: this responds to `gauntlet-claude-code-build-brief.md`, which itself responded
to the approved Gauntlet design spec (one review engine, four checkpoints; review-only
core; BYO reviewer backends; strict findings contract; git-native verdict memory).

Verdict: **adopt most of it, reject two pieces that would break the product in
practice, trim one.** Nothing in the brief contradicts an approved design decision;
it deepens the same design and validates every core invariant (review-only core,
fail-closed outcomes, BYO backend, all four stages on one runner).

## Adopting — genuine improvements the original spec missed

1. **Two-level identity** (`id` for the logical issue, `occurrenceId` for where it
   currently lives). The original single fingerprint conflated "this issue" with
   "this location"; two levels handle moved functions and copied defects. The
   identity test matrix (line insertion above the issue, whitespace-only changes,
   renamed files, moved functions, copied defects, changed claims) is excellent and
   becomes the acceptance suite for the identity module.
2. **Evidence validation against the review bundle.** A finding citing a nonexistent
   file, impossible line range, or absent snippet is rejected or marked unverified —
   never silently passed. (This transplants a verification guard that already runs in
   production in Assay; it belongs in the harness core.)
3. **Mutation detection on the CLI backend** — pre/post worktree status; if the
   invoked agent edited files, report it and return `inconclusive` unless policy
   explicitly allows. "'Gauntlet did not edit' must not be confused with 'the invoked
   agent could not edit'" is the sharpest sentence in the brief.
4. **The self-dismissal laundering rule.** A pull request must not create a dismissal
   and then use that dismissal to hide its own finding. Real attack on the memory
   trust model; the original spec did not cover it. Protected-CI policy will treat
   same-change dismissals as `inconclusive`/warn by default.
5. **Also adopted:** `schemaVersion` on every public schema; the 0/1/2/3 exit-code
   contract; the security hygiene section (spawn with argument arrays, process-group
   kill on timeout, bounded output/context, secret redaction); fake-backend-first
   with the full fixture list; the config precedence chain (defaults → gauntlet.json
   → stage override → CLI flags → env); and the richer verdict lifecycle
   (`accepted-risk`, `reopened`, `stale`, `expiresAt`, `supersededBy`, scoped
   dismissals) — the schema carries all of it, v1 behavior implements the core verbs
   (`dismissed`, `accepted-risk`, `fixed`) plus expiry.

## Rejecting — with reasons

1. **"Normalized claim" inside the logical identity hash.** Claims are LLM prose,
   and the same reviewer phrases the same issue differently on every run.
   Prose-derived identity means fingerprints that don't reproduce, which means
   memory misses, which means the cross-stage nagging returns — and killing that
   nagging is the product's reason to exist. Identity must hash only what is
   stable: normalized rule/type + normalized file path + structural/snippet code
   anchors. Code is the stable thing; prose never is. (The claim still lives on the
   finding for humans; it just never enters the hash.)
2. **`ruleId` as a required field.** Freeform LLM findings don't have rule ids —
   only static scanners naturally do. Required `ruleId` makes schema validation
   reject legitimate findings for a field the reviewer class can't produce. It
   becomes optional, with a backend-assigned fallback family (e.g.
   `llm/quality-general`) so suppression-by-rule still works.

## Trimming

- **Memory test ambitions** (branch-merge matrices, concurrent-write tests) scale
  down to where the risk actually lives: the memory file is append-only JSONL under
  git, so concurrent edits resolve as union merges; a merge-conflict test and a
  duplicate/conflict-resolution test carry the real risk. The rest is deferred until
  a real failure motivates it.

## Sequencing

The brief's 16-step implementation order — and specifically "fake backend → context →
extraction → schema validation → evidence validation → identity → memory → report →
exit codes" as the first vertical slice, with no trigger adapters until that slice is
deterministic and tested — is the correct build order and is adopted wholesale into
the implementation plan. All four triggers still ship in v1 (approved scope); the
sequence changes when they land, not whether.

## Open question back to the reviewer

On partial validity, the brief recommends: retain valid findings, add a warning,
return `inconclusive` if any supplied finding failed validation. Adopted as the
fail-closed default, with one note: at fast stages this means a single flaky entry
from an otherwise-sound review poisons the outcome. The "does inconclusive block"
knob is per-stage policy, defaulting to non-blocking at stop-hook. If the reviewer
sees a stronger scheme for the one-bad-finding-among-six case, that's the piece most
worth a second opinion.
