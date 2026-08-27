/**
 * Empty scope: which kind of "nothing" is clean, and which is not.
 *
 * Measured 2026-08-27 before this guard existed: at the pre-commit stage,
 * `--file 'src/**\/*.py'` quoted (so the shell never expanded it) returned
 * clean / pass / exit 0. So did `--file does/not/exist.py`. A typo in a hook
 * config waved every commit through for as long as it survived.
 */
import { describe, expect, it } from 'vitest';
import { runReview } from '../../src/core/runner.js';
import { STAGE_DEFAULTS } from '../../src/core/policy.js';
import { PROMPT_INJECTION_GUARD_RULES, type ReviewRequest } from '../../src/core/context.js';
import { SCHEMA_VERSION } from '../../src/core/schema.js';

const reviewer = {
  name: 'never-called',
  review: async () => { throw new Error('the backend must not be invoked on an empty bundle'); },
};

function request(over: Partial<ReviewRequest>): ReviewRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    reviewerRunId: 'r1',
    stage: 'pre-commit',
    repoRoot: '/tmp/repo',
    scope: { kind: 'diff', description: 'staged' },
    changedFiles: [],
    deletedFiles: [],
    renamedFiles: [],
    bundle: { files: [], totalBytes: 0, truncated: false, omitted: [] },
    policy: STAGE_DEFAULTS['pre-commit'],
    memory: { relevantVerdicts: [], dismissalReasons: [] },
    contractInstructions: '',
    guardRules: [...PROMPT_INJECTION_GUARD_RULES],
    warnings: [],
    ...over,
  } as ReviewRequest;
}

const run = (req: ReviewRequest) =>
  runReview({ request: req, reviewer: reviewer as never, policy: req.policy });

describe('empty scope', () => {
  it('is clean when nothing was asked for — an empty staged diff', async () => {
    const r = await run(request({}));
    expect(r.reviewOutcome).toBe('clean');
    expect(r.gateDecision).toBe('pass');
    expect(r.warnings.join(' ')).toMatch(/no files in scope/);
  });

  it('is INCONCLUSIVE when named files did not resolve', async () => {
    const r = await run(request({
      scope: { kind: 'explicit', description: '2 explicitly supplied file(s)' },
      changedFiles: ['does/not/exist.py', 'src/**/*.py'],
    }));
    expect(r.reviewOutcome).toBe('inconclusive');
    expect(r.gateDecision).not.toBe('pass');
    expect(r.errors.join(' ')).toMatch(/did not resolve/);
    // The names must be in the report — "nothing resolved" is useless without them.
    expect(r.errors.join(' ')).toMatch(/does\/not\/exist\.py/);
  });

  it('is INCONCLUSIVE when the whole repository scope resolved to nothing', async () => {
    const r = await run(request({
      stage: 'project',
      policy: STAGE_DEFAULTS.project,
      scope: { kind: 'repository', description: 'whole repository (0 file(s))' },
      changedFiles: [],
    }));
    expect(r.reviewOutcome).toBe('inconclusive');
    expect(r.errors.join(' ')).toMatch(/ignore list/);
  });

  it('names at most five files, then counts the rest', async () => {
    const many = Array.from({ length: 9 }, (_, i) => `missing-${i}.ts`);
    const r = await run(request({
      scope: { kind: 'explicit', description: '9 explicitly supplied file(s)' },
      changedFiles: many,
    }));
    expect(r.errors.join(' ')).toMatch(/\+4 more/);
  });
});
