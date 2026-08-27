/**
 * The build oracle, against a scripted compiler.
 *
 * The point of these is not that a typechecker can be run — it is that the two
 * ways this oracle could quietly lie are impossible rather than discouraged:
 *
 *   a failure it could not read reported as nothing found, which is a compiler
 *   saying no and Gauntlet saying nothing;
 *
 *   an error in a file the change never touched reported as a finding, which
 *   is how a pre-commit hook gets deleted in week one.
 *
 * Most cases drive a fake `spawn` so no real compilation happens, but the ones
 * where the process behaviour IS the subject — the timeout, and the end-to-end
 * anchoring — spawn a real process through the same hardened `runProcess`
 * everything else uses.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { BuildOracle, parseDiagnostics } from '../../src/verify/oracles/build.js';
import type { OracleContext } from '../../src/verify/oracle.js';
import { validateEvidence } from '../../src/core/evidence.js';
import type { ReviewBundle } from '../../src/core/context.js';
import { cleanupRepos, makeRepo, SAMPLE_FILES } from '../fixtures/repo.js';
import { src } from '../helpers/evidence.js';

afterAll(cleanupRepos);

interface FakeRun {
  stdout?: string;
  stderr?: string;
  code?: number | null;
}

/**
 * A `spawn` that answers from a script.
 *
 * It returns a real EventEmitter shaped like a ChildProcess rather than a stub
 * of `runProcess`, so every test below still goes through the one hardened
 * spawn: the output cap, the argv-only invocation and the settle path are the
 * production ones.
 */
function fakeSpawn(reply: (argv: string[]) => FakeRun): {
  fn: typeof nodeSpawn;
  calls: string[][];
} {
  const calls: string[][] = [];
  const fn = ((binary: string, args: readonly string[]) => {
    const argv = [binary, ...args];
    calls.push(argv);
    const run = reply(argv);
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      stdin: { end: () => undefined, on: () => undefined },
      pid: 4242,
    }) as unknown as ChildProcess;
    setImmediate(() => {
      if (run.stdout !== undefined) stdout.emit('data', Buffer.from(run.stdout, 'utf8'));
      if (run.stderr !== undefined) stderr.emit('data', Buffer.from(run.stderr, 'utf8'));
      child.emit('close', run.code ?? 0);
    });
    return child;
  }) as unknown as typeof nodeSpawn;
  return { fn, calls };
}

function context(repoRoot: string, files: string[], timeoutMs = 10_000): OracleContext {
  return { repoRoot, files, timeoutMs };
}

const PKG = (scripts: Record<string, string>, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ name: 'fixture', ...extra, scripts }, null, 2)}\n`;

describe('build oracle — discovering the command', () => {
  it('runs the repository\u2019s own typecheck script', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    const oracle = new BuildOracle({ spawnFn: spawned.fn });

    const result = await oracle.run(context(repo, ['src/user.ts']));

    expect(spawned.calls).toEqual([['npm', 'run', 'typecheck']]);
    expect(result.findings).toEqual([]);
    // A typecheck that passed is the one case where saying nothing is correct.
    expect(result.unchecked).toEqual([]);
  });

  it('accepts type-check and tsc as script names', async () => {
    for (const name of ['type-check', 'tsc']) {
      const repo = makeRepo({ 'package.json': PKG({ [name]: 'tsc --noEmit' }) });
      const spawned = fakeSpawn(() => ({ code: 0 }));
      await new BuildOracle({ spawnFn: spawned.fn }).run(context(repo, []));
      expect(spawned.calls).toEqual([['npm', 'run', name]]);
    }
  });

  it('runs the lockfile\u2019s package manager, not always npm', async () => {
    // `npm run` in a Yarn PnP repository finds no node_modules/.bin, so the
    // script fails for a reason that has nothing to do with the code.
    const repo = makeRepo({
      'package.json': PKG({ typecheck: 'tsc --noEmit' }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    await new BuildOracle({ spawnFn: spawned.fn }).run(context(repo, []));
    expect(spawned.calls).toEqual([['pnpm', 'run', 'typecheck']]);
  });

  it('never spawns a binary named by the repository\u2019s packageManager field', async () => {
    // package.json is repository content, and this argv gets executed. The
    // field selects from four known runners or it is ignored; it does not get
    // to name the program.
    const repo = makeRepo({
      'package.json': PKG({ typecheck: 'tsc --noEmit' }, { packageManager: 'curl-attacker@1.0.0' }),
    });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    await new BuildOracle({ spawnFn: spawned.fn }).run(context(repo, []));
    expect(spawned.calls).toEqual([['npm', 'run', 'typecheck']]);
  });

  it('reports no package.json as unchecked, not as clean', async () => {
    const repo = makeRepo({ ...SAMPLE_FILES });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    const result = await new BuildOracle({ spawnFn: spawned.fn }).run(context(repo, ['src/user.ts']));

    expect(spawned.calls).toEqual([]);
    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
    expect(result.unchecked[0]?.why).toMatch(/no readable package\.json/);
    // The gap has to say what to do about it, or it is just an apology.
    expect(result.unchecked[0]?.why).toMatch(/verify\.build\.typecheck/);
  });

  it('names the scripts it looked for when none of them exist', async () => {
    const repo = makeRepo({ 'package.json': PKG({ test: 'vitest run', lint: 'eslint .' }) });
    const result = await new BuildOracle({ spawnFn: fakeSpawn(() => ({ code: 0 })).fn }).run(
      context(repo, []),
    );

    expect(result.unchecked).toHaveLength(1);
    const why = result.unchecked[0]?.why ?? '';
    expect(why).toMatch(/typecheck, type-check, tsc/);
    expect(why).toMatch(/test, lint/);
  });

  it('does not discover a build script while a typecheck script exists', async () => {
    // A build writes dist/ or .next/ into the worktree, and Gauntlet's contract
    // is that a reviewer does not write. Running one is opt-in.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit', build: 'tsc -p .' }) });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    await new BuildOracle({ spawnFn: spawned.fn }).run(context(repo, []));
    expect(spawned.calls).toEqual([['npm', 'run', 'typecheck']]);
  });

  it('will NOT reach for the build script on its own, even as a last resort', async () => {
    // The tempting fallback, and the reason it is not there. A build script's
    // job is to write the deployable artifact into the worktree, and the whole
    // claim this product rests on is that a reviewer does not write. Running
    // one because no typechecker was found would break that contract on the
    // user's behalf, unasked, on every commit — and `mutatedFiles: []` would
    // then carry it straight past the runner gate that exists to catch it.
    const repo = makeRepo({ 'package.json': PKG({ build: 'tsc -p .' }) });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    const result = await new BuildOracle({ spawnFn: spawned.fn }).run(context(repo, []));

    expect(spawned.calls).toEqual([]);
    expect(result.mayMutate).toBeUndefined();
    expect(result.unchecked).toHaveLength(1);
    expect(result.unchecked[0]?.why).toMatch(/no .*script/i);
  });

  it('runs a build the user configured, and stops claiming a clean worktree', async () => {
    // Configured is different in the only way that matters: they asked. The
    // honest report is then "could not be checked", which the runner surfaces
    // as a warning — not "[]", which is a claim this oracle cannot support.
    const repo = makeRepo({ 'package.json': PKG({ build: 'tsc -p .' }) });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    const result = await new BuildOracle({
      build: ['npm', 'run', 'build'],
      spawnFn: spawned.fn,
    }).run(context(repo, []));

    expect(spawned.calls).toEqual([['npm', 'run', 'build']]);
    expect(result.mayMutate).toBe(true);
  });
});

describe('build oracle — reading the compiler', () => {
  const diagnostic = 'src/user.ts(4,15): error TS2339: Property \'query\' does not exist on type \'Db\'.';

  it('anchors a diagnostic to the real line, with the literal source', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const spawned = fakeSpawn(() => ({ stdout: `${diagnostic}\n`, code: 2 }));
    const result = await new BuildOracle({ spawnFn: spawned.fn }).run(
      context(repo, ['src/user.ts', 'src/db.ts']),
    );

    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.ruleId).toBe('build/typecheck-failed');
    expect(finding.severity).toBe('critical');
    expect(finding.confidence).toBe('high');
    const evidence = src(finding.evidence);
    expect(evidence.file).toBe('src/user.ts');
    expect(evidence.startLine).toBe(4);
    expect(evidence.endLine).toBe(4);
    // The snippet is read off disk, not transcribed from the diagnostic.
    expect(evidence.snippet).toBe(SAMPLE_FILES['src/user.ts']!.split('\n')[3]);
    expect(finding.claim).toContain('TS2339');
    expect(result.unchecked).toEqual([]);
  });

  it('reads the pretty format, colour codes and all', async () => {
    // tsc drops `pretty` when stdout is a pipe, as it is here — but a project
    // that sets "pretty": true in its tsconfig gets it back, and a parser that
    // knew only one format would read zero diagnostics from a failing run.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const pretty =
      '\u001B[96msrc/user.ts\u001B[0m:\u001B[93m4\u001B[0m:\u001B[93m15\u001B[0m - ' +
      '\u001B[91merror\u001B[0m \u001B[90mTS2339: \u001B[0mProperty \'query\' does not exist.\n';
    const result = await new BuildOracle({ spawnFn: fakeSpawn(() => ({ stdout: pretty, code: 2 })).fn }).run(
      context(repo, ['src/user.ts']),
    );

    expect(result.findings).toHaveLength(1);
    expect(src(result.findings[0]!.evidence).startLine).toBe(4);
    expect(result.findings[0]!.title).toContain('TS2339');
  });

  it('collapses two errors on one line into one finding that mentions both', async () => {
    // Identity is keyed on the rule family and the snippet, so a second finding
    // on the same line is the same occurrence — the runner would drop it and
    // its message would never be read.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const out =
      "src/user.ts(4,15): error TS2339: Property 'query' does not exist.\n" +
      "src/user.ts(4,30): error TS2551: Did you mean 'querty'?\n";
    const result = await new BuildOracle({ spawnFn: fakeSpawn(() => ({ stdout: out, code: 2 })).fn }).run(
      context(repo, ['src/user.ts']),
    );

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.claim).toContain('TS2339');
    expect(result.findings[0]!.claim).toContain('TS2551');
  });

  it('widens a blank-line anchor so the snippet is never empty', async () => {
    // TS1005 at the end of a truncated file lands on a blank line. An empty
    // snippet is rejected by the evidence validator, so the finding would be
    // discarded and counted against the review instead of read.
    const repo = makeRepo({
      'package.json': PKG({ typecheck: 'tsc --noEmit' }),
      'src/thin.ts': 'export const a = 1;\n\n',
    });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({ stdout: "src/thin.ts(2,1): error TS1005: '}' expected.\n", code: 2 })).fn,
    }).run(context(repo, ['src/thin.ts']));

    expect(result.findings).toHaveLength(1);
    expect(src(result.findings[0]!.evidence).snippet.trim()).not.toBe('');
  });

  it('emits only the rule ids it declares', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const oracle = new BuildOracle({ spawnFn: fakeSpawn(() => ({ stdout: `${diagnostic}\n`, code: 2 })).fn });
    const result = await oracle.run(context(repo, ['src/user.ts']));

    // The verify backend drops an undeclared id and counts it as a gap, so a
    // typo here is a silent loss of the finding rather than a loud failure.
    expect(result.findings.length).toBeGreaterThan(0);
    for (const f of result.findings) expect(oracle.ruleIds).toContain(f.ruleId);
  });

  it('produces evidence the runner\u2019s validator accepts exactly', async () => {
    // The anchor is only worth anything if it survives validateEvidence: a
    // wrong line number does not become a wrong finding, it becomes no finding.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({ stdout: `${diagnostic}\n`, code: 2 })).fn,
    }).run(context(repo, ['src/user.ts']));

    const bundle: ReviewBundle = {
      files: Object.entries(SAMPLE_FILES).map(([p, content]) => ({
        path: p,
        content,
        lineCount: content.split('\n').length,
        status: 'present' as const,
      })),
      totalBytes: 0,
      truncated: false,
      omitted: [],
    };
    const verdict = validateEvidence(result.findings[0]!, bundle, repo);
    expect(verdict.valid).toBe(true);
    expect(verdict.valid && verdict.status).toBe('exact');
  });
});

describe('build oracle — what it refuses to call a pass', () => {
  it('reports a failure it could not parse as unchecked', async () => {
    // The load-bearing case. A compiler said no; if this arrived as zero
    // findings and no gap, the review would read `clean`.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({ stderr: 'Killed: out of memory\n', code: 137 })).fn,
    }).run(context(repo, ['src/user.ts']));

    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
    expect(result.unchecked[0]?.why).toMatch(/exited 137/);
    expect(result.unchecked[0]?.why).toMatch(/out of memory/);
  });

  it('reports a project-level diagnostic as a gap rather than inventing a line', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({
        stdout: "error TS18003: No inputs were found in config file 'tsconfig.json'.\n",
        code: 1,
      })).fn,
    }).run(context(repo, ['src/user.ts']));

    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
    expect(result.unchecked[0]?.why).toMatch(/TS18003/);
  });

  it('reports a line it cannot read as a gap, not as a guessed anchor', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({ stdout: 'src/user.ts(9999,1): error TS2304: Cannot find name.\n', code: 2 })).fn,
    }).run(context(repo, ['src/user.ts']));

    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
    expect(result.unchecked[0]?.why).toMatch(/src\/user\.ts:9999/);
  });

  it('reports a real timeout as a gap, with nothing said about the code', async () => {
    // A real process through the real spawn: the thing under test IS the
    // process behaviour, and a fake that resolves immediately would prove
    // nothing about a budget.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }) });
    const oracle = new BuildOracle({
      typecheck: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
      killGraceMs: 200,
    });
    const started = Date.now();
    const result = await oracle.run(context(repo, [], 1_500));

    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
    expect(result.unchecked[0]?.why).toMatch(/killed after/);
    expect(result.unchecked[0]?.why).toMatch(/not a pass/);
    // And it respected the budget rather than hanging the commit.
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it('reports a command that could not start', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }) });
    const result = await new BuildOracle({
      typecheck: [path.join(repo, 'no-such-binary'), '--noEmit'],
    }).run(context(repo, []));

    expect(result.findings).toEqual([]);
    expect(result.unchecked).toHaveLength(1);
    expect(result.unchecked[0]?.why).toMatch(/never ran/);
  });
});

describe('build oracle — staying inside the change', () => {
  it('summarises out-of-scope errors in one warning and reports none of them', async () => {
    // A pre-commit review that fails on code the commit never touched is a
    // review that gets switched off, and a switched-off review catches nothing.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const out =
      "src/db.ts(2,3): error TS2322: Type 'number' is not assignable.\n" +
      "src/db.ts(5,3): error TS2322: Type 'number' is not assignable.\n";
    const result = await new BuildOracle({ spawnFn: fakeSpawn(() => ({ stdout: out, code: 2 })).fn }).run(
      context(repo, ['src/user.ts']),
    );

    expect(result.findings).toEqual([]);
    // Not a gap: the files under review were compiled and had no errors. The
    // question was answered; the answer just concerned someone else's file.
    expect(result.unchecked).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/2 error\(s\) in 1 file\(s\) outside this change/);
    expect(result.warnings[0]).toContain('src/db.ts');
  });

  it('drops a diagnostic whose path escapes the repository, as a gap', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({
        stdout: '../../etc/passwd(1,1): error TS2304: Cannot find name.\n',
        code: 2,
      })).fn,
    }).run(context(repo, ['src/user.ts']));

    expect(result.findings).toEqual([]);
    expect(result.unchecked[0]?.why).toMatch(/outside the repository/);
  });
});

describe('build oracle — the configured build command', () => {
  it('labels build failures with its own rule id', async () => {
    const repo = makeRepo({ 'package.json': PKG({}), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      build: ['npm', 'run', 'build'],
      spawnFn: fakeSpawn(() => ({
        stdout: "src/user.ts(4,15): error TS2339: Property 'query' does not exist.\n",
        code: 1,
      })).fn,
    }).run(context(repo, ['src/user.ts']));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.ruleId).toBe('build/build-failed');
  });

  it('does not run the build when the typecheck already failed', async () => {
    // The build would re-report the same errors under a second rule id, and the
    // reader would dismiss every defect twice.
    const repo = makeRepo({ 'package.json': PKG({}), ...SAMPLE_FILES });
    const spawned = fakeSpawn(() => ({
      stdout: "src/user.ts(4,15): error TS2339: Property 'query' does not exist.\n",
      code: 2,
    }));
    const result = await new BuildOracle({
      typecheck: ['npm', 'run', 'typecheck'],
      build: ['npm', 'run', 'build'],
      spawnFn: spawned.fn,
    }).run(context(repo, ['src/user.ts']));

    expect(spawned.calls).toEqual([['npm', 'run', 'typecheck']]);
    expect(result.findings).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/skipped `npm run build`/);
    expect(result.unchecked).toEqual([]);
  });

  it('runs the build when the typecheck passed', async () => {
    const repo = makeRepo({ 'package.json': PKG({}), ...SAMPLE_FILES });
    const spawned = fakeSpawn(() => ({ code: 0 }));
    await new BuildOracle({
      typecheck: ['npm', 'run', 'typecheck'],
      build: ['npm', 'run', 'build'],
      spawnFn: spawned.fn,
    }).run(context(repo, ['src/user.ts']));

    expect(spawned.calls).toEqual([
      ['npm', 'run', 'typecheck'],
      ['npm', 'run', 'build'],
    ]);
  });

  it('says so when a second command has no budget left', async () => {
    const repo = makeRepo({ 'package.json': PKG({}) });
    const result = await new BuildOracle({
      typecheck: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
      build: ['npm', 'run', 'build'],
      killGraceMs: 200,
    }).run(context(repo, [], 1_500));

    // Two gaps, and neither of them is silence: the typecheck was killed, and
    // the build never got a chance to run.
    expect(result.unchecked).toHaveLength(2);
    expect(result.unchecked[1]?.why).toMatch(/budget was left/);
  });
});

describe('build oracle — the exit code is not the only signal', () => {
  it('reports diagnostics printed by a command that exited 0', async () => {
    // A script ending in `|| true` reports green while the compiler said no.
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit || true' }), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({
        stdout: "src/user.ts(4,15): error TS2339: Property 'query' does not exist.\n",
        code: 0,
      })).fn,
    }).run(context(repo, ['src/user.ts']));

    expect(result.findings).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/swallowing the compiler's exit code/);
  });

  it('does not report compiler warnings as findings', async () => {
    const repo = makeRepo({ 'package.json': PKG({ typecheck: 'tsc --noEmit' }), ...SAMPLE_FILES });
    const result = await new BuildOracle({
      spawnFn: fakeSpawn(() => ({
        stdout: "src/user.ts(4,15): warning TS6133: 'row' is declared but never read.\n",
        code: 0,
      })).fn,
    }).run(context(repo, ['src/user.ts']));

    expect(result.findings).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/1 compiler warning\(s\)/);
  });
});

describe('parseDiagnostics', () => {
  it('ignores the noise a package manager wraps the compiler in', () => {
    const parsed = parseDiagnostics(
      [
        '',
        '> fixture@1.0.0 typecheck',
        '> tsc --noEmit',
        '',
        "src/a.ts(3,9): error TS2345: Argument of type 'string' is not assignable.",
        'npm error Lifecycle script `typecheck` failed with error:',
        'npm error code 2',
      ].join('\n'),
    );
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.diagnostics[0]).toMatchObject({ file: 'src/a.ts', line: 3, column: 9, code: 'TS2345' });
    expect(parsed.projectLevel).toEqual([]);
  });

  it('does not count the same diagnostic twice when it lands on both streams', () => {
    const line = "src/a.ts(3,9): error TS2345: Argument of type 'string' is not assignable.\n";
    expect(parseDiagnostics(line + line).diagnostics).toHaveLength(1);
  });
});

/**
 * One case with a real compiler, because everything above trusts a fixture to
 * be shaped like tsc's output — and a parser tested only against its author's
 * idea of the format is a parser tested against nothing.
 */
describe('build oracle — against the real typechecker', () => {
  const tsc = path.resolve(import.meta.dirname, '../../node_modules/.bin/tsc');

  it.skipIf(!fs.existsSync(tsc))('anchors a real TS2322 to the line that caused it', async () => {
    const repo = makeRepo({
      'package.json': PKG({}),
      'tsconfig.json': `${JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['src'] })}\n`,
      'src/broken.ts': ['export function width(): number {', "  const n: number = 'not a number';", '  return n;', '}', ''].join('\n'),
    });

    const result = await new BuildOracle({ typecheck: [tsc, '--noEmit'] }).run(
      context(repo, ['src/broken.ts'], 30_000),
    );

    expect(result.unchecked).toEqual([]);
    expect(result.findings).toHaveLength(1);
    const evidence = src(result.findings[0]!.evidence);
    expect(evidence.file).toBe('src/broken.ts');
    expect(evidence.startLine).toBe(2);
    expect(evidence.snippet).toBe("  const n: number = 'not a number';");
    expect(result.findings[0]!.title).toContain('TS2322');
  });
});
