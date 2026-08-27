/**
 * `gauntlet doctor` — diagnose an installation without leaking what it finds.
 *
 * The hard rule in this file: **it reports whether a credential is visible,
 * never what it is.** A diagnostic tool is exactly the thing people paste into
 * an issue, a chat, or a CI log. `ANTHROPIC_API_KEY: set` is useful; the key
 * itself is a disclosure with no upside. Nothing here prints an environment
 * variable's value, and nothing prints the environment wholesale.
 *
 * The second rule: a check that cannot run reports `unknown`, not `ok`. A green
 * board assembled from checks that silently failed is the exact self-deception
 * this project exists to prevent.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MEMORY_PATH, loadMemory } from '../core/memory.js';
import { parseConfig, STAGE_DEFAULTS, type GauntletConfig } from '../core/policy.js';
import { STAGES } from '../core/schema.js';
import { resolvePreset } from '../backends/presets.js';
import { planCommands } from '../verify/oracles/build.js';
import {
  DEFAULT_ASSAY_API_KEY_ENV,
  HOSTED_MEASURED_LATENCY_MS,
  HOSTED_MIN_TIMEOUT_MS,
  HOSTED_VERIFY_PATH,
} from '../backends/assay.js';
import { telemetryDecision, type TelemetryEnv } from '../core/signal.js';
import { CLAUDE_SETTINGS_PATH } from './init.js';
import { CONFIG_FILE, GAUNTLET_DIR } from './review.js';
import { CHAINED_HOOK_PATH, identifyPreCommitHook, PRE_COMMIT_HOOK_PATH } from '../triggers/precommit.js';
import { BRANCH_WORKFLOW_PATH } from '../triggers/branch.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'unknown';

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorOptions {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  /** Injectable for tests: does this binary exist on PATH? */
  which?: (binary: string) => string | null;
  nodeVersion?: string;
  /** Injectable telemetry state location, so tests never read a real home dir. */
  telemetry?: TelemetryEnv;
}

export interface DoctorResult {
  checks: Check[];
  /** True when nothing failed. Warnings do not fail the command. */
  healthy: boolean;
  output: string;
}

const MIN_NODE_MAJOR = 20;

/**
 * Resolve a binary without a shell. `command -v` needs one, so this walks PATH
 * itself — the security test forbids shell invocation across `src/`, and
 * "it's only doctor" is how that rule stops meaning anything.
 */
export function resolveOnPath(binary: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (binary.includes('/')) {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
      return binary;
    } catch {
      return null;
    }
  }
  const parts = (env['PATH'] ?? '').split(path.delimiter).filter((p) => p !== '');
  for (const dir of parts) {
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function checkNode(version: string): Check {
  const major = Number.parseInt(version.replace(/^v/, '').split('.')[0] ?? '', 10);
  if (!Number.isInteger(major)) {
    return { name: 'node', status: 'unknown', detail: `could not parse version "${version}"` };
  }
  return major >= MIN_NODE_MAJOR
    ? { name: 'node', status: 'ok', detail: `${version} (>= ${MIN_NODE_MAJOR} required)` }
    : { name: 'node', status: 'fail', detail: `${version} is below the required ${MIN_NODE_MAJOR}` };
}

function checkConfig(repoRoot: string): { check: Check; config?: GauntletConfig } {
  const file = path.join(repoRoot, CONFIG_FILE);
  if (!fs.existsSync(file)) {
    return {
      check: {
        name: 'config',
        status: 'warn',
        detail: `no ${CONFIG_FILE}; built-in defaults apply. Run \`gauntlet init\` to create one.`,
      },
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return {
      check: { name: 'config', status: 'fail', detail: `cannot read ${CONFIG_FILE}: ${message(err)}` },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { check: { name: 'config', status: 'fail', detail: `${CONFIG_FILE} is not valid JSON: ${message(err)}` } };
  }
  try {
    const config = parseConfig(parsed);
    return {
      check: { name: 'config', status: 'ok', detail: `${CONFIG_FILE} is valid; backend "${config.backend}"` },
      config,
    };
  } catch (err) {
    return { check: { name: 'config', status: 'fail', detail: message(err) } };
  }
}

/**
 * Backend availability, and the credential question answered without answering
 * it: present/absent only, never the value, never the length, never a prefix.
 */
function checkBackend(
  config: GauntletConfig | undefined,
  env: NodeJS.ProcessEnv,
  which: (binary: string) => string | null,
  repoRoot: string,
): Check[] {
  const backend = config?.backend ?? 'fake';
  const checks: Check[] = [];

  if (backend === 'fake') {
    return [
      {
        name: 'backend',
        status: 'warn',
        detail: 'backend is "fake": deterministic fixtures, not a real review. Fine for testing wiring, not for gating.',
      },
    ];
  }

  if (backend === 'cli') {
    let argv: readonly string[];
    let presetName: string;
    let presetEnv: readonly string[];
    try {
      const preset = resolvePreset(config?.cli?.provider ?? 'claude');
      argv = config?.cli?.command ?? preset.command;
      presetName = config?.cli?.provider ?? 'claude';
      // The credential NAMES live on the preset, not on the base allowlist —
      // the base list is PATH/HOME/TERM and carries no secrets at all. Reading
      // the wrong one is how this check silently reports nothing, forever.
      presetEnv = preset.envAllowlist;
    } catch (err) {
      return [{ name: 'backend', status: 'fail', detail: message(err) }];
    }

    const binary = argv[0] ?? '';
    const found = which(binary);
    checks.push(
      found === null
        ? {
            name: 'backend',
            status: 'fail',
            detail: `cli backend needs "${binary}" (provider "${presetName}") but it is not on PATH`,
          }
        : { name: 'backend', status: 'ok', detail: `cli backend "${presetName}" -> ${found}` },
    );

    // Auth visibility. Names come from the preset's allowlist; values never leave.
    const authVars = [...presetEnv, ...(config?.cli?.envAllowlist ?? [])].filter((name) =>
      /KEY|TOKEN|SECRET|CREDENTIAL/i.test(name),
    );
    if (authVars.length > 0) {
      const present = authVars.filter((name) => typeof env[name] === 'string' && env[name] !== '');
      checks.push({
        name: 'backend auth',
        status: present.length > 0 ? 'ok' : 'warn',
        detail:
          present.length > 0
            ? `credentials visible: ${present.join(', ')} (names only; values are never printed)`
            : `none of ${authVars.join(', ')} are set here. The agent may still be authenticated by its own login.`,
      });
    }
    return checks;
  }

  if (backend === 'verify') {
    const cfg = config?.verify ?? {};
    const enabled = cfg.oracles ?? ['resolve', 'build', 'coverage'];
    checks.push({
      name: 'backend',
      // Naming the enabled set is the point. A verify backend running one of
      // three would report clean on the two it never made, and the config key
      // that did that is a single line nobody re-reads.
      status: enabled.length === 3 ? 'ok' : 'warn',
      detail:
        enabled.length === 3
          ? 'verify backend: resolve, build, coverage'
          : `verify backend: only ${enabled.join(', ')} enabled; the other checks will not run and cannot be reported`,
    });

    if (enabled.includes('resolve')) {
      // Bare specifiers resolve against installed packages. Without them every
      // import in the repository is a gap, which is honest and also useless.
      const installed = fs.existsSync(path.join(repoRoot, 'node_modules'));
      checks.push({
        name: 'verify resolve',
        status: installed ? 'ok' : 'warn',
        detail: installed
          ? 'node_modules present; bare specifiers can be resolved'
          : 'no node_modules here, so every third-party import will be reported as unchecked rather than resolved. Install dependencies first.',
      });
    }

    if (enabled.includes('build')) {
      // Reuses the oracle's own planner rather than re-deriving discovery. Two
      // copies of "which command answers whether this compiles" is how doctor
      // ends up reporting a command the oracle does not actually run.
      const plan = planCommands(repoRoot, {
        ...(config?.verify?.build?.typecheck !== undefined
          ? { typecheck: config.verify.build.typecheck }
          : {}),
        ...(config?.verify?.build?.build !== undefined ? { build: config.verify.build.build } : {}),
      });
      if (plan.commands.length === 0) {
        checks.push({
          name: 'verify build',
          status: 'warn',
          detail: plan.unchecked[0]?.why ?? 'no command could be discovered to answer whether the code compiles',
        });
      } else {
        for (const cmd of plan.commands) {
          const binary = cmd.argv[0] ?? '';
          const found = which(binary);
          checks.push({
            name: `verify build (${cmd.kind})`,
            status: found === null ? 'fail' : 'ok',
            detail:
              found === null
                ? `needs "${binary}" for \`${cmd.label}\` but it is not on PATH`
                : `\`${cmd.label}\` -> ${found}`,
          });
        }
      }
    }

    if (enabled.includes('coverage')) {
      const summaryPath = config?.verify?.coverage?.summaryPath ?? 'coverage/coverage-summary.json';
      const hasSummary = fs.existsSync(path.join(repoRoot, summaryPath));
      const hasCommand = (config?.verify?.coverage?.command ?? []).length > 0;
      checks.push({
        name: 'verify coverage',
        status: hasSummary || hasCommand ? 'ok' : 'warn',
        detail: hasCommand
          ? `will run the configured command and read ${summaryPath}`
          : hasSummary
            ? `will read ${summaryPath}`
            : `no ${summaryPath} and no verify.coverage.command, so coverage will be reported as unchecked on every run`,
      });
    }
    return checks;
  }

  if (backend === 'assay') {
    const baseUrl = config?.assay?.baseUrl;

    if (baseUrl === undefined) {
      const argv = config?.assay?.command ?? ['assay', 'mcp'];
      const binary = argv[0] ?? '';
      const found = which(binary);
      checks.push(
        found === null
          ? { name: 'backend', status: 'fail', detail: `assay backend needs "${binary}" but it is not on PATH` }
          : { name: 'backend', status: 'ok', detail: `assay backend -> ${found}` },
      );
      checks.push({
        name: 'assay egress',
        status: 'ok',
        detail: 'local Assay binary; no source leaves this machine',
      });
      return checks;
    }

    // Hosted. The local binary is irrelevant here, and reporting it missing
    // would be a failure the user cannot act on and does not need to.
    checks.push({
      name: 'backend',
      status: 'ok',
      detail: `assay backend -> hosted ${baseUrl}${HOSTED_VERIFY_PATH} (no local binary needed)`,
    });
    checks.push({
      name: 'assay egress',
      status: 'warn',
      detail:
        `assay.baseUrl is set: source is sent to ${baseUrl}, and one call costs at least ~${Math.round(
          HOSTED_MEASURED_LATENCY_MS / 1000,
        )}s per file, more as files grow (measured: 84s for 3 lines, 145s for 177 lines)` +
        (config?.assay?.sendSource === true
          ? ''
          : ' — and assay.sendSource is not true, so every review will refuse to start'),
    });

    const keyEnv = config?.assay?.apiKeyEnv ?? DEFAULT_ASSAY_API_KEY_ENV;
    const present = typeof env[keyEnv] === 'string' && env[keyEnv] !== '';
    checks.push({
      name: 'assay auth',
      status: present ? 'ok' : 'fail',
      detail: present
        ? `${keyEnv} is visible (name only; the value is never printed)`
        : `${keyEnv} is not set here, and the hosted transport cannot run without it`,
    });

    const tooTight = STAGES.filter((s) => {
      const budget = config?.stages?.[s]?.timeoutMs ?? STAGE_DEFAULTS[s].timeoutMs;
      return budget < HOSTED_MIN_TIMEOUT_MS;
    });
    checks.push({
      name: 'assay stage budget',
      status: tooTight.length > 0 ? 'warn' : 'ok',
      detail:
        tooTight.length > 0
          ? `hosted assay refuses to run at ${tooTight.join(', ')}: their budgets are below the ${HOSTED_MIN_TIMEOUT_MS}ms minimum. Those stages need the local binary or a larger timeoutMs.`
          : `every stage allows at least the ${HOSTED_MIN_TIMEOUT_MS}ms the hosted transport needs`,
    });
    return checks;
  }

  return [{ name: 'backend', status: 'fail', detail: `unknown backend "${backend}"` }];
}

function checkRepo(repoRoot: string): Check {
  try {
    const out = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return { name: 'repository', status: 'ok', detail: out };
  } catch {
    return {
      name: 'repository',
      status: 'fail',
      detail: `${repoRoot} is not a git repository; every stage except --file scoping needs one`,
    };
  }
}

function checkHooks(repoRoot: string): Check[] {
  const checks: Check[] = [];

  const hook = path.join(repoRoot, PRE_COMMIT_HOOK_PATH);
  if (!fs.existsSync(hook)) {
    checks.push({ name: 'pre-commit hook', status: 'warn', detail: 'not installed; run `gauntlet init`' });
  } else {
    const body = safeRead(hook);
    const identity = identifyPreCommitHook(body);
    let executable = false;
    try {
      fs.accessSync(hook, fs.constants.X_OK);
      executable = true;
    } catch {
      /* not executable */
    }

    // Not executable is the quietest failure in this whole file: git skips it
    // without a word, so the gate is uninstalled and the repo still looks wired.
    // It outranks every other thing we might say about this hook.
    if (!executable && identity.kind !== 'unknown') {
      checks.push({
        name: 'pre-commit hook',
        status: 'warn',
        detail: 'installed but NOT executable, so git will silently skip it (chmod +x)',
      });
    } else {
      switch (identity.kind) {
        case 'gauntlet':
          checks.push({ name: 'pre-commit hook', status: 'ok', detail: 'installed and executable' });
          break;
        case 'chained': {
          const landing = path.join(repoRoot, CHAINED_HOOK_PATH);
          const chainedPresent = fs.existsSync(landing);
          let chainedExecutable = false;
          try {
            fs.accessSync(landing, fs.constants.X_OK);
            chainedExecutable = true;
          } catch {
            /* handled below */
          }
          checks.push({
            name: 'pre-commit hook',
            status: chainedPresent && chainedExecutable ? 'ok' : 'warn',
            detail: !chainedPresent
              ? `chained dispatcher installed, but ${CHAINED_HOOK_PATH} is gone — only gauntlet runs now`
              : chainedExecutable
                ? `chained: ${CHAINED_HOOK_PATH} runs first, then gauntlet`
                : `chained, but ${CHAINED_HOOK_PATH} is not executable so it is skipped (chmod +x)`,
          });
          break;
        }
        case 'known':
          checks.push({
            name: 'pre-commit hook',
            status: 'warn',
            detail:
              `${identity.hook.label} owns this hook, not gauntlet. It ${identity.hook.does}. ` +
              'Run both with `gauntlet init --merge-precommit`.',
          });
          break;
        default:
          checks.push({
            name: 'pre-commit hook',
            status: 'warn',
            detail:
              'a pre-commit hook exists that gauntlet did not install and does not recognise; it was left alone. ' +
              'Run both with `gauntlet init --merge-precommit`.',
          });
      }
    }
  }

  checks.push({
    name: 'branch workflow',
    status: fs.existsSync(path.join(repoRoot, BRANCH_WORKFLOW_PATH)) ? 'ok' : 'warn',
    detail: fs.existsSync(path.join(repoRoot, BRANCH_WORKFLOW_PATH))
      ? BRANCH_WORKFLOW_PATH
      : `not installed (${BRANCH_WORKFLOW_PATH}); run \`gauntlet init\``,
  });

  const claude = path.join(repoRoot, CLAUDE_SETTINGS_PATH);
  if (fs.existsSync(claude)) {
    const body = safeRead(claude);
    checks.push({
      name: 'agent stop-hook',
      status: body !== null && body.includes('gauntlet stop-hook') ? 'ok' : 'warn',
      detail:
        body !== null && body.includes('gauntlet stop-hook')
          ? `${CLAUDE_SETTINGS_PATH} runs gauntlet stop-hook`
          : `${CLAUDE_SETTINGS_PATH} exists but does not run gauntlet stop-hook`,
    });
  } else {
    checks.push({ name: 'agent stop-hook', status: 'warn', detail: 'no project-local agent hook configured' });
  }

  return checks;
}

function checkMemory(repoRoot: string, config: GauntletConfig | undefined): Check {
  const file = path.resolve(repoRoot, config?.memoryPath ?? DEFAULT_MEMORY_PATH);
  if (!fs.existsSync(file)) {
    return { name: 'memory', status: 'ok', detail: 'no verdicts recorded yet (this is normal for a new install)' };
  }
  try {
    const { records, warnings } = loadMemory(file);
    return {
      name: 'memory',
      status: warnings.length > 0 ? 'warn' : 'ok',
      detail:
        warnings.length > 0
          ? `${records.length} verdict(s), ${warnings.length} unreadable line(s): ${warnings[0]}`
          : `${records.length} verdict(s) readable`,
    };
  } catch (err) {
    return { name: 'memory', status: 'fail', detail: `cannot read ${file}: ${message(err)}` };
  }
}

function checkWritable(repoRoot: string): Check {
  const dir = path.join(repoRoot, GAUNTLET_DIR);
  const probe = path.join(dir, `.write-probe-${process.pid}`);
  // Whether we are the ones creating it decides whether we clean up. `doctor`
  // is the first thing people run — often via npx, in a directory they are only
  // looking at — and a diagnostic that leaves a directory behind is a
  // diagnostic that changed what it was measuring.
  const preexisting = fs.existsSync(dir);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, 'probe', 'utf8');
    fs.unlinkSync(probe);
    if (!preexisting) {
      try {
        fs.rmdirSync(dir);
      } catch {
        /* something else put a file here between the probe and now; leave it */
      }
    }
    return { name: `${GAUNTLET_DIR}/ writable`, status: 'ok', detail: dir };
  } catch (err) {
    return {
      name: `${GAUNTLET_DIR}/ writable`,
      status: 'fail',
      detail: `cannot write ${dir}: ${message(err)} — reports and verdict memory have nowhere to go`,
    };
  }
}

function checkStages(config: GauntletConfig | undefined): Check {
  const configured = Object.keys(config?.stages ?? {});
  const unknown = configured.filter((s) => !(STAGES as readonly string[]).includes(s));
  if (unknown.length > 0) {
    return { name: 'stages', status: 'fail', detail: `unknown stage(s) configured: ${unknown.join(', ')}` };
  }
  const blocking = STAGES.map((s) => {
    const override = config?.stages?.[s]?.blockingSeverity;
    return `${s}=${override ?? STAGE_DEFAULTS[s].blockingSeverity}`;
  });
  return { name: 'stages', status: 'ok', detail: `blocking severity — ${blocking.join(', ')}` };
}

/**
 * Telemetry, reported the same way credentials are: the state, never the value.
 * The install id is not a secret, but doctor output is meant to be safe to paste
 * into an issue, and an identifier that links a paste to a stream of events is
 * exactly the thing that should not be in it. `gauntlet telemetry status` prints
 * the id, because that is a command you run for yourself.
 */
function checkTelemetry(config: GauntletConfig | undefined, opts: TelemetryEnv): Check {
  const decision = telemetryDecision(config?.telemetry, opts);
  if (!decision.enabled) {
    const detail: Record<string, string> = {
      'do-not-track': 'off — DO_NOT_TRACK is set here',
      'env-off': 'off — GAUNTLET_TELEMETRY is set to off here',
      'repo-forbids': 'off — this repository sets telemetry.allowed: false',
      'not-opted-in': 'off (the default) — nothing is sent and no install id exists',
    };
    return { name: 'telemetry', status: 'ok', detail: detail[decision.reason] ?? 'off' };
  }
  return {
    name: 'telemetry',
    status: 'ok',
    detail:
      `ON — counts only, to ${decision.endpoint}. ` +
      `Run \`gauntlet telemetry status\` to see the id and every field; \`gauntlet telemetry off\` to stop.`,
  };
}

const ICON: Record<CheckStatus, string> = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', unknown: '????' };

export function doctor(opts: DoctorOptions): DoctorResult {
  const repoRoot = path.resolve(opts.repoRoot);
  const env = opts.env ?? process.env;
  const which = opts.which ?? ((b: string) => resolveOnPath(b, env));

  const checks: Check[] = [];
  checks.push(checkNode(opts.nodeVersion ?? process.version));

  const { check: configCheck, config } = checkConfig(repoRoot);
  checks.push(configCheck);
  checks.push(checkStages(config));
  checks.push(...checkBackend(config, env, which, repoRoot));
  checks.push(checkRepo(repoRoot));
  checks.push(...checkHooks(repoRoot));
  checks.push(checkMemory(repoRoot, config));
  checks.push(checkWritable(repoRoot));
  checks.push(checkTelemetry(config, { env, ...(opts.telemetry ?? {}) }));

  const failed = checks.filter((c) => c.status === 'fail');
  const warned = checks.filter((c) => c.status === 'warn');

  const lines = [`gauntlet doctor — ${repoRoot}`, ''];
  for (const c of checks) lines.push(`  ${ICON[c.status]}  ${c.name.padEnd(20)} ${c.detail}`);
  lines.push('');
  lines.push(
    failed.length > 0
      ? `${failed.length} check(s) failed, ${warned.length} warning(s). Gauntlet will not work correctly until the failures are fixed.`
      : warned.length > 0
        ? `No failures, ${warned.length} warning(s).`
        : 'All checks passed.',
  );
  lines.push('No credential values are printed by this command, only whether they are visible.');

  return { checks, healthy: failed.length === 0, output: lines.join('\n') };
}

function safeRead(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
