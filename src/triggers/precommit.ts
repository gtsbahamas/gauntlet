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
