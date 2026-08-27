/**
 * The resolve oracle: does the thing this code imports actually exist?
 *
 * This is the cheapest question in a repository and the one AI-generated code
 * gets wrong most often. A model writes `import { createClient } from
 * '@supabase/supabase-js'` in a project where the package was never installed,
 * calls a named export that moved between major versions, or imports
 * `./utils/format` when the file on disk is `./utils/formatting`. A second
 * model asked to review that code reads the same specifier, recognizes the same
 * familiar library name, and agrees it is fine. The hallucination survives
 * review because the reviewer shares the prior that produced it.
 *
 * Resolution is not an opinion. Either `node_modules/@supabase/supabase-js` is
 * on disk or it is not; either the package's `exports` map exposes the subpath
 * or it forbids it. This oracle answers with the filesystem, which is why the
 * verify backend can declare `ruleIdsAreStable` and mean it.
 *
 * Its standing bias is toward silence. A false "this module does not exist"
 * gets the whole tool switched off, and a switched-off tool catches nothing at
 * all — so every construct this file cannot decide lands in `unchecked` with
 * its reason rather than in a finding. Under-reporting into `unchecked` is a
 * cost. A false FAIL is a loss. The one thing it may never do is stay quiet
 * about the gap: `unchecked` is what stops "I could not look" from arriving as
 * "there was nothing there".
 *
 * It never `import()`s the target. Resolving a package by importing it runs
 * that package's top-level code, and a reviewer that executes the code it is
 * reviewing is a supply-chain attack waiting for a pre-commit hook to fire.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, isBuiltin } from 'node:module';
import { globToRegExp } from '../../core/context.js';
import type { CodeOracle, OracleContext, OracleResult, Unchecked } from '../oracle.js';
import type { RawFinding } from '../../core/schema.js';

export interface ResolveOracleOptions {
  /**
   * Module specifiers to accept without resolving — a bundler alias, a virtual
   * module, anything that exists only at build time. `*` is a wildcard, so
   * `virtual:*` covers a family. Everything skipped is NAMED in `unchecked`:
   * an ignore that silently passed would be the same false clean this oracle
   * exists to prevent, just spelled in configuration.
   */
  ignore?: readonly string[] | undefined;
}

const RULE_UNKNOWN_MODULE = 'resolve/unknown-module';
const RULE_UNKNOWN_PATH = 'resolve/unknown-path';
const RULE_UNKNOWN_EXPORT = 'resolve/unknown-export';
const RULE_FORBIDDEN_SUBPATH = 'resolve/forbidden-subpath';

/** Files this oracle reads for import statements. */
const SCANNED = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);

/**
 * Extensions that carry imports in a syntax this oracle does not parse. Named
 * rather than ignored: a repository that is mostly `.vue` and gets a silent
 * clean from an oracle that read none of it has been told something false.
 */
const UNPARSED = new Set(['.vue', '.svelte', '.astro', '.mdx', '.marko']);

/** Probed when a specifier has no extension, in TypeScript's own preference order. */
const EXTENSIONLESS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'];

/**
 * TypeScript's `.js`-means-`.ts` rule. Under `moduleResolution: NodeNext` the
 * emitted specifier is what you write, so correct TS source imports `./x.js`
 * while only `./x.ts` exists on disk. An oracle that missed this would report
 * every file in a NodeNext codebase — this repository included.
 */
const REWRITTEN: Record<string, string[]> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
};

const INDEX_NAMES = ['index.ts', 'index.tsx', 'index.d.ts', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs'];

/**
 * npm's own name grammar, loosened to accept the legacy uppercase names that
 * predate it. A specifier whose head is not a package name at all — `@/lib/db`,
 * `~/components`, `virtual:routes` — is a build-time alias, and calling it a
 * missing package would fire on every Next.js repository in existence.
 */
const PACKAGE_NAME = /^(?:@[\w.-]+\/)?[\w.-]+$/;

/**
 * Specifiers a framework's build step supplies, which are absent from
 * node_modules by design.
 *
 * Deliberately short, and every entry is here because it was measured rather
 * than remembered. `server-only` produced 64 findings against shipsafe-web on
 * 2026-08-26: it appears in neither package.json nor node_modules, and the app
 * builds and deploys anyway, because Next.js rewrites it to
 * `next/dist/compiled/server-only` inside its own bundler config. Every one of
 * those 64 would have been a confident, well-formatted, wrong finding on a
 * line that has worked in production for months — which is how a review tool
 * gets switched off in an afternoon.
 *
 * The list is not meant to grow into a framework registry. `verify.resolve.ignore`
 * is the extension point; this covers the cases so common that requiring every
 * user to discover the option first would waste the discovery.
 */
const FRAMEWORK_VIRTUAL: RegExp[] = [
  /** Next.js poison pills, aliased inside its bundler. */
  /^(?:server-only|client-only)$/,
  /** The Vite plugin convention: `virtual:pwa-register`, `virtual:icons/...`. */
  /^virtual:/,
  /** Astro's generated modules: `astro:content`, `astro:assets`. */
  /^astro:/,
  /** SvelteKit's generated modules. */
  /^\$(?:app|env)\//,
  /** Bun's builtins, which stand to Bun as `node:` does to Node. */
  /^bun:/,
];

/** Statement keywords that mean `export` is a declaration, not a re-export. */
const DECLARATION_HEADS = new Set([
  'const', 'let', 'var', 'function', 'class', 'interface', 'enum', 'namespace',
  'abstract', 'declare', 'async', 'default', 'module', 'import',
]);

// ---------------------------------------------------------------------------
// Masking: everything that is not code, blanked in place
// ---------------------------------------------------------------------------

/**
 * Replace the contents of comments, strings, templates and regex literals with
 * spaces, preserving length and every newline so that an offset in the mask is
 * the same offset in the source.
 *
 * The alternative — running import regexes over raw source — reports the
 * contents of `// import { gone } from './removed'` as a live import, and a
 * finding about a commented-out line is exactly the kind of confident nonsense
 * that gets a reviewer disabled. Quotes and delimiters survive so their
 * positions still mark where a specifier begins; the specifier itself is then
 * sliced out of the RAW text at those offsets.
 */
export function maskNonCode(src: string): string {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  let prevChar = '';
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };

  while (i < n) {
    const c = src[i]!;
    const c2 = i + 1 < n ? src[i + 1]! : '';

    if (c === '/' && c2 === '/') {
      let j = i + 2;
      while (j < n && src[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && c2 === '*') {
      let j = i + 2;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++;
      j = Math.min(n, j + 2);
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        const d = src[j]!;
        if (d === '\\') {
          j += 2;
          continue;
        }
        // An unterminated quote is a syntax error, but it must not be allowed
        // to swallow the rest of the file: that turns one broken line into
        // "this file has no imports", which reads as clean.
        if (d === c || d === '\n') break;
        j++;
      }
      blank(i + 1, j);
      i = Math.min(j + 1, n);
      prevChar = 'x';
      continue;
    }
    if (c === '`') {
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        const d = src[j]!;
        if (d === '\\') {
          j += 2;
          continue;
        }
        if (depth === 0 && d === '`') break;
        if (d === '$' && src[j + 1] === '{') {
          depth++;
          j += 2;
          continue;
        }
        if (depth > 0 && d === '}') {
          depth--;
          j++;
          continue;
        }
        j++;
      }
      // Interpolations are blanked with the rest. `${await import(x)}` is thus
      // invisible here, which loses a specifier rather than inventing one.
      blank(i + 1, j);
      i = Math.min(j + 1, n);
      prevChar = 'x';
      continue;
    }
    if (c === '/' && regexCanStartAfter(src, i, prevChar)) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const d = src[j]!;
        if (d === '\\') {
          j += 2;
          continue;
        }
        if (d === '\n') break;
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
        j++;
      }
      blank(i + 1, j);
      i = Math.min(j + 1, n);
      prevChar = 'x';
      continue;
    }

    if (!/\s/.test(c)) prevChar = c;
    i++;
  }
  return out.join('');
}

const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
]);

/**
 * The `/` ambiguity: division or the start of a regex literal. Getting it
 * backwards on `/require\('x'\)/` would treat the escaped quotes as a string
 * and desynchronize the mask for the rest of the file, so it is worth the
 * standard lookbehind rather than hoping regexes are rare.
 */
function regexCanStartAfter(src: string, at: number, prevChar: string): boolean {
  if (prevChar === '') return true;
  if ('=(,:[!&|?{};+-*%~^<>'.includes(prevChar)) return true;
  let j = at - 1;
  while (j >= 0 && /\s/.test(src[j]!)) j--;
  let end = j + 1;
  while (j >= 0 && /[\w$]/.test(src[j]!)) j--;
  return REGEX_KEYWORDS.has(src.slice(j + 1, end));
}

// ---------------------------------------------------------------------------
// Statement scanning
// ---------------------------------------------------------------------------

export interface Stmt {
  kind: 'import' | 'export' | 'require' | 'dynamic';
  /** The literal specifier, or '' when the argument was not a literal. */
  spec: string;
  literal: boolean;
  /** Raw text between the keyword and `from`: `{ a, b as c }`, `* as ns`, `type { T }`. */
  clause: string;
  typeOnly: boolean;
  startOffset: number;
  endOffset: number;
}

const KEYWORD = /\b(import|export|require)\b/g;
const CLAUSE_CHAR = /[A-Za-z0-9_$*,{}\s]/;

/**
 * Find every static module specifier in a masked source.
 *
 * Hand-written rather than regex-per-form because the tempting regex —
 * `/(import|export)[\s\S]*?from\s*['"]([^'"]+)/` — walks straight past the end
 * of `export class A {}` and attaches the NEXT statement's specifier to it,
 * producing a finding whose line numbers point at innocent code. The clause
 * here is constrained to the characters an import clause may actually contain,
 * and once a brace group closes the only legal continuation is `from`.
 */
export function scanStatements(masked: string, raw: string): Stmt[] {
  const out: Stmt[] = [];
  KEYWORD.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = KEYWORD.exec(masked)) !== null) {
    const kw = m[1] as 'import' | 'export' | 'require';
    const start = m.index;
    // `foo.import` and `obj?.require` are property accesses, not statements.
    let p = start - 1;
    while (p >= 0 && /\s/.test(masked[p]!)) p--;
    const prev = p >= 0 ? masked[p]! : '';
    if (prev === '.' || prev === '?') continue;

    const stmt = kw === 'require'
      ? parseCallForm(masked, raw, start, 'require', 'require')
      : parseImportExport(masked, raw, start, kw);
    if (stmt !== null) out.push(stmt);
  }
  return out;
}

function skipSpace(s: string, i: number): number {
  let j = i;
  while (j < s.length && /\s/.test(s[j]!)) j++;
  return j;
}

function isWordEdge(s: string, at: number, end: number): boolean {
  const before = at > 0 ? s[at - 1]! : ' ';
  const after = end < s.length ? s[end]! : ' ';
  return !/[\w$]/.test(before) && !/[\w$]/.test(after);
}

/** `require('x')` and `import('x')` share a shape: keyword, paren, literal. */
function parseCallForm(
  masked: string,
  raw: string,
  start: number,
  keyword: string,
  kind: 'require' | 'dynamic',
): Stmt | null {
  let i = skipSpace(masked, start + keyword.length);
  if (masked[i] !== '(') return null;
  i = skipSpace(masked, i + 1);
  const q = masked[i];
  if (q !== "'" && q !== '"') {
    // `require(name)` / `import(`${dir}/x`)`. There is nothing here to resolve,
    // and guessing at a runtime value is how a resolver invents a defect.
    return { kind, spec: '', literal: false, clause: '', typeOnly: false, startOffset: start, endOffset: i };
  }
  const close = masked.indexOf(q, i + 1);
  if (close < 0) return null;
  return {
    kind,
    spec: raw.slice(i + 1, close),
    literal: true,
    clause: '',
    typeOnly: false,
    startOffset: start,
    endOffset: close + 1,
  };
}

function parseImportExport(
  masked: string,
  raw: string,
  start: number,
  kw: 'import' | 'export',
): Stmt | null {
  let i = skipSpace(masked, start + kw.length);
  if (i >= masked.length) return null;
  const c = masked[i]!;

  if (kw === 'import' && c === '(') return parseCallForm(masked, raw, start, 'import', 'dynamic');
  // `import.meta.url` — a property access on a keyword, nothing to resolve.
  if (c === '.') return null;

  if (c === "'" || c === '"') {
    if (kw !== 'import') return null;
    const close = masked.indexOf(c, i + 1);
    if (close < 0) return null;
    return {
      kind: 'import',
      spec: raw.slice(i + 1, close),
      literal: true,
      clause: '',
      typeOnly: false,
      startOffset: start,
      endOffset: close + 1,
    };
  }

  // The first word settles whether this can be a re-export at all.
  let w = i;
  while (w < masked.length && /[\w$]/.test(masked[w]!)) w++;
  let head = masked.slice(i, w);
  let typeOnly = false;
  if (head === 'type') {
    typeOnly = true;
    const after = skipSpace(masked, w);
    let w2 = after;
    while (w2 < masked.length && /[\w$]/.test(masked[w2]!)) w2++;
    head = masked.slice(after, w2);
  }
  if (DECLARATION_HEADS.has(head)) return null;

  const clauseStart = i;
  let depth = 0;
  let sawCloseBrace = false;
  let fromAt = -1;
  const limit = Math.min(masked.length, i + 8192);
  let j = i;
  while (j < limit) {
    const ch = masked[j]!;
    if (sawCloseBrace && !/\s/.test(ch)) {
      // `export { a }` followed by an unrelated statement must not reach
      // forward and adopt that statement's specifier.
      if (masked.startsWith('from', j) && isWordEdge(masked, j, j + 4)) fromAt = j;
      break;
    }
    if (ch === '{') {
      if (depth > 0) return null;
      depth++;
      j++;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth !== 0) return null;
      sawCloseBrace = true;
      j++;
      continue;
    }
    if (depth === 0 && masked.startsWith('from', j) && isWordEdge(masked, j, j + 4)) {
      fromAt = j;
      break;
    }
    if (!CLAUSE_CHAR.test(ch)) return null;
    j++;
  }
  if (fromAt < 0) return null;

  let k = skipSpace(masked, fromAt + 4);
  const q = masked[k];
  if (q !== "'" && q !== '"') return null;
  const close = masked.indexOf(q, k + 1);
  if (close < 0) return null;

  return {
    kind: kw,
    spec: raw.slice(k + 1, close),
    literal: true,
    // From the MASK, not the raw text. The specifier has to come from the raw
    // source because it lives inside a string the mask blanked — but the clause
    // is code, and taking it raw drags any comment sitting between two members
    // along with it. zod 4.1 ships exactly that: a `export type { ... }` whose
    // members are separated by `/** @deprecated */` lines. Parsed raw, the
    // clause is unreadable and the export list of every `import { z } from
    // 'zod'` in this repository silently opens.
    clause: masked.slice(clauseStart, fromAt).trim(),
    typeOnly,
    startOffset: start,
    endOffset: close + 1,
  };
}

/**
 * The names an import clause pulls out of the module, left-hand side only.
 *
 * Returns an empty list — check nothing — the moment a member is a shape this
 * function does not fully understand. `import { x as "str-name" }` is legal and
 * rare; treating an unparsed member as absent would invent a defect.
 */
export function namedImportsOf(clause: string): string[] {
  const open = clause.indexOf('{');
  if (open < 0) return [];
  const close = clause.lastIndexOf('}');
  if (close < open) return [];
  const names: string[] = [];
  for (const part of clause.slice(open + 1, close).split(',')) {
    const p = part.trim().replace(/^type\s+/, '');
    if (p === '') continue;
    const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+[A-Za-z_$][\w$]*)?$/.exec(p);
    if (m === null) return [];
    names.push(m[1]!);
  }
  return names;
}

/** The names a `export { ... }` clause publishes: the `as` target when there is one. */
function exportedNamesOf(clause: string): string[] | null {
  const open = clause.indexOf('{');
  if (open < 0) return null;
  const close = clause.lastIndexOf('}');
  if (close < open) return null;
  const names: string[] = [];
  for (const part of clause.slice(open + 1, close).split(',')) {
    const p = part.trim().replace(/^type\s+/, '');
    if (p === '') continue;
    const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(p);
    if (m === null) return null;
    names.push(m[2] ?? m[1]!);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Filesystem helpers, all cached: a monorepo asks the same questions thousands
// of times and `statSync` on a cold APFS tree is not free.
// ---------------------------------------------------------------------------

const fileCache = new Map<string, boolean>();
function isFile(p: string): boolean {
  const hit = fileCache.get(p);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    ok = fs.statSync(p).isFile();
  } catch {
    ok = false;
  }
  fileCache.set(p, ok);
  return ok;
}

const dirCache = new Map<string, boolean>();
function isDir(p: string): boolean {
  const hit = dirCache.get(p);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    ok = fs.statSync(p).isDirectory();
  } catch {
    ok = false;
  }
  dirCache.set(p, ok);
  return ok;
}

/**
 * Blank the comments out of JSON-with-comments, in place.
 *
 * `package.json` is strict JSON, but `tsconfig.json` is not, and every
 * TypeScript project has one — the compiler has always accepted line comments,
 * block comments and trailing commas there, and the file `tsc --init` generates
 * is full of them. A `JSON.parse` that throws on the project's own tsconfig takes
 * every `paths` alias with it, which turns `@/lib/db` back into an uninstalled
 * package and this oracle back into a false-alarm machine.
 */
export function stripJsonComments(raw: string): string {
  const out = raw.split('');
  const n = raw.length;
  let i = 0;
  while (i < n) {
    const c = raw[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < n) {
        if (raw[j] === '\\') {
          j += 2;
          continue;
        }
        if (raw[j] === '"') break;
        j++;
      }
      i = Math.min(j + 1, n);
      continue;
    }
    if (c === '/' && raw[i + 1] === '/') {
      let j = i + 2;
      while (j < n && raw[j] !== '\n') j++;
      for (let k = i; k < j; k++) out[k] = ' ';
      i = j;
      continue;
    }
    if (c === '/' && raw[i + 1] === '*') {
      let j = i + 2;
      while (j < n && !(raw[j] === '*' && raw[j + 1] === '/')) j++;
      j = Math.min(n, j + 2);
      for (let k = i; k < j; k++) if (out[k] !== '\n') out[k] = ' ';
      i = j;
      continue;
    }
    i++;
  }
  return out.join('');
}

const jsonCache = new Map<string, Record<string, unknown> | null>();
function readJsonc(p: string): Record<string, unknown> | null {
  const hit = jsonCache.get(p);
  if (hit !== undefined) return hit;
  let value: Record<string, unknown> | null = null;
  try {
    const text = stripJsonComments(fs.readFileSync(p, 'utf8')).replace(/,(\s*[}\]])/g, '$1');
    const parsed: unknown = JSON.parse(text);
    value = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    value = null;
  }
  jsonCache.set(p, value);
  return value;
}

// ---------------------------------------------------------------------------
// Relative and alias path resolution
// ---------------------------------------------------------------------------

/** Every on-disk file a specifier could mean, in TypeScript's preference order. */
function pathCandidates(base: string): string[] {
  const out: string[] = [];
  const ext = path.extname(base);
  if (ext !== '') {
    out.push(base);
    for (const alt of REWRITTEN[ext] ?? []) out.push(base.slice(0, -ext.length) + alt);
  }
  if (!SCANNED.has(ext) && ext !== '.json') {
    // `./version-1.2` has an "extension" of `.2`. Probing the extensionless
    // candidates anyway costs a few stats and avoids calling a real file absent.
    for (const e of EXTENSIONLESS) out.push(base + e);
  }
  for (const name of INDEX_NAMES) out.push(path.join(base, name));
  return out;
}

/**
 * Declaration files first.
 *
 * Used only when following a re-export chain to build an export list, where the
 * `.d.ts` is the authoritative statement of what a module publishes and the
 * `.js` beside it usually is not. Measured against zod 4.1: its types entry
 * re-exports from `./v4/classic/external.cjs`, and resolving that to the
 * shipped CommonJS file — which assigns onto `exports` — opens the list and
 * loses the check for every `import { z } from 'zod'` in this repository. The
 * `.d.cts` next to it closes it.
 */
function resolveTypesFirst(base: string): string | null {
  const ext = path.extname(base);
  for (const alt of TYPE_FIRST[ext] ?? []) {
    const p = base.slice(0, -ext.length) + alt;
    if (isFile(p)) return p;
  }
  if (ext === '' || !SCANNED.has(ext)) {
    for (const e of ['.d.ts', '.d.mts', '.d.cts']) if (isFile(base + e)) return base + e;
    for (const n of ['index.d.ts', 'index.d.mts', 'index.d.cts']) {
      const p = path.join(base, n);
      if (isFile(p)) return p;
    }
  }
  return resolveFileish(base);
}

const TYPE_FIRST: Record<string, string[]> = {
  '.js': ['.d.ts', '.ts', '.tsx'],
  '.jsx': ['.d.ts', '.tsx'],
  '.mjs': ['.d.mts', '.mts'],
  '.cjs': ['.d.cts', '.cts'],
};

function resolveFileish(base: string): string | null {
  for (const c of pathCandidates(base)) if (isFile(c)) return c;
  if (isDir(base)) {
    const pkg = readJsonc(path.join(base, 'package.json'));
    for (const field of ['types', 'typings', 'main', 'module']) {
      const v = pkg?.[field];
      if (typeof v !== 'string') continue;
      const target = path.resolve(base, v);
      if (isFile(target)) return target;
      const probed = resolveFileish(target);
      if (probed !== null) return probed;
    }
  }
  return null;
}

interface TsAliases {
  baseDir: string;
  paths: Record<string, string[]>;
  /** The directory the config lives in — the root its include/exclude are relative to. */
  configDir: string;
  include: string[];
  exclude: string[];
}

/** TypeScript's own defaults when a config names no `exclude`. */
const DEFAULT_TS_EXCLUDE = ['node_modules', 'bower_components', 'jspm_packages'];

/**
 * Does the tsconfig that defines these aliases actually govern this file?
 *
 * Using a config's `paths` while ignoring its `include`/`exclude` is using half
 * a configuration. Measured against shipsafe-web on 2026-08-26: nine findings
 * fired on `packages/safe-auth/scaffold/**`, template files copied into a user's
 * project later, which the root tsconfig excludes by name. Their `@/lib/...`
 * imports are meant to resolve in the DESTINATION repository, and TypeScript
 * itself says nothing about them because they are not in the program. Neither
 * should this.
 */
function inTsScope(cfg: TsAliases, importer: string): boolean {
  const rel = path.relative(cfg.configDir, importer).split(path.sep).join('/');
  if (rel === '' || rel.startsWith('../')) return false;
  const matches = (pattern: string): boolean =>
    globToRegExp(pattern).test(rel) || globToRegExp(`${pattern}/**`).test(rel);
  if (cfg.exclude.some(matches)) return false;
  // No `include` means TypeScript takes everything under the config directory.
  return cfg.include.length === 0 || cfg.include.some(matches);
}

const aliasCache = new Map<string, TsAliases | null>();

/**
 * `compilerOptions.paths`, read from the nearest tsconfig/jsconfig.
 *
 * Without this, `@/lib/db` — the single most common specifier shape in a
 * Next.js codebase — is a bare specifier whose package is not installed, and
 * this oracle would open with a finding on every file of every app-router
 * project. That is the false-FAIL scenario the whole design is arranged to
 * avoid, so alias resolution is not a nicety here; it is load-bearing.
 */
function loadAliases(dir: string, repoRoot: string): TsAliases | null {
  const hit = aliasCache.get(dir);
  if (hit !== undefined) return hit;
  let found: TsAliases | null = null;
  let cur = dir;
  const root = path.resolve(repoRoot);
  for (;;) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const p = path.join(cur, name);
      if (!isFile(p)) continue;
      const cfg = readConfigChain(p, 0);
      if (cfg !== null) {
        found = cfg;
        break;
      }
    }
    if (found !== null) break;
    if (cur === root) break;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  aliasCache.set(dir, found);
  return found;
}

function stringList(v: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(v)) return fallback;
  return v.filter((x): x is string => typeof x === 'string');
}

function readConfigChain(file: string, depth: number): TsAliases | null {
  if (depth > 3) return null;
  const json = readJsonc(file);
  if (json === null) return null;
  const co = json['compilerOptions'];
  const opts = typeof co === 'object' && co !== null ? (co as Record<string, unknown>) : {};
  const rawPaths = opts['paths'];
  if (typeof rawPaths === 'object' && rawPaths !== null) {
    const paths: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(rawPaths as Record<string, unknown>)) {
      if (Array.isArray(v)) paths[k] = v.filter((x): x is string => typeof x === 'string');
    }
    const baseUrl = opts['baseUrl'];
    // TS 4.4 dropped the baseUrl requirement: without one, targets are relative
    // to the config that declares them.
    const baseDir = typeof baseUrl === 'string'
      ? path.resolve(path.dirname(file), baseUrl)
      : path.dirname(file);
    if (Object.keys(paths).length > 0) {
      return {
        baseDir,
        paths,
        configDir: path.dirname(file),
        include: stringList(json['include']),
        exclude: stringList(json['exclude'], DEFAULT_TS_EXCLUDE),
      };
    }
  }
  const ext = json['extends'];
  if (typeof ext === 'string') {
    const target = ext.startsWith('.')
      ? path.resolve(path.dirname(file), ext)
      : null;
    if (target !== null) {
      const withExt = isFile(target) ? target : `${target}.json`;
      if (isFile(withExt)) return readConfigChain(withExt, depth + 1);
    }
  }
  return null;
}

/** null: no alias key matched. string: resolved. false: matched but nothing on disk. */
function resolveAlias(spec: string, aliases: TsAliases): string | false | null {
  let matched = false;
  for (const [key, targets] of Object.entries(aliases.paths)) {
    const star = key.indexOf('*');
    let tail: string | null = null;
    if (star < 0) {
      if (key !== spec) continue;
      tail = '';
    } else {
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
      if (spec.length < prefix.length + suffix.length) continue;
      tail = spec.slice(prefix.length, spec.length - suffix.length);
    }
    matched = true;
    for (const t of targets) {
      const base = path.resolve(aliases.baseDir, t.replace('*', tail));
      const hit = resolveFileish(base);
      if (hit !== null) return hit;
    }
  }
  return matched ? false : null;
}

// ---------------------------------------------------------------------------
// Bare specifiers: node_modules, exports maps
// ---------------------------------------------------------------------------

function splitPackage(spec: string): { name: string; subpath: string } {
  const parts = spec.split('/');
  if (spec.startsWith('@')) {
    const name = parts.slice(0, 2).join('/');
    return { name, subpath: parts.slice(2).join('/') };
  }
  return { name: parts[0]!, subpath: parts.slice(1).join('/') };
}

function findPackageDir(fromDir: string, name: string): string | null {
  let cur = fromDir;
  for (;;) {
    const candidate = path.join(cur, 'node_modules', name);
    if (isDir(candidate)) return candidate;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

type ExportsField = unknown;

/**
 * Is `subpath` reachable in this `exports` map under ANY condition?
 *
 * Deliberately permissive about conditions and strict about keys. A package
 * that exposes a subpath only under `browser` still exposes it, and reporting
 * it because this process is not a browser would be a false FAIL. What the map
 * genuinely settles — the case this rule exists for — is a subpath that appears
 * nowhere in it, or is mapped to `null`. Node refuses those outright no matter
 * what condition is active, which is why a file can exist on disk and still be
 * un-importable.
 */
function exportsExposes(exp: ExportsField, subpath: string): boolean {
  if (exp === null || exp === undefined) return false;
  if (typeof exp === 'string' || Array.isArray(exp)) return subpath === '.';
  if (typeof exp !== 'object') return false;

  const entries = Object.entries(exp as Record<string, unknown>);
  if (entries.length === 0) return false;
  const isSubpathMap = entries.every(([k]) => k === '.' || k.startsWith('./'));
  // A map whose keys are conditions describes the package root only.
  if (!isSubpathMap) return subpath === '.';

  for (const [key, value] of entries) {
    if (key === subpath) return value !== null;
    const star = key.indexOf('*');
    if (star >= 0) {
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix) &&
          subpath.length >= prefix.length + suffix.length) {
        return value !== null;
      }
    } else if (key.endsWith('/') && subpath.startsWith(key)) {
      // The deprecated folder-mapping form. Still shipped by enough packages
      // that treating it as no-match would produce false forbidden-subpaths.
      return value !== null;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Export lists
// ---------------------------------------------------------------------------

interface ExportList {
  names: Set<string>;
  /** False when something in the file could add names this scan cannot see. */
  closed: boolean;
  reason: string;
}

const OPEN_MARKERS: Array<[RegExp, string]> = [
  [/\bexport\s*=/, 'it uses `export =`, whose shape is a type-checker question'],
  [/\bmodule\s*\.\s*exports\b/, 'it assigns `module.exports`, so its names exist only at runtime'],
  [/\bexports\s*\.\s*[A-Za-z_$]/, 'it assigns onto `exports`, so its names exist only at runtime'],
  [/\bexports\s*\[/, 'it assigns computed keys onto `exports`'],
  [/\bdeclare\s+module\b/, 'it declares an ambient module, which can add names from anywhere'],
  [/\bexport\s+(?:const|let|var)\s*[[{]/, 'it exports a destructuring pattern'],
];

const EXPORT_DECL =
  /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:const\s+enum|function\s*\*?|const|let|var|class|enum|interface|type|namespace)\s+([A-Za-z_$][\w$]*)/g;

const exportCache = new Map<string, ExportList>();

/**
 * The names a module publishes, or an honest refusal.
 *
 * This is the highest-value check after "does the module exist" — a wrong named
 * import is how a major-version drift shows up — and it is also the one with
 * the worst downside if it guesses. So `closed` is the whole contract: unless
 * every construct in the file was understood AND every `export * from` was
 * followed to another closed list, the answer is "cannot say", and the caller
 * must file it as unchecked rather than compare against a partial set.
 */
function readExports(file: string, depth: number, seen: Set<string>): ExportList {
  const cached = exportCache.get(file);
  if (cached !== undefined) return cached;
  const result = computeExports(file, depth, seen);
  exportCache.set(file, result);
  return result;
}

function computeExports(file: string, depth: number, seen: Set<string>): ExportList {
  const empty = (reason: string): ExportList => ({ names: new Set(), closed: false, reason });
  if (depth > 5) return empty('its re-export chain is deeper than this oracle follows');
  if (seen.has(file)) return { names: new Set(), closed: true, reason: '' };
  seen.add(file);

  if (path.extname(file) === '.json') return empty('it is JSON, whose named exports depend on the bundler');
  let src: string;
  try {
    const stat = fs.statSync(file);
    if (stat.size > 1_500_000) return empty('it is too large to scan for exports');
    src = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return empty(`it could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }

  const masked = maskNonCode(src);
  for (const [re, why] of OPEN_MARKERS) if (re.test(masked)) return empty(why);

  const names = new Set<string>();
  if (/\bexport\s+default\b/.test(masked)) names.add('default');

  EXPORT_DECL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXPORT_DECL.exec(masked)) !== null) names.add(m[1]!);

  // `export const a = 1, b = 2` publishes both. Reading only the first would
  // make `b` look absent, which is precisely the false FAIL to avoid.
  for (const extra of multiDeclaratorNames(masked)) names.add(extra);

  for (const stmt of scanStatements(masked, src)) {
    if (stmt.kind !== 'export') continue;
    const clause = stmt.clause;
    if (clause.startsWith('*')) {
      const asName = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clause);
      if (asName !== null) {
        names.add(asName[1]!);
        continue;
      }
      // `export * from` — the names come from over there, so this list is
      // closed only if that one is.
      if (!stmt.spec.startsWith('.')) {
        return empty(`it re-exports everything from "${stmt.spec}", a package this scan does not enumerate`);
      }
      const target = resolveTypesFirst(path.resolve(path.dirname(file), stmt.spec));
      if (target === null) {
        return empty(`it re-exports everything from "${stmt.spec}", which does not resolve`);
      }
      const inner = readExports(target, depth + 1, seen);
      if (!inner.closed) return empty(`it re-exports everything from "${stmt.spec}", and ${inner.reason}`);
      for (const n of inner.names) names.add(n);
      continue;
    }
    const listed = exportedNamesOf(clause);
    if (listed === null) return empty('it has an export clause this oracle does not parse');
    for (const n of listed) names.add(n);
  }

  // `export { a, b }` with no `from` never reaches the scanner, which only
  // records statements that carry a specifier.
  const LOCAL = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g;
  let lm: RegExpExecArray | null;
  while ((lm = LOCAL.exec(masked)) !== null) {
    const listed = exportedNamesOf(`{${lm[1]!}}`);
    if (listed === null) return empty('it has an export clause this oracle does not parse');
    for (const n of listed) names.add(n);
  }

  return { names, closed: true, reason: '' };
}

const DECLARATOR = /\bexport\s+(?:declare\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*/g;

function multiDeclaratorNames(masked: string): string[] {
  const out: string[] = [];
  DECLARATOR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DECLARATOR.exec(masked)) !== null) {
    let i = m.index + m[0].length;
    let depth = 0;
    const limit = Math.min(masked.length, i + 4000);
    while (i < limit) {
      const ch = masked[i]!;
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (depth === 0 && ch === ';') break;
      else if (depth === 0 && ch === '\n') {
        // No-semicolon style: the statement ends at a newline unless the last
        // meaningful character says it continues.
        let b = i - 1;
        while (b >= 0 && /[ \t]/.test(masked[b]!)) b--;
        const last = b >= 0 ? masked[b]! : '';
        if (!',+-*/%&|^=<>?:([{'.includes(last)) break;
      } else if (depth === 0 && ch === ',') {
        const j = skipSpace(masked, i + 1);
        const name = /^[A-Za-z_$][\w$]*/.exec(masked.slice(j, j + 80));
        if (name !== null) out.push(name[0]);
      }
      i++;
    }
  }
  return out;
}

/** Where a package keeps the types this oracle is allowed to read. */
function bundledTypes(pkgDir: string, pkg: Record<string, unknown>): string | null {
  for (const field of ['types', 'typings']) {
    const v = pkg[field];
    if (typeof v === 'string') {
      const p = path.resolve(pkgDir, v);
      if (isFile(p)) return p;
      const probed = resolveFileish(p);
      if (probed !== null) return probed;
    }
  }
  const exp = pkg['exports'];
  if (typeof exp === 'object' && exp !== null) {
    const root = (exp as Record<string, unknown>)['.'] ?? exp;
    if (typeof root === 'object' && root !== null) {
      const t = (root as Record<string, unknown>)['types'];
      const candidate = typeof t === 'string'
        ? t
        : typeof t === 'object' && t !== null
          ? (t as Record<string, unknown>)['default']
          : undefined;
      if (typeof candidate === 'string') {
        const p = path.resolve(pkgDir, candidate);
        if (isFile(p)) return p;
      }
    }
  }
  const main = pkg['main'];
  if (typeof main === 'string') {
    const guess = path.resolve(pkgDir, main).replace(/\.(js|mjs|cjs)$/, '.d.ts');
    if (isFile(guess)) return guess;
  }
  const index = path.join(pkgDir, 'index.d.ts');
  return isFile(index) ? index : null;
}

// ---------------------------------------------------------------------------
// Gap accounting
// ---------------------------------------------------------------------------

/**
 * `unchecked` entries are counted one-for-one into `unreportableFindings`, and
 * an inconclusive review is a blocked commit at two of the four stages. One
 * entry per SPECIFIER would therefore turn a routine repository into hundreds
 * of blocking gaps and teach everyone to switch the stage off — so gaps are
 * grouped by REASON, each naming examples, so the count stays proportionate to
 * the number of distinct things this oracle could not do.
 */
class Gaps {
  private readonly buckets = new Map<string, { what: string; why: string; items: Set<string> }>();

  add(key: string, what: string, why: string, item: string): void {
    let b = this.buckets.get(key);
    if (b === undefined) {
      b = { what, why, items: new Set() };
      this.buckets.set(key, b);
    }
    b.items.add(item);
  }

  toUnchecked(): Unchecked[] {
    const out: Unchecked[] = [];
    for (const b of this.buckets.values()) {
      const items = [...b.items].sort();
      const shown = items.slice(0, 5).join(', ');
      const more = items.length > 5 ? `, and ${items.length - 5} more` : '';
      out.push({ what: `${b.what} (${items.length}): ${shown}${more}`, why: b.why });
    }
    return out;
  }
}

function clearCaches(): void {
  fileCache.clear();
  dirCache.clear();
  jsonCache.clear();
  aliasCache.clear();
  exportCache.clear();
}

function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(value);
}

function lineIndex(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

// ---------------------------------------------------------------------------

export class ResolveOracle implements CodeOracle {
  readonly name = 'resolve';
  readonly ruleIds: readonly string[] = [
    RULE_UNKNOWN_MODULE,
    RULE_UNKNOWN_PATH,
    RULE_UNKNOWN_EXPORT,
    RULE_FORBIDDEN_SUBPATH,
  ];

  constructor(private readonly opts: ResolveOracleOptions) {}

  run(ctx: OracleContext): Promise<OracleResult> {
    return Promise.resolve(this.runSync(ctx));
  }

  /**
   * Synchronous on purpose. The verify backend runs its oracles one at a time
   * and nothing else shares this event loop, so async fs would buy no
   * concurrency and would cost the straight-line readability that makes a
   * resolver auditable.
   */
  private runSync(ctx: OracleContext): OracleResult {
    // The caches make a monorepo tractable — the same thousand `statSync` calls
    // otherwise repeat per file — but they must not outlive one review. Gauntlet
    // reviews the same paths more than once in a process: a pre-commit hook that
    // runs after a fix, a branch stage that checks out a worktree at the path a
    // previous stage already read. A cached "that file does not exist" from
    // before the fix would report a defect the author has already repaired.
    clearCaches();
    const findings: RawFinding[] = [];
    const warnings: string[] = [];
    const gaps = new Gaps();
    const ignore = this.opts.ignore ?? [];
    const repoRoot = path.resolve(ctx.repoRoot);

    // A quarter of the stage budget, floored so a tight stop-hook still gets a
    // real pass and capped so a project-stage hour is not spent statting. What
    // the deadline cuts off is named, never dropped: an oracle that ran out of
    // time and said nothing is the false clean in slow motion.
    const deadline = Date.now() + Math.max(2_000, Math.min(Math.floor(ctx.timeoutMs / 4), 30_000));
    let ranOut: string[] = [];

    for (let fi = 0; fi < ctx.files.length; fi++) {
      const rel = ctx.files[fi]!;
      const ext = path.extname(rel);
      if (UNPARSED.has(ext)) {
        gaps.add('unparsed', 'files whose import syntax this oracle does not parse',
          'single-file component formats put imports inside a <script> block with their own grammar; ' +
          'nothing in them was resolved', rel);
        continue;
      }
      if (!SCANNED.has(ext)) continue;

      if (Date.now() > deadline) {
        ranOut = ctx.files.slice(fi).filter((f) => SCANNED.has(path.extname(f)));
        break;
      }

      const abs = path.join(repoRoot, rel);
      let src: string;
      try {
        const stat = fs.statSync(abs);
        if (stat.size > 2_000_000) {
          gaps.add('too-large', 'files too large to scan',
            'a file above 2 MB is a bundle or a generated artifact, and scanning it would spend the ' +
            'stage budget on machine output', rel);
          continue;
        }
        src = fs.readFileSync(abs, 'utf8');
      } catch (err) {
        gaps.add('unreadable', 'files that could not be read',
          `reading threw: ${err instanceof Error ? err.message : String(err)}`, rel);
        continue;
      }

      const masked = maskNonCode(src);
      const starts = lineIndex(src);
      const lines = src.split('\n');
      const stmts = scanStatements(masked, src);

      for (const stmt of stmts) {
        if (!stmt.literal) {
          gaps.add('non-literal', 'specifiers built at runtime',
            'the argument is an expression, not a string literal; there is no specifier to resolve and ' +
            'guessing at one is how a resolver invents a defect',
            `${rel}:${lineOf(starts, stmt.startOffset)}`);
          continue;
        }
        const spec = stmt.spec;
        if (spec.trim() === '') continue;

        if (ignore.some((p) => p === spec || (p.includes('*') && globMatch(p, spec)))) {
          gaps.add('ignored', 'specifiers skipped by verify.resolve.ignore',
            'configuration accepts them without resolving; they are named here because an ignore that ' +
            'passed silently would be the same false clean an oracle exists to prevent', spec);
          continue;
        }

        const startLine = lineOf(starts, stmt.startOffset);
        const endLine = lineOf(starts, Math.max(stmt.startOffset, stmt.endOffset - 1));
        const snippet = lines.slice(startLine - 1, endLine).join('\n');
        const at = { file: rel, startLine, endLine, snippet };

        const outcome = this.resolveOne(spec, abs, repoRoot, rel, startLine, gaps);
        if (outcome.finding !== null) {
          findings.push(makeFinding(outcome.finding, spec, at));
          continue;
        }
        // Named exports. Only the left-hand names, and never `default`: with
        // esModuleInterop a default import of a CommonJS module is synthesized
        // whether or not the module wrote one, so "there is no default export"
        // is a claim this oracle cannot make honestly.
        const wanted = namedImportsOf(stmt.clause).filter((n) => n !== 'default');
        if (wanted.length === 0) continue;

        // Before the target check, not after. A specifier that resolves but
        // whose export list is unreadable — a Node builtin, a package shipping
        // no declarations — has no target to read, and testing the target first
        // dropped the gap on the floor: the review then said "checked" about a
        // name nothing had looked at.
        if (outcome.exportsUnavailable !== null) {
          gaps.add(`exports:${outcome.exportsUnavailable}`,
            'named exports that could not be enumerated',
            outcome.exportsUnavailable, `${spec} (${rel}:${startLine})`);
          continue;
        }
        if (outcome.target === null) continue;

        const list = readExports(outcome.target, 0, new Set());
        if (!list.closed) {
          gaps.add(`exports:${list.reason}`, 'named exports that could not be enumerated',
            `the target module's export list is not closed: ${list.reason}`, `${spec} (${rel}:${startLine})`);
          continue;
        }
        if (list.names.size === 0) {
          gaps.add('exports:empty', 'named exports that could not be enumerated',
            'the scan found no export declarations at all, which is far likelier to mean the scan ' +
            'missed them than that the module exports nothing', `${spec} (${rel}:${startLine})`);
          continue;
        }
        // One finding per STATEMENT, not per missing name. Identity is derived
        // from the rule id and the anchor, so three names missing from one
        // import line produce three findings with the same occurrence id and
        // the runner collapses two of them into a warning — the reader would
        // be told about one broken name and silently not told about the other
        // two. Measured on islandbiz-pro-next: `import type { NIBReport,
        // C10Report, PayrollSummaryReport, YearEndReport } from
        // '@/types/payroll'` is missing three of its four names.
        const missing = wanted.filter((n) => !list.names.has(n));
        if (missing.length === 0) continue;
        const target = path.relative(repoRoot, outcome.target) || outcome.target;
        const names = missing.join(', ');
        findings.push(makeFinding({
          ruleId: RULE_UNKNOWN_EXPORT,
          title: missing.length === 1
            ? `"${spec}" does not export ${names}`
            : `"${spec}" does not export ${missing.length} of the names imported from it`,
          claim:
            `${rel}:${startLine} imports ${names} from "${spec}", which resolves to ${target}. ` +
            `Its complete export list is ${[...list.names].sort().slice(0, 15).join(', ')}` +
            `${list.names.size > 15 ? `, and ${list.names.size - 15} more` : ''}. ` +
            `${missing.length === 1 ? `${names} is` : `Those ${missing.length} are`} not in it — ` +
            'every re-export in the chain was followed and every one resolved, so the list is complete.',
          suggestion:
            `Import ${missing.length === 1 ? 'a name' : 'names'} the module actually exports, or add ` +
            `${names} to ${target}. If ${missing.length === 1 ? 'it arrives' : 'they arrive'} through a ` +
            `re-export this scan could not follow, add "${spec}" to verify.resolve.ignore so the gap is ` +
            'recorded rather than reported.',
        }, spec, at));
      }
    }

    if (ranOut.length > 0) {
      gaps.add('timeout', 'files left unscanned when the oracle hit its share of the stage budget',
        `the resolve oracle takes a quarter of the ${ctx.timeoutMs}ms stage budget so the later oracles ` +
        'still get to run; raise the stage timeout to scan the rest', ranOut.slice(0, 200).join(', '));
    }

    return { findings, unchecked: gaps.toUnchecked(), warnings };
  }

  /**
   * One specifier, one verdict. `finding` non-null means it definitively does
   * not resolve; `target` non-null means there is a file worth reading exports
   * out of; `exportsUnavailable` carries the reason there is not.
   */
  private resolveOne(
    spec: string,
    importer: string,
    repoRoot: string,
    rel: string,
    line: number,
    gaps: Gaps,
  ): {
    finding: { ruleId: string; title: string; claim: string; suggestion: string } | null;
    target: string | null;
    exportsUnavailable: string | null;
  } {
    const none = { finding: null, target: null, exportsUnavailable: null };

    // A loader prefix or a query string is a bundler instruction, not a module
    // path: `./hero.svg?url`, `raw-loader!./x`. Nothing on disk answers it.
    if (spec.includes('?') || spec.includes('!') || spec.includes('\0')) {
      gaps.add('bundler-syntax', 'specifiers carrying bundler query or loader syntax',
        'the suffix after ? or ! is interpreted by a bundler at build time, so the filesystem cannot ' +
        'settle whether it resolves', `${spec} (${rel}:${line})`);
      return none;
    }

    if (FRAMEWORK_VIRTUAL.some((re) => re.test(spec))) {
      gaps.add('framework-virtual', 'specifiers a framework supplies at build time',
        'these are rewritten by the bundler and are absent from node_modules by design, so the ' +
        'filesystem cannot settle them; nothing about them was verified',
        `${spec} (${rel}:${line})`);
      return none;
    }

    if (spec.startsWith('.') || spec.startsWith('/')) {
      const base = spec.startsWith('/')
        ? path.join(repoRoot, spec)
        : path.resolve(path.dirname(importer), spec);
      const target = resolveFileish(base);
      if (target !== null) return { finding: null, target, exportsUnavailable: null };
      return {
        finding: {
          ruleId: RULE_UNKNOWN_PATH,
          title: `"${spec}" does not exist`,
          claim:
            `${rel}:${line} imports "${spec}", which resolves to ${path.relative(repoRoot, base) || base}. ` +
            'No file is there under any extension this project uses (.ts, .tsx, .d.ts, .js, .jsx, .mjs, ' +
            '.cjs, .json), and there is no directory with an index file either.',
          suggestion:
            'Correct the path, or create the file. If the name is close to a real one, this is usually a ' +
            'renamed or never-created module.',
        },
        target: null,
        exportsUnavailable: null,
      };
    }

    // Node builtins. Any `node:` prefix passes without consulting this
    // process's builtin list: running on an older Node than the project targets
    // would otherwise report `node:sqlite` as a hallucination, which is a false
    // FAIL produced by the reviewer's own environment.
    if (spec.startsWith('node:') || isBuiltin(spec)) {
      return {
        finding: null,
        target: null,
        exportsUnavailable:
          'it is a Node builtin, whose export list cannot be read off disk and would require importing ' +
          'the module — which a reviewer must never do',
      };
    }

    if (spec.startsWith('#')) {
      gaps.add('imports-field', 'package-internal "#" specifiers',
        'these resolve through the nearest package.json "imports" map, whose conditions this oracle does ' +
        'not evaluate', `${spec} (${rel}:${line})`);
      return none;
    }

    const { name, subpath } = splitPackage(spec);

    // TypeScript path aliases, before anything filesystem-shaped: `@/lib/db`
    // is not a package and never was.
    const aliases = loadAliases(path.dirname(importer), repoRoot);
    if (aliases !== null && inTsScope(aliases, importer)) {
      const aliased = resolveAlias(spec, aliases);
      if (typeof aliased === 'string') return { finding: null, target: aliased, exportsUnavailable: null };
      if (aliased === false) {
        return {
          finding: {
            ruleId: RULE_UNKNOWN_PATH,
            title: `"${spec}" does not exist`,
            claim:
              `${rel}:${line} imports "${spec}". A compilerOptions.paths alias claims that prefix, but none ` +
              'of the paths it maps to exist on disk under any extension this project uses.',
            suggestion: 'Correct the specifier, create the file, or fix the paths mapping in tsconfig.json.',
          },
          target: null,
          exportsUnavailable: null,
        };
      }
    }

    if (!PACKAGE_NAME.test(name)) {
      gaps.add('alias-shaped', 'specifiers that are not package names',
        'the head of the specifier is not a legal npm package name, so it is a build-time alias this ' +
        'oracle cannot resolve; add it to verify.resolve.ignore to record the decision',
        `${spec} (${rel}:${line})`);
      return none;
    }

    // The positive fast path. `require.resolve` applies the real algorithm,
    // including exports maps, without loading anything: `resolve` stops at the
    // filename. A success here is decisive; a failure is not, because this call
    // sees only the `require` condition and an ESM-only package legitimately
    // has none.
    let resolved: string | null = null;
    try {
      resolved = createRequire(importer).resolve(spec);
    } catch {
      resolved = null;
    }

    const pkgDir = findPackageDir(path.dirname(importer), name);
    if (pkgDir === null && resolved === null) {
      return {
        finding: {
          ruleId: RULE_UNKNOWN_MODULE,
          title: `"${name}" is not installed`,
          claim:
            `${rel}:${line} imports "${spec}", but no node_modules/${name} exists in any directory from ` +
            `${path.relative(repoRoot, path.dirname(importer)) || '.'} up to the filesystem root, and ` +
            `Node's own resolver cannot find it either. It is not a builtin and no tsconfig path alias claims it.`,
          suggestion:
            `Install ${name}, or correct the specifier. A package name that reads plausibly but is not in ` +
            'package.json is the signature failure of generated code.',
        },
        target: null,
        exportsUnavailable: null,
      };
    }

    const pkg = pkgDir === null ? null : readJsonc(path.join(pkgDir, 'package.json'));
    const requested = subpath === '' ? '.' : `./${subpath}`;

    if (pkg !== null && pkg['exports'] !== undefined && requested !== '.' &&
        requested !== './package.json' && !exportsExposes(pkg['exports'], requested)) {
      // A package with an `exports` map forbids everything it does not list,
      // even when the file is right there on disk — which is why this is a
      // separate rule from "missing". The fix is different too: the file exists,
      // the entry point is wrong.
      return {
        finding: {
          ruleId: RULE_FORBIDDEN_SUBPATH,
          title: `"${name}" does not expose ${requested}`,
          claim:
            `${rel}:${line} imports "${spec}". ${name} declares an "exports" map in its package.json, and ` +
            `${requested} appears nowhere in it under any condition. Node refuses subpaths an exports map ` +
            'does not list, so this fails at runtime whether or not the file is present in the package.',
          suggestion:
            `Import from an entry point ${name} actually exposes — usually the package root — or use a ` +
            'version of the package that publishes this subpath.',
        },
        target: null,
        exportsUnavailable: null,
      };
    }

    if (resolved === null && pkgDir !== null && requested !== '.') {
      // No exports map (or the map allows it) but `require.resolve` still said
      // no: check the plain file layout before concluding anything, because a
      // types-only or ESM-only subpath is invisible to the require condition.
      const onDisk = resolveFileish(path.join(pkgDir, subpath));
      if (onDisk === null && pkg?.['exports'] === undefined) {
        return {
          finding: {
            ruleId: RULE_UNKNOWN_MODULE,
            title: `"${spec}" does not exist inside ${name}`,
            claim:
              `${rel}:${line} imports "${spec}". ${name} is installed, but ${subpath} is not a file or a ` +
              `directory with an index inside it under any extension, and Node's resolver rejects it too.`,
            suggestion: `Check ${name}'s published entry points and import one that exists.`,
          },
          target: null,
          exportsUnavailable: null,
        };
      }
      if (onDisk !== null) return { finding: null, target: onDisk, exportsUnavailable: null };
    }

    // Resolved. Whether its export list is readable is a separate question, and
    // the answer is "only from types this oracle can read without executing".
    if (pkgDir === null) {
      return { finding: null, target: null, exportsUnavailable: 'the package directory could not be located to read its types' };
    }
    if (pkg === null) {
      return { finding: null, target: null, exportsUnavailable: `${name} has no readable package.json, so its types could not be located` };
    }
    if (requested !== '.') {
      return { finding: null, target: null, exportsUnavailable: `subpath types for ${name} are resolved by the type checker's conditions, not by this oracle` };
    }
    const types = bundledTypes(pkgDir, pkg);
    if (types === null) {
      return { finding: null, target: null, exportsUnavailable: `${name} ships no bundled type declarations, and reading its export list would mean executing it` };
    }
    return { finding: null, target: types, exportsUnavailable: null };
  }
}

function makeFinding(
  spec: { ruleId: string; title: string; claim: string; suggestion: string },
  specifier: string,
  at: { file: string; startLine: number; endLine: number; snippet: string },
): RawFinding {
  return {
    ruleId: spec.ruleId,
    type: spec.ruleId === RULE_UNKNOWN_EXPORT ? 'unresolved-export' : 'unresolved-import',
    // The code cannot run. Not a style opinion, not a probability: the module
    // loader throws on this line the first time it is reached.
    severity: 'high',
    title: spec.title,
    claim: spec.claim,
    evidence: {
      kind: 'source',
      file: at.file,
      startLine: at.startLine,
      endLine: at.endLine,
      snippet: at.snippet,
    },
    verification: {
      method: 'static',
      status: 'verified',
      details: `resolved "${specifier}" against the filesystem`,
    },
    suggestion: spec.suggestion,
    // Deterministic. The same worktree gives the same answer every run, which
    // is the property the verdict memory keys on.
    confidence: 'high',
  };
}
