import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBundle,
  buildReviewRequest,
  isIgnored,
  normalizeRepoPath,
  PROMPT_INJECTION_GUARD_RULES,
  redact,
  resolveScope,
  walkRepository,
} from '../../src/core/context.js';
import { STAGE_DEFAULTS } from '../../src/core/policy.js';
import { cleanupRepos, commitAll, git, initGitRepo, makeRepo, SAMPLE_FILES, writeFiles } from '../fixtures/repo.js';

afterEach(cleanupRepos);

describe('path normalization', () => {
  it('makes paths repo-relative and posix-separated', () => {
    expect(normalizeRepoPath('/repo', '/repo/src/a.ts')).toBe('src/a.ts');
    expect(normalizeRepoPath('/repo', './src/a.ts')).toBe('src/a.ts');
    expect(normalizeRepoPath('/repo', 'src/../src/a.ts')).toBe('src/a.ts');
  });

  it('refuses to escape the repository', () => {
    expect(normalizeRepoPath('/repo', '../secrets.env')).toBeNull();
    expect(normalizeRepoPath('/repo', '/etc/passwd')).toBeNull();
  });

  it('refuses the repository root itself', () => {
    expect(normalizeRepoPath('/repo', '/repo')).toBeNull();
  });
});

describe('ignore globs', () => {
  it('matches a ** prefix at any depth', () => {
    expect(isIgnored('node_modules/zod/index.js', ['node_modules/**'])).toBe(true);
    expect(isIgnored('packages/app/node_modules/x.js', ['**/node_modules/**'])).toBe(true);
  });

  it('matches an extension pattern', () => {
    expect(isIgnored('dist/bundle.min.js', ['**/*.min.js'])).toBe(true);
    expect(isIgnored('src/app.ts', ['**/*.min.js'])).toBe(false);
  });

  it('does not let * cross a path separator', () => {
    expect(isIgnored('src/nested/app.ts', ['src/*.ts'])).toBe(false);
    expect(isIgnored('src/app.ts', ['src/*.ts'])).toBe(true);
  });
});

describe('redaction', () => {
  it('redacts an assignment to a secret-looking variable', () => {
    const { content, redactions } = redact('const x = 1;\nAPI_KEY=abcd1234efgh\n');
    expect(content).toContain('API_KEY=[REDACTED]');
    expect(redactions).toContain('env-secret');
  });

  it('redacts a private key block', () => {
    const key = ['-----BEGIN RSA PRIVATE KEY-----', 'AAAABBBBCCCC', '-----END RSA PRIVATE KEY-----'].join('\n');
    const { content } = redact(`before\n${key}\nafter`);
    expect(content).not.toContain('AAAABBBBCCCC');
    expect(content).toContain('[REDACTED]');
  });

  it('redacts a provider key by shape', () => {
    const fake = `sk-${'a1b2c3d4'.repeat(4)}`;
    const { content, redactions } = redact(`token = "${fake}"`);
    expect(content).not.toContain(fake);
    expect(redactions).toContain('openai-key');
  });

  it('leaves ordinary source alone', () => {
    const source = 'export function add(a: number, b: number) { return a + b; }';
    expect(redact(source).content).toBe(source);
  });
});

describe('bundle assembly', () => {
  it('includes readable text files with their line counts', () => {
    const repo = makeRepo(SAMPLE_FILES);
    const { bundle } = buildBundle({
      repoRoot: repo,
      files: ['src/user.ts', 'src/db.ts'],
      maxFileBytes: 1_000_000,
      maxBundleBytes: 1_000_000,
    });
    expect(bundle.files.map((f) => f.path)).toEqual(['src/db.ts', 'src/user.ts']);
    expect(bundle.files[1]?.lineCount).toBe(SAMPLE_FILES['src/user.ts']!.split('\n').length);
  });

  it('omits binary files', () => {
    const repo = makeRepo({});
    fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    const { bundle } = buildBundle({
      repoRoot: repo,
      files: ['blob.bin'],
      maxFileBytes: 1_000_000,
      maxBundleBytes: 1_000_000,
    });
    expect(bundle.files).toHaveLength(0);
    expect(bundle.omitted[0]?.reason).toBe('binary');
  });

  it('never follows a symlink', () => {
    const repo = makeRepo({ 'real.ts': 'export const a = 1;\n' });
    fs.symlinkSync('/etc/passwd', path.join(repo, 'link.ts'));
    const { bundle } = buildBundle({
      repoRoot: repo,
      files: ['link.ts', 'real.ts'],
      maxFileBytes: 1_000_000,
      maxBundleBytes: 1_000_000,
    });
    expect(bundle.files.map((f) => f.path)).toEqual(['real.ts']);
    expect(bundle.omitted[0]?.reason).toMatch(/symlink/);
  });

  it('bounds the bundle and says so', () => {
    const repo = makeRepo({ 'a.ts': 'x'.repeat(400), 'b.ts': 'y'.repeat(400) });
    const { bundle, warnings } = buildBundle({
      repoRoot: repo,
      files: ['a.ts', 'b.ts'],
      maxFileBytes: 1_000_000,
      maxBundleBytes: 500,
    });
    expect(bundle.files).toHaveLength(1);
    expect(bundle.truncated).toBe(true);
    expect(warnings.join(' ')).toMatch(/truncated/);
  });

  it('bounds a single oversized file', () => {
    const repo = makeRepo({ 'big.ts': 'z'.repeat(5000) });
    const { bundle } = buildBundle({
      repoRoot: repo,
      files: ['big.ts'],
      maxFileBytes: 1000,
      maxBundleBytes: 1_000_000,
    });
    expect(bundle.omitted[0]?.reason).toMatch(/maxFileBytes/);
  });

  it('represents deleted files explicitly so evidence about them can be judged', () => {
    const repo = makeRepo(SAMPLE_FILES);
    const { bundle } = buildBundle({
      repoRoot: repo,
      files: ['src/user.ts'],
      deletedFiles: ['src/gone.ts'],
      maxFileBytes: 1_000_000,
      maxBundleBytes: 1_000_000,
    });
    expect(bundle.files.find((f) => f.path === 'src/gone.ts')?.status).toBe('deleted');
  });

  it('redacts before anyone sees the content', () => {
    const repo = makeRepo({ 'conf.ts': 'export const CLIENT_SECRET="hunter2hunter2";\n' });
    const { bundle, warnings } = buildBundle({
      repoRoot: repo,
      files: ['conf.ts'],
      maxFileBytes: 1_000_000,
      maxBundleBytes: 1_000_000,
    });
    expect(bundle.files[0]?.content).not.toContain('hunter2hunter2');
    expect(warnings.join(' ')).toMatch(/redacted/);
  });
});

describe('scope resolution', () => {
  it('walks the whole repository for the project stage', () => {
    const repo = makeRepo({ ...SAMPLE_FILES, 'node_modules/dep/index.js': 'module.exports = 1;\n' });
    const files = walkRepository(repo, STAGE_DEFAULTS.project.ignore);
    expect(files).toContain('src/user.ts');
    expect(files.some((f) => f.startsWith('node_modules/'))).toBe(false);
  });

  it('uses explicitly supplied files when given', () => {
    const repo = makeRepo(SAMPLE_FILES);
    const scope = resolveScope({
      repoRoot: repo,
      stage: 'project',
      ignore: [],
      explicitFiles: ['src/db.ts'],
    });
    expect(scope.kind).toBe('explicit');
    expect(scope.changedFiles).toEqual(['src/db.ts']);
  });

  it('reads the staged diff, not the working tree, for the pre-commit stage', () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'src/staged.ts': 'export const s = 1;\n' });
    git(repo, ['add', 'src/staged.ts']);
    // Unstaged work exists too; pre-commit must not review it.
    writeFiles(repo, { 'src/unstaged.ts': 'export const u = 1;\n' });

    const scope = resolveScope({ repoRoot: repo, stage: 'pre-commit', ignore: [] });
    expect(scope.kind).toBe('staged');
    expect(scope.changedFiles).toEqual(['src/staged.ts']);
  });

  it('includes untracked new files at the stop-hook: an agent turn creates files', () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    commitAll(repo, 'initial');
    // The turn edited one tracked file and created one brand new file.
    writeFiles(repo, {
      'src/user.ts': `${SAMPLE_FILES['src/user.ts']!}\nexport const extra = 1;\n`,
      'src/brand-new.ts': 'export function brandNew() {\n  return eval("1");\n}\n',
    });

    const scope = resolveScope({ repoRoot: repo, stage: 'stop-hook', ignore: [] });
    expect(scope.kind).toBe('turn-diff');
    expect(scope.changedFiles).toEqual(['src/brand-new.ts', 'src/user.ts']);
  });

  it('does not choke on a repository with no commits yet', () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    const scope = resolveScope({ repoRoot: repo, stage: 'stop-hook', ignore: [] });
    expect(scope.changedFiles.sort()).toEqual(['src/db.ts', 'src/user.ts']);
  });

  it('still honours ignore rules for untracked files', () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    commitAll(repo, 'initial');
    writeFiles(repo, { 'dist/bundle.js': 'console.log(1);\n' });
    const scope = resolveScope({ repoRoot: repo, stage: 'stop-hook', ignore: ['dist/**'] });
    expect(scope.changedFiles).toEqual([]);
  });

  it('records deleted and renamed files separately in a branch delta', () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo, 'main');
    commitAll(repo, 'initial');
    git(repo, ['checkout', '-q', '-b', 'cleanup']);
    git(repo, ['rm', '-q', 'src/db.ts']);
    commitAll(repo, 'remove db');

    const scope = resolveScope({ repoRoot: repo, stage: 'branch', ignore: [], baseRef: 'main' });
    expect(scope.deletedFiles).toEqual(['src/db.ts']);
    expect(scope.changedFiles).not.toContain('src/db.ts');
  });

  it('reads the branch delta against the merge base', () => {
    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo, 'main');
    commitAll(repo, 'initial');
    git(repo, ['checkout', '-q', '-b', 'feature']);
    writeFiles(repo, { 'src/feature.ts': 'export const f = 1;\n' });
    commitAll(repo, 'feature work');

    const scope = resolveScope({ repoRoot: repo, stage: 'branch', ignore: [], baseRef: 'main' });
    expect(scope.kind).toBe('branch-delta');
    expect(scope.changedFiles).toEqual(['src/feature.ts']);
  });
});

describe('review request assembly', () => {
  it('carries the guard rules, the contract, and the bundle', () => {
    const repo = makeRepo(SAMPLE_FILES);
    const request = buildReviewRequest({
      repoRoot: repo,
      stage: 'project',
      policy: STAGE_DEFAULTS.project,
      reviewerRunId: 'run-1',
    });
    expect(request.guardRules).toEqual([...PROMPT_INJECTION_GUARD_RULES]);
    expect(request.contractInstructions).toMatch(/"schemaVersion": 1/);
    expect(request.bundle.files.map((f) => f.path)).toContain('src/user.ts');
    expect(request.reviewerRunId).toBe('run-1');
  });

  it('hands dismissal reasons to the reviewer so it stops re-deriving them', () => {
    const repo = makeRepo(SAMPLE_FILES);
    const request = buildReviewRequest({
      repoRoot: repo,
      stage: 'project',
      policy: STAGE_DEFAULTS.project,
      reviewerRunId: 'run-1',
      relevantVerdicts: [
        {
          schemaVersion: 1,
          recordId: 'r1',
          findingId: 'f_abc123def456',
          verdict: 'dismissed',
          reason: 'the id is an internal integer, not user input',
          by: 'ty',
          at: '2026-08-20T10:00:00.000Z',
          stage: 'pre-commit',
          scope: 'repository',
        },
      ],
    });
    expect(request.memory.dismissalReasons[0]).toMatch(/internal integer/);
  });
});
