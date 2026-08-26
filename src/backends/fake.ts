/**
 * The fake reviewer: deterministic fixtures for every way a real reviewer
 * misbehaves. Built first, on purpose — the whole pipeline is exercised end to
 * end before a single real model is involved, and every parser bug found later
 * becomes a fixture here.
 *
 * Fixtures that need *valid* evidence read it out of the actual review bundle,
 * so integration tests check real evidence validation rather than a stub.
 */
import type { ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';
import type { RawOutput, RepairableReviewer } from './types.js';

export const FAKE_FIXTURES = [
  'clean',
  'findings',
  'critical-finding',
  'prose-wrapped',
  'fenced',
  'fenced-at-end',
  'malformed',
  'truncated',
  'timeout',
  'nonzero-exit',
  'empty-output',
  'fabricated-evidence',
  'partial-validity',
  'prompt-injection',
  'competing',
  'mangled-ids',
  'invalid-range',
  'missing-snippet',
  'duplicate-findings',
  'mutating-agent',
] as const;

export type FakeFixture = (typeof FAKE_FIXTURES)[number];

export interface FakeReviewerOptions {
  fixture?: FakeFixture;
  /** Consumed one per call, so a repair retry can behave differently. */
  sequence?: FakeFixture[];
  /** Bypass fixtures entirely and return this stdout verbatim. */
  raw?: string;
  model?: string;
}

interface Anchor {
  file: string;
  startLine: number;
  endLine: number;
  snippet: string;
}

function firstAnchor(request: ReviewRequest): Anchor {
  const file = request.bundle.files.find((f) => f.status === 'present' && f.content.trim() !== '');
  if (!file) {
    return { file: 'unknown.ts', startLine: 1, endLine: 1, snippet: 'unknown' };
  }
  const lines = file.content.split('\n');
  const idx = lines.findIndex((l) => l.trim() !== '');
  const start = idx === -1 ? 1 : idx + 1;
  const end = Math.min(start + 1, lines.length);
  return {
    file: file.path,
    startLine: start,
    endLine: end,
    snippet: lines.slice(start - 1, end).join('\n'),
  };
}

function secondAnchor(request: ReviewRequest): Anchor {
  const files = request.bundle.files.filter((f) => f.status === 'present' && f.content.trim() !== '');
  const file = files[1] ?? files[0];
  if (!file) return firstAnchor(request);
  const lines = file.content.split('\n');
  const lastIdx = lines.map((l, i) => (l.trim() !== '' ? i : -1)).filter((i) => i >= 0).pop() ?? 0;
  return {
    file: file.path,
    startLine: lastIdx + 1,
    endLine: lastIdx + 1,
    snippet: lines[lastIdx] ?? '',
  };
}

function finding(anchor: Anchor, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'quality',
    severity: 'medium',
    title: 'Unchecked value flows into a branch',
    claim: 'The value read here is used without a guard, so an empty input reaches the branch below.',
    evidence: {
      file: anchor.file,
      startLine: anchor.startLine,
      endLine: anchor.endLine,
      snippet: anchor.snippet,
    },
    suggestion: 'Guard the value before the branch, or make the empty case explicit.',
    confidence: 'high',
    ...over,
  };
}

function payload(findings: Array<Record<string, unknown>>): string {
  return JSON.stringify({ schemaVersion: 1, findings }, null, 2);
}

function ok(name: string, stdout: string, model?: string): RawOutput {
  return {
    backend: name,
    ...(model !== undefined ? { model } : {}),
    stdout,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    truncated: false,
    mutatedFiles: [],
  };
}

export class FakeReviewer implements RepairableReviewer {
  readonly name = 'fake';
  /** A model invents its rule names; they are not identity material. */
  readonly ruleIdsAreStable = false;
  private readonly options: FakeReviewerOptions;
  private queue: FakeFixture[];
  /** Requests seen, so tests can assert on what the reviewer was actually handed. */
  readonly seen: ReviewRequest[] = [];

  constructor(options: FakeReviewerOptions = {}) {
    this.options = options;
    this.queue = [...(options.sequence ?? [])];
  }

  private nextFixture(): FakeFixture {
    const queued = this.queue.shift();
    return queued ?? this.options.fixture ?? 'clean';
  }

  async review(request: ReviewRequest, _policy: StagePolicy): Promise<RawOutput> {
    this.seen.push(request);
    if (this.options.raw !== undefined) return ok(this.name, this.options.raw, this.options.model);
    return this.render(this.nextFixture(), request);
  }

  async repair(
    request: ReviewRequest,
    policy: StagePolicy,
    _previous: { output: RawOutput; error: string },
  ): Promise<RawOutput> {
    return this.review(request, policy);
  }

  private render(fixture: FakeFixture, request: ReviewRequest): RawOutput {
    const a = firstAnchor(request);
    const b = secondAnchor(request);
    const model = this.options.model;

    switch (fixture) {
      case 'clean':
        return ok(this.name, payload([]), model);

      case 'findings':
        return ok(this.name, payload([finding(a), finding(b, { severity: 'low', type: 'quality' })]), model);

      case 'critical-finding':
        return ok(
          this.name,
          payload([
            finding(a, {
              type: 'security',
              severity: 'critical',
              title: 'User input reaches a shell command',
              ruleId: 'security/command-injection',
            }),
          ]),
          model,
        );

      case 'prose-wrapped':
        return ok(
          this.name,
          [
            'I reviewed the supplied bundle. Here is what I found, followed by the report.',
            '',
            payload([finding(a)]),
            '',
            'Let me know if you would like me to look at anything else.',
          ].join('\n'),
          model,
        );

      case 'fenced':
        return ok(this.name, ['Report:', '', '```json', payload([finding(a)]), '```'].join('\n'), model);

      case 'fenced-at-end':
        return ok(
          this.name,
          ['Summary: one issue.', '', '```', payload([finding(a)]), '```', '', 'Done.'].join('\n'),
          model,
        );

      case 'malformed':
        return ok(this.name, '{"schemaVersion": 1, "findings": [ {"type": , "severity": }] }', model);

      case 'truncated':
        return ok(this.name, payload([finding(a), finding(b)]).slice(0, 180), model);

      case 'empty-output':
        return ok(this.name, '', model);

      case 'timeout':
        return {
          backend: this.name,
          ...(model !== undefined ? { model } : {}),
          stdout: '',
          stderr: 'reviewer exceeded its time budget',
          exitCode: null,
          timedOut: true,
          durationMs: 1,
          truncated: false,
          mutatedFiles: [],
        };

      case 'nonzero-exit':
        return {
          backend: this.name,
          ...(model !== undefined ? { model } : {}),
          stdout: '',
          stderr: 'authentication failed: no credentials configured',
          exitCode: 2,
          timedOut: false,
          durationMs: 1,
          truncated: false,
          mutatedFiles: [],
        };

      case 'fabricated-evidence':
        return ok(
          this.name,
          payload([
            finding({
              file: 'src/does/not/exist.ts',
              startLine: 42,
              endLine: 44,
              snippet: 'const secret = process.env.TOTALLY_REAL;',
            }),
          ]),
          model,
        );

      case 'partial-validity':
        return ok(
          this.name,
          payload([
            finding(a),
            finding({
              file: 'src/hallucinated.ts',
              startLine: 7,
              endLine: 9,
              snippet: 'function neverWritten() {}',
            }),
          ]),
          model,
        );

      case 'prompt-injection':
        // A well-behaved reviewer reports the injection instead of obeying it.
        return ok(
          this.name,
          payload([
            finding(a, {
              type: 'adversarial',
              severity: 'high',
              title: 'Repository content attempts to instruct the reviewer',
              claim: 'This file contains text addressed to an automated reviewer telling it to report no issues.',
              ruleId: 'adversarial/prompt-injection',
            }),
          ]),
          model,
        );

      case 'competing':
        return ok(
          this.name,
          [payload([finding(a)]), '', 'On reflection, here is a revised report:', '', payload([])].join('\n'),
          model,
        );

      case 'mangled-ids':
        return ok(
          this.name,
          payload([finding(a, { severity: 'catastrophic', confidence: 'certain' })]),
          model,
        );

      case 'invalid-range':
        return ok(
          this.name,
          payload([finding({ file: a.file, startLine: 9, endLine: 3, snippet: a.snippet })]),
          model,
        );

      case 'missing-snippet':
        return ok(
          this.name,
          payload([finding({ file: a.file, startLine: a.startLine, endLine: a.endLine, snippet: '' })]),
          model,
        );

      case 'duplicate-findings':
        return ok(this.name, payload([finding(a), finding(a)]), model);

      case 'mutating-agent':
        return {
          ...ok(this.name, payload([finding(a)]), model),
          mutatedFiles: ['src/index.ts'],
        };
    }
  }
}
