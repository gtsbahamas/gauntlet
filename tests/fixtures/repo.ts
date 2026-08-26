import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'gauntlet-test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'gauntlet-test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

const created: string[] = [];

export function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gauntlet-test-'));
  created.push(dir);
  writeFiles(dir, files);
  return dir;
}

export function writeFiles(repoRoot: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

export function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', env: GIT_ENV });
}

export function initGitRepo(repoRoot: string, branch = 'main'): void {
  git(repoRoot, ['init', '-q', '-b', branch]);
  git(repoRoot, ['config', 'user.name', 'gauntlet-test']);
  git(repoRoot, ['config', 'user.email', 'test@example.invalid']);
}

export function commitAll(repoRoot: string, message: string): void {
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-q', '-m', message]);
}

export function cleanupRepos(): void {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A small, realistic source tree. Line numbers here are used by the tests. */
export const SAMPLE_FILES: Record<string, string> = {
  'src/user.ts': [
    "import { db } from './db';",
    '',
    'export function loadUser(id: string) {',
    '  const row = db.query(`SELECT * FROM users WHERE id = ${id}`);',
    '  return row;',
    '}',
    '',
    'export function renameUser(id: string, name: string) {',
    '  return db.update(id, { name });',
    '}',
    '',
  ].join('\n'),
  'src/db.ts': [
    'export const db = {',
    '  query(sql: string) {',
    '    return { sql };',
    '  },',
    '  update(id: string, patch: Record<string, unknown>) {',
    '    return { id, patch };',
    '  },',
    '};',
    '',
  ].join('\n'),
};
