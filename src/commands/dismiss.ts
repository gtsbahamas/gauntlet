/**
 * `gauntlet dismiss <finding-id> --reason "..."`.
 *
 * Appends one auditable record to `.gauntlet/memory.jsonl`. Git-native by
 * design: code-reviewable, blame-visible, revertible. A dismissal with no
 * reason is refused — an unexplained suppression is how a review gate rots.
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ConfigError } from '../core/errors.js';
import { DEFAULT_MEMORY_PATH, appendVerdict } from '../core/memory.js';
import { VERDICTS, VERDICT_SCOPES, type VerdictRecord } from '../core/schema.js';

export interface DismissOptions {
  repoRoot: string;
  findingId: string;
  reason: string;
  verdict?: VerdictRecord['verdict'];
  scope?: VerdictRecord['scope'];
  path?: string;
  ruleId?: string;
  occurrenceId?: string;
  expiresAt?: string;
  stage?: string;
  by?: string;
  memoryPath?: string;
  at?: string;
  recordId?: string;
}

function gitIdentity(repoRoot: string): string | null {
  try {
    const name = execFileSync('git', ['-C', repoRoot, 'config', 'user.name'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const email = execFileSync('git', ['-C', repoRoot, 'config', 'user.email'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (name === '' && email === '') return null;
    return email === '' ? name : `${name} <${email}>`;
  } catch {
    return null;
  }
}

export function dismiss(opts: DismissOptions): { record: VerdictRecord; memoryPath: string } {
  if (opts.findingId.trim() === '') throw new ConfigError('a finding id is required');
  if (opts.reason.trim() === '') {
    throw new ConfigError('--reason is required: an unexplained dismissal is not auditable');
  }
  const verdict = opts.verdict ?? 'dismissed';
  if (!VERDICTS.includes(verdict)) {
    throw new ConfigError(`unknown verdict "${verdict}"; expected one of ${VERDICTS.join(', ')}`);
  }
  const scope = opts.scope ?? 'repository';
  if (!VERDICT_SCOPES.includes(scope)) {
    throw new ConfigError(`unknown scope "${scope}"; expected one of ${VERDICT_SCOPES.join(', ')}`);
  }
  if (scope === 'path' && (opts.path === undefined || opts.path.trim() === '')) {
    throw new ConfigError('--path is required for a path-scoped verdict');
  }
  if (scope === 'rule' && (opts.ruleId === undefined || opts.ruleId.trim() === '')) {
    throw new ConfigError('--rule is required for a rule-scoped verdict');
  }
  if (scope === 'occurrence' && (opts.occurrenceId === undefined || opts.occurrenceId.trim() === '')) {
    throw new ConfigError('--occurrence is required for an occurrence-scoped verdict');
  }
  if (opts.expiresAt !== undefined && !Number.isFinite(Date.parse(opts.expiresAt))) {
    throw new ConfigError(`--expires must be an ISO-8601 timestamp, got "${opts.expiresAt}"`);
  }

  const repoRoot = path.resolve(opts.repoRoot);
  const memoryPath = path.resolve(repoRoot, opts.memoryPath ?? DEFAULT_MEMORY_PATH);
  const record = appendVerdict(memoryPath, {
    findingId: opts.findingId.trim(),
    verdict,
    reason: opts.reason.trim(),
    by: opts.by ?? gitIdentity(repoRoot) ?? os.userInfo().username,
    stage: opts.stage ?? 'manual',
    scope,
    ...(opts.path !== undefined ? { path: opts.path } : {}),
    ...(opts.ruleId !== undefined ? { ruleId: opts.ruleId } : {}),
    ...(opts.occurrenceId !== undefined ? { occurrenceId: opts.occurrenceId } : {}),
    ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
    ...(opts.at !== undefined ? { at: opts.at } : {}),
    ...(opts.recordId !== undefined ? { recordId: opts.recordId } : {}),
  });

  return { record, memoryPath };
}
