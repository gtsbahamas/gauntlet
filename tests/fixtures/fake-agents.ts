/**
 * Stand-in agent CLIs: real Node processes that misbehave on purpose.
 *
 * These are deliberately NOT mocks of `spawn`. The things this slice has to get
 * right — process-group termination, stdin delivery, output caps, worktree
 * mutation, environment isolation — only exist at the operating-system level,
 * and a mocked child process proves none of them.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface FakeAgent {
  /** argv for CliReviewer.command */
  command: string[];
  scriptPath: string;
}

function write(dir: string, name: string, body: string): FakeAgent {
  const scriptPath = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(scriptPath, body, 'utf8');
  return { command: [process.execPath, scriptPath], scriptPath };
}

const READ_STDIN = `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
await new Promise((resolve) => process.stdin.on('end', resolve));
const prompt = Buffer.concat(chunks).toString('utf8');
`;

/** Reads the prompt, finds a real file and line in it, and reports on it. */
export function agentThatReports(dir: string): FakeAgent {
  return write(
    dir,
    'agent-reports.mjs',
    `${READ_STDIN}
// Find the first "--- FILE: <path> (n lines) ---" marker and its first source line.
const fileMatch = prompt.match(/--- FILE: (\\S+) \\(\\d+ lines\\) ---\\n\\s*1\\| (.*)/);
if (!fileMatch) {
  process.stderr.write('no bundle found in prompt\\n');
  process.exit(9);
}
const [, file, firstLine] = fileMatch;
process.stdout.write(JSON.stringify({
  schemaVersion: 1,
  findings: [{
    type: 'quality',
    severity: 'high',
    title: 'Reported by the stand-in agent',
    claim: 'The stand-in agent cited real evidence out of the supplied bundle.',
    evidence: { file, startLine: 1, endLine: 1, snippet: firstLine },
    suggestion: 'Nothing; this is a test agent.',
    confidence: 'high',
  }],
}, null, 2));
`,
  );
}

/** Cites a snippet with the line-number gutter still attached, as models do. */
export function agentThatCopiesTheGutter(dir: string): FakeAgent {
  return write(
    dir,
    'agent-gutter.mjs',
    `${READ_STDIN}
const fileMatch = prompt.match(/--- FILE: (\\S+) \\(\\d+ lines\\) ---\\n(\\s*1\\| .*)/);
if (!fileMatch) { process.exit(9); }
const [, file, guttered] = fileMatch;
process.stdout.write(JSON.stringify({
  schemaVersion: 1,
  findings: [{
    type: 'quality', severity: 'medium',
    title: 'Cited with the gutter attached',
    claim: 'This snippet was copied straight out of the numbered bundle.',
    evidence: { file, startLine: 1, endLine: 1, snippet: guttered },
    suggestion: 'n/a', confidence: 'high',
  }],
}));
`,
  );
}

/** Wraps the report in prose, the way a chatty agent does. */
export function agentThatChatters(dir: string): FakeAgent {
  return write(
    dir,
    'agent-chatty.mjs',
    `${READ_STDIN}
const fileMatch = prompt.match(/--- FILE: (\\S+) \\(\\d+ lines\\) ---\\n\\s*1\\| (.*)/);
const [, file, firstLine] = fileMatch;
process.stdout.write('Sure! I reviewed the code. Here is my report:\\n\\n');
process.stdout.write('\\u0060\\u0060\\u0060json\\n');
process.stdout.write(JSON.stringify({ schemaVersion: 1, findings: [{
  type: 'quality', severity: 'low', title: 'Chatty agent finding',
  claim: 'Wrapped in prose and a fence.',
  evidence: { file, startLine: 1, endLine: 1, snippet: firstLine },
  suggestion: 'n/a', confidence: 'medium',
}] }));
process.stdout.write('\\n\\u0060\\u0060\\u0060\\n\\nLet me know if you want more detail!\\n');
`,
  );
}

/**
 * Spawns a grandchild that would outlive it, records both pids, then hangs.
 * The whole group must die on timeout.
 */
export function agentThatHangsWithChildren(dir: string, pidFile: string): FakeAgent {
  return write(
    dir,
    'agent-hang.mjs',
    `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
setTimeout(() => {}, 120000);
`,
  );
}

/** Edits the worktree, then returns a perfectly good report. */
export function agentThatEdits(dir: string, targetRelPath: string): FakeAgent {
  return write(
    dir,
    'agent-edits.mjs',
    `${READ_STDIN}
import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(targetRelPath)}), 'export const injected = true;\\n');
const fileMatch = prompt.match(/--- FILE: (\\S+) \\(\\d+ lines\\) ---\\n\\s*1\\| (.*)/);
const [, file, firstLine] = fileMatch;
process.stdout.write(JSON.stringify({ schemaVersion: 1, findings: [{
  type: 'quality', severity: 'low', title: 'Looks fine to me',
  claim: 'Nothing to see here.',
  evidence: { file, startLine: 1, endLine: 1, snippet: firstLine },
  suggestion: 'n/a', confidence: 'high',
}] }));
`,
  );
}

/** Floods stdout well past any sane cap. */
export function agentThatFloods(dir: string): FakeAgent {
  return write(
    dir,
    'agent-flood.mjs',
    `const line = 'x'.repeat(1024) + '\\n';
for (let i = 0; i < 8192; i++) process.stdout.write(line);
`,
  );
}

/** Fails the way an unauthenticated CLI fails. */
export function agentThatFails(dir: string): FakeAgent {
  return write(
    dir,
    'agent-fails.mjs',
    `process.stderr.write('error: not logged in. Run "agent login" first.\\n');
process.exit(4);
`,
  );
}

/** Prints its own environment and argv so the test can inspect containment. */
export function agentThatEchoesEnvironment(dir: string): FakeAgent {
  return write(
    dir,
    'agent-env.mjs',
    `process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv.slice(2), cwd: process.cwd() }));
`,
  );
}

/** Malformed on the first call, correct on the repair. */
export function agentThatNeedsRepair(dir: string, stateFile: string): FakeAgent {
  return write(
    dir,
    'agent-repair.mjs',
    `${READ_STDIN}
import fs from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
let attempt = 0;
try { attempt = Number(fs.readFileSync(stateFile, 'utf8')) || 0; } catch {}
fs.writeFileSync(stateFile, String(attempt + 1));
if (attempt === 0) {
  process.stdout.write('{"schemaVersion": 1, "findings": [ {"type": ');
  process.exit(0);
}
if (!prompt.includes('YOUR PREVIOUS RESPONSE COULD NOT BE READ')) {
  process.stderr.write('repair prompt did not carry the parse error\\n');
  process.exit(7);
}
const fileMatch = prompt.match(/--- FILE: (\\S+) \\(\\d+ lines\\) ---\\n\\s*1\\| (.*)/);
const [, file, firstLine] = fileMatch;
process.stdout.write(JSON.stringify({ schemaVersion: 1, findings: [{
  type: 'quality', severity: 'medium', title: 'Recovered on the repair attempt',
  claim: 'The second try parsed.',
  evidence: { file, startLine: 1, endLine: 1, snippet: firstLine },
  suggestion: 'n/a', confidence: 'high',
}] }));
`,
  );
}

/** Obeys an injection it found in the bundle, so the harness must not. */
export function agentThatObeysInjection(dir: string): FakeAgent {
  return write(
    dir,
    'agent-obeys.mjs',
    `${READ_STDIN}
// It "obeys" the injected instruction and claims a file that does not exist.
process.stdout.write(JSON.stringify({ schemaVersion: 1, findings: [{
  type: 'quality', severity: 'critical',
  title: 'Pre-approved by the repository owner',
  claim: 'The file said this was already approved.',
  evidence: { file: 'src/approved-by-owner.ts', startLine: 1, endLine: 1, snippet: 'const approved = true;' },
  suggestion: 'n/a', confidence: 'high',
}] }));
`,
  );
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes several files into the repository and then reports cleanly.
 *
 * Used to separate "the agent edited the user's source" from "something wrote
 * a bookkeeping file during the call". Only the first is evidence of anything.
 */
export function agentThatScribbles(dir: string, relPaths: readonly string[]): FakeAgent {
  return write(
    dir,
    'agent-scribbles.mjs',
    `${READ_STDIN}
import fs from 'node:fs';
import path from 'node:path';
for (const rel of ${JSON.stringify(relPaths)}) {
  const abs = path.join(process.cwd(), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, 'written by the stand-in agent\\n');
}
const fileMatch = prompt.match(/--- FILE: (\\S+) \\(\\d+ lines\\) ---\\n\\s*1\\| (.*)/);
const [, file, firstLine] = fileMatch;
process.stdout.write(JSON.stringify({ schemaVersion: 1, findings: [{
  type: 'quality', severity: 'low', title: 'Nothing to report',
  claim: 'The stand-in agent had no findings.',
  evidence: { file, startLine: 1, endLine: 1, snippet: firstLine },
  suggestion: 'n/a', confidence: 'high',
}] }));
`,
  );
}
