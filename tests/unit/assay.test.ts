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
  DEFAULT_ASSAY_API_KEY_ENV,
  HOSTED_MIN_TIMEOUT_MS,
  HOSTED_VERIFY_PATH,
  languageFor,
  extractFragments,
  locateEvidence,
  mapHostedType,
  mapHostedVerification,
  mapSeverity,
  mcpSession,
  parseMcpResponse,
  redactSecret,
  type HostedForwardResponse,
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

  /**
   * Every string below is verbatim from a live hosted response. Taking only the
   * FIRST backticked fragment dropped all three: measured across five live
   * responses (41 non-PASS claims), first-fragment-only anchored 35 and
   * all-fragments anchored 38 — and every one of the three recovered was a FAIL.
   */
  describe('fragments beyond the first one', () => {
    it('recovers when the leading fragment is below the specificity floor', () => {
      // First fragment is `${id}` — five characters, under MIN_FRAGMENT.
      const evidence =
        'Direct string interpolation `${id}` means special characters are not escaped. ' +
        'Example: id="1\' OR \'1\'=\'1" would inject into `SELECT * FROM users WHERE id = ${id}`.';
      expect(locateEvidence(lines, evidence)?.startLine).toBe(4);
    });

    it('recovers when the leading fragment is an exploit payload, not source', () => {
      // The first fragment is the attacker's input; it appears nowhere in the
      // file, and the SECOND fragment is the actual query.
      const evidence =
        "Example exploit: id=`1' OR '1'='1' --` creates query: " +
        "`SELECT * FROM users WHERE id = 1' OR '1'='1' --` which bypasses the filter.";
      expect(locateEvidence(lines, evidence)?.startLine).toBe(4);
    });

    it('prefers the most specific fragment when several would match', () => {
      // `id: string` really is on line 3, but the claim is about the query on
      // line 4, and the longer fragment is the one that says so.
      const evidence =
        'Type annotation `id: string` provides compile-time protection, but no runtime validation. ' +
        'Query `SELECT * FROM users WHERE id = ${id}` still interpolates it.';
      expect(locateEvidence(lines, evidence)?.startLine).toBe(4);
    });

    /**
     * Both strings below are verbatim from a live call on a real 177-line file
     * (src/backends/process.ts) on 2026-08-26. That response had exactly two
     * non-PASS claims, BOTH quoted their code in single quotes, and a
     * backtick-only extractor dropped both — so the review came back CLEAN.
     */
    it('anchors code the pipeline quoted with single quotes, not backticks', () => {
      const src = [
        'export function runProcess(opts: RunOptions): Promise<Result> {',
        '  const binary = opts.argv[0];',
        '  if (binary === undefined) {',
        "    return Promise.reject(new OperationalError('cli backend has an empty command'));",
        '  }',
        '}',
      ];
      const evidence =
        "Code line: 'if (binary === undefined) { return Promise.reject(new OperationalError(\"cli backend has an empty command\")); }' " +
        "- This rejects with OperationalError containing 'empty command'.";
      expect(locateEvidence(src, evidence)?.startLine).toBe(3);
    });

    it('anchors a single-quoted expression buried mid-sentence', () => {
      const src = ['class CappedBuffer {', '  push(chunk: Buffer) {', '    this.size += chunk.byteLength;', '  }', '}'];
      const evidence =
        "Code logic: When chunk.byteLength is 0, 'this.size += chunk.byteLength' adds 0, chunk is pushed to array, truncated remains false.";
      expect(locateEvidence(src, evidence)?.startLine).toBe(3);
    });

    it('enumerates nested backticks, longest first, with the colon tail last', () => {
      const fragments = extractFragments('Code line: `db.query(`SELECT * FROM users`)` - bad');
      // Longest first. Note the nested backticks: the SQL sits at an EVEN split
      // index, so a parity-based parser would never see it.
      expect(fragments[0]).toBe('SELECT * FROM users');
      expect(fragments).toContain('db.query(');
      // The lead-in prose before the first backtick is never a candidate.
      expect(fragments).not.toContain('Code line:');
      expect(extractFragments('no backticks at all: some tail')).toEqual(['some tail']);
      expect(extractFragments('nothing here')).toEqual([]);
    });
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

  it('counts what it dropped, so a drop cannot be reported as clean', async () => {
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);

    const out = await new AssayReviewer({
      transport: async () => ({
        mode: 'formal-only',
        findings: [
          { checkName: 'Ghost one', severity: 'critical', evidence: 'nothing real', suggestion: '' },
          { checkName: 'Ghost two', severity: 'high', evidence: 'also nothing real', suggestion: '' },
        ],
        annotations: [],
      }),
    }).review(requestFor(repo, { 'src/user.ts': SOURCE }), STAGE_DEFAULTS['pre-commit']);

    expect((JSON.parse(out.stdout) as { findings: unknown[] }).findings).toHaveLength(0);
    expect(out.unreportableFindings).toBe(2);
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

  it('refuses a hosted URL that is not a URL, or not a network one', () => {
    expect(() => assayReviewerFromConfig({ baseUrl: 'not a url', sendSource: true })).toThrow(
      /not a valid URL/,
    );
    expect(() => assayReviewerFromConfig({ baseUrl: 'file:///etc/passwd', sendSource: true })).toThrow(
      /must be http or https/,
    );
  });

  it('refuses the hosted transport at a stage that could only ever time out', () => {
    // Measured: ~85s for a three-line function. stop-hook allows 60s.
    const attempt = (): unknown =>
      assayReviewerFromConfig(
        { baseUrl: 'https://tryassay.ai', sendSource: true },
        { stage: 'stop-hook', timeoutMs: STAGE_DEFAULTS['stop-hook'].timeoutMs, env: { ASSAY_API_KEY: 'k' } },
      );
    expect(attempt).toThrow(ConfigError);
    expect(attempt).toThrow(/could only ever time out/);

    expect(() =>
      assayReviewerFromConfig(
        { baseUrl: 'https://tryassay.ai', sendSource: true },
        { stage: 'pre-commit', timeoutMs: STAGE_DEFAULTS['pre-commit'].timeoutMs, env: { ASSAY_API_KEY: 'k' } },
      ),
    ).toThrow(/could only ever time out/);
  });

  it('allows the hosted transport where the budget can actually hold it', () => {
    for (const stage of ['branch', 'project'] as const) {
      const reviewer = assayReviewerFromConfig(
        { baseUrl: 'https://tryassay.ai', sendSource: true },
        { stage, timeoutMs: STAGE_DEFAULTS[stage].timeoutMs, env: { ASSAY_API_KEY: 'k' } },
      );
      expect(reviewer.name).toBe('assay');
      expect(STAGE_DEFAULTS[stage].timeoutMs).toBeGreaterThanOrEqual(HOSTED_MIN_TIMEOUT_MS);
    }
  });

  it('honours an explicit timeout override rather than a hard-coded stage list', () => {
    expect(() =>
      assayReviewerFromConfig(
        { baseUrl: 'https://tryassay.ai', sendSource: true },
        { stage: 'pre-commit', timeoutMs: 300_000, env: { ASSAY_API_KEY: 'k' } },
      ),
    ).not.toThrow();
  });

  it('names the missing credential variable and never asks for its value', () => {
    let thrown: unknown;
    try {
      assayReviewerFromConfig(
        { baseUrl: 'https://tryassay.ai', sendSource: true },
        { stage: 'project', timeoutMs: 3_600_000, env: {} },
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as Error).message).toContain(DEFAULT_ASSAY_API_KEY_ENV);

    expect(() =>
      assayReviewerFromConfig(
        { baseUrl: 'https://tryassay.ai', sendSource: true, apiKeyEnv: 'OTHER_KEY' },
        { stage: 'project', timeoutMs: 3_600_000, env: { OTHER_KEY: 'k' } },
      ),
    ).not.toThrow();
  });

  it('checks source-egress consent before anything else, including the URL itself', () => {
    // A malformed URL must not be able to preempt the consent refusal — the
    // consent question is not conditional on the URL being well-formed.
    expect(() => assayReviewerFromConfig({ baseUrl: 'not a url' })).toThrow(
      /sends your source code off this machine/,
    );
  });

  it('declares hosted rule ids unstable, because two runs measurably disagree', () => {
    const hosted = assayReviewerFromConfig(
      { baseUrl: 'https://tryassay.ai', sendSource: true },
      { stage: 'project', timeoutMs: 3_600_000, env: { ASSAY_API_KEY: 'k' } },
    );
    expect(hosted.ruleIdsAreStable).toBe(false);
    expect(assayReviewerFromConfig({}).ruleIdsAreStable).toBe(true);
  });

  it('builds a local reviewer with no configuration at all', () => {
    expect(assayReviewerFromConfig({}).name).toBe('assay');
  });
});

/**
 * A REAL hosted 3-phase response, trimmed to three claims and copied verbatim
 * from `POST https://api.tryassay.ai/api/v1/forward` on 2026-08-26 (200 in
 * 84,499 ms). Nothing here is invented: the evidence really is prose with a
 * backticked fragment embedded in it, there really is no file path and no line
 * number anywhere in the payload, and the learned rule really does carry a
 * templated `{line}` with an empty `matches` array.
 */
const HOSTED_LIVE = {
  "request_id": "req_mta8uka2_y3ar28",
  "claims": {
    "count": 3,
    "items": [
      {
        "id": "CLAIM-001",
        "category": "security",
        "severity": "critical",
        "description": "SQL query safely handles user input without SQL injection vulnerabilities",
        "assertion": "When id parameter contains SQL injection payload (e.g., \"1 OR 1=1\", \"1; DROP TABLE users;\"), the function does not execute malicious SQL or expose unintended data",
        "testable": true
      },
      {
        "id": "CLAIM-004",
        "category": "type-safety",
        "severity": "medium",
        "description": "Function accepts string type for id parameter",
        "assertion": "When called with any valid string value, the function executes without type errors",
        "testable": true
      },
      {
        "id": "CLAIM-005",
        "category": "edge-case",
        "severity": "high",
        "description": "Function handles empty string id parameter",
        "assertion": "When called with empty string (\"\"), the function executes without crashing and returns appropriate result (empty set or error)",
        "testable": true
      }
    ]
  },
  "verification": {
    "passed": 1,
    "failed": 1,
    "partial": 1,
    "total": 3,
    "items": [
      {
        "claimId": "CLAIM-001",
        "verdict": "FAIL",
        "reasoning": "[FORMALLY VERIFIED] SQL string concatenation detected \u2014 potential SQL injection risk. LLM agrees: The function uses string interpolation to directly embed the id parameter into the SQL query without any sanitization or parameterization. The code `SELECT * FROM users WHERE id = ${id}` allows arbitrary SQL code injection.",
        "evidence": "Code line: `db.query(`SELECT * FROM users WHERE id = ${id}`)` - If id = \"1 OR 1=1\", the query becomes \"SELECT * FROM users WHERE id = 1 OR 1=1\" which returns all users. If id = \"1; DROP TABLE users;\", it could execute the DROP statement.",
        "verification_method": "formal"
      },
      {
        "claimId": "CLAIM-004",
        "verdict": "PASS",
        "reasoning": "The function signature explicitly types the id parameter as string: `function getUser(id: string)`. TypeScript will enforce this at compile time, preventing non-string types from being passed (in TypeScript code).",
        "evidence": "Function signature: `export function getUser(id: string)` - TypeScript type system ensures only strings are accepted.",
        "verification_method": "llm"
      },
      {
        "claimId": "CLAIM-005",
        "verdict": "PARTIAL",
        "reasoning": "The function accepts empty string from a type perspective and will construct SQL: `SELECT * FROM users WHERE id = `. This creates syntactically invalid SQL that will likely cause a database error rather than crashing the application, but the function provides no explicit handling.",
        "evidence": "Empty string id results in: `SELECT * FROM users WHERE id = ` which is invalid SQL syntax. No validation prevents this: the function blindly interpolates any string.",
        "verification_method": "llm"
      }
    ],
    "formal": {
      "formally_verified": 3,
      "llm_verified": 11,
      "disagreements": 0,
      "formal_overrides": 0
    },
    "learnedRuleFindings": [
      {
        "ruleId": "lp_pr_1773520418884",
        "description": "Ensure OpenAPI ApiParam decorators are applied to all controller parameter definitions to accurately document request path/query parameters.",
        "severity": "medium",
        "category": "type-safety",
        "evidence": "The OpenAPI @ApiParam decorator is missing for parameters in the controller at {pattern detected}, which may lead to inaccurate API documentation and validation errors.",
        "matches": [],
        "confidence": 0.7
      }
    ],
    "learnedRuleCount": 283
  },
  "remediation": {
    "count": 2,
    "items": [
      {
        "claimId": "CLAIM-001",
        "title": "Replace string concatenation with parameterized query",
        "description": "The SQL query uses direct string interpolation which allows SQL injection attacks. Replace string concatenation with parameterized queries using placeholders to safely handle user input.",
        "action": "modify",
        "severity": "critical",
        "codeGuidance": "In the getUser function, change `db.query(\\`SELECT * FROM users WHERE id = ${id}\\`)` to use parameterized query syntax. The exact syntax depends on your db library, but typically: `db.query('SELECT * FROM users WHERE id = ?', [id])` or `db.query('SELECT * FROM users WHERE id = $1', [id])`. This prevents the id value from being interpreted as SQL code."
      },
      {
        "claimId": "CLAIM-005",
        "title": "Add validation to reject empty string id",
        "description": "Empty string id parameters create invalid SQL and should be rejected early with a clear error message rather than allowing database errors.",
        "action": "add",
        "severity": "medium",
        "codeGuidance": "Add validation at the start of getUser function, before the db.query call: `if (!id || id.trim() === '') { throw new Error('User id cannot be empty'); }`. This prevents empty strings from reaching the database layer."
      }
    ]
  },
  "usage": {
    "input_tokens": 2396,
    "output_tokens": 4904,
    "duration_ms": 83929,
    "pipeline_calls": 3
  }
} as HostedForwardResponse;

describe('hosted transport — mapping', () => {
  async function hostedReview(response: HostedForwardResponse = HOSTED_LIVE) {
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);
    const reviewer = new AssayReviewer({ hostedTransport: async () => response });
    const out = await reviewer.review(requestFor(repo, { 'src/user.ts': SOURCE }), STAGE_DEFAULTS['project']);
    return { out, findings: (JSON.parse(out.stdout) as { findings: Array<Record<string, any>> }).findings };
  }

  it('anchors the hosted pipeline\'s prose to the real SQL line, not to its own words', async () => {
    const { findings } = await hostedReview();
    const fail = findings.find((f) => f['verification'].status === 'verified')!;

    expect(fail['evidence'].file).toBe('src/user.ts');
    expect(fail['evidence'].startLine).toBe(4);
    expect(fail['evidence'].endLine).toBe(4);
    // The snippet must be source read back out of the bundle. The hosted
    // evidence string contains no such line verbatim.
    expect(SOURCE).toContain(fail['evidence'].snippet);
    expect(fail['evidence'].snippet).toContain('db.query');
  });

  it('maps FAIL to a verified finding and carries the pipeline method', async () => {
    const { findings } = await hostedReview();
    const fail = findings.find((f) => f['title'].startsWith('SQL query safely handles'))!;

    expect(fail['verification']).toEqual({
      method: 'formal',
      status: 'verified',
      details: 'assay hosted: claim verdict FAIL via formal',
    });
    expect(fail['severity']).toBe('critical');
    expect(fail['type']).toBe('security');
    expect(fail['confidence']).toBe('high');
    // Remediation prose becomes the suggestion.
    expect(fail['suggestion']).toContain('parameterized query');
  });

  it('maps PARTIAL to an explicitly unverified, low-confidence finding', async () => {
    const { findings } = await hostedReview();
    const partial = findings.find((f) => f['title'].startsWith('Function handles empty string'))!;

    expect(partial['verification'].status).toBe('unverified');
    expect(partial['verification'].method).toBe('llm');
    expect(partial['confidence']).toBe('low');
    // Severity is the claim's own, untouched: confidence is where uncertainty
    // lives, and the stage's minConfidence floor is what acts on it.
    expect(partial['severity']).toBe('high');
    expect(partial['type']).toBe('quality');
  });

  it('drops PASS rather than reporting a satisfied claim as a finding', async () => {
    const { out, findings } = await hostedReview();
    expect(findings).toHaveLength(2);
    expect(findings.some((f) => f['title'].includes('accepts string type'))).toBe(false);
    expect(out.warnings?.join(' ')).toMatch(/verified 1 claim\(s\) as PASS/);
  });

  it('still excludes learned rules, whose evidence is a template', async () => {
    const { out, findings } = await hostedReview();
    expect(findings).toHaveLength(2);
    expect(out.warnings?.join(' ')).toMatch(/1 learned-rule finding/);
  });

  it('emits no ruleId, because hosted claim ids do not reproduce', async () => {
    const { findings } = await hostedReview();
    for (const f of findings) expect(f['ruleId']).toBeUndefined();
  });

  it('orders FAIL before PARTIAL so the verified defect survives collapse', async () => {
    const { findings } = await hostedReview();
    expect(findings[0]!['verification'].status).toBe('verified');
  });

  it('drops a claim it cannot anchor instead of citing the whole file', async () => {
    const { out, findings } = await hostedReview({
      claims: { items: [{ id: 'C1', category: 'correctness', severity: 'high', description: 'Ghost claim' }] },
      verification: {
        items: [
          { claimId: 'C1', verdict: 'FAIL', reasoning: 'because', evidence: 'nothing that exists in this file', verification_method: 'llm' },
        ],
      },
    });
    expect(findings).toHaveLength(0);
    expect(out.warnings?.join(' ')).toMatch(/could not be anchored to a line and was dropped/);
  });

  it('drops an unrecognised verdict rather than guessing at it', async () => {
    const { out, findings } = await hostedReview({
      claims: { items: [{ id: 'C1', category: 'security', severity: 'high', description: 'Odd claim' }] },
      verification: {
        items: [{ claimId: 'C1', verdict: 'MAYBE', reasoning: 'r', evidence: 'Code line: `db.query(`', verification_method: 'formal' }],
      },
    });
    expect(findings).toHaveLength(0);
    expect(out.warnings?.join(' ')).toMatch(/verdict this build does not recognise/);
  });

  it('refuses to claim verification when the method is one it does not know', () => {
    expect(mapHostedVerification('FAIL', 'vibes')).toEqual({
      method: 'none',
      status: 'unverified',
      confidence: 'low',
    });
    expect(mapHostedVerification('FAIL', 'llm')).toEqual({ method: 'llm', status: 'verified', confidence: 'medium' });
    expect(mapHostedVerification('PASS', 'formal')).toBeNull();
    expect(mapHostedVerification('WHAT', 'formal')).toBeNull();
  });

  it('keeps assay categories out of the core vocabulary', () => {
    expect(mapHostedType('security')).toBe('security');
    expect(mapHostedType('edge-case')).toBe('quality');
    expect(mapHostedType(undefined)).toBe('quality');
  });

  it('warns up front when the stage budget cannot hold the files in scope', async () => {
    const files = { 'src/a.ts': SOURCE, 'src/b.ts': SOURCE, 'src/c.ts': SOURCE };
    const repo = makeRepo(files);
    initGitRepo(repo);
    const out = await new AssayReviewer({ hostedTransport: async () => HOSTED_LIVE }).review(
      requestFor(repo, files),
      { ...STAGE_DEFAULTS['project'], timeoutMs: 200_000 },
    );
    expect(out.warnings?.join(' ')).toMatch(/covers at most about 2 file\(s\) but 3 are in scope/);
    // The estimate is an optimistic ceiling and must read as one: latency grows
    // with file size (84s for three lines, 145s for 177).
    expect(out.warnings?.join(' ')).toMatch(/at least ~85s per file and more as files grow/);
  });
});

describe('hosted transport — the key never escapes', () => {
  const SECRET = 'lk_live_00000000000000000000000000000000';

  function fetchStub(handler: (url: string, init: RequestInit) => Response): typeof fetch {
    return (async (input: unknown, init: unknown) =>
      handler(String(input), (init ?? {}) as RequestInit)) as unknown as typeof fetch;
  }

  it('sends the key in one Authorization header and in no other place', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);

    const reviewer = new AssayReviewer({
      hosted: {
        baseUrl: 'https://api.tryassay.ai',
        apiKey: SECRET,
        fetchFn: fetchStub((url, init) => {
          seen.push({ url, init });
          return new Response(JSON.stringify(HOSTED_LIVE), { status: 200 });
        }),
      },
    });

    const out = await reviewer.review(requestFor(repo, { 'src/user.ts': SOURCE }), STAGE_DEFAULTS['project']);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://api.tryassay.ai${HOSTED_VERIFY_PATH}`);
    expect((seen[0]!.init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${SECRET}`);
    expect(seen[0]!.init.body).not.toContain(SECRET);

    // The whole surface a human or a report file ever sees.
    const surface = [out.stdout, out.stderr, ...(out.warnings ?? [])].join('\n');
    expect(surface).not.toContain(SECRET);
  });

  it('scrubs the key out of an error the server echoes back', async () => {
    const repo = makeRepo({ 'src/user.ts': SOURCE });
    initGitRepo(repo);

    const reviewer = new AssayReviewer({
      hosted: {
        baseUrl: 'https://api.tryassay.ai',
        apiKey: SECRET,
        fetchFn: fetchStub(
          () => new Response(`{"error":{"message":"bad key ${SECRET}"}}`, { status: 401 }),
        ),
      },
    });

    const out = await reviewer.review(requestFor(repo, { 'src/user.ts': SOURCE }), STAGE_DEFAULTS['project']);
    const surface = [out.stdout, out.stderr, ...(out.warnings ?? [])].join('\n');

    expect(surface).toMatch(/HTTP 401/);
    expect(surface).toContain('[redacted]');
    expect(surface).not.toContain(SECRET);
  });

  it('redacts nothing when there is nothing to redact', () => {
    expect(redactSecret('plain text', undefined)).toBe('plain text');
    expect(redactSecret('plain text', '')).toBe('plain text');
    expect(redactSecret(`a ${SECRET} b`, SECRET)).toBe('a [redacted] b');
  });
});
