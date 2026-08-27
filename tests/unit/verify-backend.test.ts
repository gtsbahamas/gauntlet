/**
 * The verify backend's one job, tested directly: a gap must never arrive as a
 * pass.
 *
 * Everything the oracles do is downstream of this. An oracle that could not
 * run — no typechecker installed, no coverage output, a language it cannot
 * parse, an exception halfway through — produces the same empty findings array
 * as an oracle that ran perfectly and found nothing wrong. In a summary those
 * two are identical, and the repo's own rules name that shortcut as forbidden:
 * absence of findings is not presence of correctness.
 *
 * So the interesting assertions here are all about the `unchecked` channel and
 * `unreportableFindings`, which is what makes the review come back
 * `inconclusive` instead of clean.
 */
import { describe, expect, it } from 'vitest';
import { VerifyReviewer } from '../../src/backends/verify.js';
import type { CodeOracle, OracleContext, OracleResult } from '../../src/verify/oracle.js';
import type { ReviewRequest } from '../../src/core/context.js';
import type { StagePolicy } from '../../src/core/policy.js';
import type { RawFinding } from '../../src/core/schema.js';

const REQUEST = {
  bundle: {
    files: [
      { path: 'src/a.ts', content: '', lineCount: 1, status: 'present' },
      { path: 'src/gone.ts', content: '', lineCount: 0, status: 'deleted' },
    ],
  },
} as unknown as ReviewRequest;

const POLICY = { timeoutMs: 30_000 } as StagePolicy;

function finding(ruleId: string): RawFinding {
  return {
    ruleId,
    type: 'bug',
    severity: 'high',
    title: 'a title',
    claim: 'a claim',
    evidence: { kind: 'source', file: 'src/a.ts', startLine: 1, endLine: 1, snippet: 'x' },
    confidence: 'high',
  } as unknown as RawFinding;
}

class StubOracle implements CodeOracle {
  seen: OracleContext | undefined;
  constructor(
    readonly name: string,
    readonly ruleIds: readonly string[],
    private readonly result: OracleResult,
    private readonly throws?: Error,
  ) {}
  run(ctx: OracleContext): Promise<OracleResult> {
    this.seen = ctx;
    if (this.throws !== undefined) throw this.throws;
    return Promise.resolve(this.result);
  }
}

const empty = (over: Partial<OracleResult> = {}): OracleResult => ({
  findings: [],
  unchecked: [],
  warnings: [],
  ...over,
});

describe('a gap is never a pass', () => {
  it('counts everything an oracle could not check as unreportable', async () => {
    const oracle = new StubOracle('build', ['build/typecheck-failed'], empty({
      unchecked: [
        { what: 'the typecheck', why: 'no typecheck script in package.json' },
        { what: 'the build', why: 'no build script in package.json' },
      ],
    }));
    const out = await new VerifyReviewer({ repoRoot: '/tmp', oracles: [oracle] }).review(REQUEST, POLICY);

    // Two gaps, zero findings — and the review must not read clean.
    expect(out.unreportableFindings).toBe(2);
    expect(JSON.parse(out.stdout).findings).toHaveLength(0);
    expect((out.warnings ?? []).join(' ')).toMatch(/no typecheck script/);
  });

  it('turns an oracle that threw into a gap, not silence', async () => {
    // A crash is the most dangerous shape of all: the try/catch that swallows
    // it returns an empty findings array, which is byte-identical to a clean
    // result.
    const oracle = new StubOracle('resolve', [], empty(), new Error('EACCES reading node_modules'));
    const out = await new VerifyReviewer({ repoRoot: '/tmp', oracles: [oracle] }).review(REQUEST, POLICY);

    expect(out.unreportableFindings).toBe(1);
    expect((out.warnings ?? []).join(' ')).toMatch(/EACCES/);
  });

  it('refuses to run with no oracles at all', async () => {
    // A verify backend with nothing enabled would report clean on every
    // repository it was ever pointed at, which is worse than not existing.
    await expect(
      new VerifyReviewer({ repoRoot: '/tmp', oracles: [] }).review(REQUEST, POLICY),
    ).rejects.toThrow(/no oracles enabled/);
  });
});

describe('rule ids are declared, not discovered', () => {
  it('drops an id the oracle never declared, and counts it as unchecked', async () => {
    // The backend declares ruleIdsAreStable, which lets the verdict memory key
    // dismissals on the rule instead of on a code anchor. An id that appears
    // from nowhere breaks that promise quietly: the finding is dismissable
    // once and then comes back under a name nobody recognises.
    const oracle = new StubOracle('resolve', ['resolve/unknown-module'], empty({
      findings: [finding('resolve/unknown-module'), finding('resolve/typo-in-my-own-id')],
    }));
    const out = await new VerifyReviewer({ repoRoot: '/tmp', oracles: [oracle] }).review(REQUEST, POLICY);

    const emitted = JSON.parse(out.stdout).findings as RawFinding[];
    expect(emitted.map((f) => f.ruleId)).toEqual(['resolve/unknown-module']);
    expect(out.unreportableFindings).toBe(1);
    expect((out.warnings ?? []).join(' ')).toMatch(/undeclared rule id/);
  });

  it('stands behind its rule ids, which no LLM backend can', () => {
    expect(new VerifyReviewer({ repoRoot: '/tmp', oracles: [] }).ruleIdsAreStable).toBe(true);
  });

  it('does not claim to have run the software', () => {
    // Its findings cite real lines, which the runner validates against the
    // bundle. Runtime evidence is the escape hatch for defects that live in no
    // single line, and an oracle that can cite a line has no business using it.
    const r = new VerifyReviewer({ repoRoot: '/tmp', oracles: [] }) as { emitsRuntimeEvidence?: boolean };
    expect(r.emitsRuntimeEvidence).toBeUndefined();
  });
});

describe('what an oracle is handed', () => {
  it('gets present files only, and the stage budget', async () => {
    // A deleted file has nothing on disk to resolve, compile or cover, and an
    // oracle that tries reports a spurious gap for every file the commit removed.
    const oracle = new StubOracle('resolve', [], empty());
    await new VerifyReviewer({ repoRoot: '/repo', oracles: [oracle] }).review(REQUEST, POLICY);

    expect(oracle.seen?.files).toEqual(['src/a.ts']);
    expect(oracle.seen?.repoRoot).toBe('/repo');
    expect(oracle.seen?.timeoutMs).toBe(30_000);
  });

  it('reports every oracle, not just the first to find something', async () => {
    const a = new StubOracle('resolve', ['resolve/unknown-module'], empty({
      findings: [finding('resolve/unknown-module')],
    }));
    const b = new StubOracle('coverage', [], empty({
      unchecked: [{ what: 'coverage', why: 'no summary at coverage/coverage-summary.json' }],
    }));
    const out = await new VerifyReviewer({ repoRoot: '/tmp', oracles: [a, b] }).review(REQUEST, POLICY);

    expect(JSON.parse(out.stdout).findings).toHaveLength(1);
    expect(out.unreportableFindings).toBe(1);
  });
});
