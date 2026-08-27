/**
 * Which oracles a configuration turns into.
 *
 * The order is fixed and deliberate: cheapest and most decisive first. Import
 * resolution needs no build and no test run, and it closes the single largest
 * hole in AI-generated code — a confidently-called API that does not exist.
 * Typecheck comes next because a repository that does not compile makes every
 * later answer suspect. Coverage runs last because it is the only one that
 * executes the test suite.
 */
import type { CodeOracle } from '../oracle.js';
import type { GauntletConfig } from '../../core/policy.js';
import { ResolveOracle } from './resolve.js';
import { BuildOracle } from './build.js';
import { CoverageOracle } from './coverage.js';

const ORDER = ['resolve', 'build', 'coverage'] as const;
export type OracleName = (typeof ORDER)[number];

export function oraclesFromConfig(cfg: NonNullable<GauntletConfig['verify']> | object): CodeOracle[] {
  const c = cfg as NonNullable<GauntletConfig['verify']>;
  // Omitted means all of them. A verify backend quietly running one check would
  // report clean on the two it never made.
  const enabled = new Set<OracleName>(c?.oracles ?? ORDER);
  const out: CodeOracle[] = [];
  for (const name of ORDER) {
    if (!enabled.has(name)) continue;
    if (name === 'resolve') out.push(new ResolveOracle(c?.resolve ?? {}));
    if (name === 'build') out.push(new BuildOracle(c?.build ?? {}));
    if (name === 'coverage') out.push(new CoverageOracle(c?.coverage ?? {}));
  }
  return out;
}
