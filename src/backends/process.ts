/**
 * The hardened subprocess layer, shared by every backend that runs one.
 *
 * This lives in its own module because there must be exactly ONE spawn in this
 * codebase. Two copies of process containment is how the second one quietly
 * loses its no-shell guarantee, or the process-group kill, or the output cap —
 * and nothing fails until the day it matters. The security test that greps
 * `src/` for shell-invoking spawns guards this file specifically.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { OperationalError } from '../core/errors.js';

export function buildEnv(
  parent: NodeJS.ProcessEnv,
  allowlist: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of new Set(allowlist)) {
    const value = parent[key];
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export interface RunProcessOptions {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string | null;
  timeoutMs: number;
  killGraceMs: number;
  maxOutputBytes: number;
  spawnFn: typeof spawn;
}

export interface RunProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  truncated: boolean;
}

export function runProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  const [binary, ...args] = options.argv;
  if (binary === undefined) {
    return Promise.reject(new OperationalError('cli backend has an empty command'));
  }

  const startedAt = Date.now();

  return new Promise<RunProcessResult>((resolve) => {
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so a timeout can kill the agent AND anything it
      // spawned. Killing only the direct child leaves orphans holding the CPU.
      detached: true,
      // No shell. Ever. This is the line that makes every path in argv inert.
      shell: false,
    };

    let child: ChildProcess;
    try {
      child = options.spawnFn(binary, args, spawnOptions);
    } catch (err) {
      resolve({
        stdout: '',
        stderr: `failed to start ${binary}: ${err instanceof Error ? err.message : String(err)}`,
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        truncated: false,
      });
      return;
    }

    const stdout = new CappedBuffer(options.maxOutputBytes);
    const stderr = new CappedBuffer(options.maxOutputBytes);
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        // Negative pid targets the whole process group.
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* already gone */
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      graceTimer = setTimeout(() => killGroup('SIGKILL'), options.killGraceMs);
      graceTimer.unref?.();
    }, options.timeoutMs);
    timer.unref?.();

    const settle = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      resolve({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        truncated: stdout.truncated || stderr.truncated,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    child.on('error', (err) => {
      stderr.push(Buffer.from(`\n${err.message}`));
      settle(null);
    });
    child.on('close', (code) => settle(code));

    if (options.stdin !== null) {
      const stream = child.stdin;
      if (stream) {
        // An agent that exits before reading the prompt gives us EPIPE. That is
        // its business, not a crash of ours.
        stream.on('error', () => undefined);
        stream.end(options.stdin, 'utf8');
      }
    } else {
      child.stdin?.end();
    }
  });
}

/**
 * Bounded output accumulator. Appends only — no read-modify-write of a shared
 * string, which is how these quietly become O(n^2) and lose data under load.
 */
class CappedBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (this.size >= this.limit) {
      this.truncated = true;
      return;
    }
    const room = this.limit - this.size;
    if (chunk.byteLength <= room) {
      this.chunks.push(chunk);
      this.size += chunk.byteLength;
      return;
    }
    this.chunks.push(chunk.subarray(0, room));
    this.size = this.limit;
    this.truncated = true;
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}
