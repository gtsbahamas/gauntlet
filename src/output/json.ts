/**
 * Machine-readable JSON is the public output contract. Terminal text is a
 * presentation layer over this, never the other way around.
 */
import { ReportSchema, type Report } from '../core/schema.js';

export function toJson(report: Report, pretty = true): string {
  // Validate on the way out: a report that does not satisfy its own published
  // schema is a bug we want to hear about here, not in a consumer's parser.
  const validated = ReportSchema.parse(report);
  return JSON.stringify(validated, null, pretty ? 2 : 0);
}
