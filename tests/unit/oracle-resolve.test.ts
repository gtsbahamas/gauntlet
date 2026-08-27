/**
 * The resolve oracle, against real files on a real disk.
 *
 * Two things are being defended here and they pull in opposite directions.
 *
 * The first is that a specifier which does not resolve gets reported, with an
 * anchor the runner can validate — that is the oracle's whole job.
 *
 * The second is that nothing else does. Most of the cases below are silence
 * tests, and they exist because every one of them was a finding at some point
 * during the build: `import './x.js'` where only `x.ts` exists (which would
 * have fired on every file of this repository), a commented-out import, an
 * `export class A {}` reaching forward to adopt the next statement's specifier,
 * `@/lib/db` in a Next.js project, and `import 'server-only'` — 64 of those
 * against shipsafe-web, on lines that have been in production for months. A
 * false FAIL gets the tool switched off, and a tool that is switched off
 * catches nothing at all, so the silence tests are the load-bearing ones.
 */
import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { ResolveOracle } from '../../src/verify/oracles/resolve.js';
import { validateEvidence } from '../../src/core/evidence.js';
import { buildBundle } from '../../src/core/context.js';
import { src } from '../helpers/evidence.js';
import { cleanupRepos, makeRepo } from '../fixtures/repo.js';
import type { OracleResult } from '../../src/verify/oracle.js';
import type { RawFinding } from '../../src/core/schema.js';

afterEach(cleanupRepos);

async function run(
  files: Record<string, string>,
  opts: { ignore?: string[] } = {},
  scope?: string[],
): Promise<OracleResult & { repo: string }> {
  const repo = makeRepo(files);
  const oracle = new ResolveOracle(opts.ignore === undefined ? {} : { ignore: opts.ignore });
  const result = await oracle.run({
    repoRoot: repo,
    files: scope ?? Object.keys(files),
    timeoutMs: 120_000,
  });
  return { ...result, repo };
}

const ruleIds = (r: { findings: RawFinding[] }): string[] => r.findings.map((f) => f.ruleId ?? '(none)');

/** A minimal installed package, so "is it on disk" has a real answer. */
function installed(name: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: '1.0.0', main: 'index.js' }),
    [`node_modules/${name}/index.js`]: 'module.exports = {};\n',
    ...extra,
  };
}

describe('ResolveOracle — modules that are not there', () => {
  it('reports a bare specifier with no installed package', async () => {
    // The specimen the whole oracle exists for: a package name that reads
    // perfectly, appears in no package.json, and that an LLM reviewer will
    // recognise and wave through because it recognises the shape.
    const r = await run({ 'src/a.ts': "import { createClient } from 'not-a-real-package-xyz';\n" });
    expect(ruleIds(r)).toEqual(['resolve/unknown-module']);
    const f = r.findings[0]!;
    expect(f.severity).toBe('high');
    expect(f.confidence).toBe('high');
    expect(f.claim).toContain('not-a-real-package-xyz');
  });

  it('reports a relative path with no file behind it under any extension', async () => {
    const r = await run({
      'src/a.ts': "import { format } from './utils/format';\n",
      'src/utils/formatting.ts': 'export const format = (s: string) => s;\n',
    });
    expect(ruleIds(r)).toEqual(['resolve/unknown-path']);
  });

  it('reports a subpath an exports map does not list, even when the file is on disk', async () => {
    // Measured shape, not hypothetical: a package with `exports` forbids every
    // subpath it does not name, so `pkg/internal/thing` throws at runtime while
    // `node_modules/pkg/internal/thing.js` sits right there. The fix is a
    // different entry point, which is why this is its own rule.
    const r = await run({
      'src/a.ts': "import { hidden } from 'walled/internal/thing';\n",
      'node_modules/walled/package.json': JSON.stringify({
        name: 'walled',
        exports: { '.': './index.js' },
      }),
      'node_modules/walled/index.js': 'module.exports = {};\n',
      'node_modules/walled/internal/thing.js': 'module.exports = {};\n',
    });
    expect(ruleIds(r)).toEqual(['resolve/forbidden-subpath']);
    expect(r.findings[0]!.claim).toContain('exports');
  });

  it('accepts a subpath the exports map does list', async () => {
    const r = await run({
      'src/a.ts': "import { ok } from 'walled/public/thing';\n",
      'node_modules/walled/package.json': JSON.stringify({
        name: 'walled',
        exports: { '.': './index.js', './public/*': './public/*.js' },
      }),
      'node_modules/walled/index.js': 'module.exports = {};\n',
      'node_modules/walled/public/thing.js': 'module.exports = {};\n',
    });
    expect(r.findings).toEqual([]);
  });
});

describe('ResolveOracle — the silences that keep it switched on', () => {
  it('resolves a .js specifier to the .ts file beside it', async () => {
    // TypeScript's NodeNext rule: correct source imports `./b.js` while only
    // `./b.ts` exists. Every file in this repository is written that way, so an
    // oracle that missed it would open by reporting its own codebase.
    const r = await run({
      'src/a.ts': "import { b } from './b.js';\n",
      'src/b.ts': 'export const b = 1;\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('resolves a directory to its index file', async () => {
    const r = await run({
      'src/a.ts': "import { x } from './lib';\n",
      'src/lib/index.ts': 'export const x = 1;\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('passes Node builtins, with or without the node: prefix', async () => {
    // `node:sqlite` is here on purpose. It does not exist on every Node this
    // reviewer might run on, and consulting THIS process's builtin list would
    // turn the reviewer's own runtime into a finding about the user's code.
    const r = await run({
      'src/a.ts': "import fs from 'node:fs';\nimport path from 'path';\nimport { DatabaseSync } from 'node:sqlite';\n",
    });
    expect(r.findings).toEqual([]);
  });

  it('ignores imports inside comments', async () => {
    const r = await run({
      'src/a.ts': [
        "// import { gone } from './removed';",
        '/* import { alsoGone } from "another-ghost"; */',
        'export const a = 1;',
        '',
      ].join('\n'),
    });
    expect(r.findings).toEqual([]);
  });

  it('ignores import-shaped text inside string and template literals', async () => {
    const r = await run({
      'src/a.ts': [
        "export const doc = \"import { x } from 'phantom-package'\";",
        'export const tpl = `require("another-phantom")`;',
        '',
      ].join('\n'),
    });
    expect(r.findings).toEqual([]);
  });

  it('does not let a declaration export adopt the next statement\'s specifier', async () => {
    // The failure a single `(import|export)[\s\S]*?from ['"]` regex produces:
    // it walks past the end of `export class A {}`, finds the NEXT statement's
    // `from`, and files a finding whose line numbers point at the class.
    const r = await run({
      'src/a.ts': [
        'export class A {}',
        'export const b = 1;',
        "export { c } from './c.js';",
        "import { d } from './d.js';",
        '',
      ].join('\n'),
      'src/c.ts': 'export const c = 1;\n',
      'src/d.ts': 'export const d = 1;\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('never claims a module has no default export', async () => {
    // With esModuleInterop a default import of a CommonJS module is synthesized
    // whether or not the module wrote one, so "there is no default export" is a
    // claim this oracle cannot make honestly.
    const r = await run({
      'src/a.ts': "import whatever from './b.js';\n",
      'src/b.ts': 'export const named = 1;\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('does not resolve framework-supplied virtual modules, and says so', async () => {
    // 64 findings against shipsafe-web before this existed. `server-only` is in
    // neither its package.json nor its node_modules, and the app builds and
    // deploys, because Next.js rewrites the specifier inside its own bundler.
    const r = await run({ 'src/a.ts': "import 'server-only';\nimport 'virtual:pwa-register';\n" });
    expect(r.findings).toEqual([]);
    expect(r.unchecked.map((u) => u.what).join(' ')).toContain('server-only');
  });
});

describe('ResolveOracle — TypeScript path aliases', () => {
  const tsconfig = JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
    include: ['src'],
    exclude: ['templates'],
  });

  it('resolves an alias to the file it maps to', async () => {
    const r = await run({
      'tsconfig.json': tsconfig,
      'src/a.ts': "import { db } from '@/lib/db';\n",
      'src/lib/db.ts': 'export const db = 1;\n',
    }, {}, ['src/a.ts']);
    expect(r.findings).toEqual([]);
  });

  it('reports an alias that maps to nothing on disk', async () => {
    const r = await run({
      'tsconfig.json': tsconfig,
      'src/a.ts': "import { db } from '@/lib/db';\n",
    }, {}, ['src/a.ts']);
    expect(ruleIds(r)).toEqual(['resolve/unknown-path']);
  });

  it('stays quiet on a file the alias-defining tsconfig excludes', async () => {
    // Nine findings against shipsafe-web's `packages/**/scaffold/**`, which the
    // root tsconfig excludes by name: template files whose `@/lib/...` imports
    // are meant to resolve in the destination repository. Using a config's
    // `paths` while ignoring its `exclude` is using half a configuration, and
    // TypeScript itself says nothing about those files.
    const r = await run({
      'tsconfig.json': tsconfig,
      'templates/route.ts': "import { db } from '@/lib/db';\n",
    }, {}, ['templates/route.ts']);
    expect(r.findings).toEqual([]);
    expect(r.unchecked.map((u) => u.what).join(' ')).toContain('@/lib/db');
  });

  it('treats an alias with no tsconfig behind it as unchecked, never as a missing package', async () => {
    const r = await run({ 'src/a.ts': "import { db } from '@/lib/db';\n" });
    expect(r.findings).toEqual([]);
    expect(r.unchecked.some((u) => u.why.includes('legal npm package name'))).toBe(true);
  });

  it('reads a tsconfig that has comments and trailing commas in it', async () => {
    // What `tsc --init` writes. A JSON.parse that throws here takes every alias
    // with it, which turns `@/lib/db` back into an uninstalled package.
    const r = await run({
      'tsconfig.json': [
        '{',
        '  // the alias every app-router project uses',
        '  "compilerOptions": {',
        '    "paths": { "@/*": ["./src/*"], },',
        '  },',
        '}',
        '',
      ].join('\n'),
      'src/a.ts': "import { db } from '@/lib/db';\n",
      'src/lib/db.ts': 'export const db = 1;\n',
    }, {}, ['src/a.ts']);
    expect(r.findings).toEqual([]);
  });
});

describe('ResolveOracle — named exports', () => {
  it('reports names the target module does not export, in one finding per statement', async () => {
    // Measured on islandbiz-pro-next: `import type { NIBReport, C10Report,
    // PayrollSummaryReport, YearEndReport } from '@/types/payroll'` where only
    // C10Report exists. Emitting one finding per name would give three
    // findings at one anchor, and the runner collapses same-anchor duplicates
    // into a warning — the reader would be told about one and silently not told
    // about the other two.
    const r = await run({
      'src/a.ts': "import { present, missingOne, missingTwo } from './b.js';\n",
      'src/b.ts': 'export const present = 1;\n',
    });
    expect(ruleIds(r)).toEqual(['resolve/unknown-export']);
    const f = r.findings[0]!;
    expect(f.title).toContain('2 of the names');
    expect(f.claim).toContain('missingOne, missingTwo');
    expect(f.claim).not.toContain('present,');
  });

  it('follows an export * chain before deciding a name is absent', async () => {
    const r = await run({
      'src/a.ts': "import { deep } from './b.js';\n",
      'src/b.ts': "export * from './c.js';\n",
      'src/c.ts': 'export const deep = 1;\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('reads an export clause whose members are separated by comments', async () => {
    // zod 4.1 ships exactly this in its declarations: an `export type { ... }`
    // with a `/** @deprecated */` line between members. Parsed from the raw
    // text instead of the mask, the clause is unreadable, the export list
    // silently opens, and every `import { z } from 'zod'` goes unchecked.
    const r = await run({
      'src/a.ts': "import { Kept } from './b.js';\n",
      'src/b.ts': [
        'export type {',
        '  /** @deprecated use Other */',
        '  Inner as Kept,',
        "} from './c.js';",
        '',
      ].join('\n'),
      'src/c.ts': 'export type Inner = string;\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('counts every declarator of a multi-name const export', async () => {
    // `export const a = 1, b = 2` publishes both. Reading only the first makes
    // `b` look absent, which is the false FAIL this oracle is arranged to avoid.
    const r = await run({
      'src/a.ts': "import { first, second } from './b.js';\n",
      'src/b.ts': 'export const first = 1, second = 2;\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('refuses to judge a module whose export list is not closed', async () => {
    const r = await run({
      'src/a.ts': "import { anything } from './b.js';\n",
      'src/b.ts': 'module.exports = { anything: 1 };\n',
    });
    expect(r.findings).toEqual([]);
    expect(r.unchecked.some((u) => u.why.includes('module.exports'))).toBe(true);
  });

  it('refuses to judge a package that ships no bundled types', async () => {
    const r = await run({
      'src/a.ts': "import { whatever } from 'plainjs';\n",
      ...installed('plainjs'),
    });
    expect(r.findings).toEqual([]);
    expect(r.unchecked.some((u) => u.why.includes('bundled type declarations'))).toBe(true);
  });

  it('reads a package\'s bundled types when it ships them', async () => {
    const r = await run({
      'src/a.ts': "import { real, fake } from 'typed';\n",
      'node_modules/typed/package.json': JSON.stringify({ name: 'typed', main: 'index.js', types: 'index.d.ts' }),
      'node_modules/typed/index.js': 'module.exports = {};\n',
      'node_modules/typed/index.d.ts': 'export declare const real: number;\n',
    });
    expect(ruleIds(r)).toEqual(['resolve/unknown-export']);
    expect(r.findings[0]!.claim).toContain('fake');
  });
});

describe('ResolveOracle — what it will not pretend to know', () => {
  it('records a runtime-built specifier as unchecked rather than guessing at it', async () => {
    const r = await run({
      'src/a.ts': 'const name = "x";\nexport const mod = () => import(name);\n',
    });
    expect(r.findings).toEqual([]);
    expect(r.unchecked.some((u) => u.what.includes('built at runtime'))).toBe(true);
  });

  it('names every specifier the ignore list skipped', async () => {
    // An ignore that passed silently would be the same false clean the oracle
    // exists to prevent, just spelled in configuration.
    const r = await run(
      { 'src/a.ts': "import 'my-alias';\nimport 'virt:thing';\n" },
      { ignore: ['my-alias', 'virt:*'] },
    );
    expect(r.findings).toEqual([]);
    const skipped = r.unchecked.find((u) => u.what.includes('ignore'));
    expect(skipped?.what).toContain('my-alias');
    expect(skipped?.what).toContain('virt:thing');
  });

  it('names a file whose import syntax it cannot parse', async () => {
    const r = await run({ 'src/Widget.vue': '<script>import x from "ghost-pkg";</script>\n' });
    expect(r.findings).toEqual([]);
    expect(r.unchecked.some((u) => u.what.includes('Widget.vue'))).toBe(true);
  });

  it('groups gaps by reason, not one entry per specifier', async () => {
    // Every unchecked entry is counted into `unreportableFindings`, which makes
    // the review inconclusive — and inconclusive blocks the commit at
    // pre-commit. One entry per specifier would turn a routine repository into
    // hundreds of blocking gaps and teach everyone to switch the stage off.
    const many = Array.from({ length: 12 }, (_, i) => `import '@/alias/${i}';`).join('\n');
    const r = await run({ 'src/a.ts': `${many}\n` });
    expect(r.findings).toEqual([]);
    expect(r.unchecked).toHaveLength(1);
    expect(r.unchecked[0]!.what).toContain('12');
  });
});

describe('ResolveOracle — the contract the verify backend enforces', () => {
  it('only ever emits rule ids it declared', async () => {
    // The backend drops an undeclared id and counts it as a gap, so a typo here
    // becomes a finding nobody can dismiss. Declared-vs-emitted is checked
    // rather than assumed.
    const r = await run({
      'src/missing-pkg.ts': "import 'ghost-package-name';\n",
      'src/missing-path.ts': "import './nowhere.js';\n",
      'src/bad-export.ts': "import { nope } from './real.js';\n",
      'src/real.ts': 'export const yes = 1;\n',
      'src/forbidden.ts': "import 'walled/deep';\n",
      'node_modules/walled/package.json': JSON.stringify({ name: 'walled', exports: { '.': './i.js' } }),
      'node_modules/walled/i.js': 'module.exports = {};\n',
      'node_modules/walled/deep.js': 'module.exports = {};\n',
    });
    const oracle = new ResolveOracle({});
    expect(r.findings.length).toBeGreaterThanOrEqual(4);
    for (const id of ruleIds(r)) expect(oracle.ruleIds).toContain(id);
    expect(new Set(ruleIds(r))).toEqual(new Set(oracle.ruleIds));
  });

  it('anchors a multi-line import so the runner validates it as exact', async () => {
    // The runner checks every source anchor against the file bundle and drops
    // the finding when the snippet is not where the reviewer said it is. A
    // finding that vanishes is worse than one that is wrong: the defect it
    // described is real, and nobody hears about it.
    const files = {
      'src/a.ts': [
        '// a leading comment so the import does not start at line 1',
        'export const before = 1;',
        'import {',
        '  alpha,',
        '  beta,',
        "} from './nowhere.js';",
        '',
      ].join('\n'),
    };
    const r = await run(files);
    const finding = r.findings[0]!;
    const e = src(finding.evidence);
    expect(e.file).toBe('src/a.ts');
    expect(e.startLine).toBe(3);
    expect(e.endLine).toBe(6);
    expect(e.snippet).toContain('alpha');

    const { bundle } = buildBundle({
      repoRoot: r.repo,
      files: ['src/a.ts'],
      maxFileBytes: 256 * 1024,
      maxBundleBytes: 1024 * 1024,
    });
    const validated = validateEvidence(finding, bundle, r.repo);
    expect(validated.valid).toBe(true);
    if (validated.valid) expect(validated.status).toBe('exact');
  });

  it('reports nothing against its own repository, and every gap is an export list', async () => {
    // The strongest available false-positive test: this codebase is NodeNext
    // TypeScript whose every internal import is written `./x.js` against an
    // `x.ts` on disk, with a zod dependency whose types re-export through four
    // `.d.cts` hops. Any finding here is a false one by construction, because
    // the repository compiles. What gaps remain must all be the honest kind —
    // export lists of Node builtins, which cannot be read without importing
    // them — and never an unresolved module or path.
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const files = ['src/cli.ts', 'src/index.ts', 'src/core/schema.ts', 'src/core/policy.ts',
      'src/core/runner.ts', 'src/backends/verify.ts', 'src/verify/oracle.ts',
      'src/verify/oracles/index.ts', 'src/verify/oracles/resolve.ts'];
    const result = await new ResolveOracle({}).run({ repoRoot, files, timeoutMs: 120_000 });
    expect(result.findings).toEqual([]);
    for (const u of result.unchecked) expect(u.what).toContain('named exports');
  });
});
