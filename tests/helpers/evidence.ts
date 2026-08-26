/**
 * Test-side narrowing for the evidence union.
 *
 * Every finding in the pre-existing suites comes from a code-reading backend,
 * so its evidence is source-anchored. Rather than sprinkle casts (which would
 * silently keep passing if a backend ever started emitting runtime evidence by
 * mistake), these throw — a wrong kind fails the test loudly.
 */
import {
  isRuntimeEvidence,
  type Evidence,
  type RuntimeEvidence,
  type SourceEvidence,
} from '../../src/core/schema.js';

export function src(e: Evidence | undefined): SourceEvidence {
  if (e === undefined) throw new Error('expected evidence, got undefined');
  if (isRuntimeEvidence(e)) throw new Error(`expected source evidence, got runtime (${e.route} ${e.name})`);
  return e;
}

export function rt(e: Evidence | undefined): RuntimeEvidence {
  if (e === undefined) throw new Error('expected evidence, got undefined');
  if (!isRuntimeEvidence(e)) throw new Error(`expected runtime evidence, got source (${e.file})`);
  return e;
}
