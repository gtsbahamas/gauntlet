/**
 * A declarative step runner, shared by the login and the journey.
 *
 * These are the same machine. Signing in is a scripted journey that happens
 * before the sweep; the call to action is a scripted journey that happens
 * after it. Writing them as two runners would have produced two dialects of
 * "click this, then type that" that drift apart, so there is one — the sweep's
 * own preference for teaching an algorithm new verbs rather than growing a
 * second algorithm, applied one level up.
 *
 * The rule that shapes everything below: **a secret never appears in a config
 * file, in argv, or in anything this returns.** So a step names an environment
 * variable rather than carrying a value, the value is read at the moment it is
 * typed, and every value that is typed is registered with a redactor that
 * scrubs it out of any string on the way back out. A `fill` step is also
 * described without its selector, because "which field holds the password" is
 * worth nothing to a reader and is the one detail a report should not carry.
 *
 * Environment, specifically, and not a credential manager: Gauntlet is a public
 * package and cannot depend on one person's vault. `creds` feeds it from
 * outside, which keeps the secret out of the config file and out of argv both —
 *
 *     GAUNTLET_PASSWORD="$(creds use my-login)" gauntlet review --backend prove
 */
import { z } from 'zod';
import { DriverError, type UiDriver } from './driver.js';

/**
 * The config shape, strict on every arm.
 *
 * Strict matters more here than anywhere else in the config: a typo'd
 * `secretEnvv` under a loose schema silently becomes a fill with no value, and
 * the run reports that the login form does not work. The error belongs at the
 * config, not three layers down dressed as a finding.
 *
 * Note what a fill CANNOT carry: there is no `password` key, no `secret` key,
 * no inline credential of any kind that is named as such. `value` is for
 * things like an email address; `secretEnv` names a variable. That is the
 * "credentials never touch a config file" constraint expressed as a type
 * rather than as a warning in a README.
 */
const labelled = { label: z.string().min(1).optional() };

export const StepSchema = z.union([
  z.strictObject({ ...labelled, goto: z.string().min(1) }),
  z.strictObject({ ...labelled, click: z.string().min(1) }),
  z.strictObject({ ...labelled, hover: z.string().min(1) }),
  z.strictObject({
    ...labelled,
    fill: z.string().min(1),
    value: z.string().optional(),
    secretEnv: z.string().min(1).optional(),
  }),
  z.strictObject({
    ...labelled,
    waitFor: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.strictObject({
    ...labelled,
    expect: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.strictObject({
    ...labelled,
    expectText: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.strictObject({
    ...labelled,
    expectUrl: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
]);

export const StepsSchema = z.array(StepSchema).min(1);

/**
 * The step types are INFERRED from the schema above, never written twice.
 *
 * A hand-written union next to a zod schema is two sources of truth that agree
 * until someone edits one of them, and the compiler cannot tell you which is
 * right. Inferring also means `label?: string | undefined` matches what zod
 * actually produces, which under `exactOptionalPropertyTypes` is the difference
 * between compiling and not.
 */
export type Step = z.infer<typeof StepSchema>;
export type FillStep = Extract<Step, { fill: string }>;

/**
 * Everything typed into the page, so it can be scrubbed back out.
 *
 * Registering every filled value, not only the ones marked secret, is
 * deliberate. A literal `value` in a config file is not supposed to be a
 * credential, but the cost of scrubbing a username by mistake is a report that
 * says `[redacted]` where it could have said `alice`, and the cost of NOT
 * scrubbing a password someone pasted into their config is a password in a
 * review report. Those are not comparable.
 */
export class Redactor {
  private readonly secrets = new Set<string>();

  add(value: string): void {
    // Below three characters, scrubbing does more damage than good: it would
    // hit every occurrence of a common substring in unrelated text.
    if (value.length >= 3) this.secrets.add(value);
  }

  scrub(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join('[redacted]');
    return out;
  }
}

/** What a step is called in a report, with nothing sensitive in it. */
export function describeStep(step: Step, index: number): string {
  if (step.label !== undefined) return step.label;
  if ('goto' in step) return `go to ${step.goto}`;
  if ('click' in step) return `click ${step.click}`;
  if ('hover' in step) return `hover ${step.hover}`;
  // The selector is deliberately omitted. It identifies the credential field,
  // adds nothing a reader can act on, and is the one string here that turns a
  // report into a map of where the password goes.
  if ('fill' in step) return `fill a field (step ${index + 1})`;
  if ('waitFor' in step) return `wait for ${step.waitFor}`;
  if ('expect' in step) return `expect ${step.expect} to be on screen`;
  if ('expectText' in step) return `expect the page to say ${JSON.stringify(step.expectText)}`;
  return `expect the URL to contain ${JSON.stringify(step.expectUrl)}`;
}

export interface StepRunResult {
  ok: boolean;
  /** The step that failed, described safely. Absent when everything passed. */
  stage?: string;
  detail?: string;
}

/**
 * Is ANY match on screen — not "is the first match in the document on screen".
 *
 * Responsive layouts ship the same nav or form twice, one copy collapsed at
 * any given width, and document order is an implementation detail nobody
 * writing a selector knows. Asking about the first match alone answers a
 * question about the markup rather than about what the reader can see.
 */
const VISIBLE_SOURCE = `(function (s) {
  var els = [].slice.call(document.querySelectorAll(s));
  for (var i = 0; i < els.length; i++) {
    var e = els[i];
    if (e.getClientRects().length === 0) continue;
    var st = getComputedStyle(e);
    if (st.visibility === 'hidden' || Number(st.opacity) <= 0.05) continue;
    var r = e.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
  }
  return false;
})`;

/**
 * Resolve what a `fill` step should type.
 *
 * A step that names an environment variable which is not set is a failure of
 * the run, not a reason to type an empty string into a login form and then
 * report that the login form is broken. That mistake would produce a confident
 * finding about the wrong thing.
 */
function valueFor(step: FillStep, env: NodeJS.ProcessEnv, index: number): string {
  if (step.secretEnv !== undefined) {
    const v = env[step.secretEnv];
    if (v === undefined || v === '') {
      throw new DriverError(
        `step ${index + 1} needs the environment variable ${step.secretEnv}, which is unset. ` +
          `Set it from wherever you keep secrets, e.g. ${step.secretEnv}="$(creds use <name>)" gauntlet review …`,
      );
    }
    return v;
  }
  if (step.value !== undefined) return step.value;
  throw new DriverError(
    `step ${index + 1} is a fill with neither "value" nor "secretEnv"; there is nothing to type`,
  );
}

/**
 * Poll a condition until it holds, or the time runs out.
 *
 * Every assertion here goes through this, and none of them may be a single
 * reading. A UI assertion is a claim about what the page settles to, not about
 * the instant after the click that caused it: submitting a login form and
 * asking one line later whether the URL is the dashboard loses that race
 * essentially always, and the failure it prints — "the URL is /login" — reads
 * like a broken login rather than an impatient test. Measured against
 * tryassay.ai 2026-08-27, where the sign-in works and the check did not.
 */
async function waitUntil(condition: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
}

export interface RunStepsOptions {
  driver: UiDriver;
  steps: Step[];
  redactor: Redactor;
  env?: NodeJS.ProcessEnv;
  /** How long a waitFor may take before the step is judged failed. */
  defaultWaitMs?: number;
}

/**
 * Run the steps in order and stop at the first one that does not hold.
 *
 * Stopping is the point. A journey is a chain, and continuing past a broken
 * link measures a state the user could never have reached — which is how a
 * runner reports three later failures that are all one failure wearing
 * different hats.
 */
export async function runSteps(opts: RunStepsOptions): Promise<StepRunResult> {
  const { driver, steps, redactor } = opts;
  const env = opts.env ?? process.env;
  const defaultWaitMs = opts.defaultWaitMs ?? 10_000;

  for (const [index, step] of steps.entries()) {
    const stage = describeStep(step, index);
    try {
      if ('goto' in step) {
        await driver.goto(step.goto);
        continue;
      }
      if ('click' in step) {
        await driver.click(step.click);
        continue;
      }
      if ('hover' in step) {
        if (driver.hover === undefined) {
          return { ok: false, stage, detail: `driver ${driver.name} cannot hover` };
        }
        await driver.hover(step.hover);
        continue;
      }
      if ('fill' in step) {
        if (driver.type === undefined) {
          return { ok: false, stage, detail: `driver ${driver.name} cannot type` };
        }
        const value = valueFor(step, env, index);
        redactor.add(value);
        await driver.type(step.fill, value);
        continue;
      }
      if ('waitFor' in step) {
        const held = await waitUntil(
          () => driver.evaluate<boolean>(`(${VISIBLE_SOURCE})(${JSON.stringify(step.waitFor)})`),
          step.timeoutMs ?? defaultWaitMs,
        );
        if (!held) {
          return {
            ok: false,
            stage,
            detail: `${step.waitFor} never became visible within ${step.timeoutMs ?? defaultWaitMs}ms`,
          };
        }
        continue;
      }
      if ('expect' in step) {
        const held = await waitUntil(
          () => driver.evaluate<boolean>(`(${VISIBLE_SOURCE})(${JSON.stringify(step.expect)})`),
          step.timeoutMs ?? defaultWaitMs,
        );
        if (!held) return { ok: false, stage, detail: `${step.expect} never came on screen` };
        continue;
      }
      if ('expectText' in step) {
        const held = await waitUntil(
          () =>
            driver.evaluate<boolean>(
              `(function(t){return (document.body ? document.body.innerText : '').indexOf(t) !== -1;})(${JSON.stringify(step.expectText)})`,
            ),
          step.timeoutMs ?? defaultWaitMs,
        );
        if (!held) {
          return { ok: false, stage, detail: `the page never said ${JSON.stringify(step.expectText)}` };
        }
        continue;
      }
      const href = () => driver.evaluate<string>('(function(){return location.href;})()');
      const arrived = await waitUntil(
        async () => (await href()).includes(step.expectUrl),
        step.timeoutMs ?? defaultWaitMs,
      );
      if (!arrived) {
        return {
          ok: false,
          stage,
          // The URL is scrubbed: a magic-link or reset flow puts a token in it.
          detail: `the URL is ${redactor.scrub(await href())}, which never came to contain ${JSON.stringify(step.expectUrl)}`,
        };
      }
    } catch (err) {
      return { ok: false, stage, detail: redactor.scrub((err as Error).message) };
    }
  }

  return { ok: true };
}
