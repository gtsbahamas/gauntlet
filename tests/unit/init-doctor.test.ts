/**
 * `init` idempotency and `doctor` diagnostics.
 *
 * Two properties matter more than the rest and are asserted hardest: init must
 * never clobber a file it did not write, and doctor must never print the value
 * of a credential. Both are the kind of thing that is fine every day until the
 * one day it is catastrophic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildPlan, detectHarnesses, init, CLAUDE_SETTINGS_PATH } from '../../src/commands/init.js';
import { doctor, resolveOnPath } from '../../src/commands/doctor.js';
import {
  identifyPreCommitHook,
  CHAINED_HOOK_PATH,
  GAUNTLET_CHAIN_MARKER,
  PRE_COMMIT_HOOK_PATH,
} from '../../src/triggers/precommit.js';
import { BRANCH_WORKFLOW_PATH } from '../../src/triggers/branch.js';
import { PROJECT_WORKFLOW_PATH } from '../../src/triggers/project.js';
import { cleanupRepos, commitAll, initGitRepo, makeRepo, writeFiles } from '../fixtures/repo.js';

afterEach(cleanupRepos);

/** The real thing, read out of shipsafe-mcp's own dist/install_hooks.js. */
const SHIPSAFE_HOOK = [
  '#!/usr/bin/env bash',
  '# ShipSafe pre-commit hook',
  '# Managed by: npx shipsafe-mcp install-hooks',
  'npx -y shipsafe-mcp scan . --severity "$THRESHOLD" --quiet',
  '',
].join('\n');

const noHarnesses = (): { claudeCode: boolean; codex: boolean } => ({ claudeCode: false, codex: false });
const allHarnesses = (): { claudeCode: boolean; codex: boolean } => ({ claudeCode: true, codex: true });

function newRepo(): string {
  const repo = makeRepo({ 'src/a.ts': 'export const a = 1;\n' });
  initGitRepo(repo);
  commitAll(repo, 'initial');
  return repo;
}

describe('gauntlet init', () => {
  it('writes the four checkpoints into a fresh repository', () => {
    const repo = newRepo();
    const result = init({ repoRoot: repo, detect: allHarnesses });

    for (const rel of [
      'gauntlet.json',
      PRE_COMMIT_HOOK_PATH,
      BRANCH_WORKFLOW_PATH,
      PROJECT_WORKFLOW_PATH,
      CLAUDE_SETTINGS_PATH,
    ]) {
      expect(fs.existsSync(path.join(repo, rel)), rel).toBe(true);
    }
    expect(result.written.length).toBe(5);
  });

  it('is idempotent: the second run writes nothing', () => {
    const repo = newRepo();
    init({ repoRoot: repo, detect: allHarnesses });
    const second = init({ repoRoot: repo, detect: allHarnesses });

    expect(second.written).toEqual([]);
    expect(second.output).toMatch(/left unchanged/);
  });

  it('never overwrites an existing file without --force', () => {
    const repo = newRepo();
    // Somebody else's pre-commit hook. Replacing it would break their repo.
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: '#!/bin/sh\necho "my own hook"\n' });

    init({ repoRoot: repo, detect: noHarnesses });

    expect(fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8')).toContain('my own hook');
  });

  it('replaces an existing file only when --force is given', () => {
    const repo = newRepo();
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: '#!/bin/sh\necho "my own hook"\n' });

    init({ repoRoot: repo, force: true, detect: noHarnesses });

    const body = fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8');
    expect(body).toContain('gauntlet');
    expect(body).not.toContain('my own hook');
  });

  it('writes nothing at all on a dry run', () => {
    const repo = newRepo();
    const result = init({ repoRoot: repo, dryRun: true, detect: allHarnesses });

    expect(result.written).toEqual([]);
    expect(fs.existsSync(path.join(repo, 'gauntlet.json'))).toBe(false);
    expect(result.output).toMatch(/dry run, nothing written/);
  });

  it('makes the hook executable, or git silently ignores it', () => {
    const repo = newRepo();
    init({ repoRoot: repo, detect: noHarnesses });
    const mode = fs.statSync(path.join(repo, PRE_COMMIT_HOOK_PATH)).mode;
    expect(mode & 0o111).toBeGreaterThan(0);
  });

  it('skips the git hook outside a repository instead of failing', () => {
    const dir = makeRepo({ 'a.txt': 'not a repo\n' });
    const plan = buildPlan({ repoRoot: dir, detect: noHarnesses });
    const hook = plan.find((p) => p.path === PRE_COMMIT_HOOK_PATH);
    expect(hook?.status).toBe('skip');
    expect(hook?.reason).toMatch(/not a git repository/);
  });

  it('prints Codex instructions rather than writing a config it cannot verify', () => {
    const repo = newRepo();
    const result = init({ repoRoot: repo, detect: allHarnesses });

    expect(result.output).toMatch(/Codex CLI detected/);
    expect(result.output).toMatch(/has not\nverified Codex's hooks-file format/);
    // No Codex file was invented.
    expect(result.written.some((w) => /codex/i.test(w))).toBe(false);
  });

  it('leaves the Claude hook out entirely when Claude Code is not present', () => {
    const repo = newRepo();
    const result = init({ repoRoot: repo, detect: noHarnesses });
    expect(fs.existsSync(path.join(repo, CLAUDE_SETTINGS_PATH))).toBe(false);
    expect(result.output).toMatch(/Claude Code not detected/);
  });

  it('writes a config the config parser accepts', async () => {
    const repo = newRepo();
    init({ repoRoot: repo, detect: noHarnesses });
    const { parseConfig } = await import('../../src/core/policy.js');
    const raw = JSON.parse(fs.readFileSync(path.join(repo, 'gauntlet.json'), 'utf8')) as unknown;
    expect(() => parseConfig(raw)).not.toThrow();
  });

  it('detects a project-local agent directory', () => {
    const repo = newRepo();
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    expect(detectHarnesses(repo, '/nonexistent-home').claudeCode).toBe(true);
  });
});

describe('gauntlet doctor', () => {
  const present = (): string => '/usr/local/bin/stub';
  const absent = (): null => null;

  it('passes a fully wired repository', () => {
    const repo = newRepo();
    init({ repoRoot: repo, detect: allHarnesses });
    writeFiles(repo, { 'gauntlet.json': JSON.stringify({ version: 1, backend: 'cli' }) });

    const result = doctor({ repoRoot: repo, env: { PATH: '/usr/bin' }, which: present });
    expect(result.healthy).toBe(true);
    expect(result.output).toMatch(/All checks passed|No failures/);
  });

  it('NEVER prints a credential value', () => {
    const repo = newRepo();
    writeFiles(repo, { 'gauntlet.json': JSON.stringify({ version: 1, backend: 'cli' }) });

    const secret = 'sk-ant-SUPERSECRET-VALUE-0123456789';
    const result = doctor({
      repoRoot: repo,
      env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: secret },
      which: present,
    });

    expect(result.output).not.toContain(secret);
    expect(result.output).not.toContain('SUPERSECRET');
    // It still says the credential is visible — that is the useful half.
    expect(result.output).toMatch(/ANTHROPIC_API_KEY/);
    expect(result.output).toMatch(/values are never printed/);
  });

  it('fails when the configured backend binary is missing', () => {
    const repo = newRepo();
    writeFiles(repo, { 'gauntlet.json': JSON.stringify({ version: 1, backend: 'cli' }) });

    const result = doctor({ repoRoot: repo, env: { PATH: '/usr/bin' }, which: absent });
    expect(result.healthy).toBe(false);
    expect(result.output).toMatch(/not on PATH/);
  });

  it('fails on an unparseable config instead of falling back to defaults', () => {
    const repo = newRepo();
    writeFiles(repo, { 'gauntlet.json': '{ not json' });

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.healthy).toBe(false);
    expect(result.output).toMatch(/not valid JSON/);
  });

  it('fails on a config with an unknown key', () => {
    const repo = newRepo();
    writeFiles(repo, { 'gauntlet.json': JSON.stringify({ version: 1, backned: 'cli' }) });

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.healthy).toBe(false);
  });

  it('fails an old Node rather than letting it run', () => {
    const repo = newRepo();
    const result = doctor({ repoRoot: repo, env: {}, which: present, nodeVersion: 'v18.19.0' });
    expect(result.healthy).toBe(false);
    expect(result.output).toMatch(/below the required 20/);
  });

  it('warns that the fake backend is not a real gate', () => {
    const repo = newRepo();
    writeFiles(repo, { 'gauntlet.json': JSON.stringify({ version: 1, backend: 'fake' }) });

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.output).toMatch(/not a real review/);
    // A warning, not a failure: it is a legitimate way to test wiring.
    expect(result.healthy).toBe(true);
  });

  it('flags a hook that exists but is not executable, which git skips silently', () => {
    const repo = newRepo();
    init({ repoRoot: repo, detect: noHarnesses });
    fs.chmodSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 0o644);

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.output).toMatch(/NOT executable/);
  });

  it('leaves a foreign pre-commit hook alone and says so', () => {
    const repo = newRepo();
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: '#!/bin/sh\nexit 0\n' });

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.output).toMatch(/did not install and does not recognise/);
    expect(result.output).toMatch(/--merge-precommit/);
  });

  it('names a recognised neighbour rather than shrugging at it', () => {
    const repo = newRepo();
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: SHIPSAFE_HOOK });
    fs.chmodSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 0o755);

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.output).toMatch(/shipsafe-mcp \(Seatrial Sentinel\) owns this hook, not gauntlet/);
    expect(result.output).toMatch(/scans staged source files/);
    expect(result.output).toMatch(/--merge-precommit/);
  });

  it('reports a chained hook as healthy, and notices when its other half vanishes', () => {
    const repo = newRepo();
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: SHIPSAFE_HOOK });
    fs.chmodSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 0o755);
    init({ repoRoot: repo, mergePreCommit: true });

    expect(doctor({ repoRoot: repo, env: {}, which: present }).output).toMatch(
      /chained: \.git\/hooks\/pre-commit\.local runs first, then gauntlet/,
    );

    // Someone deletes the chained half. The dispatcher still runs, so the repo
    // looks wired while one of the two gates has silently stopped existing.
    fs.rmSync(path.join(repo, CHAINED_HOOK_PATH));
    expect(doctor({ repoRoot: repo, env: {}, which: present }).output).toMatch(
      /is gone — only gauntlet runs now/,
    );
  });

  it('reports source egress, its real cost, and which stages refuse it', () => {
    const repo = newRepo();
    writeFiles(repo, {
      'gauntlet.json': JSON.stringify({
        version: 1,
        backend: 'assay',
        assay: { baseUrl: 'https://tryassay.ai', sendSource: true },
      }),
    });

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.output).toMatch(/source is sent to https:\/\/tryassay\.ai/);
    // The latency is part of the disclosure: a reader must be able to learn what
    // it costs without running it.
    expect(result.output).toMatch(/~85s per file/);
    expect(result.output).toMatch(/refuses to run at stop-hook, pre-commit/);
  });

  it('does not demand a local assay binary when the transport is hosted', () => {
    const repo = newRepo();
    writeFiles(repo, {
      'gauntlet.json': JSON.stringify({
        version: 1,
        backend: 'assay',
        assay: { baseUrl: 'https://tryassay.ai', sendSource: true },
      }),
    });

    const absent = (): string | null => null;
    const result = doctor({ repoRoot: repo, env: { ASSAY_API_KEY: 'lk_live_secret_value' }, which: absent });
    expect(result.output).toMatch(/no local binary needed/);
    expect(result.output).not.toMatch(/not on PATH/);
  });

  it('reports the hosted credential by name and never by value', () => {
    const repo = newRepo();
    writeFiles(repo, {
      'gauntlet.json': JSON.stringify({
        version: 1,
        backend: 'assay',
        assay: { baseUrl: 'https://tryassay.ai', sendSource: true, apiKeyEnv: 'MY_ASSAY_KEY' },
      }),
    });

    const withKey = doctor({ repoRoot: repo, env: { MY_ASSAY_KEY: 'lk_live_secret_value' }, which: present });
    expect(withKey.output).toMatch(/MY_ASSAY_KEY is visible/);
    expect(withKey.output).not.toContain('lk_live_secret_value');

    const withoutKey = doctor({ repoRoot: repo, env: {}, which: present });
    expect(withoutKey.output).toMatch(/MY_ASSAY_KEY is not set here/);
    expect(withoutKey.healthy).toBe(false);
  });

  it('says out loud when a hosted URL is set without source-egress consent', () => {
    const repo = newRepo();
    writeFiles(repo, {
      'gauntlet.json': JSON.stringify({
        version: 1,
        backend: 'assay',
        assay: { baseUrl: 'https://tryassay.ai' },
      }),
    });

    const result = doctor({ repoRoot: repo, env: { ASSAY_API_KEY: 'k' }, which: present });
    expect(result.output).toMatch(/assay\.sendSource is not true, so every review will refuse to start/);
  });

  it('says the local Assay path makes no network calls', () => {
    const repo = newRepo();
    writeFiles(repo, { 'gauntlet.json': JSON.stringify({ version: 1, backend: 'assay' }) });

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.output).toMatch(/no source leaves this machine/);
  });

  it('fails outside a git repository', () => {
    const dir = makeRepo({ 'a.txt': 'x\n' });
    const result = doctor({ repoRoot: dir, env: {}, which: present });
    expect(result.healthy).toBe(false);
    expect(result.output).toMatch(/not a git repository/);
  });

  it('reports unreadable verdict memory rather than treating it as empty', () => {
    const repo = newRepo();
    fs.mkdirSync(path.join(repo, '.gauntlet'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gauntlet/memory.jsonl'), '{ garbage\n', 'utf8');

    const result = doctor({ repoRoot: repo, env: {}, which: present });
    expect(result.output).toMatch(/unreadable line/);
  });
});

describe('resolveOnPath', () => {
  it('finds an executable on PATH without a shell', () => {
    const dir = makeRepo({});
    const bin = path.join(dir, 'mytool');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(resolveOnPath('mytool', { PATH: dir })).toBe(bin);
  });

  it('does not find a non-executable file', () => {
    const dir = makeRepo({ notexec: 'plain text\n' });
    expect(resolveOnPath('notexec', { PATH: dir })).toBeNull();
  });

  it('returns null for a missing binary and for an empty PATH', () => {
    expect(resolveOnPath('definitely-not-a-real-binary-xyz', { PATH: '/usr/bin' })).toBeNull();
    expect(resolveOnPath('anything', {})).toBeNull();
  });
});

/**
 * `.git/hooks/pre-commit` is one slot and more than one tool wants it. Before
 * this, Gauntlet's answer was "exists (left unchanged)" — true, and useless: it
 * never said what the incumbent was, whether it overlapped, or what to do. The
 * user ended up half-installed and un-warned, with a hook from one product and
 * an engine from another, both shipped by the same house.
 */
describe('sharing the pre-commit slot', () => {
  it('recognises the neighbour by its own install marker', () => {
    expect(identifyPreCommitHook(SHIPSAFE_HOOK)).toMatchObject({
      kind: 'known',
      hook: { id: 'shipsafe-mcp' },
    });
    expect(identifyPreCommitHook(null)).toEqual({ kind: 'absent' });
    expect(identifyPreCommitHook('#!/bin/sh\nexit 0\n')).toEqual({ kind: 'unknown' });
  });

  it('names it in the init output instead of shrugging', () => {
    const repo = newRepo();
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: SHIPSAFE_HOOK });

    const result = init({ repoRoot: repo, detect: noHarnesses });

    expect(result.output).toMatch(/exists\s+\.git\/hooks\/pre-commit — shipsafe-mcp \(Seatrial Sentinel\)/);
    expect(result.output).toMatch(/one checkpoint/);
    expect(result.output).toMatch(/four checkpoints/);
    // The disagreement that actually bites: one fails open, the other closed.
    expect(result.output).toMatch(/lets a commit through when its own scan/);
    expect(result.output).toMatch(/gauntlet init --merge-precommit/);
    // And it still did not touch the file.
    expect(fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8')).toBe(SHIPSAFE_HOOK);
  });

  it('merges on request: the incumbent is preserved, not replaced', () => {
    const repo = newRepo();
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: SHIPSAFE_HOOK });

    const result = init({ repoRoot: repo, mergePreCommit: true, detect: noHarnesses });

    expect(fs.readFileSync(path.join(repo, CHAINED_HOOK_PATH), 'utf8')).toBe(SHIPSAFE_HOOK);
    const dispatcher = fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8');
    expect(dispatcher).toContain(GAUNTLET_CHAIN_MARKER);
    expect(dispatcher).toContain('pre-commit.local');
    expect(dispatcher).toContain('review --stage=pre-commit');
    expect(result.output).toMatch(/previous hook preserved at \.git\/hooks\/pre-commit\.local/);
    // Both files executable, or git skips one of them without a word.
    for (const rel of [PRE_COMMIT_HOOK_PATH, CHAINED_HOOK_PATH]) {
      expect(fs.statSync(path.join(repo, rel)).mode & 0o111).toBeGreaterThan(0);
    }
  });

  it('refuses to bury something already parked in the landing spot', () => {
    const repo = newRepo();
    writeFiles(repo, {
      [PRE_COMMIT_HOOK_PATH]: SHIPSAFE_HOOK,
      [CHAINED_HOOK_PATH]: '#!/bin/sh\necho "someone else was here first"\n',
    });

    const result = init({ repoRoot: repo, mergePreCommit: true, detect: noHarnesses });

    expect(result.output).toMatch(/already exists; move it aside first so nothing is buried/);
    expect(fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8')).toBe(SHIPSAFE_HOOK);
    expect(fs.readFileSync(path.join(repo, CHAINED_HOOK_PATH), 'utf8')).toContain('was here first');
  });

  it('is idempotent: merging twice does not chain the dispatcher to itself', () => {
    const repo = newRepo();
    writeFiles(repo, { [PRE_COMMIT_HOOK_PATH]: SHIPSAFE_HOOK });

    init({ repoRoot: repo, mergePreCommit: true, detect: noHarnesses });
    const afterFirst = fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8');
    const second = init({ repoRoot: repo, mergePreCommit: true, detect: noHarnesses });

    expect(fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8')).toBe(afterFirst);
    expect(fs.readFileSync(path.join(repo, CHAINED_HOOK_PATH), 'utf8')).toBe(SHIPSAFE_HOOK);
    expect(second.output).toMatch(/already chained; both gates run/);
  });

  it('merging into an empty slot just installs the hook', () => {
    const repo = newRepo();
    const result = init({ repoRoot: repo, mergePreCommit: true, detect: noHarnesses });

    const body = fs.readFileSync(path.join(repo, PRE_COMMIT_HOOK_PATH), 'utf8');
    expect(body).not.toContain(GAUNTLET_CHAIN_MARKER);
    expect(body).toContain('review --stage=pre-commit');
    expect(fs.existsSync(path.join(repo, CHAINED_HOOK_PATH))).toBe(false);
    expect(result.output).toMatch(/create/);
  });
});
