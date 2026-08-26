/**
 * `gauntlet init` — wire the four checkpoints into a repository.
 *
 * Two rules govern this file:
 *
 * **It never silently overwrites.** Every target is classified before anything
 * is written, the plan is printed, and an existing file is left exactly as it
 * is unless `--force` says otherwise. A tool that quietly replaces the
 * pre-commit hook someone else installed has broken their repository to install
 * itself.
 *
 * **It is idempotent.** Running it twice creates nothing the second time and
 * says so. That is what makes it safe to put in a setup script.
 *
 * What it will NOT do: write a config file whose format it cannot verify. The
 * Claude Code hook shape here was read from working hooks; no comparable
 * verified schema exists for Codex's hooks file, so Codex gets printed
 * instructions instead of a guessed file. A wrong config that looks installed
 * is worse than no config.
 */
import fs from 'node:fs';
import path from 'node:path';
import { branchWorkflow, BRANCH_WORKFLOW_PATH } from '../triggers/branch.js';
import {
  chainedPreCommitScript,
  collisionNote,
  identifyPreCommitHook,
  preCommitScript,
  CHAINED_HOOK_PATH,
  PRE_COMMIT_HOOK_PATH,
  type HookIdentity,
} from '../triggers/precommit.js';
import { projectWorkflow, PROJECT_MANUAL_INSTRUCTIONS, PROJECT_WORKFLOW_PATH } from '../triggers/project.js';
import { CONFIG_FILE } from './review.js';

export type PlanStatus = 'create' | 'exists' | 'overwrite' | 'skip' | 'chain';

export interface PlanItem {
  path: string;
  what: string;
  status: PlanStatus;
  /** Present when status is 'skip'. */
  reason?: string;
  contents?: string;
  mode?: number;
  /**
   * Present when status is 'chain': the file the incumbent hook is moved to
   * before the dispatcher takes its place. Nothing is ever deleted.
   */
  chainTo?: string;
}

export interface InitOptions {
  repoRoot: string;
  /** Replace files that already exist. Off by default, deliberately. */
  force?: boolean;
  /** Show the plan and write nothing. */
  dryRun?: boolean;
  /**
   * Keep an existing pre-commit hook and run it before Gauntlet's, instead of
   * declining the slot. Opt-in, because it is the one operation here that moves
   * a file somebody else installed.
   */
  mergePreCommit?: boolean;
  backend?: string;
  /** Detected-harness override, for tests. */
  detect?: (repoRoot: string) => DetectedHarnesses;
}

export interface InitResult {
  plan: PlanItem[];
  written: string[];
  output: string;
}

export interface DetectedHarnesses {
  claudeCode: boolean;
  codex: boolean;
}

/**
 * Which agent harnesses is this developer actually using? Presence of the
 * config directory is the signal — an installed harness that has never run has
 * nothing for us to hook into anyway.
 */
export function detectHarnesses(repoRoot: string, home = process.env['HOME'] ?? ''): DetectedHarnesses {
  const exists = (p: string): boolean => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };
  return {
    claudeCode: exists(path.join(repoRoot, '.claude')) || (home !== '' && exists(path.join(home, '.claude'))),
    codex: home !== '' && exists(path.join(home, '.codex')),
  };
}

export const DEFAULT_CONFIG = (backend: string): string =>
  `${JSON.stringify(
    {
      version: 1,
      backend,
      reviewTypes: ['quality', 'security'],
      ignore: ['node_modules/**', 'dist/**', 'coverage/**'],
      stages: {
        'stop-hook': { blockingSeverity: 'critical' },
        'pre-commit': { blockingSeverity: 'high', inconclusiveBehavior: 'block' },
      },
    },
    null,
    2,
  )}\n`;

/**
 * The Claude Code project-local hook file. Project-local on purpose: `init` is
 * being run against one repository and has no business editing a developer's
 * global settings on its behalf.
 */
export const CLAUDE_SETTINGS_PATH = '.claude/settings.json';

export function claudeSettings(): string {
  return `${JSON.stringify(
    {
      hooks: {
        Stop: [
          {
            hooks: [{ type: 'command', command: 'gauntlet stop-hook', timeout: 90 }],
          },
        ],
      },
    },
    null,
    2,
  )}\n`;
}

/** Who currently holds the pre-commit slot in this repository. */
export function readPreCommitIdentity(repoRoot: string): HookIdentity {
  try {
    return identifyPreCommitHook(fs.readFileSync(path.join(repoRoot, PRE_COMMIT_HOOK_PATH), 'utf8'));
  } catch {
    return identifyPreCommitHook(null);
  }
}

function classify(repoRoot: string, rel: string, force: boolean): PlanStatus {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) return 'create';
  return force ? 'overwrite' : 'exists';
}

export function buildPlan(opts: InitOptions): PlanItem[] {
  const { repoRoot } = opts;
  const force = opts.force === true;
  const backend = opts.backend ?? 'cli';
  const detected = (opts.detect ?? detectHarnesses)(repoRoot);
  const plan: PlanItem[] = [];

  plan.push({
    path: CONFIG_FILE,
    what: 'configuration',
    status: classify(repoRoot, CONFIG_FILE, force),
    contents: DEFAULT_CONFIG(backend),
  });

  // The pre-commit hook only makes sense in a real repository, and .git/hooks
  // is not created by anything else we do.
  if (fs.existsSync(path.join(repoRoot, '.git'))) {
    const identity = readPreCommitIdentity(repoRoot);
    const occupied = identity.kind === 'known' || identity.kind === 'unknown';

    if (opts.mergePreCommit === true && occupied) {
      const label = identity.kind === 'known' ? identity.hook.label : 'the existing hook';
      // Refusing here rather than overwriting: if pre-commit.local already
      // holds something, a merge would bury it, and burying a file to avoid
      // clobbering one is the same sin with an extra step.
      const landing = path.join(repoRoot, CHAINED_HOOK_PATH);
      if (fs.existsSync(landing)) {
        plan.push({
          path: PRE_COMMIT_HOOK_PATH,
          what: 'pre-commit hook',
          status: 'skip',
          reason: `${CHAINED_HOOK_PATH} already exists; move it aside first so nothing is buried`,
        });
      } else {
        plan.push({
          path: PRE_COMMIT_HOOK_PATH,
          what: `dispatcher — runs ${label} first, then gauntlet`,
          status: 'chain',
          contents: chainedPreCommitScript({ incumbent: label }),
          chainTo: CHAINED_HOOK_PATH,
          mode: 0o755,
        });
      }
    } else {
      plan.push({
        path: PRE_COMMIT_HOOK_PATH,
        what: 'pre-commit hook (fails closed; GAUNTLET_SKIP=1 bypasses)',
        status: classify(repoRoot, PRE_COMMIT_HOOK_PATH, force),
        contents: preCommitScript(),
        mode: 0o755,
      });
    }
  } else {
    plan.push({
      path: PRE_COMMIT_HOOK_PATH,
      what: 'pre-commit hook',
      status: 'skip',
      reason: 'not a git repository',
    });
  }

  plan.push({
    path: BRANCH_WORKFLOW_PATH,
    what: 'branch review workflow (PR annotations)',
    status: classify(repoRoot, BRANCH_WORKFLOW_PATH, force),
    contents: branchWorkflow({ backend }),
  });

  plan.push({
    path: PROJECT_WORKFLOW_PATH,
    what: 'scheduled project sweep (report-only)',
    status: classify(repoRoot, PROJECT_WORKFLOW_PATH, force),
    contents: projectWorkflow({ backend }),
  });

  if (detected.claudeCode) {
    plan.push({
      path: CLAUDE_SETTINGS_PATH,
      what: 'Claude Code stop-hook',
      status: classify(repoRoot, CLAUDE_SETTINGS_PATH, force),
      contents: claudeSettings(),
    });
  } else {
    plan.push({
      path: CLAUDE_SETTINGS_PATH,
      what: 'Claude Code stop-hook',
      status: 'skip',
      reason: 'Claude Code not detected on this machine',
    });
  }

  return plan;
}

export function init(opts: InitOptions): InitResult {
  const repoRoot = path.resolve(opts.repoRoot);
  const plan = buildPlan({ ...opts, repoRoot });
  const written: string[] = [];
  const lines: string[] = [];
  const dryRun = opts.dryRun === true;
  // Read once, before anything is written: afterwards the answer is whatever we
  // just installed, which is not what the reader needs to be told about.
  const preCommitIdentity = readPreCommitIdentity(repoRoot);

  lines.push(dryRun ? `gauntlet init — plan for ${repoRoot} (dry run, nothing written)` : `gauntlet init — ${repoRoot}`);
  lines.push('');

  for (const item of plan) {
    if (item.status === 'skip') {
      lines.push(`  skip      ${item.path}  (${item.reason})`);
      continue;
    }
    if (item.status === 'exists') {
      // Idempotency, and the promise not to clobber, are the same line of code.
      // Naming the incumbent when we recognise it turns "something is here" into
      // something the reader can act on.
      const identity = item.path === PRE_COMMIT_HOOK_PATH ? preCommitIdentity : { kind: 'absent' as const };
      const who =
        identity.kind === 'known'
          ? ` — ${identity.hook.label}`
          : identity.kind === 'chained'
            ? ' — already chained; both gates run'
            : '';
      lines.push(`  exists    ${item.path}${who}  (left unchanged; --force to replace)`);
      continue;
    }

    if (item.status === 'chain') {
      if (dryRun) {
        lines.push(`  chain     ${item.path}  — ${item.what}`);
        lines.push(`            existing hook moves to ${item.chainTo}`);
        continue;
      }
      const abs = path.join(repoRoot, item.path);
      const landing = path.join(repoRoot, item.chainTo!);
      // Move, never copy: two live copies of one hook is a state nobody can
      // reason about later.
      fs.renameSync(abs, landing);
      fs.chmodSync(landing, 0o755);
      fs.writeFileSync(abs, item.contents ?? '', { mode: item.mode ?? 0o755 });
      fs.chmodSync(abs, item.mode ?? 0o755);
      written.push(item.path, item.chainTo!);
      lines.push(`  chain     ${item.path}  — ${item.what}`);
      lines.push(`            previous hook preserved at ${item.chainTo} (undo: mv it back)`);
      continue;
    }

    const verb = item.status === 'overwrite' ? 'overwrite' : 'create';
    if (dryRun) {
      lines.push(`  ${verb.padEnd(9)} ${item.path}  — ${item.what}`);
      continue;
    }

    const abs = path.join(repoRoot, item.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, item.contents ?? '', item.mode !== undefined ? { mode: item.mode } : {});
    if (item.mode !== undefined) fs.chmodSync(abs, item.mode);
    written.push(item.path);
    lines.push(`  ${verb.padEnd(9)} ${item.path}  — ${item.what}`);
  }

  const detected = (opts.detect ?? detectHarnesses)(repoRoot);
  lines.push('');

  // A recognised neighbour gets named and explained rather than shrugged at.
  // "exists (left unchanged)" is true and useless: it does not say what the
  // incumbent does, whether it overlaps, or what the reader should do next.
  if (opts.mergePreCommit !== true && preCommitIdentity.kind === 'known') {
    lines.push(...collisionNote(preCommitIdentity), '');
  }

  if (detected.codex) {
    // Instructions, not a file. See this module's header: Codex's hooks-file
    // format is not something this build has verified, and writing a guessed
    // config that looks installed is worse than writing none.
    lines.push(
      'Codex CLI detected. Its Stop hook speaks the same protocol, but this build has not',
      "verified Codex's hooks-file format, so it will not write one for you. Add a Stop hook",
      'running `gauntlet stop-hook` through Codex\'s own hooks configuration.',
      '',
    );
  }

  lines.push(PROJECT_MANUAL_INSTRUCTIONS, '');
  lines.push('Next: run `gauntlet doctor` to check this installation.');

  return { plan, written, output: lines.join('\n') };
}
