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
import { preCommitScript, PRE_COMMIT_HOOK_PATH } from '../triggers/precommit.js';
import { projectWorkflow, PROJECT_MANUAL_INSTRUCTIONS, PROJECT_WORKFLOW_PATH } from '../triggers/project.js';
import { CONFIG_FILE } from './review.js';

export type PlanStatus = 'create' | 'exists' | 'overwrite' | 'skip';

export interface PlanItem {
  path: string;
  what: string;
  status: PlanStatus;
  /** Present when status is 'skip'. */
  reason?: string;
  contents?: string;
  mode?: number;
}

export interface InitOptions {
  repoRoot: string;
  /** Replace files that already exist. Off by default, deliberately. */
  force?: boolean;
  /** Show the plan and write nothing. */
  dryRun?: boolean;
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
    plan.push({
      path: PRE_COMMIT_HOOK_PATH,
      what: 'pre-commit hook (fails closed; GAUNTLET_SKIP=1 bypasses)',
      status: classify(repoRoot, PRE_COMMIT_HOOK_PATH, force),
      contents: preCommitScript(),
      mode: 0o755,
    });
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

  lines.push(dryRun ? `gauntlet init — plan for ${repoRoot} (dry run, nothing written)` : `gauntlet init — ${repoRoot}`);
  lines.push('');

  for (const item of plan) {
    if (item.status === 'skip') {
      lines.push(`  skip      ${item.path}  (${item.reason})`);
      continue;
    }
    if (item.status === 'exists') {
      // Idempotency, and the promise not to clobber, are the same line of code.
      lines.push(`  exists    ${item.path}  (left unchanged; --force to replace)`);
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
