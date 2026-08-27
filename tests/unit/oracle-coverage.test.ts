/**
 * The coverage oracle, tested for the two ways it could lie.
 *
 * It can say "found nothing" when it checked nothing — the failure the whole
 * `unchecked` channel exists to prevent, and the one that turns a missing
 * coverage file into a clean bill of health. And it can say "this export is
 * never called" while pointing at a line holding something else, which is the
 * more expensive lie: a false FAIL that reads as grounded gets the tool
 * switched off, and a switched-off tool catches nothing at all.
 *
 * So most of what follows is about the gaps and the anchors, not about the
 * happy path. The subprocess tests run real `node` processes rather than a
 * mocked `spawn`, because environment isolation and the timeout kill only exist
 * at the operating-system level and a mock proves neither.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CoverageOracle } from '../../src/verify/oracles/coverage.js';
import type { OracleContext, OracleResult } from '../../src/verify/oracle.js';
import { validateEvidence } from '../../src/core/evidence.js';
import type { ReviewBundle } from '../../src/core/context.js';
import { cleanupRepos, makeRepo, writeFiles } from '../fixtures/repo.js';
import { src } from '../helpers/evidence.js';

afterEach(cleanupRepos);

/**
 * A committed sample project with a real istanbul-shaped summary beside it.
 * Its coverage keys are repository-relative, which is what nyc emits; the
 * absolute keys vitest and jest emit are exercised separately below.
 *
 * Its artifacts live in `reports/` rather than the conventional `coverage/`,
 * and the tests that use it pass an explicit `summaryPath` — this repository's
 * own `.gitignore` carries an unanchored `coverage/`, which swallows any
 * directory of that name at any depth. A fixture parked under one is present
 * locally, absent from the clone CI checks out, and the suite goes from green
 * to red at exactly the moment nobody is looking at it. It also means these
 * tests exercise a NON-default summaryPath and the sibling `coverage-final.json`
 * lookup that hangs off it; the default location is covered by the temp-repo
 * cases below, which write outside this repository entirely.
 */
const SAMPLE = path.resolve(import.meta.dirname, '../fixtures/coverage-oracle/sample');
const SAMPLE_SUMMARY = 'reports/coverage-summary.json';
const CART = 'src/cart.ts';
const RECEIPT = 'src/receipt.ts';
const AUDIT = 'src/audit.ts';

function ctx(repoRoot: string, files: string[], timeoutMs = 30_000): OracleContext {
  return { repoRoot, files, timeoutMs };
}

function run(opts: ConstructorParameters<typeof CoverageOracle>[0], c: OracleContext): Promise<OracleResult> {
  return new CoverageOracle(opts).run(c);
}

const gaps = (result: OracleResult): string => result.unchecked.map((u) => `${u.what} — ${u.why}`).join('\n');

/** The summary and per-function detail for a one-file repository, in istanbul's shape. */
function coverageFor(
  key: string,
  totals: { total: number; covered: number },
  fns: Array<{ name: string; line: number; count: number }>,
): Record<string, string> {
  const pct = totals.total === 0 ? 100 : Math.round((totals.covered / totals.total) * 100);
  const entry = {
    lines: { ...totals, skipped: 0, pct },
    statements: { ...totals, skipped: 0, pct },
    functions: { total: fns.length, covered: fns.filter((f) => f.count > 0).length, skipped: 0, pct },
    branches: { total: 0, covered: 0, skipped: 0, pct: 100 },
  };
  const fnMap: Record<string, unknown> = {};
  const f: Record<string, number> = {};
  fns.forEach((fn, i) => {
    fnMap[String(i)] = {
      name: fn.name,
      decl: { start: { line: fn.line, column: 0 }, end: { line: fn.line, column: 0 } },
      loc: { start: { line: fn.line, column: 0 }, end: { line: fn.line, column: 0 } },
      line: fn.line,
    };
    f[String(i)] = fn.count;
  });
  return {
    'coverage/coverage-summary.json': JSON.stringify({ total: entry, [key]: entry }),
    'coverage/coverage-final.json': JSON.stringify({
      [key]: { path: key, statementMap: {}, fnMap, branchMap: {}, s: {}, f, b: {} },
    }),
  };
}

describe('a gap is never a pass', () => {
  it('says what to configure when there is no coverage at all', async () => {
    // The shortcut this oracle exists to close runs the other way too: an oracle
    // that finds no coverage file and returns an empty findings array is
    // indistinguishable, in the summary a user reads, from a fully covered
    // repository.
    const repo = makeRepo({ [CART]: 'export function a() {}\n' });
    const result = await run({}, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
    expect(gaps(result)).toMatch(/coverage\/coverage-summary\.json/);
    expect(gaps(result)).toMatch(/verify\.coverage\.command/);
  });

  it('does not call a file absent from the summary 0% covered', async () => {
    // A file the coverage config excludes and a file the suite never reaches
    // look identical from here. Reporting the second one would mean reporting
    // the first one too, on every commit, forever.
    const repo = makeRepo({
      [CART]: 'export function a() {}\n',
      'src/excluded.ts': 'export function b() {}\n',
      ...coverageFor(CART, { total: 2, covered: 2 }, [{ name: 'a', line: 1, count: 1 }]),
    });
    const result = await run({}, ctx(repo, [CART, 'src/excluded.ts']));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/src\/excluded\.ts/);
    expect(gaps(result)).toMatch(/Absent is not 0% covered/);
  });

  it('refuses a summaryPath that resolves outside the repository', async () => {
    // gauntlet.json arrives from a repository, and a repository is untrusted
    // data. A path that climbs out of the worktree is not coverage for the code
    // under review whatever it contains.
    const repo = makeRepo({ [CART]: 'export function a() {}\n' });
    const result = await run({ summaryPath: '../../etc/passwd' }, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/resolves outside the repository/);
  });

  it('treats an unparseable summary as a gap, not as an empty one', async () => {
    const repo = makeRepo({
      [CART]: 'export function a() {}\n',
      'coverage/coverage-summary.json': '{ this is not json',
    });
    const result = await run({}, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/not valid JSON/);
  });

  it('treats a summary that names no file in this repository as a gap', async () => {
    // A monorepo summary generated for a sibling package parses perfectly and
    // measures nothing here.
    const repo = makeRepo({
      [CART]: 'export function a() {}\n',
      'coverage/coverage-summary.json': JSON.stringify({
        total: { statements: { total: 4, covered: 4, pct: 100 } },
        '/somewhere/else/src/other.ts': { statements: { total: 4, covered: 4, pct: 100 } },
      }),
    });
    const result = await run({}, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/names no file inside this repository/);
  });

  it('names the missing per-function detail rather than reporting a percentage', async () => {
    // "62% of this file ran" is not a fact anyone can act on, and the summary
    // alone cannot say more than that. The gap names the reporter that fixes it.
    const repo = makeRepo({
      [CART]: 'export function a() {}\nexport function b() {}\n',
      'coverage/coverage-summary.json': JSON.stringify({
        total: { statements: { total: 4, covered: 2, pct: 50 } },
        [CART]: { statements: { total: 4, covered: 2, pct: 50 } },
      }),
    });
    const result = await run({}, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/coverage\/coverage-final\.json has no entry/);
    expect(gaps(result)).toMatch(/"json" reporter/);
  });
});

describe('what it reports, and where', () => {
  it('names the exports the suite never called, at their declaration lines', async () => {
    const result = await run({ summaryPath: SAMPLE_SUMMARY }, ctx(SAMPLE, [CART]));

    const reported = result.findings.map((f) => ({
      rule: f.ruleId,
      line: src(f.evidence).startLine,
      title: f.title,
    }));
    // totalItems on line 6 and the priceOf arrow on line 14. addItem and
    // clearCart ran; auditLog never ran but is not exported.
    expect(reported).toEqual([
      { rule: 'covered/unexercised-export', line: 6, title: `totalItems is exported from ${CART} and never called by the test suite` },
      { rule: 'covered/unexercised-export', line: 14, title: `priceOf is exported from ${CART} and never called by the test suite` },
    ]);
  });

  it('cites the literal line, so the runner can ground it', async () => {
    // The runner validates every anchor against the file bundle and drops
    // findings whose snippet is not there. A transcribed snippet — or a line
    // number off by one — is a finding that vanishes, which is worse than one
    // that was never made, because the thing it described was real.
    const result = await run({ summaryPath: SAMPLE_SUMMARY }, ctx(SAMPLE, [CART]));
    const finding = result.findings[0]!;
    const content = fs.readFileSync(path.join(SAMPLE, CART), 'utf8');

    expect(src(finding.evidence).snippet).toBe(content.split('\n')[5]);

    const bundle = {
      files: [{ path: CART, content, lineCount: content.split('\n').length, status: 'present' }],
    } as unknown as ReviewBundle;
    const checked = validateEvidence(finding, bundle, SAMPLE);
    expect(checked.valid && checked.status).toBe('exact');
  });

  it('reports a file nothing loaded once, not once per function in it', async () => {
    // Every function in an unexercised file is unexercised. Saying so five times
    // buries the single fact that matters under its own consequences.
    const result = await run({ summaryPath: SAMPLE_SUMMARY }, ctx(SAMPLE, [RECEIPT]));

    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.ruleId).toBe('covered/unexercised-file');
    expect(finding.severity).toBe('medium');
    // Anchored past the doc comment, on the first line of actual code.
    expect(src(finding.evidence).startLine).toBe(5);
    expect(src(finding.evidence).snippet).toContain('export function renderReceipt');
  });

  it('counts a name carried out by an export list as an export', async () => {
    // `function recordAudit` on line 1 says nothing about exportedness; the
    // `export { recordAudit }` on line 9 does. Without reading it, every
    // function exported at the bottom of a file goes unreported.
    const result = await run({ summaryPath: SAMPLE_SUMMARY }, ctx(SAMPLE, [AUDIT]));

    expect(result.findings.map((f) => f.title)).toEqual([
      `recordAudit is exported from ${AUDIT} and never called by the test suite`,
    ]);
    expect(result.warnings.join(' ')).toMatch(/1 are not module exports/);
  });

  it('keeps unexercised internals out of the findings and out of the gaps', async () => {
    // These were measured, so they are not a gap — a gap would make the review
    // inconclusive over code this oracle deliberately chose to stay quiet
    // about. Not reporting them is a decision, and it is stated as one.
    const result = await run({ summaryPath: SAMPLE_SUMMARY }, ctx(SAMPLE, [CART]));

    expect(result.unchecked).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/2 unexercised function\(s\) were measured but not reported/);
    expect(result.warnings.join(' ')).toMatch(/1 are not module exports, 1 are anonymous/);
  });

  it('emits only the rule ids it declares', async () => {
    // The verify backend drops an undeclared id and counts it as unchecked, so a
    // typo here does not become a finding nobody can dismiss twice — it becomes
    // an inconclusive review with no explanation.
    const oracle = new CoverageOracle({ summaryPath: SAMPLE_SUMMARY });
    const result = await oracle.run(ctx(SAMPLE, [CART, RECEIPT, AUDIT]));

    expect(oracle.ruleIds).toEqual(['covered/unexercised-export', 'covered/unexercised-file']);
    for (const finding of result.findings) {
      expect(oracle.ruleIds).toContain(finding.ruleId);
    }
    expect(result.findings.length).toBeGreaterThan(0);
  });

  it('never claims more than an absence of evidence', async () => {
    // Uncovered code is not broken code. `medium` is the ceiling, and under the
    // shipped stage defaults nothing at or below it blocks a commit. Confidence
    // is high on all of them, which is not a contradiction: a counter reading 0
    // is as real as evidence gets, and severity is what says how much it matters.
    const result = await run({ summaryPath: SAMPLE_SUMMARY }, ctx(SAMPLE, [CART, RECEIPT, AUDIT]));

    expect(result.findings.length).toBeGreaterThan(0);
    for (const finding of result.findings) {
      expect(['low', 'medium']).toContain(finding.severity);
      expect(finding.confidence).toBe('high');
      expect(finding.claim).toMatch(/instrumented run recorded 0/);
      expect(finding.verification).toEqual({
        method: 'test',
        status: 'verified',
        details: expect.stringContaining('0'),
      });
    }
  });

  it('reads the absolute paths vitest and jest actually write', async () => {
    // nyc writes repository-relative keys and vitest writes absolute ones. An
    // oracle that handled only the first would report every file as absent from
    // the summary on the two runners most people use.
    const repo = makeRepo({ [CART]: 'export function totalItems() {\n  return 0;\n}\n' });
    writeFiles(repo, coverageFor(path.join(repo, CART), { total: 4, covered: 2 }, [
      { name: 'totalItems', line: 1, count: 0 },
    ]));
    const result = await run({}, ctx(repo, [CART]));

    expect(result.findings.map((f) => f.ruleId)).toEqual(['covered/unexercised-export']);
    expect(result.unchecked).toEqual([]);
  });

  it('says nothing at all about a change with no source in it', async () => {
    // A commit that touches a README has no code for a test suite to be
    // evidence about, and an oracle that made that inconclusive would block it.
    const repo = makeRepo({
      'README.md': '# docs\n',
      ...coverageFor(CART, { total: 2, covered: 2 }, [{ name: 'a', line: 1, count: 1 }]),
    });
    const result = await run({}, ctx(repo, ['README.md', 'package-lock.json']));

    expect(result).toEqual({ findings: [], unchecked: [], warnings: [] });
  });

  it('does not treat the suite itself as code the suite must cover', async () => {
    // Vitest, jest and nyc all exclude test files by default, so a changed test
    // file is absent from the summary for a reason that has nothing to do with
    // the code under review.
    const repo = makeRepo({
      'tests/cart.test.ts': 'export const t = 1;\n',
      'src/thing.spec.ts': 'export const s = 1;\n',
      ...coverageFor(CART, { total: 2, covered: 2 }, [{ name: 'a', line: 1, count: 1 }]),
    });
    const result = await run({}, ctx(repo, ['tests/cart.test.ts', 'src/thing.spec.ts']));

    expect(result.unchecked).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/2 test file\(s\) in this change are not treated as instrumented code/);
  });
});

describe('coverage that no longer describes the worktree', () => {
  it('reports a gap rather than anchoring onto whatever is there now', async () => {
    // Coverage generated before the change under review describes code that has
    // since moved. The anchor would still validate — it is a real line of a real
    // file — and the finding would be about a different function entirely.
    const repo = makeRepo({ [CART]: 'export function stillHere() {\n  return 1;\n}\n' });
    writeFiles(repo, coverageFor(CART, { total: 4, covered: 2 }, [
      { name: 'movedAway', line: 2, count: 0 },
    ]));
    const result = await run({}, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/does not line up with the file on disk/);
    expect(gaps(result)).toMatch(/line 2 does not contain movedAway/);
  });

  it("drops the whole file's findings, not just the one that did not line up", async () => {
    // A file whose line numbers have shifted has shifted for every function in
    // it. The ones that still appear to match match by luck.
    const repo = makeRepo({
      [CART]: 'export function alpha() {\n  return 1;\n}\n\nexport function beta() {\n  return 2;\n}\n',
    });
    writeFiles(repo, coverageFor(CART, { total: 6, covered: 2 }, [
      { name: 'alpha', line: 1, count: 0 },
      { name: 'gone', line: 5, count: 0 },
    ]));
    const result = await run({}, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
  });

  it('reports nothing when everything measured ran', async () => {
    const repo = makeRepo({ [CART]: 'export function alpha() {\n  return 1;\n}\n' });
    writeFiles(repo, coverageFor(CART, { total: 4, covered: 4 }, [
      { name: 'alpha', line: 1, count: 7 },
    ]));
    const result = await run({}, ctx(repo, [CART]));

    expect(result).toEqual({ findings: [], unchecked: [], warnings: [] });
  });
});

describe('running the suite, when it is configured to', () => {
  /** A real Node script, because environment isolation only exists at the OS level. */
  function script(repo: string, name: string, body: string): string[] {
    writeFiles(repo, { [name]: body });
    return [process.execPath, path.join(repo, name)];
  }

  it('reads the summary the command wrote, not one that was there before', async () => {
    const repo = makeRepo({ [CART]: 'export function totalItems() {\n  return 0;\n}\n' });
    const files = coverageFor(CART, { total: 4, covered: 2 }, [
      { name: 'totalItems', line: 1, count: 0 },
    ]);
    const command = script(
      repo,
      'write-coverage.mjs',
      `import fs from 'node:fs';\n` +
        `fs.mkdirSync('coverage', { recursive: true });\n` +
        `fs.writeFileSync('coverage/coverage-summary.json', ${JSON.stringify(files['coverage/coverage-summary.json'])});\n` +
        `fs.writeFileSync('coverage/coverage-final.json', ${JSON.stringify(files['coverage/coverage-final.json'])});\n`,
    );
    const result = await run({ command }, ctx(repo, [CART]));

    expect(result.findings.map((f) => f.ruleId)).toEqual(['covered/unexercised-export']);
    expect(result.unchecked).toEqual([]);
  });

  it('hands the child an allowlisted environment and the reentrancy flag', async () => {
    // The child is the repository's own test suite. It does not need every
    // secret this shell happens to be carrying, and it must be able to tell
    // that a review is already running above it — a suite that invokes an agent
    // would otherwise fire the Stop hook that starts another review, which runs
    // the suite again.
    const repo = makeRepo({ [CART]: 'export function a() {}\n' });
    const command = script(
      repo,
      'dump-env.mjs',
      `import fs from 'node:fs';\n` +
        `fs.writeFileSync('env.json', JSON.stringify(process.env));\n`,
    );
    await run(
      { command, env: { PATH: process.env['PATH'] ?? '', COVERAGE_SECRET: 'do-not-leak' } },
      ctx(repo, [CART]),
    );

    const childEnv = JSON.parse(fs.readFileSync(path.join(repo, 'env.json'), 'utf8')) as Record<string, string>;
    expect(childEnv['COVERAGE_SECRET']).toBeUndefined();
    expect(childEnv['GAUNTLET_ACTIVE']).toBe('1');
  });

  it('passes through a variable the configuration names', async () => {
    const repo = makeRepo({ [CART]: 'export function a() {}\n' });
    const command = script(
      repo,
      'dump-env.mjs',
      `import fs from 'node:fs';\n` +
        `fs.writeFileSync('env.json', JSON.stringify(process.env));\n`,
    );
    await run(
      {
        command,
        envAllowlist: ['CI'],
        env: { PATH: process.env['PATH'] ?? '', CI: 'true', COVERAGE_SECRET: 'do-not-leak' },
      },
      ctx(repo, [CART]),
    );

    const childEnv = JSON.parse(fs.readFileSync(path.join(repo, 'env.json'), 'utf8')) as Record<string, string>;
    expect(childEnv['CI']).toBe('true');
    expect(childEnv['COVERAGE_SECRET']).toBeUndefined();
  });

  it('admits that running a suite may have written to the worktree', async () => {
    // The runner refuses a review whose backend edited the worktree. This
    // command writes `coverage/` by definition, so reporting no mutation after
    // running one would walk straight past that gate. Reading a summary
    // somebody else produced writes nothing, and says nothing.
    const repo = makeRepo({ [CART]: 'export function a() {}\n' });
    const command = script(repo, 'noop.mjs', `process.exit(0);\n`);

    expect((await run({ command }, ctx(repo, [CART]))).mayMutate).toBe(true);
    expect((await run({}, ctx(repo, [CART]))).mayMutate).toBeUndefined();
  });

  it('refuses to read the coverage a failed suite left behind', async () => {
    // A suite that did not finish leaves code uncovered that a finished run
    // would have exercised. Every finding read off it would be a false one,
    // and a false FAIL costs more trust than the finding was worth.
    const repo = makeRepo({ [CART]: 'export function totalItems() {\n  return 0;\n}\n' });
    writeFiles(repo, coverageFor(CART, { total: 4, covered: 2 }, [
      { name: 'totalItems', line: 1, count: 0 },
    ]));
    const command = script(
      repo,
      'fail.mjs',
      `process.stderr.write('3 tests failed in cart.test.ts\\n');\nprocess.exit(1);\n`,
    );
    const result = await run({ command }, ctx(repo, [CART]));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/exited 1/);
    expect(gaps(result)).toMatch(/3 tests failed in cart\.test\.ts/);
  });

  it('kills a suite that overruns the stage budget and calls that a gap', async () => {
    const repo = makeRepo({ [CART]: 'export function a() {}\n' });
    const command = script(repo, 'hang.mjs', `setTimeout(() => {}, 60_000);\n`);
    const result = await run({ command, killGraceMs: 200 }, ctx(repo, [CART], 1_500));

    expect(result.findings).toEqual([]);
    expect(gaps(result)).toMatch(/still running after 1300ms/);
  });

  it('does not start a suite it has no time to run', async () => {
    // The grace period between SIGTERM and SIGKILL is spent inside the budget,
    // not after it: a stage that said 30s means the hook returns in 30s.
    const repo = makeRepo({ [CART]: 'export function a() {}\n' });
    const command = script(repo, 'touch.mjs', `import fs from 'node:fs';\nfs.writeFileSync('ran', '1');\n`);
    const result = await run({ command }, ctx(repo, [CART], 400));

    expect(fs.existsSync(path.join(repo, 'ran'))).toBe(false);
    expect(gaps(result)).toMatch(/leaves 0ms to run a test suite in/);
  });
});
