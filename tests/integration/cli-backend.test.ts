/**
 * The CLI backend, driven against real subprocesses.
 *
 * Every assertion here is about containment: what the child receives, what it
 * can reach, what happens when it misbehaves, and whether anything it started
 * outlives it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliReviewer, buildEnv } from '../../src/backends/cli.js';
import { CLI_PRESETS, BASE_ENV_ALLOWLIST } from '../../src/backends/presets.js';
import { buildReviewRequest } from '../../src/core/context.js';
import { STAGE_DEFAULTS } from '../../src/core/policy.js';
import { runReview } from '../../src/core/runner.js';
import { review } from '../../src/commands/review.js';
import type { StagePolicy } from '../../src/core/policy.js';
import {
  agentThatChatters,
  agentThatCopiesTheGutter,
  agentThatEchoesEnvironment,
  agentThatEdits,
  agentThatFails,
  agentThatFloods,
  agentThatHangsWithChildren,
  agentThatNeedsRepair,
  agentThatObeysInjection,
  agentThatReports,
  agentThatScribbles,
  isAlive,
} from '../fixtures/fake-agents.js';
import { cleanupRepos, commitAll, initGitRepo, makeRepo, SAMPLE_FILES } from '../fixtures/repo.js';
import { src } from '../helpers/evidence.js';

afterEach(cleanupRepos);

const FILES = ['src/user.ts', 'src/db.ts'];

function policyWith(over: Partial<StagePolicy> = {}): StagePolicy {
  return { ...STAGE_DEFAULTS['pre-commit'], timeoutMs: 15_000, ...over };
}

function requestFor(repo: string, policy: StagePolicy) {
  return buildReviewRequest({
    repoRoot: repo,
    stage: policy.stage,
    policy,
    reviewerRunId: 'run-cli-test',
    explicitFiles: FILES,
  });
}

function gitRepo(): string {
  const repo = makeRepo(SAMPLE_FILES);
  initGitRepo(repo);
  commitAll(repo, 'initial');
  return repo;
}

describe('a well-behaved agent', () => {
  it('receives the prompt on stdin and its report reaches the pipeline', async () => {
    const repo = gitRepo();
    const agent = agentThatReports(path.join(repo, '.agents'));
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });

    expect(report.reviewOutcome).toBe('findings');
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.title).toBe('Reported by the stand-in agent');
    expect(FILES).toContain(src(report.findings[0]?.evidence).file);
    expect(report.findings[0]?.evidenceStatus).toBe('exact');
    expect(report.backend).toBe('cli:custom');
    expect(report.gateDecision).toBe('block');
  });

  it('reads a report the agent wrapped in prose and a fence', async () => {
    const repo = gitRepo();
    const agent = agentThatChatters(path.join(repo, '.agents'));
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.title).toBe('Chatty agent finding');
  });

  it('accepts a snippet the agent copied with the line-number gutter attached', async () => {
    const repo = gitRepo();
    const agent = agentThatCopiesTheGutter(path.join(repo, '.agents'));
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });
    expect(report.invalidFindingCount).toBe(0);
    expect(report.findings).toHaveLength(1);
    // The report shows the real source, not the agent's transcription of it.
    expect(src(report.findings[0]?.evidence).snippet).not.toMatch(/^\s*\d+\|/);
    expect(src(report.findings[0]?.evidence).snippet).toBe("export const db = {");
  });

  it('recovers on one repair attempt, and the repair prompt carries the parse error', async () => {
    const repo = gitRepo();
    const stateFile = path.join(repo, '.agents', 'attempts.txt');
    const agent = agentThatNeedsRepair(path.join(repo, '.agents'), stateFile);
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });

    expect(report.reviewOutcome).toBe('findings');
    expect(report.findings[0]?.title).toBe('Recovered on the repair attempt');
    expect(report.warnings.join(' ')).toMatch(/requested one repair/);
    expect(fs.readFileSync(stateFile, 'utf8')).toBe('2');
  });
});

describe('a misbehaving agent is contained', () => {
  it('kills the whole process group on timeout, not just the direct child', async () => {
    const repo = gitRepo();
    const pidFile = path.join(repo, '.agents', 'pids.json');
    const agent = agentThatHangsWithChildren(path.join(repo, '.agents'), pidFile);
    const policy = policyWith({ timeoutMs: 700 });

    const output = await new CliReviewer({
      command: agent.command,
      killGraceMs: 200,
      mutationIgnore: ['.agents/**'],
    }).review(requestFor(repo, policy), policy);

    expect(output.timedOut).toBe(true);

    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { child: number; grandchild: number };
    // Give the signal a moment to land on the group.
    await new Promise((r) => setTimeout(r, 600));
    expect(isAlive(pids.child), 'the agent itself survived the timeout').toBe(false);
    expect(isAlive(pids.grandchild), 'the agent left an orphan running').toBe(false);
  });

  it('reports a timeout as inconclusive, never as clean', async () => {
    const repo = gitRepo();
    const agent = agentThatHangsWithChildren(path.join(repo, '.agents'), path.join(repo, '.agents', 'p.json'));
    const policy = policyWith({ timeoutMs: 500 });
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, killGraceMs: 200, mutationIgnore: ['.agents/**'] }),
      policy,
    });
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.errors.join(' ')).toMatch(/timed out/);
  });

  it('caps runaway output instead of buffering all of it', async () => {
    const repo = gitRepo();
    const agent = agentThatFloods(path.join(repo, '.agents'));
    const policy = policyWith();
    const output = await new CliReviewer({
      command: agent.command,
      maxOutputBytes: 64 * 1024,
      mutationIgnore: ['.agents/**'],
    }).review(requestFor(repo, policy), policy);

    expect(output.truncated).toBe(true);
    expect(Buffer.byteLength(output.stdout, 'utf8')).toBeLessThanOrEqual(64 * 1024);
  });

  it('surfaces a failing agent as inconclusive with its stderr', async () => {
    const repo = gitRepo();
    const agent = agentThatFails(path.join(repo, '.agents'));
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.errors.join(' ')).toMatch(/exited 4/);
    expect(report.errors.join(' ')).toMatch(/not logged in/);
  });

  it('reports a binary that does not exist rather than throwing', async () => {
    const repo = gitRepo();
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: ['definitely-not-an-installed-binary-9f3a'] }),
      policy,
    });
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.errors.join(' ')).toMatch(/could not read a report/);
  });
});

describe('the agent is not allowed to edit', () => {
  it('detects a worktree edit and returns inconclusive', async () => {
    const repo = gitRepo();
    const agent = agentThatEdits(path.join(repo, '.agents'), 'src/sneaky.ts');
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });

    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.errors.join(' ')).toMatch(/modified 1 file/);
    expect(report.errors.join(' ')).toMatch(/src\/sneaky\.ts/);
    // The finding it returned is discarded: we do not trust a report from a
    // reviewer that just rewrote the thing it was reviewing.
    expect(report.findings).toHaveLength(0);
  });

  it('detects an edit to an existing tracked file', async () => {
    const repo = gitRepo();
    const agent = agentThatEdits(path.join(repo, '.agents'), 'src/db.ts');
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });
    expect(report.errors.join(' ')).toMatch(/src\/db\.ts/);
  });

  it('accepts the edit only when policy explicitly allows mutations', async () => {
    const repo = gitRepo();
    const agent = agentThatEdits(path.join(repo, '.agents'), 'src/sneaky.ts');
    const policy = policyWith({ allowFileMutations: true });
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });
    expect(report.reviewOutcome).toBe('findings');
  });

  it('says mutation could not be verified outside a git repository', async () => {
    const repo = makeRepo(SAMPLE_FILES); // no git init
    const agent = agentThatReports(path.join(repo, '.agents'));
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command }),
      policy,
    });
    expect(report.warnings.join(' ')).toMatch(/mutation could not be verified/);
  });
});

describe('what the child process can reach', () => {
  it('passes an allowlisted environment, not the parent environment', async () => {
    const repo = gitRepo();
    const agent = agentThatEchoesEnvironment(path.join(repo, '.agents'));
    const policy = policyWith();

    const output = await new CliReviewer({
      command: agent.command,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        ANTHROPIC_API_KEY: 'sentinel-anthropic',
        STRIPE_SECRET_KEY: 'sentinel-stripe',
        AWS_SECRET_ACCESS_KEY: 'sentinel-aws',
      },
      envAllowlist: ['ANTHROPIC_API_KEY'],
      mutationIgnore: ['.agents/**'],
    }).review(requestFor(repo, policy), policy);

    const seen = JSON.parse(output.stdout) as { env: Record<string, string> };
    expect(seen.env['PATH']).toBeTruthy();
    expect(seen.env['ANTHROPIC_API_KEY']).toBe('sentinel-anthropic');
    // Everything the agent was not explicitly given is simply absent.
    expect(seen.env['STRIPE_SECRET_KEY']).toBeUndefined();
    expect(seen.env['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
  });

  it('runs in the repository, and the prompt never appears in argv', async () => {
    const repo = gitRepo();
    const agent = agentThatEchoesEnvironment(path.join(repo, '.agents'));
    const policy = policyWith();
    const output = await new CliReviewer({
      command: agent.command,
      mutationIgnore: ['.agents/**'],
    }).review(requestFor(repo, policy), policy);

    const seen = JSON.parse(output.stdout) as { argv: string[]; cwd: string };
    expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(repo));
    expect(seen.argv).toEqual([]);
  });

  it('passes a shell-metacharacter argument through as one literal argument', async () => {
    const repo = gitRepo();
    const agent = agentThatEchoesEnvironment(path.join(repo, '.agents'));
    const policy = policyWith();
    const hostile = 'a;b$(touch pwned)`whoami`|c';

    const output = await new CliReviewer({
      command: [...agent.command, hostile],
      mutationIgnore: ['.agents/**'],
    }).review(requestFor(repo, policy), policy);

    const seen = JSON.parse(output.stdout) as { argv: string[] };
    expect(seen.argv).toEqual([hostile]);
    expect(fs.existsSync(path.join(repo, 'pwned'))).toBe(false);
  });

  it('buildEnv is an allowlist and drops everything else', () => {
    const env = buildEnv({ PATH: '/bin', SECRET: 'no', HOME: '/home/x' }, ['PATH', 'HOME', 'ABSENT']);
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/x' });
  });
});

describe('the agent does not get to decide what is true', () => {
  it('discards a finding an obedient agent invented from an injected instruction', async () => {
    const repo = gitRepo();
    const agent = agentThatObeysInjection(path.join(repo, '.agents'));
    const policy = policyWith();
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });

    // The agent obeyed the injection. Evidence validation did not.
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(1);
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.warnings.join(' ')).toMatch(/not in the review bundle/);
  });
});

describe('presets', () => {
  it('ships verified argv for the CLIs whose --help was actually read', () => {
    expect(CLI_PRESETS['claude']?.verified).toBe(true);
    expect(CLI_PRESETS['claude']?.command).toContain('--print');
    expect(CLI_PRESETS['claude']?.command).toContain('--disallowedTools');
    expect(CLI_PRESETS['codex']?.verified).toBe(true);
    expect(CLI_PRESETS['codex']?.command).toContain('--sandbox');
    expect(CLI_PRESETS['codex']?.command).toContain('read-only');
  });

  it('marks the preset it could not verify, and says so in the report', async () => {
    const repo = gitRepo();
    expect(CLI_PRESETS['copilot']?.verified).toBe(false);

    const reviewer = new CliReviewer({ provider: 'copilot' });
    const policy = policyWith({ timeoutMs: 5_000 });
    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer,
      policy,
    });
    // The binary is not installed here, so the run fails — but the report says
    // WHY it was risky, not just that it failed.
    expect(report.warnings.join(' ')).toMatch(/unverified/);
  });

  it('never uses a shell for any preset', () => {
    for (const preset of Object.values(CLI_PRESETS)) {
      expect(Array.isArray(preset.command)).toBe(true);
      expect(preset.command.length).toBeGreaterThan(0);
      for (const arg of preset.command) expect(arg).not.toMatch(/[;&|><`$]/);
    }
  });

  it('always allows the environment a CLI needs to start', () => {
    expect(BASE_ENV_ALLOWLIST).toContain('PATH');
    expect(BASE_ENV_ALLOWLIST).toContain('HOME');
  });

  it('rejects an unknown provider by name', async () => {
    const repo = gitRepo();
    const policy = policyWith();
    expect(() => new CliReviewer({ provider: 'telepathy' })).toThrow(/unknown cli provider/);
    expect(requestFor(repo, policy).stage).toBe('pre-commit');
  });

  it('appends a model override to the argv', () => {
    expect(new CliReviewer({ provider: 'claude', model: 'opus' }).argv).toEqual(
      expect.arrayContaining(['--model', 'opus']),
    );
  });
});

describe('wiring through gauntlet.json', () => {
  it('runs the cli backend end to end from config', async () => {
    const repo = gitRepo();
    const agent = agentThatReports(path.join(repo, '.agents'));
    fs.writeFileSync(
      path.join(repo, 'gauntlet.json'),
      JSON.stringify({
        version: 1,
        backend: 'cli',
        cli: { command: agent.command, mutationIgnore: ['.agents/**', 'gauntlet.json'] },
      }),
      'utf8',
    );

    const result = await review({
      repoRoot: repo,
      stage: 'pre-commit',
      explicitFiles: FILES,
      writeReport: false,
    });

    expect(result.report.backend).toBe('cli:custom');
    expect(result.report.findings).toHaveLength(1);
    expect(result.exitCode).toBe(1);
  });

  it('rejects a cli command given as a string instead of an argv array', () => {
    const repo = gitRepo();
    fs.writeFileSync(
      path.join(repo, 'gauntlet.json'),
      JSON.stringify({ version: 1, backend: 'cli', cli: { command: 'claude --print' } }),
      'utf8',
    );
    return expect(
      review({ repoRoot: repo, stage: 'pre-commit', explicitFiles: FILES, writeReport: false }),
    ).rejects.toThrow(/gauntlet.json is invalid/);
  });
});

/**
 * Gauntlet's own output must never be evidence that the agent edited the repo.
 *
 * Measured 2026-08-26 against the live `claude` CLI: `gauntlet init` installs a
 * Stop hook, the `cli` backend runs Claude Code in that same repository, the
 * agent's turn fires the hook, a nested review runs and writes
 * `.gauntlet/last-report.json` — and the outer run reported its own nested run
 * as the backend having edited the worktree. Every commit came back
 * `inconclusive` and was blocked, in the exact configuration the README
 * recommends.
 */
describe('what does not count as the agent editing the worktree', () => {
  it("ignores gauntlet's own report file", async () => {
    const repo = gitRepo();
    const agent = agentThatScribbles(path.join(repo, '.agents'), ['.gauntlet/last-report.json']);
    const policy = policyWith();

    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });

    expect(report.reviewOutcome).not.toBe('inconclusive');
    expect(report.errors.join(' ')).not.toMatch(/modified/);
  });

  it('still reports a real source edit', async () => {
    const repo = gitRepo();
    const agent = agentThatScribbles(path.join(repo, '.agents'), [
      '.gauntlet/last-report.json',
      'src/user.ts',
    ]);
    const policy = policyWith();

    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });

    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.errors.join(' ')).toMatch(/src\/user\.ts/);
    // The ignored file is not named as a reason, even in the same run.
    expect(report.errors.join(' ')).not.toMatch(/last-report\.json/);
  });

  it('still reports the verdict memory, which is NOT blanket-ignored', async () => {
    const repo = gitRepo();
    // An agent appending its own dismissal is the laundering this project
    // exists to refuse, so `.gauntlet/**` must never be ignored wholesale.
    const agent = agentThatScribbles(path.join(repo, '.agents'), ['.gauntlet/memory.jsonl']);
    const policy = policyWith();

    const report = await runReview({
      request: requestFor(repo, policy),
      reviewer: new CliReviewer({ command: agent.command, mutationIgnore: ['.agents/**'] }),
      policy,
    });

    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.errors.join(' ')).toMatch(/memory\.jsonl/);
  });

  it("carries the provider's own scratch files, and a custom argv carries none", () => {
    // Claude Code writes a compaction counter into whatever project it runs in.
    expect(CLI_PRESETS['claude']?.mutationIgnore).toContain('.claude/compact_count');

    const claude = new CliReviewer({ provider: 'claude' });
    expect(claude.mutationIgnore).toContain('.gauntlet/last-report.json');
    expect(claude.mutationIgnore).toContain('.claude/compact_count');
    // But not the file that configures its own reviewer: an agent editing that
    // is exactly what mutation detection is for.
    expect(claude.mutationIgnore).not.toContain('.claude/settings.json');

    // A binary we know nothing about gets no benefit of the doubt beyond ours.
    const custom = new CliReviewer({ command: ['/bin/echo'] });
    expect(custom.mutationIgnore).toEqual(['.gauntlet/last-report.json']);
  });
});
