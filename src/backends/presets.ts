/**
 * Agent CLI presets.
 *
 * A new provider should be a configuration entry, not a release. These are the
 * entries we ship; anything else is `command` in `gauntlet.json`.
 *
 * `verified` means the flags below were read out of that binary's own `--help`
 * on a machine where it was installed. An unverified preset is a starting point,
 * not a promise — the backend says so in the report rather than letting you find
 * out at commit time.
 */

export type PromptTransport = 'stdin' | 'arg';

export interface CliPreset {
  readonly name: string;
  /** argv, never a shell string. argv[0] is the binary. */
  readonly command: readonly string[];
  readonly promptVia: PromptTransport;
  /** Extra environment variables this provider needs to authenticate. */
  readonly envAllowlist: readonly string[];
  /**
   * Files this CLI writes into the repository as its own bookkeeping.
   *
   * They are not edits to the user's source, so counting them as worktree
   * mutations turns every review inconclusive for a reason the user cannot act
   * on. Kept narrow and per-file: `.claude/settings.json` is deliberately NOT
   * here, because an agent editing the config that runs its own reviewer is
   * precisely the thing mutation detection exists to catch.
   */
  readonly mutationIgnore?: readonly string[];
  readonly verified: boolean;
  readonly notes: string;
}

/** Always passed through. Without PATH and HOME most CLIs cannot even start. */
export const BASE_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TZ',
  'NO_COLOR',
];

export const CLI_PRESETS: Record<string, CliPreset> = {
  claude: {
    name: 'claude',
    // -p/--print is Claude Code's non-interactive mode; with no prompt argument
    // it reads the prompt from stdin. The edit tools are denied explicitly:
    // Gauntlet's contract is that a reviewer cannot write, and saying so to the
    // agent is cheaper than detecting the damage afterwards.
    command: [
      'claude',
      '--print',
      '--output-format',
      'text',
      '--disallowedTools',
      'Edit,Write,MultiEdit,NotebookEdit',
    ],
    promptVia: 'stdin',
    envAllowlist: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_REGION', 'AWS_PROFILE'],
    // Claude Code keeps a compaction counter in the project it runs in. Observed
    // 2026-08-26: it appears on every invocation and was being reported as the
    // agent having edited the worktree.
    mutationIgnore: ['.claude/compact_count'],
    verified: true,
    notes: 'flags read from `claude --help`, 2026-08-26',
  },

  codex: {
    name: 'codex',
    // `codex exec -` reads instructions from stdin. read-only is the sandbox
    // mode that matches a reviewer: model-generated shell commands cannot write.
    command: ['codex', 'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never', '-'],
    promptVia: 'stdin',
    envAllowlist: ['OPENAI_API_KEY', 'CODEX_HOME', 'CODEX_API_KEY'],
    verified: true,
    notes: 'flags read from `codex exec --help`, 2026-08-26',
  },

  copilot: {
    name: 'copilot',
    command: ['copilot', '-p'],
    promptVia: 'stdin',
    envAllowlist: ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST'],
    verified: false,
    notes:
      'UNVERIFIED: the Copilot CLI was not installed on the machine this preset was written on, so its flags were not read from its own --help. Confirm them and override with `cli.command` in gauntlet.json before relying on this.',
  },
};

export function resolvePreset(provider: string): CliPreset {
  const preset = CLI_PRESETS[provider];
  if (preset === undefined) {
    throw new Error(
      `unknown cli provider "${provider}"; known presets are ${Object.keys(CLI_PRESETS).join(', ')} — or set cli.command to an explicit argv array`,
    );
  }
  return preset;
}
