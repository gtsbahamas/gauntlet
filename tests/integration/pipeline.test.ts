/**
 * The first vertical slice, end to end:
 *   fake backend -> context -> extraction -> schema validation -> evidence
 *   validation -> identity -> memory filtering -> report -> gate -> exit code
 *
 * Every case here runs the real runner over a real temp repository. Nothing is
 * stubbed except the reviewer, which is the one part that would otherwise be a
 * model.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { review } from '../../src/commands/review.js';
import { dismiss } from '../../src/commands/dismiss.js';
import { FakeReviewer } from '../../src/backends/fake.js';
import { AssayReviewer } from '../../src/backends/assay.js';
import { ConfigError } from '../../src/core/errors.js';
import { runReview } from '../../src/core/runner.js';
import { buildReviewRequest } from '../../src/core/context.js';
import { STAGE_DEFAULTS } from '../../src/core/policy.js';
import { STAGES, type Stage } from '../../src/core/schema.js';
import type { FakeFixture } from '../../src/backends/fake.js';
import { cleanupRepos, makeRepo, SAMPLE_FILES } from '../fixtures/repo.js';
import { src } from '../helpers/evidence.js';

afterEach(cleanupRepos);

const FILES = ['src/user.ts', 'src/db.ts'];

async function run(fixture: FakeFixture, stage: Stage = 'pre-commit', repo?: string) {
  const repoRoot = repo ?? makeRepo(SAMPLE_FILES);
  const result = await review({
    repoRoot,
    stage,
    fixture,
    explicitFiles: FILES,
    writeReport: false,
  });
  return { ...result, repoRoot };
}

describe('happy path', () => {
  it('reports clean and exits 0', async () => {
    const { report, exitCode } = await run('clean');
    expect(report.reviewOutcome).toBe('clean');
    expect(report.gateDecision).toBe('pass');
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(0);
    expect(exitCode).toBe(0);
  });

  it('normalizes findings with identity, rule family, and validated evidence', async () => {
    const { report } = await run('findings');
    expect(report.reviewOutcome).toBe('findings');
    expect(report.findings.length).toBeGreaterThan(0);
    for (const finding of report.findings) {
      expect(finding.id).toMatch(/^f_[0-9a-f]{16}$/);
      expect(finding.occurrenceId).toMatch(/^o_[0-9a-f]{16}$/);
      expect(finding.ruleId).toBe('llm/quality-general');
      expect(finding.evidenceStatus).toBe('exact');
      expect(finding.provenance?.backend).toBe('fake');
      expect(FILES).toContain(src(finding.evidence).file);
    }
  });

  it('blocks on a critical finding and exits 1', async () => {
    const { report, exitCode } = await run('critical-finding');
    expect(report.gateDecision).toBe('block');
    expect(report.findings[0]?.severity).toBe('critical');
    // The fixture supplied its own ruleId; a model-class backend does not get to
    // set identity material, so it is normalized to the stable family.
    expect(report.findings[0]?.ruleId).toBe('llm/security-general');
    expect(exitCode).toBe(1);
  });

  it('reads a report the reviewer wrapped in prose', async () => {
    const { report } = await run('prose-wrapped');
    expect(report.findings).toHaveLength(1);
    expect(report.warnings.join(' ')).toMatch(/recovered from embedded output/);
  });

  it('reads a report the reviewer put in a fence', async () => {
    const { report } = await run('fenced');
    expect(report.findings).toHaveLength(1);
  });

  it('reads a fence that arrives after a summary', async () => {
    const { report } = await run('fenced-at-end');
    expect(report.findings).toHaveLength(1);
  });
});

describe('failure is never clean', () => {
  const cases: Array<[FakeFixture, RegExp]> = [
    ['malformed', /could not read a report/],
    ['truncated', /could not read a report/],
    ['empty-output', /could not read a report/],
    ['competing', /competing/],
    ['timeout', /timed out/],
    ['nonzero-exit', /exited 2/],
  ];

  for (const [fixture, errorPattern] of cases) {
    it(`treats ${fixture} as inconclusive, not clean`, async () => {
      const { report, exitCode } = await run(fixture);
      expect(report.reviewOutcome).toBe('inconclusive');
      expect(report.errors.join(' ')).toMatch(errorPattern);
      expect(exitCode).toBe(2);
    });
  }

  it('does not let a repair retry rescue a timeout', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const reviewer = new FakeReviewer({ sequence: ['timeout', 'clean'] });
    const request = buildReviewRequest({
      repoRoot: repo,
      stage: 'pre-commit',
      policy: STAGE_DEFAULTS['pre-commit'],
      reviewerRunId: 'run-1',
      explicitFiles: FILES,
    });
    const report = await runReview({ request, reviewer, policy: STAGE_DEFAULTS['pre-commit'] });
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(reviewer.seen).toHaveLength(1);
  });

  it('does let a repair retry rescue a parse failure', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const reviewer = new FakeReviewer({ sequence: ['malformed', 'findings'] });
    const request = buildReviewRequest({
      repoRoot: repo,
      stage: 'pre-commit',
      policy: STAGE_DEFAULTS['pre-commit'],
      reviewerRunId: 'run-1',
      explicitFiles: FILES,
    });
    const report = await runReview({ request, reviewer, policy: STAGE_DEFAULTS['pre-commit'] });
    expect(report.reviewOutcome).toBe('findings');
    expect(reviewer.seen).toHaveLength(2);
    expect(report.warnings.join(' ')).toMatch(/requested one repair/);
  });

  it('does not retry when the policy forbids it', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const reviewer = new FakeReviewer({ sequence: ['malformed', 'findings'] });
    const policy = { ...STAGE_DEFAULTS['pre-commit'], retries: 0 };
    const request = buildReviewRequest({
      repoRoot: repo,
      stage: 'pre-commit',
      policy,
      reviewerRunId: 'run-1',
      explicitFiles: FILES,
    });
    const report = await runReview({ request, reviewer, policy });
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(reviewer.seen).toHaveLength(1);
  });
});

describe('evidence must be real', () => {
  it('discards a finding that cites a file that does not exist', async () => {
    const { report, exitCode } = await run('fabricated-evidence');
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(1);
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.warnings.join(' ')).toMatch(/not in the review bundle/);
    expect(exitCode).toBe(2);
  });

  it('keeps the valid findings when a sibling is fabricated, and still refuses to say clean', async () => {
    const { report } = await run('partial-validity');
    expect(report.findings).toHaveLength(1);
    expect(report.invalidFindingCount).toBe(1);
    expect(report.reviewOutcome).toBe('inconclusive');
  });

  it('discards a finding whose severity is not in the contract', async () => {
    const { report } = await run('mangled-ids');
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(1);
  });

  it('discards a finding with an impossible line range', async () => {
    const { report } = await run('invalid-range');
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(1);
  });

  it('discards a finding with no snippet to check', async () => {
    const { report } = await run('missing-snippet');
    expect(report.findings).toHaveLength(0);
    expect(report.invalidFindingCount).toBe(1);
    expect(report.warnings.join(' ')).toMatch(/empty snippet/);
  });

  it('collapses a finding the reviewer reported twice, and names what it collapsed', async () => {
    const { report } = await run('duplicate-findings');
    expect(report.findings).toHaveLength(1);
    const warning = report.warnings.find((w) => w.startsWith('collapsed '))!;
    // The title, not just a hash: a bare id reads as housekeeping, and a reader
    // needs to see whether a genuinely different defect just merged away — a
    // later dismissal will land on all of them.
    expect(warning).toContain(`"${report.findings[0]!.title}"`);
    expect(warning).toMatch(/src\/\S+:\d+/);
  });
});

describe('the reviewer is not allowed to edit', () => {
  it('returns inconclusive when the backend mutated the worktree', async () => {
    const { report, exitCode } = await run('mutating-agent');
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.errors.join(' ')).toMatch(/modified 1 file/);
    expect(exitCode).toBe(2);
  });

  it('accepts mutations only when policy explicitly allows them', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const policy = { ...STAGE_DEFAULTS['pre-commit'], allowFileMutations: true };
    const request = buildReviewRequest({
      repoRoot: repo,
      stage: 'pre-commit',
      policy,
      reviewerRunId: 'run-1',
      explicitFiles: FILES,
    });
    const report = await runReview({ request, reviewer: new FakeReviewer({ fixture: 'mutating-agent' }), policy });
    expect(report.reviewOutcome).toBe('findings');
  });

  it('writes only inside .gauntlet/', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const before = fs.readdirSync(repo).sort();
    const result = await review({ repoRoot: repo, stage: 'pre-commit', fixture: 'findings', explicitFiles: FILES });
    const after = fs.readdirSync(repo).sort();
    expect(after.filter((e) => !before.includes(e))).toEqual(['.gauntlet']);
    expect(result.reportPath).toBe(path.join(repo, '.gauntlet', 'last-report.json'));
    expect(JSON.parse(fs.readFileSync(result.reportPath!, 'utf8')).schemaVersion).toBe(1);
  });
});

describe('memory filtering, shared by every checkpoint', () => {
  it('suppresses a dismissed finding at every stage', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const first = await run('critical-finding', 'pre-commit', repo);
    const findingId = first.report.findings[0]!.id;

    dismiss({
      repoRoot: repo,
      findingId,
      reason: 'the id is an internal integer, never user input',
      stage: 'pre-commit',
    });

    for (const stage of STAGES) {
      const again = await run('critical-finding', stage, repo);
      expect(again.report.findings, `stage ${stage} still reported it`).toHaveLength(0);
      expect(again.report.suppressedFindingCount).toBe(1);
      expect(again.report.reviewOutcome).toBe('clean');
      expect(again.exitCode).toBe(0);
    }
  });

  it('feeds the dismissal reason back to the reviewer', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const first = await run('critical-finding', 'pre-commit', repo);
    dismiss({
      repoRoot: repo,
      findingId: first.report.findings[0]!.id,
      reason: 'the id is an internal integer',
      stage: 'pre-commit',
    });

    const reviewer = new FakeReviewer({ fixture: 'clean' });
    await review({ repoRoot: repo, stage: 'branch', reviewer, explicitFiles: FILES, writeReport: false });
    expect(reviewer.seen[0]?.memory.dismissalReasons.join(' ')).toMatch(/internal integer/);
  });

  it('reports a dismissed finding again once the dismissal expires', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const first = await run('critical-finding', 'pre-commit', repo);
    dismiss({
      repoRoot: repo,
      findingId: first.report.findings[0]!.id,
      reason: 'deferring until the next sprint',
      stage: 'pre-commit',
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const again = await run('critical-finding', 'pre-commit', repo);
    expect(again.report.findings).toHaveLength(1);
    expect(again.report.warnings.join(' ')).toMatch(/expired/);
  });

  it('says so when same-change dismissal protection could not be verified', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const first = await run('critical-finding', 'branch', repo);
    dismiss({ repoRoot: repo, findingId: first.report.findings[0]!.id, reason: 'x', stage: 'branch' });
    const again = await run('critical-finding', 'branch', repo);
    expect(again.report.warnings.join(' ')).toMatch(/same-change dismissal protection is not active/);
  });
});

describe('stage policy shapes the same review differently', () => {
  it('lets a stop-hook warn where pre-commit blocks', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const hook = await run('malformed', 'stop-hook', repo);
    expect(hook.report.gateDecision).toBe('warn');

    const commit = await run('malformed', 'pre-commit', repo);
    expect(commit.report.gateDecision).toBe('block');
    // Same underlying outcome; only the gate differs.
    expect(hook.report.reviewOutcome).toBe(commit.report.reviewOutcome);
  });

  it('never blocks at the project stage', async () => {
    const { report, exitCode } = await run('critical-finding', 'project');
    expect(report.findings).toHaveLength(1);
    expect(report.gateDecision).toBe('warn');
    expect(exitCode).toBe(0);
  });

  it('drops low-confidence findings at the stop-hook and says how many', async () => {
    const repo = makeRepo(SAMPLE_FILES);
    const reviewer = new FakeReviewer({
      raw: JSON.stringify({
        schemaVersion: 1,
        findings: [
          {
            type: 'quality',
            severity: 'medium',
            title: 'Maybe an issue',
            claim: 'Not sure about this one.',
            evidence: {
              file: 'src/db.ts',
              startLine: 1,
              endLine: 1,
              snippet: 'export const db = {',
            },
            suggestion: 'Look at it.',
            confidence: 'low',
          },
        ],
      }),
    });
    const result = await review({
      repoRoot: repo,
      stage: 'stop-hook',
      reviewer,
      explicitFiles: FILES,
      writeReport: false,
    });
    expect(result.report.findings).toHaveLength(0);
    expect(result.report.warnings.join(' ')).toMatch(/below the medium confidence floor/);
    expect(result.report.reviewOutcome).toBe('clean');
  });
});

describe('report contract', () => {
  it('keeps reviewOutcome and gateDecision as separate fields', async () => {
    const { report } = await run('partial-validity');
    expect(report.reviewOutcome).toBe('inconclusive');
    expect(report.gateDecision).toBe('block');
    expect(report.reviewOutcome).not.toBe(report.gateDecision);
  });

  it('carries schemaVersion on the report and on every finding', async () => {
    const { report } = await run('findings');
    expect(report.schemaVersion).toBe(1);
    for (const f of report.findings) expect(f.schemaVersion).toBe(1);
  });

  it('emits JSON that satisfies the published schema', async () => {
    const { json } = await run('findings');
    const parsed = JSON.parse(json);
    expect(parsed.invalidFindingCount).toBe(0);
    expect(Array.isArray(parsed.warnings)).toBe(true);
    expect(Array.isArray(parsed.errors)).toBe(true);
  });

  it('renders terminal output that names the outcome honestly', async () => {
    const { terminal } = await run('malformed');
    expect(terminal).toMatch(/INCONCLUSIVE/);
    expect(terminal).not.toMatch(/\bclean\b/);
  });

  it('shows the dismiss command next to each finding', async () => {
    const { terminal, report } = await run('critical-finding');
    expect(terminal).toContain(`gauntlet dismiss ${report.findings[0]!.id}`);
  });
});

/**
 * The hosted Assay transport, through the whole engine.
 *
 * The response fixture is a real one (see tests/unit/assay.test.ts); only the
 * network hop is replaced, because a real hosted call takes ~85 seconds and a
 * test suite that costs a minute and a half per run stops being run.
 */
describe('hosted assay end to end', () => {
  const HOSTED_FAIL = {
    claims: {
      items: [
        {
          id: 'CLAIM-001',
          category: 'security',
          severity: 'critical',
          description: 'SQL query safely handles user input without SQL injection vulnerabilities',
        },
      ],
    },
    verification: {
      items: [
        {
          claimId: 'CLAIM-001',
          verdict: 'FAIL',
          reasoning: '[FORMALLY VERIFIED] SQL string concatenation detected — potential SQL injection risk.',
          evidence:
            'Code line: `db.query(`SELECT * FROM users WHERE id = ${id}`)` - If id = "1 OR 1=1", the query returns all users.',
          verification_method: 'formal',
        },
      ],
    },
    remediation: {
      items: [
        {
          claimId: 'CLAIM-001',
          title: 'Replace string concatenation with parameterized query',
          codeGuidance: 'Use `db.query("SELECT * FROM users WHERE id = ?", [id])` instead.',
        },
      ],
    },
  };

  it('cites the real SQL line and validates as exact evidence', async () => {
    const repoRoot = makeRepo(SAMPLE_FILES);
    const result = await review({
      repoRoot,
      stage: 'project',
      explicitFiles: ['src/user.ts'],
      writeReport: false,
      reviewer: new AssayReviewer({ hostedTransport: async () => HOSTED_FAIL }),
    });

    const sqlLine =
      fs
        .readFileSync(path.join(repoRoot, 'src/user.ts'), 'utf8')
        .split('\n')
        .findIndex((l) => l.includes('db.query')) + 1;

    expect(result.report.findings).toHaveLength(1);
    const finding = result.report.findings[0]!;
    expect(src(finding.evidence).file).toBe('src/user.ts');
    expect(src(finding.evidence).startLine).toBe(sqlLine);
    // Not "reanchored", not dropped: the snippet is at the line it was cited at.
    expect(finding.evidenceStatus).toBe('exact');
    expect(finding.verification).toEqual({
      method: 'formal',
      status: 'verified',
      details: 'assay hosted: claim verdict FAIL via formal',
    });
    // The suggestion is the remediation phase's codeGuidance, not a one-liner.
    expect(finding.suggestion).toContain('db.query("SELECT * FROM users WHERE id = ?", [id])');
    expect(result.report.reviewOutcome).toBe('findings');
    // Hosted rule ids do not reproduce, so identity falls back to the llm family.
    expect(finding.ruleId).toBe('llm/security-general');
  });

  it('refuses to start when a hosted URL is configured without source-egress consent', async () => {
    const repoRoot = makeRepo(SAMPLE_FILES);
    let thrown: unknown;
    try {
      await review({
        repoRoot,
        stage: 'project',
        explicitFiles: ['src/user.ts'],
        writeReport: false,
        config: {
          version: 1,
          backend: 'assay',
          assay: { baseUrl: 'https://api.tryassay.ai' },
        },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).exitCode).toBe(3);
    expect((thrown as Error).message).toMatch(/sends your source code off this machine/);
  });

  it('refuses the hosted transport at a stage whose budget cannot hold it', async () => {
    const repoRoot = makeRepo(SAMPLE_FILES);
    await expect(
      review({
        repoRoot,
        stage: 'pre-commit',
        explicitFiles: ['src/user.ts'],
        writeReport: false,
        env: { ASSAY_API_KEY: 'k' },
        config: {
          version: 1,
          backend: 'assay',
          assay: { baseUrl: 'https://api.tryassay.ai', sendSource: true },
        },
      }),
    ).rejects.toThrow(/could only ever time out/);
  });
});

/**
 * The false clean.
 *
 * Measured 2026-08-26 on a real 177-line file: the hosted pipeline returned one
 * critical FAIL and one PARTIAL, neither could be anchored, and the report came
 * back `clean` / `pass` / exit 0 with the loss recorded only in prose warnings
 * that no gate reads. A backend that had to drop what it found must not be able
 * to report clean.
 */
describe('a backend that dropped what it found is never clean', () => {
  const unanchorable = (count: number) => ({
    claims: {
      items: Array.from({ length: count }, (_, i) => ({
        id: `C${i}`,
        category: 'security',
        severity: 'critical',
        description: `Real defect ${i}`,
      })),
    },
    verification: {
      items: Array.from({ length: count }, (_, i) => ({
        claimId: `C${i}`,
        verdict: 'FAIL',
        reasoning: 'r',
        evidence: 'prose with no locatable code fragment whatsoever',
        verification_method: 'formal',
      })),
    },
  });

  it('reports inconclusive, not clean, when every finding was ungrounded', async () => {
    const repoRoot = makeRepo(SAMPLE_FILES);
    const result = await review({
      repoRoot,
      stage: 'project',
      explicitFiles: ['src/user.ts'],
      writeReport: false,
      reviewer: new AssayReviewer({ hostedTransport: async () => unanchorable(11) }),
    });

    expect(result.report.findings).toHaveLength(0);
    expect(result.report.reviewOutcome).toBe('inconclusive');
    expect(result.report.invalidFindingCount).toBe(11);
    expect(result.report.gateDecision).not.toBe('pass');
    expect(result.exitCode).toBe(2);
    expect(result.report.warnings.join(' ')).toMatch(/located 11 finding\(s\) it could not report/);
  });

  it('still reports the findings it could ground, and still refuses to say clean', async () => {
    const repoRoot = makeRepo(SAMPLE_FILES);
    const mixed = unanchorable(2);
    mixed.claims.items.push({
      id: 'GOOD',
      category: 'security',
      severity: 'critical',
      description: 'The real one',
    });
    mixed.verification.items.push({
      claimId: 'GOOD',
      verdict: 'FAIL',
      reasoning: 'r',
      evidence: 'Code line: `db.query(`SELECT * FROM users WHERE id = ${id}`)` - injectable.',
      verification_method: 'formal',
    });

    const result = await review({
      repoRoot,
      stage: 'project',
      explicitFiles: ['src/user.ts'],
      writeReport: false,
      reviewer: new AssayReviewer({ hostedTransport: async () => mixed }),
    });

    expect(result.report.findings).toHaveLength(1);
    expect(result.report.invalidFindingCount).toBe(2);
    expect(result.report.reviewOutcome).toBe('inconclusive');
  });
});
