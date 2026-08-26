/**
 * Worktree mutation detection.
 *
 * "Gauntlet did not edit your files" and "the agent Gauntlet invoked could not
 * edit your files" are different claims, and only the first one is ours to make.
 * So we photograph the worktree before handing control to a backend and again
 * after, and report any difference.
 *
 * A repository we cannot photograph returns null, which the runner reports as
 * "mutation could not be verified" rather than as "nothing was mutated".
 */
import { execFileSync } from 'node:child_process';
import { globToRegExp } from './context.js';

export type WorktreeSnapshot = ReadonlyMap<string, string>;

/**
 * `git status --porcelain=v1 -z --untracked-files=all`, parsed.
 *
 * -z is not optional: without it git quotes and escapes paths containing spaces
 * or unicode, and a path that round-trips wrong is a mutation we would miss.
 */
export function snapshotWorktree(repoRoot: string): WorktreeSnapshot | null {
  let raw: string;
  try {
    raw = execFileSync(
      'git',
      ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch {
    return null;
  }

  const out = new Map<string, string>();
  const fields = raw.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry === undefined || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    out.set(filePath, status);
    // Rename and copy entries carry a second, NUL-separated origin path.
    if (status[0] === 'R' || status[0] === 'C') {
      const origin = fields[i + 1];
      if (origin !== undefined && origin !== '') {
        out.set(origin, status);
        i++;
      }
    }
  }
  return out;
}

/**
 * Paths whose status differs between two snapshots. Returns null when either
 * snapshot is unavailable — we do not report "no mutations" on missing evidence.
 */
export function diffSnapshots(
  before: WorktreeSnapshot | null,
  after: WorktreeSnapshot | null,
  ignore: readonly string[] = [],
): string[] | null {
  if (before === null || after === null) return null;

  const changed = new Set<string>();
  for (const [file, status] of after) {
    if (before.get(file) !== status) changed.add(file);
  }
  for (const file of before.keys()) {
    if (!after.has(file)) changed.add(file);
  }

  const matchers = ignore.map(globToRegExp);
  return [...changed].filter((file) => !matchers.some((re) => re.test(file))).sort();
}
