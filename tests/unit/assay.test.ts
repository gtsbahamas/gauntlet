/**
 * Assay backend tests.
 *
 * The wire shapes asserted here were transcribed from real `assay` 0.33.2
 * responses, including the two that would silently break a naive adapter: no
 * file path is ever returned, and the line number points at the enclosing unit
 * rather than the offending line.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  AssayReviewer,
  assayReviewerFromConfig,
  languageFor,
  locateEvidence,
  mapSeverity,
  mcpSession,
  parseMcpResponse,
} from '../../src/backends/assay.js';
import { STAGE_DEFAULTS } from '../../src/core/policy.js';
import { buildReviewRequest } from '../../src/core/context.js';
import { ConfigError } from '../../src/core/errors.js';
import { cleanupRepos, initGitRepo, makeRepo } from '../fixtures/repo.js';

afterEach(cleanupRepos);

/** A real response, copied from a live `stream_verify` call. */
const LIVE_RESPONSE = {
  mode: 'formal-only',
  findings: [
    {
      checkName: 'SQL template literal injection',
      severity: 'critical',
      evidence: 'SQL query uses template literal interpolation: `SELECT * FROM users WHERE id = ${',
      suggestion: 'Use parameterized queries instead of template literal interpolation in SQL strings.',
    },
  ],
  annotations: [
    {
      line: 3,
      severity: 'critical',
      message: 'SQL query uses template literal interpolation: `SELECT * FROM users WHERE id = ${',
      checkName: 'SQL template literal injection',
    },
  ],
  stats: { unitsProcessed: 4, checksRun: 52, findings: 1, avgLatencyMs: 0.2 },
  clean: false,
};

const SOURCE = [
  'import { db } from "./db";',
  '',
  'export function getUser(id: string) {',
  '  return db.query(`SELECT * FROM users WHERE id = ${id}`);',
  '}',
  '',
].join('\n');

function requestFor(repo: string, files: Record<string, string>) {
  return buildReviewRequest({
    repoRoot: repo,
    stage: 'pre-commit',
    policy: STAGE_DEFAULTS['pre-commit'],
    reviewerRunId: 'run-1',
    explicitFiles: Object.keys(files),
  });
}

describe('language selection', () => {
  it('recognises the languages assay actually checks', () => {
    expect(languageFor('src/a.ts')).toBe('typescript');
    expect(languageFor('src/a.tsx')).toBe('typescript');
    expect(languageFor('src/a.mjs')).toBe('javascript');
    expect(languageFor('src/a.py')).toBe('python');
  });

  it('returns null rather than guessing for everything else', () => {
    expect(languageFor('README.md')).toBeNull();
    expect(languageFor('Cargo.toml')).toBeNull();
    expect(languageFor('src/a.go')).toBeNull();
  });
});

describe('severity mapping', () => {
  it('maps assay severities onto the core scale', () => {
    expect(mapSeverity('critical')).toBe('critical');
    expect(mapSeverity('HIGH')).toBe('high');
    expect(mapSeverity('moderate')).toBe('medium');
    expect(mapSeverity('informational')).toBe('info');
  });

  it('lands an unknown severity on medium instead of dropping the finding', () => {
    expect(mapSeverity('spicy')).toBe('medium');
    expect(mapSeverity(undefined)).toBe('medium');
    expect(mapSeverity(7)).toBe('medium');
  });
});

describe('evidence anchoring', () => {
  const lines = SOURCE.split('\n');

  it('ignores the unit-start hint and finds the real offending line', () => {
    // This is the whole point. Assay says line 3 (the function declaration);
    // the SQL is on line 4. Trusting the hint would cite the wrong code.
    const located = locateEvidence(lines, LIVE_RESPONSE.findings[0]!.evidence, 3);
    expect(located).not.toBeNull();
    expect(located!.startLine).toBe(4);
    expect(located!.snippet).toContain('db.query');
  });

  it('recovers from a fragment truncated mid-token', () => {
    // Assay's fragment ends at "${" — no line contains that verbatim prefix in
    // full, so the search has to shrink the needle until it matches.
    const located = locateEvidence(lines, 'uses interpolation: `SELECT * FROM users WHERE id = ${', undefined);
    expect(located?.startLine).toBe(4);
  });

  it('falls back to the unit-start line when no fragment can be located', () => {
    const located = locateEvidence(lines, 'something entirely unrelated to this file', 3);
    expect(located?.startLine).toBe(3);
    expect(located?.snippet).toContain('export function getUser');
  });

  it('returns null rather than inventing a citation', () => {
    expect(locateEvidence(lines, 'no fragment here', undefined)).toBeNull();
    // Out-of-range hint is not a usable anchor either.
    expect(locateEvidence(lines, 'no fragment here', 999)).toBeNull();
  });

  it('never returns a snippet the file does not contain', () => {
    const located = locateEvidence(lines, LIVE_RESPONSE.findings[0]!.evidence, 3);
    expect(SOURCE).toContain(located!.snippet);
  });
});

describe('MCP transport', () => {
  it('builds a complete session: initialize, initialized, tools/call', () => {
    const lines = mcpSession('stream_verify', { code: 'x', language: 'typescript' })
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(lines).toHaveLength(3);
    expect(lines[0]!['method']).toBe('initialize');
    expect(lines[1]!['method']).toBe('notifications/initialized');
    expect(lines[2]!['method']).toBe('tools/call');
    expect((lines[2]!['params'] as { name: string }).name).toBe('stream_verify');
  });

  it('extracts the tool result from a real transcript', () => {
    const transcript = [
      JSON.stringify({ result: { protocolVersion: '2024-11-05' }, jsonrpc: '2.0', id: 1 }),
      JSON.stringify({
        result: { content: [{ type: 'text', text: JSON.stringify(LIVE_RESPONSE) }] },
        jsonrpc: '2.0',
        id: 2,
      }),
    ].join('\n');

    expect(parseMcpResponse(transcript).findings?.[0]?.checkName).toBe('SQL template literal injection');
  });

  it('ignores non-JSON log lines a server is entitled to print', () => {
    const transcript = [
      'assay: warming caches',
      JSON.stringify({ result: { content: [{ type: 'text', text: '{"clean":true}' }] }, id: 2 }),
    ].join('\n');
    expect(parseMcpResponse(transcript).clean).toBe(true);
  });

  it('raises rather than returning empty when the server errors or says nothing', () => {
    expect(() => parseMcpResponse(JSON.stringify({ id: 2, error: { message: 'boom' } }))).toThrow(/boom/);
    expect(() => parseMcpResponse('')).toThrow(/no response/);
    expect(() => parseMcpResponse(JSON.stringify({ id: 2, result: { content: [] } }))).toThrow(/no text/);
  });
});

describe('AssayReviewer', () => {
  it('emits a Gauntlet report whose evidence is real source', async () => {
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);
    const request = requestFor(repo, { 'src/user.ts': SOURCE });

    const reviewer = new AssayReviewer({ transport: async () => LIVE_RESPONSE });
    const out = await reviewer.review(request, STAGE_DEFAULTS['pre-commit']);

    const payload = JSON.parse(out.stdout) as { findings: Array<Record<string, any>> };
    expect(payload.findings).toHaveLength(1);

    const f = payload.findings[0]!;
    expect(f['ruleId']).toBe('assay/sql-template-literal-injection');
    expect(f['severity']).toBe('critical');
    expect(f['evidence'].file).toBe('src/user.ts');
    // The real line, not assay's unit-start hint of 3.
    expect(f['evidence'].startLine).toBe(4);
    expect(SOURCE).toContain(f['evidence'].snippet);
    // Formal metadata mapped into the core's provider-neutral structure.
    expect(f['verification']).toEqual({
      method: 'formal',
      status: 'verified',
      details: 'assay mode: formal-only',
    });
  });

  it('declares stable rule ids, unlike a model-driven backend', () => {
    expect(new AssayReviewer().ruleIdsAreStable).toBe(true);
  });

  it('never reports a worktree mutation, because assay only reads', async () => {
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);
    const out = await new AssayReviewer({ transport: async () => LIVE_RESPONSE }).review(
      requestFor(repo, { 'src/user.ts': SOURCE }),
      STAGE_DEFAULTS['pre-commit'],
    );
    expect(out.mutatedFiles).toEqual([]);
  });

  it('says how many files it skipped instead of implying it checked them', async () => {
    const files = { 'src/user.ts': SOURCE, 'README.md': '# docs\n', 'Cargo.toml': '[package]\n' };
    const repo = makeRepo(files);
    initGitRepo(repo);

    const out = await new AssayReviewer({ transport: async () => LIVE_RESPONSE }).review(
      requestFor(repo, files),
      STAGE_DEFAULTS['pre-commit'],
    );

    expect(out.warnings?.join(' ')).toMatch(/examined 1 file\(s\); 2 were skipped/);
  });

  it('warns loudly when it examined nothing at all', async () => {
    const files = { 'README.md': '# docs\n' };
    const repo = makeRepo(files);
    initGitRepo(repo);

    const out = await new AssayReviewer({ transport: async () => LIVE_RESPONSE }).review(
      requestFor(repo, files),
      STAGE_DEFAULTS['pre-commit'],
    );

    expect(out.warnings?.join(' ')).toContain('not evidence that the code is clean');
  });

  it('excludes learned-rule findings and says why', async () => {
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);

    const out = await new AssayReviewer({
      transport: async () => ({
        ...LIVE_RESPONSE,
        // Shape copied from a live hosted response: evidence is a template.
        learnedRuleFindings: [
          { ruleId: 'lp_pr_1', evidence: 'Missing @ApiParam at current file line {line}', confidence: 0.7 },
        ],
      }),
    }).review(requestFor(repo, { 'src/user.ts': SOURCE }), STAGE_DEFAULTS['pre-commit']);

    const payload = JSON.parse(out.stdout) as { findings: unknown[] };
    expect(payload.findings).toHaveLength(1); // the real one only
    expect(out.warnings?.join(' ')).toMatch(/learned-rule finding/);
  });

  it('drops a finding it cannot anchor rather than fabricating a line', async () => {
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);

    const out = await new AssayReviewer({
      transport: async () => ({
        mode: 'formal-only',
        findings: [{ checkName: 'Ghost check', severity: 'high', evidence: 'nothing real', suggestion: '' }],
        annotations: [],
      }),
    }).review(requestFor(repo, { 'src/user.ts': SOURCE }), STAGE_DEFAULTS['pre-commit']);

    expect((JSON.parse(out.stdout) as { findings: unknown[] }).findings).toHaveLength(0);
    expect(out.warnings?.join(' ')).toMatch(/could not be anchored .* and was dropped/);
  });

  it('keeps going when one file fails, and records the failure', async () => {
    const files = { 'src/a.ts': SOURCE, 'src/b.ts': SOURCE };
    const repo = makeRepo(files);
    initGitRepo(repo);

    let call = 0;
    const out = await new AssayReviewer({
      transport: async () => {
        call++;
        if (call === 1) throw new Error('assay exploded');
        return LIVE_RESPONSE;
      },
    }).review(requestFor(repo, files), STAGE_DEFAULTS['pre-commit']);

    expect(out.warnings?.join(' ')).toContain('assay exploded');
    expect((JSON.parse(out.stdout) as { findings: unknown[] }).findings).toHaveLength(1);
  });
});

describe('configuration', () => {
  it('refuses a hosted base URL unless source egress is acknowledged', () => {
    expect(() => assayReviewerFromConfig({ baseUrl: 'https://tryassay.ai' })).toThrow(ConfigError);
    expect(() => assayReviewerFromConfig({ baseUrl: 'https://tryassay.ai' })).toThrow(
      /sends your source code off this machine/,
    );
  });

  it('says the hosted transport is unbuilt rather than silently going local', () => {
    expect(() => assayReviewerFromConfig({ baseUrl: 'https://tryassay.ai', sendSource: true })).toThrow(
      /not implemented in this build/,
    );
  });

  it('builds a local reviewer with no configuration at all', () => {
    expect(assayReviewerFromConfig({}).name).toBe('assay');
  });
});
