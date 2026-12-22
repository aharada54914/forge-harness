import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { pathCandidates } from '../hostgen/executable-path.ts';
import { extname, join, relative, resolve, sep } from 'node:path';
import { WORKFLOW_STATES, type HostId } from '../contracts.ts';
import { computeWorktreeStateDigest } from '../ledger/worktree-digest.ts';
import { loadProjectStackConfig, STACK_PACKS } from '../packs/stacks.ts';
import { safeEnv, safeRepoOutputPath, scrubSecrets } from '../packs/support.ts';
import { executableCode, scanAntiAlibi } from './anti-alibi.ts';
import { asciiJson, editedPaths, normalizePayload } from './hook-guard.ts';

export interface PlanktonDiagnostic {
  rule: string;
  severity: 'error' | 'warning';
  file: string;
  line: number;
  message: string;
  why: string;
  fix: string;
  example?: string;
  complexity: 'trivial' | 'moderate' | 'complex';
}

const secret = /AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}/;
const redact = (value: string) => scrubSecrets(value).replace(new RegExp(secret, 'g'), '[REDACTED]');

export function analyzeAiAntiPatterns(rel: string, text: string, opts: {
  stacks?: string[]; blockExplicitAny?: boolean; maxCommentRatio?: number;
} = {}): PlanktonDiagnostic[] {
  const file = redact(rel);
  const diagnostics: PlanktonDiagnostic[] = [];
  const comments = new Set<number>();
  const anyLines: number[] = [];
  const hits = scanAntiAlibi(rel, text, {
    commentLine: line => comments.add(line),
    explicitAny: opts.blockExplicitAny !== false && /\.(?:[cm]?ts|tsx)$/i.test(rel) ? line => anyLines.push(line) : undefined,
  });
  for (const {rule, line} of hits) diagnostics.push({
    file, line, rule, severity: 'error', complexity: 'moderate', message: 'Source contains a suppression or discarded code.',
    why: 'Suppressions can hide a failed check and commented-out code can obscure current behavior.',
    fix: 'Address the underlying finding or remove the obsolete code.',
  });
  for (const line of anyLines) diagnostics.push({
    file, line, rule: 'AI_EXPLICIT_ANY', severity: 'error', complexity: 'moderate', message: 'Explicit any type.',
    why: 'AI agents default to `any` when type inference fails, erasing boundary safety.',
    fix: 'Use a concrete type or narrow an unknown value before use.',
    example: '// Bad: function f(x: any)\n// Good: function f(x: unknown)',
  });
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/);
  const count = lines.filter(line => line.trim()).length;
  if (count >= 20 && comments.size / count > (opts.maxCommentRatio ?? 0.65)) diagnostics.push({
    file, line: 1, rule: 'AI_COMMENT_FLOOD', severity: 'warning', complexity: 'trivial', message: 'High proportion of comment lines.',
    why: 'Excess commentary makes the implementation harder to follow.',
    fix: 'Keep comments that explain decisions and remove repeated descriptions of the code.',
  });
  if (/\.rs$/i.test(rel)) {
    const code = executableCode(rel, text);
    for (const match of code.matchAll(/#\s*(!?)\s*\[\s*allow\s*\(([^)]*)\)/g)) {
      if (!match[1] && !/\bclippy\s*::/.test(match[2])) continue;
      diagnostics.push({ file, line: code.slice(0, match.index).split('\n').length, rule: 'RUST_ALLOW_ATTRIBUTE',
        severity: 'error', complexity: 'moderate', message: 'Lint suppression attribute.',
        why: 'An allow attribute can conceal defects from Clippy.', fix: 'Resolve the lint and remove the allow attribute.' });
    }
  }
  lines.forEach((line, index) => {
    if (secret.test(line)) diagnostics.push({ file, line: index + 1, rule: 'AI_PLAINTEXT_SECRET',
      severity: 'error', complexity: 'complex', message: 'Possible plaintext credential [REDACTED].',
      why: 'A committed credential can grant unintended access.', fix: 'Remove the literal, use a secret store, and rotate the exposed credential.' });
  });
  return diagnostics;
}

export function computeRoutingTier(diagnostics: PlanktonDiagnostic[]) {
  if (diagnostics.some(d => d.complexity === 'complex')) return 'high';
  if (diagnostics.some(d => d.complexity === 'moderate')) return 'standard';
  return diagnostics.length ? 'fast' : 'none';
}

export function formatActionableDiagnostics(diagnostics: PlanktonDiagnostic[], maxDiagnostics = 20): string {
  return diagnostics.slice(0, maxDiagnostics).map(d =>
    redact(`${d.severity.toUpperCase()}: [${d.rule}] ${d.file}:${d.line} - ${d.message}\nWHY: ${d.why}\nFIX: ${d.fix}` +
      (d.example ? '\nEXAMPLE: ' + d.example : ''))).join('\n\n');
}

type ToolOutput = { exitCode: number; stdout: string };
export type ToolRunner = (bin: string, args: string[], cwd: string, writeFile?: string) => ToolOutput | undefined;
interface HookOptions { cwd: string; harnessRoot: string; forceHost?: HostId }
export interface PostToolHookResult {
  ok: boolean; exitCode: 0; stdout: string; stderr: string; detectedHost: HostId; formatted: boolean;
  diagnostics: PlanktonDiagnostic[]; routingTier: ReturnType<typeof computeRoutingTier>;
}

// The synchronous host protocol delegates project binaries to Forge's existing OS sandbox.
const sandboxWorker = `const {runSandboxedCommand} = await import(process.argv[1]);
const {argv, options} = JSON.parse(process.argv[2]);
const result = await runSandboxedCommand(argv, options);
process.stdout.write(result.stdout);
process.exitCode = result.exitCode;`;
const runTool: ToolRunner = (bin, args, cwd, writeFile) => {
  const name = process.platform === 'win32' ? bin + '.exe' : bin;
  const binary = [join(cwd,'node_modules','.bin',name), ...pathCandidates(name,{absoluteOnly:true,unquote:false,extensions:['']})]
    .find(file => statSync(file, {throwIfNoEntry: false})?.isFile());
  if (!binary) return;
  const timeoutMs = 8000;
  const options = {cwd, timeoutMs, isolatedInputs: true, denyLoopback: true, readOnlyWorktree: !writeFile, allowedWriteDir: writeFile};
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', sandboxWorker, new URL('../packs/support.ts', import.meta.url).href,
    JSON.stringify({argv: [binary, ...args], options})], {cwd, env: safeEnv(cwd), encoding: 'utf8', timeout: timeoutMs + 2000});
  if (!result.error && result.status !== null) return {exitCode: result.status, stdout: result.stdout};
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function lintDiagnostics(bin: string, output: string, rel: string, cwd: string, text: string): PlanktonDiagnostic[] {
  const diagnostics: PlanktonDiagnostic[] = [];
  const chunks = bin === 'cargo' ? output.split('\n') : [output];
  for (const chunk of chunks) {
    let data: unknown;
    try { data = JSON.parse(chunk); } catch { continue; }
    const envelope = record(data);
    const rows = bin === 'cargo' ? (envelope.reason === 'compiler-message' ? [envelope.message] : []) :
      list(Array.isArray(data) ? data : envelope.diagnostics ?? envelope.Issues);
    for (const row of rows.map(record)) {
      const loc = record(row.location);
      const span = list(row.spans).map(record).find(s => s.is_primary);
      const pos = record(row.Pos);
      const filename = row.filename ?? record(loc.path).file ?? loc.path ?? pos.Filename ?? span?.file_name;
      if (typeof filename === 'string' && resolve(cwd, filename) !== resolve(cwd, rel)) continue;
      const message = row.description ?? row.Text ?? row.message;
      if (typeof message !== 'string') continue;
      const offset = list(loc.span)[0];
      const line = loc.row ?? record(loc.start).line ?? pos.Line ?? span?.line_start ??
        record(record(list(row.labels)[0]).span).line ?? row.line ??
        (typeof offset === 'number' ? Buffer.from(text).subarray(0, offset).toString().split('\n').length : 1);
      const rule = row.category ?? row.FromLinter ?? (typeof row.code === 'string' ? row.code : record(row.code).code) ?? bin;
      const help = row.help ?? record(row.fix).message;
      diagnostics.push({ file: redact(rel), line: typeof line === 'number' && line > 0 ? line : 1, rule: redact(String(rule)),
        severity: [row.severity, row.Severity, row.level].includes('warning') ? 'warning' : 'error',
        complexity: 'moderate', message: redact(message), why: `The source violates a configured ${bin} check.`,
        fix: typeof help === 'string' ? redact(help) : 'Correct the reported code and run the linter again.' });
    }
  }
  return diagnostics;
}

function safeEditedFile(root: string, base: string, raw: string): string | undefined {
  if (raw.split(/[\\/]/).includes('..')) return;
  const target = safeRepoOutputPath(root, resolve(base, raw));
  if (!target) return;
  const stat = statSync(target, {throwIfNoEntry: false});
  if (!stat?.isFile() || stat.nlink !== 1) return;
  const file = realpathSync.native(target);
  const rel = relative(root, file).split(sep).join('/');
  if (/(?:^|\/)(?:\.aws|\.ssh|\.gnupg)(?:\/|$)|\.(?:pem|p12|pfx|key)$/i.test(rel)) return;
  return file;
}

export function evaluatePostToolHook(rawPayload: string, opts: HookOptions & {runner?: ToolRunner}): PostToolHookResult {
  const result: PostToolHookResult = {ok: true, exitCode: 0, stderr: '', stdout: '', detectedHost: opts.forceHost ?? 'claude-code',
    formatted: false, diagnostics: [], routingTier: 'none'};
  try {
    const payload: unknown = JSON.parse(rawPayload);
    const call = normalizePayload(payload);
    result.detectedHost = opts.forceHost ?? call.host;
    const paths = editedPaths(call);
    if (!paths.length) return result;
    const root = realpathSync.native(opts.cwd);
    const config = loadProjectStackConfig(root, opts.harnessRoot);
    if (config.plankton?.enabled === false) return result;
    const dir = call.args.workdir ?? call.args.cwd ?? call.args.Cwd ?? record(payload).tool_cwd ?? record(payload).cwd ?? root;
    if (typeof dir !== 'string') return result;
    const base = realpathSync.native(resolve(root, dir));
    const files = new Set(paths.map(raw => safeEditedFile(root, base, raw)).filter(f => f !== undefined));
    const runner = opts.runner ?? runTool;
    for (const file of files) {
      const rel = relative(root, file).split(sep).join('/');
      const packs = config.stacks.map(id => STACK_PACKS[id]).filter(pack => pack.extensions.includes(extname(rel).toLowerCase()));
      const run = (phase: 'formatters' | 'linters', text = '') => {
        const seen = new Set<string>();
        for (const command of packs.flatMap(pack => pack[phase])) {
          if (safeEditedFile(root, root, rel) !== file) return;
          const args = command.args(file);
          const key = JSON.stringify([command.bin, args]);
          if (seen.has(key)) continue;
          seen.add(key);
          try {
            const out = runner(command.bin, args, root, phase === 'formatters' ? file : undefined);
            if (out && phase === 'formatters') result.formatted ||= out.exitCode === 0;
            if (out && phase === 'linters') result.diagnostics.push(...lintDiagnostics(command.bin, out.stdout, rel, root, text));
          } catch { continue; }
        }
      };
      if (config.plankton?.autoFormat !== false) run('formatters');
      if (safeEditedFile(root, root, rel) !== file) continue;
      const text = readFileSync(file, 'utf8');
      run('linters', text);
      result.diagnostics.push(...analyzeAiAntiPatterns(rel, text, config.plankton));
    }
    result.routingTier = computeRoutingTier(result.diagnostics);
    if (!result.diagnostics.length) return result;
    const diagnosticCount = result.diagnostics.length;
    result.diagnostics = result.diagnostics.slice(0, config.plankton?.maxDiagnostics ?? 20);
    const additionalContext = formatActionableDiagnostics(result.diagnostics, result.diagnostics.length);
    const hookEventName = 'PostToolUse';
    result.stdout = asciiJson(result.detectedHost === 'claude-code' ? {hookSpecificOutput: {hookEventName, additionalContext}} :
      {decision: 'allow', hookEventName, additionalContext, routingTier: result.routingTier, diagnosticCount}) + '\n';
  } catch { /* A post-edit observation cannot veto the completed edit. */ }
  return result;
}

export interface StopHookResult {
  allowStop: boolean; exitCode: 0 | 2; stdout: string; stderr: string; detectedHost: HostId; reason?: string;
}

export function evaluateStopHook(rawPayload: string, opts: HookOptions): StopHookResult {
  let detectedHost = opts.forceHost ?? 'claude-code';
  let reason = 'Cannot validate the Stop payload or change ledger.';
  try {
    const payload = JSON.parse(rawPayload);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid Stop payload');
    detectedHost = opts.forceHost ?? ('toolCall' in payload ? 'antigravity' : 'toolName' in payload || payload.hookEventName === 'agentStop' ?
      'copilot' : 'turn_id' in payload ? 'codex' : 'claude-code');
    const pass = {allowStop: true, exitCode: 0, stdout: '', stderr: '', detectedHost} as const;
    if (payload.stop_hook_active === true) return {...pass, reason: 'stop_hook_active loop guard'};
    const root = realpathSync.native(opts.cwd);
    const changes = join(root, 'changes');
    if (!lstatSync(changes, {throwIfNoEntry: false})) return pass;
    if (realpathSync.native(changes) !== changes) throw new Error('Invalid ledger directory');
    let digest: string | undefined;
    for (const id of readdirSync(changes).filter(name => /^CHG-\d{3,}$/.test(name)).sort()) {
      const dir = join(changes, id);
      if (realpathSync.native(dir) !== dir) throw new Error('Invalid change directory');
      const stateFile = join(dir, 'state.json');
      if (!lstatSync(stateFile, {throwIfNoEntry: false})) continue;
      if (realpathSync.native(stateFile) !== stateFile || !statSync(stateFile).isFile()) throw new Error('Invalid state file');
      const {state} = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (!WORKFLOW_STATES.includes(state)) throw new Error('Invalid change state');
      if (state !== 'IMPLEMENTING' && state !== 'SELF_CHECKING') continue;
      reason = `Run forge verify --change ${id} before stopping. A passing receipt for the current worktree is required.`;
      const file = join(dir, 'evidence', 'verify.json');
      if (!existsSync(file) || realpathSync.native(file) !== file || !statSync(file).isFile()) throw new Error('Missing verify receipt');
      const receipt = JSON.parse(readFileSync(file, 'utf8'));
      if (receipt.status !== 'PASS' || receipt.worktree_digest !== (digest ??= computeWorktreeStateDigest(root))) throw new Error('Unverified change');
    }
    return pass;
  } catch {
    const anti = detectedHost === 'antigravity';
    return {allowStop: false, exitCode: anti ? 0 : 2, detectedHost, reason, stderr: anti ? '' : reason + '\n',
      stdout: asciiJson({decision: anti ? 'deny' : 'block', reason}) + '\n'};
  }
}
