/**
 * Finding identity — the piece the whole product rests on.
 *
 * We never hash the reviewer's prose. The same model phrases the same issue
 * differently on every run, so a prose-derived fingerprint does not reproduce,
 * which means memory misses, which means the cross-checkpoint nagging that
 * Gauntlet exists to kill comes straight back.
 *
 * Two levels:
 *   id           the logical issue. No line numbers, no prose. Survives inserted
 *                lines, reformatting, renamed files and moved functions.
 *   occurrenceId this instance of it: logical id + current path + current range.
 *                Two copies of the same defect are one logical finding with two
 *                occurrences.
 *
 * Identity confidence degrades explicitly rather than silently:
 *   high    structural anchor found: path-free identity (survives file rename)
 *   medium  no structural anchor: path joins the identity (documented fallback)
 *   low     no anchor and a thin snippet: location joins it too, so a weak
 *           identity creates a NEW finding instead of inheriting someone else's
 *           dismissal.
 */
import { createHash } from 'node:crypto';
import type { Evidence, RuntimeEvidence } from './schema.js';
import { isRuntimeEvidence } from './schema.js';

export type IdentityConfidence = 'high' | 'medium' | 'low';

export interface Identity {
  id: string;
  occurrenceId: string;
  ruleFamily: string;
  structuralAnchor: string | null;
  confidence: IdentityConfidence;
}

export interface IdentityInput {
  type: string;
  ruleId?: string | undefined;
  evidence: Evidence;
  fileContent?: string | undefined;
  /**
   * Whether this backend's ruleIds are stable across runs. A static analyzer's
   * `no-unused-vars` is; a model's invented `security/sql-injection-string-
   * interpolation` is not — the same model called the same defect
   * `security/sql-injection` on the next run. Defaults to false.
   */
  ruleIdsAreStable?: boolean | undefined;
}

const MIN_STRONG_ANCHOR_CHARS = 24;
/**
 * Below this, an accessible name is too generic to identify a promise — "Go",
 * "OK", "+" appear many times on one route and would merge into one finding.
 */
const MIN_RUNTIME_NAME_CHARS = 3;

function hash(parts: string[]): string {
  const h = createHash('sha256');
  for (const p of parts) {
    h.update(p);
    h.update(' ');
  }
  return h.digest('hex').slice(0, 16);
}

/**
 * The rule family that identity is keyed on.
 *
 * A model-supplied ruleId is DISCARDED here, deliberately. It looks structured,
 * but it is generated text: measured on a live Claude CLI run, the same defect
 * with byte-identical evidence came back as
 * `security/sql-injection-string-interpolation` on one run and
 * `security/sql-injection` on the next. Feeding that into the hash reintroduces
 * exactly the instability that banning the prose `claim` was meant to remove,
 * and a dismissal recorded on Monday stops matching on Tuesday.
 */
export function normalizeRuleFamily(type: string, ruleId?: string, ruleIdsAreStable = false): string {
  if (ruleIdsAreStable && ruleId && ruleId.trim() !== '') {
    return ruleId.trim().toLowerCase().replace(/\s+/g, '-');
  }
  const t = type
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `llm/${t === '' ? 'general' : t}-general`;
}

/**
 * Collapse the snippet to one whitespace-normalized line. Collapsing across
 * newlines is deliberate: reflowing an argument list across three lines is a
 * formatting change, not a different defect.
 */
export function snippetAnchor(snippet: string): string {
  return snippet
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l !== '')
    .join(' ')
    .toLowerCase();
}

const DECL_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+\*?([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\(|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:public|private|protected|static|async|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/,
  /^\s*def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/,
  /^\s*(?:pub\s+)?fn\s+([A-Za-z_][\w]*)\s*[(<]/,
];

const CONTAINER_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:pub\s+)?(?:struct|impl|trait)\s+([A-Za-z_$][\w$]*)/,
  /^\s*type\s+([A-Za-z_$][\w$]*)\s+struct\b/,
];

const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'do']);

/**
 * Nearest enclosing declaration at or above `line`, qualified by its container
 * when one is found further up. Text-based on purpose: a real AST for every
 * language Gauntlet might review is not a v1 dependency budget.
 */
export function findStructuralAnchor(content: string, line: number): string | null {
  const lines = content.split('\n');
  const from = Math.min(Math.max(line, 1), lines.length) - 1;

  let symbol: string | null = null;
  let symbolIndex = -1;
  for (let i = from; i >= 0 && symbol === null; i--) {
    const text = lines[i]!;
    for (const re of DECL_PATTERNS) {
      const m = re.exec(text);
      if (m?.[1] !== undefined && !CONTROL_KEYWORDS.has(m[1])) {
        symbol = m[1];
        symbolIndex = i;
        break;
      }
    }
  }
  if (symbol === null) return null;

  for (let i = symbolIndex - 1; i >= 0; i--) {
    const text = lines[i]!;
    for (const re of CONTAINER_PATTERNS) {
      const m = re.exec(text);
      if (m?.[1] !== undefined && m[1] !== symbol) return `${m[1]}.${symbol}`;
    }
  }
  return symbol;
}

/**
 * Identity for a finding measured in a running app.
 *
 * Keyed on the PROMISE, never on where the promise landed: route + role +
 * accessible name + effect class. Coordinates are deliberately excluded, and
 * that exclusion is the entire point. The defect this represents is usually
 * "the effect rendered somewhere the user could not see it", so the y-position
 * is the thing most likely to change between runs — a viewport resize, a font
 * swap, an ad slot, one extra paragraph above it. Hashing the measurement would
 * mean a dismissal recorded on a laptop stops matching on a monitor.
 *
 * The accessible name IS in the identity, on purpose. Rename "Open Calculator"
 * to "Show pricing" and it is a different promise to the user, so it should be
 * a new finding rather than silently inherit the old one's dismissal.
 *
 * Degradation is explicit, same discipline as the source path:
 *   high    a real accessible name — the control says what it does
 *   medium  a thin or absent name (icon-only button): the selector joins the
 *           identity, so it is pinned to this instance rather than merging with
 *           every other unnamed button on the route
 */
function runtimeIdentity(ruleFamily: string, ev: RuntimeEvidence): Identity {
  const name = ev.name.replace(/\s+/g, ' ').trim().toLowerCase();
  const strongName = name.length >= MIN_RUNTIME_NAME_CHARS;

  const parts = [
    'v1',
    ruleFamily,
    'rt',
    `route:${ev.route}`,
    `role:${ev.role.toLowerCase()}`,
    `name:${name}`,
    `effect:${ev.effectClass}`,
  ];
  if (!strongName) parts.push(`sel:${ev.selector}`);

  const id = `f_${hash(parts)}`;
  return {
    id,
    // The occurrence is the control on this route. Not the measurement: two runs
    // of the same broken button are one occurrence measured twice, and treating
    // them as two would double-count in every report.
    occurrenceId: `o_${hash([id, ev.route, ev.selector])}`,
    ruleFamily,
    structuralAnchor: null,
    confidence: strongName ? 'high' : 'medium',
  };
}

export function computeIdentity(input: IdentityInput): Identity {
  const ruleFamily = normalizeRuleFamily(input.type, input.ruleId, input.ruleIdsAreStable ?? false);

  if (isRuntimeEvidence(input.evidence)) return runtimeIdentity(ruleFamily, input.evidence);
  const ev = input.evidence;

  const anchor = snippetAnchor(ev.snippet);
  const structural =
    input.fileContent !== undefined ? findStructuralAnchor(input.fileContent, ev.startLine) : null;

  let confidence: IdentityConfidence;
  let parts: string[];

  if (structural !== null) {
    confidence = 'high';
    parts = ['v1', ruleFamily, `sym:${structural}`, `snip:${anchor}`];
  } else if (anchor.length >= MIN_STRONG_ANCHOR_CHARS) {
    confidence = 'medium';
    parts = ['v1', ruleFamily, `path:${ev.file}`, `snip:${anchor}`];
  } else {
    // Too thin to be sure this is "the same issue" as anything else. Pin it to
    // its location so it becomes a new finding rather than inheriting a verdict.
    confidence = 'low';
    parts = [
      'v1',
      ruleFamily,
      `path:${ev.file}`,
      `snip:${anchor}`,
      `loc:${ev.startLine}-${ev.endLine}`,
    ];
  }

  const id = `f_${hash(parts)}`;
  const occurrenceId = `o_${hash([id, ev.file, String(ev.startLine), String(ev.endLine)])}`;

  return { id, occurrenceId, ruleFamily, structuralAnchor: structural, confidence };
}
