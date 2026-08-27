/**
 * The step runner, and the one property that matters more than any of its
 * verbs: a credential that goes in never comes back out.
 *
 * The acceptance check for this work is a grep over the review's own JSON for
 * `bearer|sb-.*-auth-token|password|session=`. That is a blunt instrument on
 * purpose — it does not know which string is the secret, so the only way to
 * pass it honestly is for none of them to be there. These tests assert the
 * mechanism that makes that true rather than the grep, because the grep passes
 * trivially on a run that never authenticated at all.
 */
import { describe, expect, it } from 'vitest';
import { Redactor, describeStep, runSteps, type Step } from '../../src/prove/steps.js';
import { ProveReviewer } from '../../src/backends/prove.js';
import { parseConfig } from '../../src/core/policy.js';
import type { UiDriver } from '../../src/prove/driver.js';
import type { ReviewRequest } from '../../src/core/context.js';
import type { StagePolicy } from '../../src/core/policy.js';
import { probeNameOf } from '../../src/prove/sweep.js';
import measured from '../fixtures/perceptibility-measured.json' with { type: 'json' };

const M = measured as unknown as Record<string, { measurement: unknown }>;
const VISIBLE = M['honestly visible']!.measurement;

/** Records what it was told to do, and answers probes from a small script. */
class RecordingDriver implements UiDriver {
  readonly name = 'recording';
  typed: string[] = [];
  clicked: string[] = [];
  visited: string[] = [];
  /** Selectors this page considers visible. Everything else is not. */
  visible = new Set<string>();
  text = '';
  href = 'https://example.invalid/';

  goto(url: string): Promise<void> {
    this.visited.push(url);
    return Promise.resolve();
  }
  click(selector: string): Promise<void> {
    this.clicked.push(selector);
    return Promise.resolve();
  }
  hover(): Promise<void> {
    return Promise.resolve();
  }
  type(_selector: string, text: string): Promise<void> {
    this.typed.push(text);
    return Promise.resolve();
  }
  evaluate<T>(expression: string): Promise<T> {
    if (probeNameOf(expression) === 'inventory') return Promise.resolve([] as T);
    if (probeNameOf(expression) === 'location') return Promise.resolve('/surface' as T);
    if (expression.includes('location.href')) return Promise.resolve(this.href as T);
    if (expression.includes('innerText')) {
      const needle = /\("((?:[^"\\]|\\.)*)"\)$/.exec(expression)?.[1] ?? '';
      return Promise.resolve(this.text.includes(needle) as T);
    }
    // The visibility probe: the selector is the last JSON argument.
    const sel = /\("((?:[^"\\]|\\.)*)"\)$/.exec(expression)?.[1];
    return Promise.resolve((sel !== undefined && this.visible.has(sel)) as T);
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

const SECRET = 'hunter2-correct-horse';

describe('the step runner', () => {
  it('runs steps in order and stops at the first one that does not hold', async () => {
    const d = new RecordingDriver();
    d.visible.add('#ok');
    const steps: Step[] = [
      { goto: 'https://example.invalid/login' },
      { click: '#first' },
      { expect: '#never-there' },
      { click: '#should-not-run' },
    ];
    const r = await runSteps({ driver: d, steps, redactor: new Redactor() });

    expect(r.ok).toBe(false);
    expect(r.stage).toMatch(/#never-there/);
    // A chain that continues past a broken link measures a state the user
    // could never have reached.
    expect(d.clicked).toEqual(['#first']);
  });

  it('reads a secret from the environment at the moment it types it', async () => {
    const d = new RecordingDriver();
    const redactor = new Redactor();
    const steps: Step[] = [{ fill: '#password', secretEnv: 'GAUNTLET_TEST_PW' }];
    const r = await runSteps({
      driver: d,
      steps,
      redactor,
      env: { GAUNTLET_TEST_PW: SECRET },
    });

    expect(r.ok).toBe(true);
    expect(d.typed).toEqual([SECRET]);
    // And it is now scrubable everywhere.
    expect(redactor.scrub(`Set-Cookie: session=${SECRET}`)).toBe('Set-Cookie: session=[redacted]');
  });

  it('fails loudly when the named variable is unset, rather than typing nothing', async () => {
    // Typing an empty string would produce a confident finding about the wrong
    // thing: "the login form does not work".
    const d = new RecordingDriver();
    const r = await runSteps({
      driver: d,
      steps: [{ fill: '#password', secretEnv: 'GAUNTLET_TEST_PW' }],
      redactor: new Redactor(),
      env: {},
    });

    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/GAUNTLET_TEST_PW/);
    expect(r.detail).toMatch(/unset/);
    expect(d.typed).toEqual([]);
  });

  it('scrubs a token out of a URL it reports', async () => {
    const d = new RecordingDriver();
    d.href = `https://example.invalid/callback?token=${SECRET}`;
    const redactor = new Redactor();
    const r = await runSteps({
      driver: d,
      steps: [
        { fill: '#password', secretEnv: 'PW' },
        { expectUrl: '/dashboard' },
      ],
      redactor,
      env: { PW: SECRET },
    });

    expect(r.ok).toBe(false);
    expect(r.detail).not.toContain(SECRET);
    expect(r.detail).toContain('[redacted]');
  });
});

describe('what a step is called in a report', () => {
  it('never names the field a credential goes into', () => {
    // The selector identifies where the password goes, is of no use to a
    // reader, and is the one string here that turns a report into a map.
    const described = describeStep({ fill: '#password', secretEnv: 'PW' }, 3);
    expect(described).not.toContain('password');
    expect(described).toMatch(/step 4/);
  });

  it('names ordinary steps plainly, because a selector is not a secret', () => {
    expect(describeStep({ click: '#submit' }, 0)).toBe('click #submit');
    expect(describeStep({ goto: 'https://x.invalid/' }, 0)).toBe('go to https://x.invalid/');
  });

  it('lets a label override, for a flow worth naming', () => {
    expect(describeStep({ click: '#submit', label: 'sign in' }, 0)).toBe('sign in');
  });
});

describe('the redactor', () => {
  it('ignores values too short to scrub safely', () => {
    // Scrubbing "a" would hit every unrelated occurrence in the report.
    const r = new Redactor();
    r.add('ab');
    expect(r.scrub('a fabulous cabbage')).toBe('a fabulous cabbage');
  });

  it('scrubs every occurrence, not just the first', () => {
    const r = new Redactor();
    r.add(SECRET);
    expect(r.scrub(`${SECRET} and ${SECRET}`)).toBe('[redacted] and [redacted]');
  });
});

const REQUEST = { files: [], diff: '', repoRoot: '/tmp' } as unknown as ReviewRequest;
const POLICY = {} as StagePolicy;

describe('reaching an authenticated surface', () => {
  it('sweeps after a login that worked, and the login leaves no trace in the output', async () => {
    const d = new RecordingDriver();
    d.visible.add('#dashboard');
    const reviewer = new ProveReviewer({
      repoRoot: '/tmp',
      url: 'https://example.invalid/app',
      driver: d,
      auth: {
        steps: [
          { goto: 'https://example.invalid/login' },
          { fill: '#email', value: 'alice@example.invalid' },
          { fill: '#password', secretEnv: 'GAUNTLET_TEST_PW' },
          { click: '#submit' },
          { expect: '#dashboard' },
        ],
      },
    });
    process.env['GAUNTLET_TEST_PW'] = SECRET;
    try {
      const out = await reviewer.review(REQUEST, POLICY);
      const whole = JSON.stringify(out);
      expect(d.typed).toContain(SECRET);
      expect(whole).not.toContain(SECRET);
      // The acceptance grep, run against the backend's whole output.
      expect(/bearer|sb-.*-auth-token|password|session=/i.test(whole)).toBe(false);
    } finally {
      delete process.env['GAUNTLET_TEST_PW'];
    }
  });

  it('refuses to sweep at all when the login failed', async () => {
    // Sweeping anyway would enumerate a login page, measure its two controls,
    // find nothing wrong, and report a clean review of the wrong surface.
    const d = new RecordingDriver();
    const reviewer = new ProveReviewer({
      repoRoot: '/tmp',
      url: 'https://example.invalid/app',
      driver: d,
      auth: { steps: [{ click: '#submit' }, { expect: '#dashboard' }] },
    });

    await expect(reviewer.review(REQUEST, POLICY)).rejects.toThrow(/could not reach the authenticated surface/);
    expect(d.visited).not.toContain('https://example.invalid/app');
  });
});

describe('the journey, driven rather than trusted', () => {
  it('reports it proven when every step held', async () => {
    const d = new RecordingDriver();
    d.visible.add('#thanks');
    const reviewer = new ProveReviewer({
      repoRoot: '/tmp',
      url: 'https://example.invalid/app',
      driver: d,
      journey: { name: 'request a demo', steps: [{ click: '#send' }, { expect: '#thanks' }] },
    });

    const out = await reviewer.review(REQUEST, POLICY);
    // A driven journey removes the standing "no journey was driven" warning.
    expect((out.warnings ?? []).join(' ')).not.toMatch(/no journey was driven/);
  });

  it('reports a failure as a critical finding naming the step that died', async () => {
    const d = new RecordingDriver();
    const reviewer = new ProveReviewer({
      repoRoot: '/tmp',
      url: 'https://example.invalid/app',
      driver: d,
      journey: { name: 'request a demo', steps: [{ click: '#send' }, { expect: '#thanks' }] },
    });

    const out = await reviewer.review(REQUEST, POLICY);
    const parsed = JSON.parse(out.stdout) as { findings: { ruleId: string; severity: string }[] };
    const journey = parsed.findings.find((f) => f.ruleId === 'runtime/journey-failed');
    expect(journey?.severity).toBe('critical');
  });
});

describe('the config accepts the shapes and refuses the typos', () => {
  it('takes an auth block with a secretEnv fill', () => {
    const cfg = parseConfig({
      version: 1,
      prove: {
        url: 'https://example.invalid/app',
        auth: { steps: [{ fill: '#password', secretEnv: 'PW' }] },
      },
    });
    expect(cfg.prove?.auth?.steps).toHaveLength(1);
  });

  it('refuses a misspelled key instead of silently filling nothing', () => {
    // Under a loose schema this becomes a fill with no value, and the run
    // reports that the login form is broken. The error belongs here.
    expect(() =>
      parseConfig({
        version: 1,
        prove: { auth: { steps: [{ fill: '#password', secretEnvv: 'PW' }] } },
      }),
    ).toThrow();
  });
});

describe('an expectation is about what the page settles to', () => {
  it('waits for a redirect instead of losing the race with it', async () => {
    // Measured against tryassay.ai 2026-08-27: the sign-in works, and a
    // one-shot check a line after the click reports "the URL is /login" —
    // which reads like a broken login rather than an impatient test.
    class Redirecting extends RecordingDriver {
      private reads = 0;
      override evaluate<T>(expression: string): Promise<T> {
        if (expression.includes('location.href')) {
          this.reads++;
          return Promise.resolve(
            (this.reads < 4 ? 'https://x.invalid/login' : 'https://x.invalid/dashboard') as T,
          );
        }
        return super.evaluate<T>(expression);
      }
    }
    const r = await runSteps({
      driver: new Redirecting(),
      steps: [{ click: '#submit' }, { expectUrl: '/dashboard' }],
      redactor: new Redactor(),
    });

    expect(r.ok).toBe(true);
  });

  it('still fails, and says so, when it never arrives', async () => {
    const d = new RecordingDriver();
    d.href = 'https://x.invalid/login';
    const r = await runSteps({
      driver: d,
      steps: [{ expectUrl: '/dashboard', timeoutMs: 300 }],
      redactor: new Redactor(),
    });

    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/never came to contain/);
  });
});

describe('a session that is already open', () => {
  it('skips the login instead of failing on a missing email field', async () => {
    // On any browser profile that keeps its cookies — which is every profile a
    // person actually uses — the second run arrives already signed in,
    // /login redirects to the app, and a script hunting for an email field
    // finds nothing. Measured against tryassay.ai 2026-08-27.
    const d = new RecordingDriver();
    d.visible.add('#dashboard');
    const reviewer = new ProveReviewer({
      repoRoot: '/tmp',
      url: 'https://example.invalid/app',
      driver: d,
      auth: {
        alreadyIn: '#dashboard',
        steps: [{ fill: '#email', value: 'alice@example.invalid' }, { click: '#submit' }],
      },
    });

    await reviewer.review(REQUEST, POLICY);
    expect(d.typed).toEqual([]);
    expect(d.clicked).toEqual([]);
  });

  it('and still logs in when there is no session', async () => {
    const d = new RecordingDriver();
    d.visible.add('#dashboard');
    const reviewer = new ProveReviewer({
      repoRoot: '/tmp',
      url: 'https://example.invalid/app',
      driver: d,
      auth: {
        alreadyIn: '#not-there',
        steps: [
          { fill: '#email', value: 'alice@example.invalid' },
          { click: '#submit' },
          { expect: '#dashboard' },
        ],
      },
    });

    await reviewer.review(REQUEST, POLICY);
    expect(d.typed).toEqual(['alice@example.invalid']);
    expect(d.clicked).toEqual(['#submit']);
  });

  it('a run that never swept is not allowed to look like a clean page', async () => {
    // The failure mode this whole gate exists for: zero findings from a sweep
    // that did not happen is indistinguishable, in a summary, from zero
    // findings on a page with nothing wrong with it.
    const d = new RecordingDriver();
    const reviewer = new ProveReviewer({
      repoRoot: '/tmp',
      url: 'https://example.invalid/app',
      driver: d,
      auth: { alreadyIn: '#not-there', steps: [{ expect: '#dashboard', timeoutMs: 200 }] },
    });

    await expect(reviewer.review(REQUEST, POLICY)).rejects.toThrow(/Nothing was swept/);
  });
});
