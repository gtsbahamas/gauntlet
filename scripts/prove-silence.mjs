#!/usr/bin/env node
/**
 * "With telemetry off, Gauntlet makes no outbound network calls."
 *
 * That sentence is in the README, so it is checked here rather than believed.
 * A full `gauntlet review --stage=project` runs over this whole repository with
 * a probe loaded ahead of it, and the run has to record ZERO network attempts.
 *
 * The control run matters as much as the measurement. A probe that reports zero
 * because it is broken looks exactly like a tool that is silent, so the same
 * command runs again with telemetry switched on and must record attempts. The
 * control's endpoint is pointed at a closed local port: it proves an attempt
 * was made without sending anything anywhere.
 *
 * Usage: node scripts/prove-silence.mjs   (expects `npm run build` first)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const cli = path.join(repo, 'dist', 'cli.js');
const probe = path.join(here, 'network-probe.cjs');

if (!fs.existsSync(cli)) {
  console.error(`prove-silence: ${cli} is missing. Run \`npm run build\` first.`);
  process.exit(1);
}

const ARGS = ['review', '--stage=project', '--no-write', '--format=json'];

function run(env, label) {
  const result = spawnSync(process.execPath, ['--require', probe, cli, ...ARGS], {
    cwd: repo,
    encoding: 'utf8',
    // A clean environment, so an opt-in on the developer's own machine cannot
    // change what this proves.
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
  });
  const marker = /__NETWORK_ATTEMPTS__ (\d+) ?(.*)/.exec(result.stderr ?? '');
  if (marker === null) {
    console.error(`prove-silence: the probe did not report for "${label}".`);
    console.error(result.stderr);
    process.exit(1);
  }
  return { count: Number(marker[1]), detail: marker[2]?.trim() ?? '', status: result.status };
}

const off = run({ GAUNTLET_TELEMETRY: '0' }, 'telemetry off');
console.log(`telemetry off : ${off.count} network attempt(s), exit ${off.status}`);

const controlHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gauntlet-silence-'));
let on;
try {
  on = run(
    {
      GAUNTLET_TELEMETRY: '1',
      GAUNTLET_HOME: controlHome,
      // A closed port on loopback: the attempt is observable, nothing leaves.
      GAUNTLET_TELEMETRY_ENDPOINT: 'http://127.0.0.1:9/prove-silence',
    },
    'telemetry on',
  );
} finally {
  fs.rmSync(controlHome, { recursive: true, force: true });
}
console.log(`telemetry on  : ${on.count} network attempt(s) (${on.detail || 'none'}), exit ${on.status}`);

const problems = [];
if (off.count !== 0) problems.push(`expected 0 network attempts with telemetry off, saw ${off.count}: ${off.detail}`);
if (on.count === 0) problems.push('the control run recorded 0 attempts, so the probe proves nothing');
if (off.status !== on.status) {
  problems.push(`telemetry changed the exit code (${off.status} vs ${on.status}); it must never affect the gate`);
}

if (problems.length > 0) {
  for (const p of problems) console.error(`prove-silence: ${p}`);
  process.exit(1);
}

console.log('\nOK — off is silent, the probe works, and neither changes the exit code.');
