/**
 * The prove backend: findings that come from running the software.
 *
 * Gauntlet does not drive a browser. It has near-zero dependencies on purpose,
 * and a review harness that ships a browser is a review harness nobody installs.
 * So the division of labour is: whatever drove the UI (the `prove-every-action`
 * skill, a cmux session, a CI job) writes a proof report; this backend ingests
 * it and hands it to the same pipeline that handles code findings — identity,
 * verdict memory, confidence floors, gates, exit codes.
 *
 * That is the entire point. A browser sweep on its own re-litigates every
 * deliberately-inert control on every run, fires only when a human remembers to
 * fire it, and can quietly measure 12 of 40 affordances while reporting the 12.
 * Behind this seam it inherits a memory, four triggers, and a denominator that
 * cannot be silently shrunk.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ConfigError } from '../core/errors.js';
import {
  EFFECT_CLASSES,
  SCHEMA_VERSION,
  type RawFinding,
  type RuntimeEvidence,
} from '../core/schema.js';
import { classify, describeMeasurement, type Perceptibility } from '../prove/oracle.js';
import { sweep } from '../prove/sweep.js';
import { CdpDriver } from '../prove/cdp.js';
import { Redactor, runSteps, type Step } from '../prove/steps.js';
import type { UiDriver } from '../prove/driver.js';
import type { ReviewRequest } from '../core/context.js';
import type { StagePolicy } from '../core/policy.js';
import type { RawOutput, Reviewer } from './types.js';

const MeasurementSchema = z.object({
  found: z.boolean(),
  rect: z.object({
    top: z.number(),
    left: z.number(),
    width: z.number(),
    height: z.number(),
  }),
  viewport: z.object({ width: z.number(), height: z.number() }),
  visibleRatio: z.number(),
  visiblePx: z.number(),
  visible: z.object({ width: z.number(), height: z.number() }),
  display: z.string(),
  visibility: z.string(),
  effectiveOpacity: z.number(),
  clippedByAncestor: z.boolean(),
  occludedBy: z.string().nullable(),
  scrollY: z.number(),
});

const AffordanceSchema = z.object({
  selector: z.string().min(1),
  role: z.string().min(1),
  name: z.string().min(1),
  effectClass: z.enum(EFFECT_CLASSES),
  /**
   * The element whose perceptibility was measured after the press. Absent only
   * when there was no effect to measure and `stateFlip` says why.
   */
  measurement: MeasurementSchema.optional(),
  /**
   * The press changed a control's STATE and changed nothing a person could
   * see. There is no element to measure — that is the finding. Shape 2 in
   * prove-every-action, and the one shape indistinguishable from a dead
   * handler without this check.
   */
  stateFlip: z
    .object({ changed: z.array(z.string()).min(1), detail: z.string().min(1) })
    .optional(),
  /** Where the control itself sat, so a report can say "trigger here, effect there". */
  triggerTop: z.number().optional(),
  /**
   * How the effect was produced. Absent means the ordinary case, a click.
   *
   * `hover` is recorded rather than smoothed over because it changes what the
   * measurement means: the panel exists while a pointer rests on the trigger
   * and not otherwise. A reader who is told "this passed" and not told it
   * needs a pointer parked on it has been told something slightly false, and
   * on a touch device it may be the whole story.
   */
  activation: z.enum(['click', 'hover']).optional(),
  /**
   * The press scrolled the page. That is an effect, and a large one — there is
   * no element to measure because the thing that moved was the viewport.
   *
   * Recorded rather than measured because the oracle's question ("is this
   * element perceptible?") has no subject here: every element is exactly as
   * perceptible as it was, and what changed is which ones the reader is
   * looking at. `landedOn` is what a person would now be reading, so a human
   * can check the claim without re-running anything.
   */
  scrolled: z
    .object({ from: z.number(), to: z.number(), landedOn: z.string().optional() })
    .optional(),
  /** A deliberately inert control, with the reason a user can see. */
  refusedReason: z.string().min(1).optional(),
});

/**
 * An affordance that was found but NOT measured. This is not an optional
 * courtesy field: an unexamined control and a control that passed look
 * identical in a summary, and that is exactly how a sweep reports 12 of 40 and
 * reads as clean. Everything here lands in `invalidFindingCount`.
 */
const UnmeasuredSchema = z.object({
  selector: z.string().min(1),
  role: z.string().optional(),
  name: z.string().optional(),
  reason: z.string().min(1),
});

export const ProveReportSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION).optional(),
    route: z.string().min(1),
    /** Every affordance the inventory found. The denominator, stated by the prover. */
    affordanceCount: z.number().int().nonnegative(),
    affordances: z.array(AffordanceSchema),
    unmeasured: z.array(UnmeasuredSchema).optional(),
    /**
     * Phase 5. A surface whose every control passes while its call to action was
     * never driven is not proven, so the journey is a first-class verdict rather
     * than a note. `min(controls, journey)` is enforced by emitting a critical
     * finding when it failed and counting it invalid when it was never driven.
     */
    journey: z
      .object({
        name: z.string().min(1),
        verdict: z.enum(['proven', 'failed', 'blocked']),
        stage: z.string().min(1).optional(),
        detail: z.string().min(1).optional(),
      })
      .optional(),
  })
  .strict();

export type ProveReport = z.infer<typeof ProveReportSchema>;
type Affordance = z.infer<typeof AffordanceSchema>;

/**
 * Severity by shape. Everything that renders nothing a user can perceive is
 * `high`: to the person at the screen it is indistinguishable from a button
 * wired to nothing, which is the premise of the whole skill. A sliver is
 * `medium` — something did happen, it is just not enough.
 */
const SEVERITY: Record<string, RawFinding['severity']> = {
  'not-rendered': 'high',
  'zero-size': 'high',
  transparent: 'high',
  clipped: 'high',
  occluded: 'high',
  'outside-viewport': 'high',
  sliver: 'medium',
};

function evidenceFor(
  route: string,
  a: Affordance & { measurement: NonNullable<Affordance['measurement']> },
  observed: string,
): RuntimeEvidence {
  return {
    kind: 'runtime',
    route,
    selector: a.selector,
    role: a.role,
    name: a.name,
    effectClass: a.effectClass,
    observed: a.activation === 'hover' ? `${observed}; produced by hover, not by a click` : observed,
    viewport: {
      width: Math.max(1, Math.round(a.measurement.viewport.width)),
      height: Math.max(1, Math.round(a.measurement.viewport.height)),
    },
  };
}

export function findingsFromReport(report: ProveReport): {
  findings: RawFinding[];
  unreportable: number;
  warnings: string[];
} {
  const findings: RawFinding[] = [];
  const warnings: string[] = [];

  for (const a of report.affordances) {
    // A refusal is a design decision, not a defect — but only when the reason is
    // visible to the user. A control disabled with nothing said is a dead end.
    if (a.refusedReason !== undefined) continue;

    // The page moved. The control did its job, loudly, and there is nothing to
    // report. Skipped explicitly rather than falling through the missing
    // measurement below, so that a future edit to that branch cannot quietly
    // turn every working scroll button back into a finding.
    if (a.scrolled !== undefined) continue;

    if (a.stateFlip !== undefined) {
      findings.push({
        ruleId: 'runtime/invisible-state-flip',
        type: 'dead-affordance',
        severity: 'high',
        title: `${a.name} changes state but nothing a user can see`,
        claim: `Declared effect "${a.effectClass}" produced no perceptible change. ${a.stateFlip.detail}`,
        evidence: {
          kind: 'runtime',
          route: report.route,
          selector: a.selector,
          role: a.role,
          name: a.name,
          effectClass: a.effectClass,
          observed:
            `state changed on ${a.stateFlip.changed.join(', ')}; nothing appeared, moved, resized ` +
            `or changed text${a.triggerTop === undefined ? '' : `; trigger y=${Math.round(a.triggerTop)}`}`,
        },
        verification: { method: 'trace', status: 'verified', details: 'invisible-state-flip' },
        suggestion:
          'Make the state visible, or remove the control. If the content it discloses is already ' +
          'on screen in both states, the promise is fulfilled before the click and the control is decoration.',
        confidence: 'high',
      });
      continue;
    }

    if (a.measurement === undefined) continue;
    const verdict = classify(a.measurement as Perceptibility);
    if (verdict.perceptible) continue;

    const observed = describeMeasurement(a.measurement as Perceptibility, a.triggerTop);
    findings.push({
      ruleId: `runtime/${verdict.verdict}`,
      type: 'dead-affordance',
      severity: SEVERITY[verdict.verdict] ?? 'high',
      title: `${a.name} produces nothing a user can see`,
      claim: `Declared effect "${a.effectClass}" did not become perceptible: ${verdict.reason}`,
      evidence: evidenceFor(report.route, { ...a, measurement: a.measurement }, observed),
      verification: { method: 'trace', status: 'verified', details: verdict.verdict },
      suggestion: SUGGESTION[verdict.verdict] ?? 'Make the effect perceptible where the trigger is.',
      confidence: 'high',
    });
  }

  if (report.journey?.verdict === 'failed') {
    const stage = report.journey.stage ?? 'unnamed stage';
    findings.push({
      ruleId: 'runtime/journey-failed',
      type: 'broken-journey',
      // Critical on purpose: every control can pass while the page's actual job
      // is impossible. A surface's verdict is the worse of the two.
      severity: 'critical',
      title: `The page's call to action does not complete: ${report.journey.name}`,
      claim: `The journey died at "${stage}". ${report.journey.detail ?? ''}`.trim(),
      evidence: {
        kind: 'runtime',
        route: report.route,
        selector: 'journey',
        role: 'journey',
        name: report.journey.name,
        effectClass: 'navigate',
        observed: `journey failed at stage: ${stage}${report.journey.detail === undefined ? '' : ` — ${report.journey.detail}`}`,
      },
      suggestion: `Fix the flow at "${stage}" and drive it to the promised outcome again.`,
      confidence: 'high',
    });
  }

  // The denominator gate. Three ways a sweep shrinks what it examined; all
  // three become inconclusive rather than clean.
  let unreportable = report.unmeasured?.length ?? 0;
  for (const u of report.unmeasured ?? []) {
    warnings.push(`not measured: ${u.name ?? u.selector} (${u.role ?? 'unknown role'}) — ${u.reason}`);
  }

  // A sweep that found nothing is not a page with nothing on it — it is almost
  // always a sweep that ran before the page rendered. Measured on brazilnut.ai:
  // at readyState "complete" the document held 0 affordances and 22 bytes of
  // text, and 3s later 34 affordances. Reporting that as "0 of 0 accounted for"
  // is the never-enumerated failure wearing a clean report as a disguise.
  if (report.affordanceCount === 0) {
    unreportable += 1;
    warnings.push(
      `no affordances at all were found on ${report.route}. A page with genuinely zero buttons, ` +
        'links and controls is rare; a sweep that ran before the app rendered is not. Treat this ' +
        'as unproven until the page is known to be static.',
    );
  }

  const listed = report.affordances.length + (report.unmeasured?.length ?? 0);
  if (listed < report.affordanceCount) {
    const missing = report.affordanceCount - listed;
    unreportable += missing;
    warnings.push(
      `${missing} of ${report.affordanceCount} affordance(s) on ${report.route} appear in neither the ` +
        'measured nor the unmeasured list; an unexamined control and a passing one look identical in a summary',
    );
  }

  if (report.journey === undefined) {
    unreportable += 1;
    warnings.push(
      `no journey was driven on ${report.route}: controls are parts, the call to action is the machine. ` +
        'An undriven journey is blocked with a reason, never an omission',
    );
  } else if (report.journey.verdict === 'blocked') {
    warnings.push(
      `journey "${report.journey.name}" was deliberately not driven: ${report.journey.detail ?? 'no reason given'}`,
    );
  }

  return { findings, unreportable, warnings };
}

const SUGGESTION: Record<string, string> = {
  'not-rendered': 'The element never entered the layout. Wire the effect, or remove a control that cannot act.',
  'zero-size': 'It is laid out at zero size. Give it dimensions, or stop mounting it.',
  transparent: 'It is transparent (check ancestors too, opacity multiplies). Make it visible.',
  clipped: "An ancestor's overflow clips it. Scroll the container, or render it outside the clip.",
  occluded: 'Something paints on top of it. Fix the stacking order, or dismiss the overlay first.',
  'outside-viewport': 'It renders off-screen and nothing scrolls to it. Scroll it into view, render it at the trigger, or make it a modal.',
  sliver: 'Only an edge is on screen. Scroll it fully into view.',
};

export interface ProveOptions {
  repoRoot: string;
  /**
   * Ingest mode: a proof report someone else produced. Still supported and
   * still useful — a CI job, a cmux session, or a hand-driven Phase 5 can all
   * write one — but it is no longer the only way in.
   */
  reportPath?: string;
  /**
   * Drive mode: Gauntlet runs the sweep itself against a real browser. This is
   * the answer to "does Gauntlet review a UI" — it does, and the algorithm with
   * the judgement in it (enumerate, declare, restore, press, measure, classify)
   * is Gauntlet's own and tested, rather than advice a caller may or may not
   * follow.
   */
  url?: string;
  route?: string;
  followNavigation?: boolean;
  maxAffordances?: number;
  cdpEndpoint?: string;
  /** Drive an already-open tab matched by URL substring instead of a new one. */
  attachToUrl?: string;
  /** Steps run once before the sweep, to reach a signed-in surface. */
  auth?: { steps: Step[]; alreadyIn?: string | undefined };
  /** Phase 5: the page's actual job, driven after the controls are measured. */
  journey?: { name: string; steps: Step[] } | undefined;
  /** Extra control names the sweep refuses to press, added to its built-in list. */
  avoid?: readonly string[] | undefined;
  /** Press destructive-looking controls anyway. Default false, deliberately. */
  pressDestructive?: boolean | undefined;
  /** Injectable for tests; defaults to a CDP driver against a running Chrome. */
  driver?: UiDriver;
}

export class ProveReviewer implements Reviewer {
  readonly name = 'prove';
  /**
   * True: this backend's findings come from a measurement of the running app.
   * Without it the runner refuses the runtime evidence, which is the gate that
   * stops a code-reading backend from relabelling its way past anchoring.
   */
  readonly emitsRuntimeEvidence = true;
  /**
   * True, and unusually so for a non-static backend. These rule ids are not
   * generated prose — they are the oracle's classification names, and the same
   * measurement produces the same one every time. That is the one property an
   * LLM backend cannot offer.
   */
  readonly ruleIdsAreStable = true;

  constructor(private readonly opts: ProveOptions) {}

  async review(_request: ReviewRequest, _policy: StagePolicy): Promise<RawOutput> {
    const started = Date.now();
    const report = this.opts.url !== undefined ? await this.drive() : this.ingest();
    const { findings, unreportable, warnings } = findingsFromReport(report);
    return {
      backend: this.name,
      stdout: JSON.stringify({ schemaVersion: SCHEMA_VERSION, findings }),
      stderr: '',
      exitCode: 0,
      timedOut: false,
      durationMs: Date.now() - started,
      truncated: false,
      // Driving a browser cannot edit the worktree, and saying so explicitly is
      // different from saying "could not check".
      mutatedFiles: [],
      warnings,
      unreportableFindings: unreportable,
    };
  }

  /** Drive a real browser through the sweep. */
  private async drive(): Promise<ProveReport> {
    const driver =
      this.opts.driver ??
      new CdpDriver({
        ...(this.opts.cdpEndpoint !== undefined ? { endpoint: this.opts.cdpEndpoint } : {}),
        ...(this.opts.attachToUrl !== undefined ? { attachToUrl: this.opts.attachToUrl } : {}),
      });
    // One redactor for the whole run. Everything typed into the page goes in,
    // and every string that comes back out — a journey detail, a failure
    // message, a URL carrying a token — goes through it.
    const redactor = new Redactor();
    try {
      await this.authenticate(driver, redactor);

      const report = await sweep({
        driver,
        url: this.opts.url as string,
        ...(this.opts.route !== undefined ? { route: this.opts.route } : {}),
        ...(this.opts.followNavigation !== undefined
          ? { followNavigation: this.opts.followNavigation }
          : {}),
        ...(this.opts.maxAffordances !== undefined
          ? { maxAffordances: this.opts.maxAffordances }
          : {}),
        ...(this.opts.avoid !== undefined ? { avoid: this.opts.avoid } : {}),
        ...(this.opts.pressDestructive !== undefined
          ? { pressDestructive: this.opts.pressDestructive }
          : {}),
      });

      const journey = await this.driveJourney(driver, redactor);
      return journey === undefined ? report : { ...report, journey };
    } finally {
      // Only close a driver we made. A caller-supplied one is theirs to manage.
      if (this.opts.driver === undefined) await driver.close();
    }
  }

  /**
   * Reach the signed-in surface, or fail the whole review.
   *
   * Throwing is the point. The runner turns a backend throw into an
   * inconclusive review with the reason attached, and that is the only correct
   * outcome here: a sweep that runs anyway would enumerate a login page,
   * measure its two controls, find nothing wrong, and report a clean review of
   * a surface nobody asked about. A wrong answer that looks like a right one is
   * exactly what this backend exists to stop.
   */
  private async authenticate(driver: UiDriver, redactor: Redactor): Promise<void> {
    const auth = this.opts.auth;
    if (auth === undefined) return;

    // Is there already a session? On any browser profile that persists — which
    // is every profile a person actually uses, and the whole point of pointing
    // this at the browser you are already signed into — the second run finds
    // itself logged in, `/login` redirects to the app, and a script that goes
    // looking for an email field finds nothing.
    //
    // That failure is not hypothetical and it is not loud in the right way:
    // the review comes back inconclusive with a login error, which reads like
    // a broken login rather than a session that was already fine. Worse, a run
    // that never swept anything reports zero findings, and zero findings from
    // a sweep that did not happen looks exactly like a clean page.
    if (auth.alreadyIn !== undefined) {
      await driver.goto(this.opts.url as string);
      const already = await runSteps({
        driver,
        steps: [{ expect: auth.alreadyIn, timeoutMs: 2_000, label: 'an existing session' }],
        redactor,
      });
      if (already.ok) return;
    }

    const result = await runSteps({ driver, steps: auth.steps, redactor });
    if (!result.ok) {
      throw new ConfigError(
        redactor.scrub(
          `could not reach the authenticated surface: the login failed at "${result.stage ?? 'an unnamed step'}"` +
            `${result.detail === undefined ? '' : ` — ${result.detail}`}. ` +
            'Nothing was swept, because sweeping a login page and reporting it clean would be worse than saying so.',
        ),
      );
    }
  }

  /**
   * Phase 5, driven rather than trusted.
   *
   * Runs AFTER the sweep, not before, and the ordering is load-bearing: the
   * sweep re-navigates before every single press, so a journey driven first
   * would be wiped by the first control it measured. A journey that fails
   * still returns a verdict rather than throwing — a broken call to action is
   * a finding about the app, not a failure of the review.
   */
  private async driveJourney(
    driver: UiDriver,
    redactor: Redactor,
  ): Promise<ProveReport['journey']> {
    const journey = this.opts.journey;
    if (journey === undefined) return undefined;

    const result = await runSteps({ driver, steps: journey.steps, redactor });
    if (result.ok) return { name: journey.name, verdict: 'proven' };
    return {
      name: journey.name,
      verdict: 'failed',
      ...(result.stage !== undefined ? { stage: redactor.scrub(result.stage) } : {}),
      ...(result.detail !== undefined ? { detail: redactor.scrub(result.detail) } : {}),
    };
  }

  /** Read a proof report someone else produced. */
  private ingest(): ProveReport {
    if (this.opts.reportPath === undefined) {
      throw new ConfigError(
        'the prove backend needs either prove.url (drive a browser) or prove.reportPath ' +
          '(ingest a report someone else produced); neither is configured',
      );
    }
    const abs = path.isAbsolute(this.opts.reportPath)
      ? this.opts.reportPath
      : path.join(this.opts.repoRoot, this.opts.reportPath);

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      throw new ConfigError(
        `prove backend could not read a proof report at ${abs}: ${(err as Error).message}. ` +
          'Drive the UI first (prove-every-action), then point gauntlet at what it wrote.',
      );
    }

    const parsed = ProveReportSchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new ConfigError(
        `proof report at ${abs} is invalid: ${first ? `${first.path.join('.') || '(root)'}: ${first.message}` : 'unknown error'}`,
      );
    }

    return parsed.data;
  }
}
