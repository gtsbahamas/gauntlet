/**
 * The CLI's write-and-exit wiring.
 *
 * This file exists because the original wiring —
 *
 *     if (result.stdout !== '') process.stdout.write(`${result.stdout}\n`);
 *     process.exit(result.exitCode);
 *
 * — silently truncated any report over one pipe buffer. `process.stdout.write`
 * to a pipe is asynchronous and `process.exit` does not flush what is queued,
 * so a consumer piping the CLI got a cut-off report AND a success exit code.
 * Observed 2026-08-27 on a 33-batch sweep: one 28-finding report arrived as
 * exactly 65536 bytes with exit 0.
 *
 * Every other CLI test calls `runCli()` and asserts on the string it returns,
 * which is why 488 of them passed over this. The bug lives strictly after that
 * return value, so catching it requires a real child process and a real pipe.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { emitResult } from '../../src/cli.js';

/**
 * The child targets `dist/cli.js`, not `src/cli.ts`: the bug is in the shipped
 * artifact's process wiring, `dist/cli.js` is exactly what the installed
 * `gauntlet` binary symlinks to, and bare node cannot resolve the source's
 * NodeNext `.js` specifiers without a bundler. Built on demand when missing or
 * stale — never skipped, because a skipped guard reads the same as a passing
 * one to everybody downstream.
 */
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const CLI_DIST = path.join(REPO, 'dist', 'cli.js');
const temps: string[] = [];

beforeAll(() => {
  const src = fs.statSync(path.join(REPO, 'src', 'cli.ts')).mtimeMs;
  const built = fs.existsSync(CLI_DIST) ? fs.statSync(CLI_DIST).mtimeMs : -1;
  if (built < src) {
    execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: REPO, stdio: 'pipe' });
  }
}, 180_000);

afterEach(() => {
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

/** Run a snippet in a child whose stdout is a pipe, and count what survives. */
function runPiped(script: string): Promise<{ bytes: number; code: number | null }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gauntlet-flush-'));
  temps.push(dir);
  const file = path.join(dir, 'child.ts');
  fs.writeFileSync(file, script, 'utf8');

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let bytes = 0;
    let err = '';
    child.stdout.on('data', (d: Buffer) => { bytes += d.byteLength; });
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (err.includes('Error') && bytes === 0) reject(new Error(`child failed: ${err}`));
      else resolve({ bytes, code });
    });
  });
}

describe('emitResult flushes before the process exits', () => {
  it('delivers a payload far larger than a pipe buffer', async () => {
    const SIZE = 400_000; // ~6x the 65536-byte pipe buffer that truncated the real run
    const { bytes, code } = await runPiped(`
      import { emitResult } from ${JSON.stringify(CLI_DIST)};
      process.exit(await emitResult({ exitCode: 0, stdout: 'x'.repeat(${SIZE}), stderr: '' }));
    `);
    expect(bytes).toBe(SIZE + 1); // payload plus the trailing newline
    expect(code).toBe(0);
  }, 30_000);

  it('the unflushed form truncates — the bug this guards against still reproduces', async () => {
    const SIZE = 400_000;
    const { bytes, code } = await runPiped(`
      process.stdout.write('x'.repeat(${SIZE}) + '\\n');
      process.exit(0);
    `);
    // If this ever stops truncating, Node changed and the guard above is moot —
    // better to be told than to keep a test that proves nothing.
    expect(bytes).toBeLessThan(SIZE);
    expect(code).toBe(0);
  }, 30_000);

  it('carries the review exit code through, not the write result', async () => {
    const { bytes, code } = await runPiped(`
      import { emitResult } from ${JSON.stringify(CLI_DIST)};
      process.exit(await emitResult({ exitCode: 2, stdout: 'y'.repeat(200_000), stderr: '' }));
    `);
    expect(bytes).toBe(200_001);
    expect(code).toBe(2);
  }, 30_000);

  it('does not resolve until the stream reports the write landed', async () => {
    const chunks: string[] = [];
    let release: (() => void) | undefined;
    const slow = {
      write(data: string, cb: () => void) { chunks.push(data); release = cb; return false; },
      once() { return slow; },
    } as unknown as NodeJS.WriteStream;

    let settled = false;
    const pending = emitResult({ exitCode: 0, stdout: 'payload', stderr: '' }, slow, slow)
      .then((c) => { settled = true; return c; });

    await Promise.resolve();
    expect(settled).toBe(false); // still waiting on the stream, as it must

    release?.();
    await expect(pending).resolves.toBe(0);
    expect(chunks).toEqual(['payload\n']);
  });

  it('an empty stream is not written to at all', async () => {
    const written: string[] = [];
    const stream = {
      write(data: string, cb: () => void) { written.push(data); cb(); return true; },
      once() { return stream; },
    } as unknown as NodeJS.WriteStream;

    await emitResult({ exitCode: 0, stdout: '', stderr: 'only stderr' }, stream, stream);
    expect(written).toEqual(['only stderr\n']);
  });
});
