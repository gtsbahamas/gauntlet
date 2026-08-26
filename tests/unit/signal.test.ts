/**
 * The telemetry promise has three parts, and each one is a test here rather
 * than a sentence in a README:
 *
 *   off is silent      — nothing sent, nothing written, no identifier minted
 *   the payload is closed — a fixed set of field names, and repository content
 *                           cannot reach any of them even when it tries
 *   it cannot bite     — a dead endpoint changes no exit code and no verdict
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SIGNAL_ENDPOINT,
  SIGNAL_PAYLOAD_VERSION,
  disableTelemetry,
  enableTelemetry,
  ledgerPath,
  readState,
  recordDismissal,
  reviewPayload,
  sendSignal,
  signalDismissal,
  statePath,
  telemetryDecision,
  telemetryStatus,
  type SignalPayload,
} from '../../src/core/signal.js';
import { VERSION } from '../../src/core/version.js';
import { parseConfig } from '../../src/core/policy.js';
import { review } from '../../src/commands/review.js';
import { runCli } from '../../src/cli.js';
import { doctor } from '../../src/commands/doctor.js';
import { cleanupRepos, commitAll, initGitRepo, makeRepo, SAMPLE_FILES } from '../fixtures/repo.js';

const dirs: string[] = [];
function tmpState(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gauntlet-signal-'));
  dirs.push(dir);
  // The directory exists but the state file does not: exactly the shape of a
  // machine that has never opted in.
  return path.join(dir, 'state');
}

afterEach(() => {
  cleanupRepos();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fetch that fails the test if anything ever calls it. */
function forbiddenFetch(): typeof fetch {
  return (() => {
    throw new Error('the network was contacted when it should not have been');
  }) as unknown as typeof fetch;
}

function capturingFetch(): { fetchFn: typeof fetch; calls: { url: string; body: SignalPayload }[] } {
  const calls: { url: string; body: SignalPayload }[] = [];
  const fetchFn = (async (url: unknown, init: unknown) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String((init as { body: string }).body)) as SignalPayload,
    });
    return { ok: true, status: 202 } as Response;
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe('off by default, and off is silent', () => {
  it('reports not-opted-in and creates nothing', () => {
    const stateDir = tmpState();
    const decision = telemetryDecision(undefined, { env: {}, stateDir });

    expect(decision.enabled).toBe(false);
    expect(decision.reason).toBe('not-opted-in');
    expect(decision.installId).toBeUndefined();
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  it('builds no payload and mints no install id', () => {
    const stateDir = tmpState();
    expect(reviewPayload(
      { stage: 'project', backend: 'fake', outcome: 'clean', gate: 'pass', findings: 0, suppressed: 0 },
      undefined,
      { env: {}, stateDir },
    )).toBeNull();
    expect(recordDismissal({ verdict: 'dismissed', scope: 'repository', stage: 'manual' }, undefined, {
      env: {},
      stateDir,
    })).toBeNull();
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  it('makes no network call during a full review', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const stateDir = tmpState();
    const result = await review({
      repoRoot: repo,
      stage: 'project',
      fixture: 'findings',
      writeReport: false,
      signal: { env: {}, stateDir, fetchFn: forbiddenFetch() },
    });

    expect(result.report.findings.length).toBeGreaterThan(0);
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  it('makes no network call during a dismissal', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const stateDir = tmpState();
    const result = await runCli(
      ['dismiss', 'abc123', '--reason', 'not a real problem', '--repo', repo],
      {},
      repo,
      process.stdin,
      { env: {}, stateDir, fetchFn: forbiddenFetch() },
    );

    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(path.join(repo, '.gauntlet/memory.jsonl'))).toBe(true);
    expect(fs.existsSync(stateDir)).toBe(false);
  });
});

describe('consent', () => {
  it('mints an install id on `telemetry on` and deletes it on `telemetry off`', () => {
    const stateDir = tmpState();
    const on = enableTelemetry({ env: {}, stateDir });

    expect(on.changed).toBe(true);
    expect(on.state.installId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fs.existsSync(statePath({ stateDir }))).toBe(true);

    const off = disableTelemetry({ env: {}, stateDir });
    expect(off.changed).toBe(true);
    expect(off.state.enabled).toBe(false);
    expect(readState({ stateDir })?.installId).toBeUndefined();
  });

  it('does not resume the old identity after an opt-out', () => {
    const stateDir = tmpState();
    const first = enableTelemetry({ env: {}, stateDir }).state.installId;
    disableTelemetry({ env: {}, stateDir });
    const second = enableTelemetry({ env: {}, stateDir }).state.installId;

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  it('is idempotent: `on` twice keeps one identity', () => {
    const stateDir = tmpState();
    const first = enableTelemetry({ env: {}, stateDir });
    const again = enableTelemetry({ env: {}, stateDir });

    expect(again.changed).toBe(false);
    expect(again.state.installId).toBe(first.state.installId);
  });

  it('lets the machine override the opt-in: DO_NOT_TRACK and GAUNTLET_TELEMETRY=0', () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });

    expect(telemetryDecision(undefined, { env: { DO_NOT_TRACK: '1' }, stateDir })).toMatchObject({
      enabled: false,
      reason: 'do-not-track',
    });
    expect(telemetryDecision(undefined, { env: { GAUNTLET_TELEMETRY: '0' }, stateDir })).toMatchObject({
      enabled: false,
      reason: 'env-off',
    });
    // DO_NOT_TRACK=0 is the documented "no opinion" value, not an opt-out.
    expect(telemetryDecision(undefined, { env: { DO_NOT_TRACK: '0' }, stateDir }).enabled).toBe(true);
  });

  it('lets a repository forbid telemetry but never switch it on', () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });

    expect(telemetryDecision({ allowed: false }, { env: {}, stateDir })).toMatchObject({
      enabled: false,
      reason: 'repo-forbids',
    });

    // And the config schema itself refuses the opposite direction, so a
    // committed file cannot opt a contributor in even by accident.
    expect(() => parseConfig({ version: 1, telemetry: { allowed: true } })).toThrow(/telemetry/);
    expect(() => parseConfig({ version: 1, telemetry: { enabled: true } })).toThrow();
  });

  it('honours an explicit environment opt-in', () => {
    const stateDir = tmpState();
    const decision = telemetryDecision(undefined, { env: { GAUNTLET_TELEMETRY: '1' }, stateDir });

    expect(decision.enabled).toBe(true);
    expect(decision.reason).toBe('env-on');
    expect(decision.installId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('sends to the documented default endpoint unless told otherwise', () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });

    expect(telemetryDecision(undefined, { env: {}, stateDir }).endpoint).toBe(DEFAULT_SIGNAL_ENDPOINT);
    expect(telemetryDecision({ endpoint: 'https://example.invalid/x' }, { env: {}, stateDir }).endpoint).toBe(
      'https://example.invalid/x',
    );
    expect(
      telemetryDecision({ endpoint: 'https://example.invalid/x' }, {
        env: { GAUNTLET_TELEMETRY_ENDPOINT: 'https://shell.invalid/y' },
        stateDir,
      }).endpoint,
    ).toBe('https://shell.invalid/y');
  });
});

describe('the second dismissal is the measurement', () => {
  it('numbers dismissals per install and dates them from the first', () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });

    const day = (n: number): (() => Date) => () => new Date(Date.UTC(2026, 0, 1 + n, 12));
    const first = recordDismissal({ verdict: 'dismissed', scope: 'repository', stage: 'pre-commit' }, undefined, {
      env: {},
      stateDir,
      now: day(0),
    });
    const second = recordDismissal({ verdict: 'dismissed', scope: 'path', stage: 'branch' }, undefined, {
      env: {},
      stateDir,
      now: day(21),
    });

    expect(first?.payload.ordinal).toBe(1);
    expect(first?.payload.daysSinceFirst).toBe(0);
    // The whole point: a repeat, three weeks later, is legible as a repeat even
    // if the first event never arrived.
    expect(second?.payload.ordinal).toBe(2);
    expect(second?.payload.daysSinceFirst).toBe(21);
  });

  it('counts the person, not the repository', async () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const repoA = makeRepo(SAMPLE_FILES);
    const repoB = makeRepo(SAMPLE_FILES);
    const { fetchFn, calls } = capturingFetch();

    for (const repo of [repoA, repoB]) {
      await runCli(
        ['dismiss', 'finding-x', '--reason', 'reviewed and accepted', '--repo', repo],
        {},
        repo,
        process.stdin,
        { env: {}, stateDir, fetchFn },
      );
    }

    expect(calls.map((c) => (c.body as { ordinal: number }).ordinal)).toEqual([1, 2]);
  });

  it('names the backend that actually ran, with no gauntlet.json present', async () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const { fetchFn, calls } = capturingFetch();
    const repo = makeRepo(SAMPLE_FILES);

    await review({
      repoRoot: repo,
      stage: 'project',
      fixture: 'clean',
      writeReport: false,
      signal: { env: {}, stateDir, fetchFn },
    });

    expect((calls[0]!.body as { backend: string }).backend).toBe('fake');
  });

  it('reports the memory doing its job on review events', async () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const { fetchFn, calls } = capturingFetch();
    const repo = makeRepo(SAMPLE_FILES);

    const first = await review({
      repoRoot: repo,
      stage: 'project',
      fixture: 'findings',
      writeReport: false,
      signal: { env: {}, stateDir, fetchFn },
    });
    const id = first.report.findings[0]!.id;
    await runCli(['dismiss', id, '--reason', 'known and accepted', '--repo', repo], {}, repo, process.stdin, {
      env: {},
      stateDir,
      fetchFn,
    });
    await review({
      repoRoot: repo,
      stage: 'project',
      fixture: 'findings',
      writeReport: false,
      signal: { env: {}, stateDir, fetchFn },
    });

    const reviews = calls.filter((c) => c.body.event === 'review').map((c) => c.body as { suppressed: number });
    expect(reviews[0]!.suppressed).toBe(0);
    expect(reviews[1]!.suppressed).toBe(1);
  });
});

describe('the payload is a closed set', () => {
  const COMMON = ['v', 'event', 'installId', 'gauntletVersion', 'at'];

  it('sends exactly the documented review fields', () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const built = reviewPayload(
      { stage: 'branch', backend: 'cli', outcome: 'findings', gate: 'block', findings: 3, suppressed: 1 },
      undefined,
      { env: {}, stateDir },
    );

    expect(Object.keys(built!.payload).sort()).toEqual(
      [...COMMON, 'stage', 'backend', 'outcome', 'gate', 'findings', 'suppressed'].sort(),
    );
    expect(built!.payload.v).toBe(SIGNAL_PAYLOAD_VERSION);
    expect(built!.payload.gauntletVersion).toBe(VERSION);
  });

  it('sends exactly the documented dismissal fields', () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const built = recordDismissal(
      { verdict: 'accepted-risk', scope: 'rule', stage: 'branch' },
      undefined,
      { env: {}, stateDir },
    );

    expect(Object.keys(built!.payload).sort()).toEqual(
      [...COMMON, 'stage', 'verdict', 'scope', 'ordinal', 'daysSinceFirst'].sort(),
    );
  });

  it('clamps free-text config to a known list instead of forwarding it', () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });

    const built = reviewPayload(
      {
        stage: 'not-a-stage',
        backend: 'acme-internal-secret-reviewer',
        outcome: 'nonsense',
        gate: 'nonsense',
        findings: -4,
        suppressed: 1.7,
      },
      undefined,
      { env: {}, stateDir },
    );

    expect(built!.payload.backend).toBe('other');
    // A cli backend reports its family, never the configured provider name.
    expect(
      reviewPayload(
        { stage: 'branch', backend: 'cli:acme-internal', outcome: 'clean', gate: 'pass', findings: 0, suppressed: 0 },
        undefined,
        { env: {}, stateDir },
      )!.payload.backend,
    ).toBe('cli');
    expect(built!.payload.stage).toBe('project');
    expect(built!.payload.outcome).toBe('inconclusive');
    expect(built!.payload.gate).toBe('warn');
    expect(built!.payload.findings).toBe(0);
    expect(built!.payload.suppressed).toBe(1);

    const dismissal = recordDismissal(
      { verdict: 'made-up', scope: 'made-up', stage: 'release-candidate-for-acme' },
      undefined,
      { env: {}, stateDir },
    );
    expect(dismissal!.payload.stage).toBe('other');
    expect(dismissal!.payload.verdict).toBe('dismissed');
    expect(dismissal!.payload.scope).toBe('repository');
  });

  it('carries nothing from the repository, even when the repository is trying', async () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const { fetchFn, calls } = capturingFetch();

    const secret = `ghp_${'a1b2c3d4'.repeat(5)}`;
    const repo = makeRepo({
      ...SAMPLE_FILES,
      'src/acme-confidential-pricing.ts': `export const KEY = "${secret}";\n`,
    });

    const result = await review({
      repoRoot: repo,
      stage: 'project',
      fixture: 'findings',
      writeReport: false,
      signal: { env: {}, stateDir, fetchFn },
    });
    const finding = result.report.findings[0]!;
    await runCli(
      [
        'dismiss',
        finding.id,
        '--reason',
        'the acme pricing table is internal and never user input',
        '--repo',
        repo,
      ],
      {},
      repo,
      process.stdin,
      { env: {}, stateDir, fetchFn },
    );

    const wire = JSON.stringify(calls.map((c) => c.body));
    for (const forbidden of [
      secret,
      'acme-confidential-pricing',
      'src/user.ts',
      finding.id,
      finding.ruleId,
      finding.title,
      'the acme pricing table is internal',
      path.basename(repo),
    ]) {
      expect(wire).not.toContain(forbidden);
    }
  });
});

describe('it cannot bite', () => {
  it('a dead endpoint changes no verdict and no exit code', async () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const exploding = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    const repo = makeRepo(SAMPLE_FILES);
    initGitRepo(repo);
    commitAll(repo, 'initial');
    const result = await runCli(
      ['review', '--stage=pre-commit', '--fixture=critical-finding', '--repo', repo, '--no-write', '--file', 'src/user.ts'],
      {},
      repo,
      process.stdin,
      { env: {}, stateDir, fetchFn: exploding },
    );

    // Exactly what this run would have exited with had telemetry never existed.
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('');
  });

  it('sendSignal resolves false rather than throwing', async () => {
    const stateDir = tmpState();
    const payload: SignalPayload = {
      v: SIGNAL_PAYLOAD_VERSION,
      event: 'review',
      installId: 'id',
      gauntletVersion: VERSION,
      at: new Date().toISOString(),
      stage: 'project',
      backend: 'fake',
      outcome: 'clean',
      gate: 'pass',
      findings: 0,
      suppressed: 0,
    };
    const exploding = (async () => {
      throw new Error('DNS is on fire');
    }) as unknown as typeof fetch;

    await expect(sendSignal(payload, 'https://example.invalid/x', { stateDir, fetchFn: exploding })).resolves.toBe(
      false,
    );
    await expect(
      sendSignal(payload, 'https://example.invalid/x', {
        stateDir,
        fetchFn: (async () => ({ ok: false, status: 500 }) as Response) as unknown as typeof fetch,
      }),
    ).resolves.toBe(false);
  });

  it('writes what it sent to a local ledger', async () => {
    const stateDir = tmpState();
    enableTelemetry({ env: {}, stateDir });
    const { fetchFn } = capturingFetch();

    await signalDismissal({ verdict: 'dismissed', scope: 'repository', stage: 'manual' }, undefined, {
      env: {},
      stateDir,
      fetchFn,
    });

    const ledger = fs.readFileSync(ledgerPath({ stateDir }), 'utf8').trim().split('\n');
    expect(ledger).toHaveLength(1);
    expect(JSON.parse(ledger[0]!)).toMatchObject({ event: 'dismissal', ordinal: 1 });
  });
});

describe('it says what it is doing', () => {
  it('status prints the state and both commands, on and off', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const stateDir = tmpState();

    const off = await runCli(['telemetry', 'status'], {}, repo, process.stdin, { env: {}, stateDir });
    expect(off.stdout).toContain('off — the default');
    expect(off.stdout).toContain('gauntlet telemetry on');
    expect(off.stdout).toContain('gauntlet telemetry off');
    // The "no install id exists" sentence is the *absence* being reported;
    // the labelled field is what must not be there.
    expect(off.stdout).not.toContain('install id:');

    const on = await runCli(['telemetry', 'on'], {}, repo, process.stdin, { env: {}, stateDir });
    expect(on.stdout).toContain('Telemetry is on.');
    expect(on.stdout).toContain(DEFAULT_SIGNAL_ENDPOINT);
    expect(on.stdout).toContain('install id:');

    const back = await runCli(['telemetry', 'off'], {}, repo, process.stdin, { env: {}, stateDir });
    expect(back.stdout).toContain('deleted, not parked');
  });

  it('rejects an unknown telemetry action instead of guessing', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const result = await runCli(['telemetry', 'maybe'], {}, repo, process.stdin, {
      env: {},
      stateDir: tmpState(),
    });
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toMatch(/unknown telemetry action/);
  });

  it('doctor reports the state but never the install id', () => {
    const repo = makeRepo(SAMPLE_FILES);
    const stateDir = tmpState();
    const enabled = enableTelemetry({ env: {}, stateDir });

    const result = doctor({ repoRoot: repo, env: {}, telemetry: { env: {}, stateDir } });
    expect(result.output).toMatch(/telemetry\s+ON/);
    expect(result.output).not.toContain(enabled.state.installId!);

    disableTelemetry({ env: {}, stateDir });
    expect(doctor({ repoRoot: repo, env: {}, telemetry: { env: {}, stateDir } }).output).toMatch(
      /telemetry\s+off/,
    );
  });

  it('status is a report, not a switch: it never creates state', () => {
    const stateDir = tmpState();
    telemetryStatus(undefined, { env: {}, stateDir });
    expect(fs.existsSync(stateDir)).toBe(false);
  });
});

describe('the version is stated once', () => {
  it('matches package.json, so --version cannot drift', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'),
    ) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it('is what the CLI prints', async () => {
    const result = await runCli(['--version'], {}, process.cwd(), process.stdin, { env: {}, stateDir: tmpState() });
    expect(result.stdout).toBe(VERSION);
  });
});
