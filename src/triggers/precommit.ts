/**
 * Pre-commit trigger.
 *
 * The adapter is a shell script, because by the time a `.git/hooks/pre-commit`
 * runs there is no guarantee this package is loadable — that is precisely the
 * case the script has to handle well. So the interesting logic here is text
 * generation plus one decision: what happens when Gauntlet itself cannot run.
 *
 * It fails closed. A gate that quietly waves commits through when its own
 * binary is missing is a gate that looks configured and does nothing, which is
 * worse than having no gate at all — nobody audits a check they believe is
 * running. The script prints the bypass on the way out, so a human who needs
 * through is never stuck, and the bypass is a deliberate act that shows up in
 * shell history rather than an accident.
 *
 * `.git/hooks` is not cloned with a repository, so failing closed cannot ambush
 * a teammate who never installed Gauntlet: they will not have this file.
 */

export interface PreCommitScriptOptions {
  /** How to invoke gauntlet. Default resolves through PATH, then npx. */
  command?: string[];
  /** Environment variable that skips the hook entirely. */
  skipEnv?: string;
}

export const DEFAULT_SKIP_ENV = 'GAUNTLET_SKIP';

/**
 * A machine-readable marker, so identifying our own hook never depends on
 * matching prose that a later edit might reword.
 */
export const GAUNTLET_HOOK_MARKER = '# Managed by: gauntlet init';
export const GAUNTLET_CHAIN_MARKER = '# Chained by: gauntlet init --merge-precommit';

/** Where a chained-away hook is kept. Git only ever runs `pre-commit`. */
export const CHAINED_HOOK_PATH = '.git/hooks/pre-commit.local';

/**
 * Tools we can recognise in someone else's pre-commit hook.
 *
 * `.git/hooks/pre-commit` is a single slot, and more than one tool wants it.
 * The generic answer — "a hook exists, left unchanged" — is technically true and
 * practically useless: it does not say what the incumbent does, whether it
 * overlaps, or what to do next. Recognising the common neighbours by their own
 * install marker turns a shrug into an answer.
 *
 * `shipsafe-mcp` is here first because it is the one that ships from the same
 * house as Gauntlet, so a user hitting this collision is most likely holding
 * two of our things and wondering which one is running. Its marker was read out
 * of that package's own `dist/install_hooks.js`, not guessed.
 */
export interface KnownHook {
  readonly id: string;
  readonly label: string;
  /** Substrings that identify it. Any one match is enough. */
  readonly markers: readonly string[];
  /** What it does at commit time, in one line. */
  readonly does: string;
  /**
   * What it does when its own tooling is unavailable. This is the difference
   * that actually bites when two gates share a slot: a hook that fails open and
   * one that fails closed disagree about what silence means.
   */
  readonly onToolFailure: 'open' | 'closed';
}

export const KNOWN_HOOKS: readonly KnownHook[] = [
  {
    id: 'shipsafe-mcp',
    label: 'shipsafe-mcp (Seatrial Sentinel)',
    markers: ['# Managed by: npx shipsafe-mcp install-hooks', 'shipsafe-mcp scan'],
    does: 'scans staged source files with Sentinel and blocks on critical-or-above',
    onToolFailure: 'open',
  },
];

export type HookIdentity =
  | { kind: 'absent' }
  | { kind: 'gauntlet' }
  | { kind: 'chained' }
  | { kind: 'known'; hook: KnownHook }
  | { kind: 'unknown' };

/** Identify whatever currently occupies the pre-commit slot. */
export function identifyPreCommitHook(body: string | null): HookIdentity {
  if (body === null) return { kind: 'absent' };
  if (body.includes(GAUNTLET_CHAIN_MARKER)) return { kind: 'chained' };
  if (body.includes(GAUNTLET_HOOK_MARKER)) return { kind: 'gauntlet' };
  for (const hook of KNOWN_HOOKS) {
    if (hook.markers.some((m) => body.includes(m))) return { kind: 'known', hook };
  }
  return { kind: 'unknown' };
}

/**
 * The advice that goes with a collision, written once so `init` and `doctor`
 * cannot drift into telling the same user two different things.
 */
export function collisionNote(identity: HookIdentity): string[] {
  if (identity.kind !== 'known') return [];
  const { hook } = identity;
  // `null` is the absent line; '' is a deliberate blank one. Collapsing the two
  // is how this turned into a wall of text the first time.
  const lines: (string | null)[] = [
    `${hook.label} already owns ${PRE_COMMIT_HOOK_PATH}. It ${hook.does}.`,
    '',
    'These two do not do the same job, and neither replaces the other:',
    `  ${hook.label.padEnd(34)} one checkpoint  — the staged diff, at commit time`,
    '  gauntlet                           four checkpoints — agent turn, commit, branch, project',
    '',
    hook.onToolFailure === 'open'
      ? `The disagreement worth knowing about: ${hook.id} lets a commit through when its own scan`
      : null,
    hook.onToolFailure === 'open'
      ? 'cannot run, and gauntlet refuses one. Chained, the strict answer wins — which is what you'
      : null,
    hook.onToolFailure === 'open'
      ? 'want from a gate, but not something you should get by accident.'
      : null,
    hook.onToolFailure === 'open' ? '' : null,
    'Run both, cheapest gate first:',
    '',
    '    gauntlet init --merge-precommit',
    '',
    `That moves the existing hook to ${CHAINED_HOOK_PATH} and installs a dispatcher that runs`,
    'it first, then gauntlet. Undo it by moving that file back.',
  ];
  return lines.filter((line): line is string => line !== null);
}

/** Single-quote for POSIX sh. The only escaping this file needs to get right. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * POSIX sh, not bash: this runs on whatever `/bin/sh` is, including dash and
 * the Git-for-Windows shell. No arrays, no `[[`, no `local`.
 */
export function preCommitScript(options: PreCommitScriptOptions = {}): string {
  const skipEnv = options.skipEnv ?? DEFAULT_SKIP_ENV;
  const explicit = options.command;

  const resolveBlock =
    explicit && explicit.length > 0
      ? `GAUNTLET_CMD=${shellQuote(explicit.join(' '))}\n`
      : [
          'if command -v gauntlet >/dev/null 2>&1; then',
          '  GAUNTLET_CMD="gauntlet"',
          'elif [ -x "./node_modules/.bin/gauntlet" ]; then',
          '  GAUNTLET_CMD="./node_modules/.bin/gauntlet"',
          'else',
          '  GAUNTLET_CMD=""',
          'fi',
        ].join('\n');

  return `#!/bin/sh
${GAUNTLET_HOOK_MARKER}
# Installed by \`gauntlet init\`. Reviews the staged diff before a commit lands.
#
# Bypass, when you mean it:
#   ${skipEnv}=1 git commit ...     skip this hook only
#   git commit --no-verify ...      skip every pre-commit hook
set -u

if [ "\${${skipEnv}:-}" = "1" ]; then
  echo "gauntlet: skipped (${skipEnv}=1)" >&2
  exit 0
fi

# Nothing staged is not a review, it is a no-op. Bail before paying for a
# backend that would be handed an empty diff.
if git diff --cached --quiet 2>/dev/null; then
  exit 0
fi

${resolveBlock}
if [ -z "$GAUNTLET_CMD" ]; then
  echo "gauntlet: not found on PATH or in ./node_modules/.bin." >&2
  echo "gauntlet: this hook fails closed - a review gate that cannot run must not" >&2
  echo "          pretend it passed. Install it, or bypass deliberately:" >&2
  echo "            npm install -g gauntlet-review" >&2
  echo "            ${skipEnv}=1 git commit ...   # or: git commit --no-verify" >&2
  exit 1
fi

# shellcheck disable=SC2086
$GAUNTLET_CMD review --stage=pre-commit
STATUS=$?

if [ $STATUS -eq 3 ]; then
  echo "gauntlet: configuration is invalid, so nothing was reviewed (exit 3)." >&2
  echo "          Fix gauntlet.json, or bypass deliberately:" >&2
  echo "            ${skipEnv}=1 git commit ...   # or: git commit --no-verify" >&2
  exit 1
fi

if [ $STATUS -ne 0 ]; then
  echo "" >&2
  echo "gauntlet: commit blocked (exit $STATUS). Fix the findings above, dismiss one" >&2
  echo "          with \\\`gauntlet dismiss <id> --reason \\"...\\"\\\`, or bypass:" >&2
  echo "            ${skipEnv}=1 git commit ...   # or: git commit --no-verify" >&2
fi

exit $STATUS
`;
}

export const PRE_COMMIT_HOOK_PATH = '.git/hooks/pre-commit';

export interface ChainedPreCommitOptions extends PreCommitScriptOptions {
  /** Label of the hook being chained, for the message the user reads. */
  incumbent?: string;
}

/**
 * A dispatcher that runs the hook that was already there, then Gauntlet.
 *
 * Order is not arbitrary. The incumbent runs FIRST because the incumbent is
 * the cheap one — a static scan finishing in under a second — and Gauntlet's
 * pre-commit stage may spend a minute and real money invoking an agent. Paying
 * for the expensive gate to learn what the cheap gate already knew is a bad
 * trade every single commit.
 *
 * The chained hook keeps its own shebang and runs as its own program, so a
 * `bash` hook chained from this `sh` dispatcher still gets bash. Nothing here
 * sources or re-interprets somebody else's script.
 *
 * If the incumbent blocks, this stops there and reports it, rather than running
 * the second gate to produce a second opinion nobody asked for on a commit that
 * is already refused.
 */
export function chainedPreCommitScript(options: ChainedPreCommitOptions = {}): string {
  const skipEnv = options.skipEnv ?? DEFAULT_SKIP_ENV;
  const incumbent = options.incumbent ?? 'the hook that was already installed';

  return `#!/bin/sh
${GAUNTLET_CHAIN_MARKER}
# Two gates share one slot. This runs ${incumbent} first, then gauntlet.
#
# The original hook was moved to ${CHAINED_HOOK_PATH} and is run below.
# To undo: mv ${CHAINED_HOOK_PATH} ${PRE_COMMIT_HOOK_PATH}
#
# Bypass, when you mean it:
#   ${skipEnv}=1 git commit ...     skip gauntlet only; the chained hook still runs
#   git commit --no-verify ...      skip every pre-commit hook
set -u

CHAINED="$(git rev-parse --git-dir 2>/dev/null)/hooks/pre-commit.local"

if [ -x "$CHAINED" ]; then
  "$CHAINED" "$@"
  CHAINED_STATUS=$?
  if [ $CHAINED_STATUS -ne 0 ]; then
    echo "gauntlet: ${incumbent} blocked this commit (exit $CHAINED_STATUS); gauntlet did not run." >&2
    exit $CHAINED_STATUS
  fi
elif [ -e "$CHAINED" ]; then
  # Present but not executable: git would have silently skipped it too, which
  # is the failure mode this whole file exists to make visible.
  echo "gauntlet: $CHAINED exists but is not executable, so it was skipped." >&2
  echo "          chmod +x it, or remove it if you no longer want it." >&2
fi

${preCommitScript(options)
  .split('\n')
  .slice(1)
  .filter((line) => !line.startsWith('# Managed by: gauntlet init'))
  .join('\n')}`;
}
