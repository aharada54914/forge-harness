import { pathCandidates } from '../hostgen/executable-path.ts';
import { launchDirectory, windowsIndex } from '../hostgen/windows-path.ts';
import { nativeSeatbeltStatus, stagePeerRuntime, type PeerRuntime } from '../daemon/peer-credentials.ts';
import { privateSocketDirectory } from '../daemon/socket-directory.ts';
import { requestNestedCommand, serveNestedCommands, unavailable, validBrokerSocket } from './seatbelt-broker.ts';
import { gitWorktree } from '../ledger/git-head.ts';
import { excludedWorktreeInput, seatbeltInputMask, toPosix } from '../ledger/worktree-digest.ts';
// Shared plumbing for packs / overdrive / dashboard: diagnostics, git, hashing, scrubbing,
// shell-free process execution with process-tree reaping.
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, createPublicKey, verify } from 'node:crypto';
import { type Dirent, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmdirSync, statSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { validateAgainstSchemaFile } from '../pure/schema-validator.ts';
import { homedir, tmpdir, userInfo } from 'node:os';
import { canonicalizeJcs, jcsSha256 } from '../pure/jcs.ts';
import { ForgeError } from '../contracts.ts';
import { parseYaml } from './yaml.ts';

export type DiagStatus = 'PASS' | 'NO_CHANGE' | 'FAIL' | 'BLOCKED' | 'UNKNOWN' | 'CONFIG_AUTH_ERROR';
export type SourceCommand = 'diagnose' | 'interrogate' | 'eval' | 'doctor' | 'sql-verify' | 'cloud-validate' | 'ui-verify';

export interface RunProof {
  command: string;
  exit_code: number;
  observed_excerpt: string;
  breaks_intent: string;
}

export interface Finding {
  code: string;
  severity: 'error' | 'warning' | 'info';
  engine: string;
  message: string;
  remediation: string;
  blocking: boolean;
  file?: string;
  line?: number;
  column?: number;
  doc_ref?: string;
  run_proof?: RunProof;
}

export interface Diagnostic {
  schema: 'forge-diagnostic/v1';
  command: string;
  source_command: SourceCommand;
  status: DiagStatus;
  exit_code: 0 | 1 | 2 | 3 | 78;
  timestamp: string;
  git_sha: string | null;
  duration_ms?: number;
  secrets_scrubbed: true;
  evidence_path?: string;
  evidence_sha256?: string;
  dropped_unproven_count?: number;
  gate_calibration_verified?: boolean;
  principles?: { name: string; text: string }[];
  findings: Finding[];
}

const STATUS_EXIT: Readonly<Record<DiagStatus, Diagnostic['exit_code']>> = {
  PASS: 0,
  NO_CHANGE: 0,
  FAIL: 1,
  BLOCKED: 2,
  UNKNOWN: 3,
  CONFIG_AUTH_ERROR: 78,
};

export const exitFor = (status: DiagStatus): number => STATUS_EXIT[status];
export const nowIso = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
export const sha256 = (input: string | Uint8Array): string => createHash('sha256').update(input).digest('hex');
export const sha256File = (path: string): string => sha256(readFileSync(path));
export { toPosix };
export const cmpCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const rel = (root: string, p: string): string => toPosix(relative(root, p)) || '.';
export const randomId = (bytes = 6): string => randomBytes(bytes).toString('hex');
export const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

export interface FindingExtra {
  engine: string;
  blocking?: boolean;
  severity?: Finding['severity'];
  file?: string;
  line?: number;
  column?: number;
  doc_ref?: string;
  run_proof?: RunProof;
}

export const finding = (code: string, message: string, remediation: string, extra: FindingExtra): Finding => {
  const blocking = extra.blocking ?? true;
  const f: Finding = {
    code,
    severity: extra.severity ?? (blocking ? 'error' : 'warning'),
    engine: extra.engine,
    message: clip(scrubSecrets(message), 1024),
    remediation: clip(scrubSecrets(remediation), 1024),
    blocking,
  };
  if (extra.file !== undefined) f.file = extra.file;
  if (extra.line !== undefined && extra.line >= 1) f.line = extra.line;
  if (extra.column !== undefined && extra.column >= 1) f.column = extra.column;
  if (extra.doc_ref !== undefined) f.doc_ref = extra.doc_ref;
  if (extra.run_proof !== undefined) f.run_proof = extra.run_proof;
  return f;
};

/** Status follows the findings (any blocking finding => FAIL) unless a harder status is given explicitly. */
export const makeDiagnostic = (
  command: string,
  source: SourceCommand,
  findings: Finding[],
  cwd: string,
  opts: { status?: DiagStatus; startedAt?: number; extra?: Partial<Diagnostic> } = {},
): Diagnostic => {
  const status = opts.status ?? (findings.some((f) => f.blocking) ? 'FAIL' : 'PASS');
  const normalized = status === 'PASS' || status === 'NO_CHANGE' ? findings.map((f) => ({ ...f, blocking: false })) : findings;
  const d = {
    schema: 'forge-diagnostic/v1',
    command,
    source_command: source,
    status,
    exit_code: STATUS_EXIT[status],
    timestamp: nowIso(),
    git_sha: gitHead(cwd),
    ...opts.extra,
    findings: normalized,
  };
  const receipt: Diagnostic = {
    ...scrubReceipt(d),
    schema: 'forge-diagnostic/v1',
    ...(opts.startedAt !== undefined ? { duration_ms: Math.max(0, Math.round(performance.now() - opts.startedAt)) } : {}),
    secrets_scrubbed: true,
  };
  const validation = validateAgainstSchemaFile('diagnostic-result.schema.json', receipt);
  if (!validation.valid) throw new TypeError(validation.errors.join('; '));
  return receipt;
};

export const schemaErrors = (schemaName: string, data: unknown, harnessRoot: string): string[] => {
  const r = validateAgainstSchemaFile(schemaName, data, harnessRoot);
  return r.valid ? [] : r.errors;
};

// ---------- git ----------
export const git = (cwd: string, args: string[]): { ok: boolean; out: string } => {
  try {
    const metadataOnly = ['check-ref-format','config','log','merge-base','rev-list','show-ref'].includes(args[0]) ||
      (args[0] === 'rev-parse' && ['--verify','HEAD^{tree}','--path-format=absolute'].includes(args[1]));
    const metadata = metadataOnly ? windowsIndex(cwd) : undefined;
    const out = execFileSync('git', [...(metadata?.args ?? []), ...args], { cwd: metadata?.cwd ?? launchDirectory(cwd), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: false, windowsHide: true });
    return { ok: true, out: out.trim() };
  } catch {
    return { ok: false, out: '' };
  }
};

export const gitHead = (cwd: string): string | null => {
  try {
    const head = gitWorktree(cwd).head();
    return head === 'UNBORN' ? null : head;
  } catch { return null; }
};

// ---------- files ----------
export const DEFAULT_SKIP: ReadonlySet<string> = new Set(['.git', 'node_modules', '.forge', 'cdk.out', 'dist', '.venv']);

const forbiddenRepoPart = (part: string): boolean => part === '.git' || part.startsWith('.env');
const repoRelative = (root: string, path: string): string[] | null => {
  const relPath = relative(root, path);
  if (relPath === '..' || relPath.startsWith('..' + sep) || isAbsolute(relPath)) return null;
  const parts = relPath === '' ? [] : relPath.split(sep);
  return parts.some(forbiddenRepoPart) ? null : parts;
};

/** Output path inside `root`: every existing component (symlinks included) must resolve inside the repository and never touch `.git` or `.env*`. */
export const safeRepoOutputPath = (root: string, target: string): string | null => {
  const base = realpathSync.native(root);
  const path = resolve(base, target);
  const parts = repoRelative(base, path);
  if (parts === null) return null;
  let existing = base;
  for (const part of parts) {
    const next = join(existing, part);
    let link: boolean;
    try { link = lstatSync(next).isSymbolicLink(); } catch { break; }
    if (link) {
      let real: string;
      try { real = realpathSync.native(next); } catch { return null; }
      if (repoRelative(base, real) === null) return null;
    }
    existing = next;
  }
  return repoRelative(base, realpathSync.native(existing)) === null ? null : path;
};

export const readText = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf8') : null);
export const readYamlFile = (path: string): unknown => parseYaml(readFileSync(path, 'utf8'));
export const mtimeMs = (p: string): number => (existsSync(p) ? statSync(p).mtimeMs : 0);

export const walk = (root: string, accept: (relPath: string) => boolean, skip: ReadonlySet<string> = DEFAULT_SKIP, watch?: (path: string) => void): string[] => {
  const out: string[] = [];
  const visit = (dir: string): void => {
    watch?.(dir);
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    entries.sort((a, b) => cmpCodeUnit(a.name, b.name));
    for (const ent of entries) {
      if (skip.has(ent.name) || ent.name.startsWith('.env')) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) visit(p);
      else if (ent.isFile() && accept(rel(root, p))) out.push(p);
    }
  };
  visit(root);
  return out;
};

// ---------- secrets ----------
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  /(?<=(?:password|passwd|pwd|secret|token|apikey|api_key|aws_secret_access_key)\s*[=:]\s*)[^\s;'",]+/gi,
  /(?<=Bearer\s+)[A-Za-z0-9._~+/-]+=*/g,
  /(?<=:\/\/[^:/\s@]+:)[^@/\s]+(?=@)/g,
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export const scrubSecrets = (s: string): string => {
  const quoted = s.replace(/((?:password|passwd|pwd|secret|token|api[_-]?key|credential)["']?\s*[=:]\s*)(["'])(?:\\.|(?!\2)[\s\S])*?\2/gi,
    (_, prefix, quote) => prefix + quote + '[REDACTED]' + quote);
  return SECRET_PATTERNS.reduce((acc, re) => acc.replace(re, '[REDACTED]'), quoted);
};

/** Detached role attestations use operator-provisioned Ed25519 keys outside the repository. */
export function authenticatedReceipt(repoRoot: string, role: string, file: string) {
  try { return authenticatedAttestation(repoRoot, role, JSON.parse(readFileSync(file, 'utf8'))); }
  catch { return null; }
}

export function authenticatedAttestation(repoRoot: string, role: string, envelope: unknown, approverPublicKey?: string) {
  if (!/^[a-z][a-z0-9-]*$/.test(role)) return null;
  try {
    const root = realpathSync.native(repoRoot);
    const store = join(userInfo().homedir, '.config', 'forge', 'domain-trust');
    const scoped = join(store, 'projects', sha256(root), role + '.pem');
    const trust = realpathSync.native(existsSync(scoped) ? scoped : join(store, role + '.pem'));
    if (trust === root || trust.startsWith(root + sep)) return null;
    const pinned = createPublicKey(readFileSync(trust));
    const key = approverPublicKey === undefined ? pinned : createPublicKey(approverPublicKey);
    if (!key.equals(pinned)) return null;
    const { signature, ...payload } = envelope as Record<string, any>;
    if (key.asymmetricKeyType !== 'ed25519' || payload.role !== role || payload.repository !== root ||
        typeof signature !== 'string' || !verify(null, Buffer.from(canonicalizeJcs(payload)), key, Buffer.from(signature, 'base64'))) return null;
    return { payload, signer: sha256(key.export({ type: 'spki', format: 'der' })), digest: jcsSha256(payload) };
  } catch { return null; }
}

export function scrubReceipt<T>(data: T): T {
  if (typeof data === 'string') return scrubSecrets(data) as T;
  if (Array.isArray(data)) return data.map(scrubReceipt) as T;
  if (data !== null && typeof data === 'object') {
    return Object.fromEntries(Object.entries(data).map(([key, value]) => [
      scrubSecrets(key), /(?:^|[_-])(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|credential)s?$/i.test(key)
        && (typeof value === 'string' || (value !== null && typeof value === 'object')) ? '[REDACTED]' : scrubReceipt(value),
    ])) as T;
  }
  return data;
}

export function writeAtomic(file: string, text: string): void {
  const tmp = file + '.tmp-' + randomId(16);
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// ---------- processes ----------
export interface CmdResult {
  argv: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

/** Split a check into argv before launching it without a shell. */
export const tokenize = (cmd: string, platform: NodeJS.Platform = process.platform): string[] => {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] ?? '';
    if (platform === 'win32' && c === '\\' && quote !== "'") {
      let end = i + 1;
      while (cmd[end] === '\\') end++;
      const count = end - i;
      started = true;
      if (cmd[end] === '"') {
        cur += '\\'.repeat(Math.floor(count / 2));
        if (count % 2) cur += '"';
        else quote = quote ? '' : '"';
        i = end;
      } else {
        cur += '\\'.repeat(count);
        i = end - 1;
      }
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (c === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (quote) throw new Error(`unterminated quote in command: ${cmd}`);
  if (started) out.push(cur);
  const op = out.find((a) => /^(\||\|\||&&|;|>|>>|<|&)$/.test(a));
  if (op !== undefined) throw new Error(`shell operator "${op}" is not supported (commands run with shell: false)`);
  return out;
};

const SAFE_ENV_POSIX: readonly string[] = ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'];
const SAFE_ENV_WIN: readonly string[] = ['PATH', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP'];

/** SAFE_TOOL_ENV_ALLOWLIST: inherit only the allowlist; HOME (and Win32 profile dirs) point at an empty sandbox. */
export const safeEnv = (sandboxHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const k of process.platform === 'win32' ? SAFE_ENV_WIN : SAFE_ENV_POSIX) if (process.env[k] !== undefined) env[k] = process.env[k];
  const socketDir = process.env.FORGE_SOCKET_DIR;
  if (socketDir && privateSocketDirectory(socketDir)) env.FORGE_SOCKET_DIR = socketDir;
  if (process.env.FORGE_OS_SANDBOX_ACTIVE === '1') {
    env.FORGE_OS_SANDBOX_ACTIVE = '1';
    const broker = process.env.FORGE_SANDBOX_BROKER_SOCK;
    if (broker && validBrokerSocket(broker)) {
      env.FORGE_SANDBOX_BROKER_SOCK = broker;
      // Descendants use the same kernel-protected peer checker as their broker.
      const token = process.env.FORGE_PEER_RUNTIME;
      if (token && /^runtime-[a-zA-Z0-9]{6}$/.test(token)) env.FORGE_PEER_RUNTIME = token;
    }
  }
  env.HOME = sandboxHome;
  if (process.platform === 'win32') Object.assign(env, { USERPROFILE: sandboxHome, APPDATA: sandboxHome, LOCALAPPDATA: sandboxHome });
  return { ...env, ...extra };
};

export const killProcessTree = (pid: number): void => {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    } catch {
      // ESRCH-equivalent: the tree already exited.
    }
    return;
  }
  for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(-pid, sig);
    } catch {
      return;
    }
  }
};

export const runCommand = (
  argv: readonly string[],
  opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string; signal?: AbortSignal; mountFds?: number[] },
): Promise<CmdResult> =>
  new Promise((resolve) => {
    const started = performance.now();
    const [bin, ...args] = argv;
    if (!bin) {
      resolve({ argv: [...argv], exitCode: 2, stdout: '', stderr: 'empty command', timedOut: false, truncated: false, durationMs: 0 });
      return;
    }
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe', ...(opts.mountFds ?? [])],
    });
    let timedOut = false;
    let settled = false;
    let truncated = false;
    const capture = (stream: typeof child.stdout): Buffer[] => {
      const chunks: Buffer[] = [];
      let remaining = 1_000_000;
      stream!.on('data', (chunk: Buffer) => {
        if (chunk.length > remaining) truncated = true;
        const count = Math.min(remaining, chunk.length);
        if (count) chunks.push(chunk.subarray(0, count));
        remaining -= count;
      });
      return chunks;
    };
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(opts.input ?? '');
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killProcessTree(child.pid);
    }, opts.timeoutMs ?? 600_000);
    const cancel = () => { if (child.pid) killProcessTree(child.pid); };
    opts.signal?.addEventListener('abort', cancel, {once:true});
    if (opts.signal?.aborted) cancel();
    const finish = (exitCode: number, err: string): void => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', cancel);
      clearTimeout(timer);
      if (child.pid) killProcessTree(child.pid);
      resolve({ argv: [...argv], exitCode: timedOut ? 124 : exitCode, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() + err, timedOut, truncated, durationMs: Math.round(performance.now() - started) });
    };
    child.on('error', (e) => finish(127, e.message));
    child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1), ''));
  });

export interface SandboxOptions {
  cwd: string;
  allowedWriteDir?: string;
  readOnlyWorktree?: boolean;
  allowedReadDirs?: string[];
  allowedReadFiles?: string[];
  isolatedInputs?: boolean;
  allowLocalhost?: boolean;
  denyLoopback?: boolean;
  requireOsSandbox?: boolean;
  timeoutMs?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** Directories the command may never write, even through an otherwise writable grant. */
  denyWriteDirs?: string[];
  /** Lets a real model CLI read its install and login state and reach HTTPS; writes stay confined. */
  allowModelCliAccess?: boolean;
}

// A model CLI keeps its login and session state under the evaluator's home directory.
const MODEL_CLI_STATE = ['.codex', '.claude', '.config/claude', '.cache/claude', '.local/state/claude', 'Library/Caches/claude-cli-nodejs'];
const MODEL_CLI_READS = ['.local', '.nvm', '.config', 'Library/Keychains', 'Library/Preferences'];
const MODEL_CLI_ENV = ['USER', 'LOGNAME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'];
function evaluatorHome(opts: SandboxOptions) {
  return realpathSync.native(opts.env?.FORGE_EVALUATOR_HOME ?? homedir());
}
// Claude Code also keeps per-user scratch state in a fixed /tmp directory.
const modelCliState = (home: string) => [...MODEL_CLI_STATE.map(p => join(home, p)), '/private/tmp/claude-' + userInfo().uid];
const macTempRoot = '/private/var/folders';
export const reviewExcludedRoots = (home: string) => [...modelCliState(home), macTempRoot, '/private/tmp'];
/** A script's shebang searches PATH, so offer Forge's own Node first and no directory the project can write. */
export function modelCliPath(opts: SandboxOptions, home: string) {
  const real = (path: string) => { try { return [realpathSync.native(path)]; } catch { return []; } };
  const untrusted = [opts.cwd, ...(opts.denyWriteDirs ?? []), tmpdir(), ...reviewExcludedRoots(home)].flatMap(real);
  const trusted = pathCandidates(null, {absoluteOnly:true}).flatMap(real)
    .filter(dir => !dir.includes(delimiter) && !untrusted.some(root => within(root, dir)));
  return [dirname(realpathSync.native(process.execPath)), ...trusted].join(delimiter);
}
function modelCliEnv(opts: SandboxOptions) {
  const home = evaluatorHome(opts);
  const env: NodeJS.ProcessEnv = {HOME:home, PATH:modelCliPath(opts, home)};
  for (const key of MODEL_CLI_ENV) if (process.env[key]) env[key] = process.env[key];
  return env;
}
/** The Seatbelt read grants that do not depend on the project. A home directory adds the model CLI grants. */
export const seatbeltReadRoots = (home?: string) => [
  '/System', '/Library/Apple', '/Library/Developer/CommandLineTools', '/usr', '/bin', '/sbin', '/dev', '/opt/homebrew',
  '/private/var/db/timezone', '/private/etc/ssl', '/private/etc/openssl', dirname(dirname(realpathSync.native(process.execPath))),
  ...(home ? ['/Applications', '/Library/Keychains', '/Library/Preferences', '/private/etc', '/private/var/run',
    '/private/var/db/mds', macTempRoot, ...MODEL_CLI_READS.map(p => join(home, p)), ...modelCliState(home)] : []),
];

function linuxMaskEntries(dir: string) {
  if (process.platform !== 'linux') return readdirSync(dir, {withFileTypes:true});
  const fd = openLinuxPath(dir);
  try { return readdirSync('/proc/self/fd/' + fd, {withFileTypes:true}); }
  finally { closeSync(fd); }
}

// Enumerate names only. The empty read-only mounts hide underlying data even from native children.
function linuxInputMasks(roots: string[], maskRoot: string, protectedRoots: string[]): Map<string, string> {
  const fileMask = join(maskRoot, 'file'), dirMask = join(maskRoot, 'dir');
  writeFileSync(fileMask, '', {flag:'wx',mode:0});
  mkdirSync(dirMask, {mode:0});
  const masks = new Map<string, string>();
  const seen = new Set<string>();
  const visit = (dir: string): void => {
    if (dir === maskRoot || seen.has(dir)) return;
    seen.add(dir);
    for (const entry of linuxMaskEntries(dir)) {
      const path = join(dir, entry.name);
      if (entry.name.startsWith('.env') || protectedRoots.some(root => within(root, path) && excludedWorktreeInput(relative(root,path)))) {
        if (entry.isSymbolicLink()) throw new ForgeError('SANDBOX_UNAVAILABLE', 2, 'Cannot safely mask a protected symlink.');
        const source = entry.isDirectory() ? dirMask : entry.name.startsWith('.env') ? '/dev/null' : fileMask;
        masks.set(path, source);
      } else if (entry.isDirectory()) visit(path);
    }
  };
  try { roots.forEach(visit); } catch (error) {
    if (error instanceof ForgeError) throw error;
    throw new ForgeError('SANDBOX_UNAVAILABLE', 2, 'Unable to enumerate protected environment paths.');
  }
  return masks;
}

interface SandboxScope {
  writes: string[];
  denied: string[];
  readLimit: string;
  linux?: {reads: string[]; files: string[]; protectedRoots: string[]; masks: Map<string, string>; isolated: boolean};
  masks: string[];
  localhost: boolean;
}

interface BrokerContext {
  directory: string;
  firstSocket: string;
  socket: string;
  ancestors: SandboxScope[];
}

const subpath = (p: string) => '(subpath ' + JSON.stringify(p) + ')';
const literal = (p: string) => '(literal ' + JSON.stringify(p) + ')';
const within = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

// Pin canonical host objects component by component. bwrap verifies the mounted inode
// against the descriptor before exec, including when a writable ancestor is renamed.
function openLinuxPath(file: string): number {
  const pathOnly = 0o10000000; // Linux O_PATH is not exported by node:fs.
  let fd = openSync('/', pathOnly | constants.O_DIRECTORY);
  try {
    for (const part of file.split('/').filter(Boolean)) {
      if (part === '.' || part === '..') throw unavailable('Invalid mount source.');
      const next = openSync('/proc/self/fd/' + fd + '/' + part, pathOnly | constants.O_NOFOLLOW);
      closeSync(fd);
      fd = next;
      if (fstatSync(fd).isSymbolicLink()) throw unavailable('Mount source changed.');
    }
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

function sandboxPrefix(writeDir: string, temp: string, opts: SandboxOptions, context?: BrokerContext, scopes?: SandboxScope[], peer?: PeerRuntime, maskRoot?: string,
  fds: number[] = [], maskChecks: string[] = []): string[] | null {
  const projectReads = [realpathSync.native(opts.cwd), ...(opts.isolatedInputs ? [] : [resolve(import.meta.dirname, '../..')]),
    ...(opts.allowedReadDirs ?? []).map(p => realpathSync.native(p))];
  const readFiles = (opts.allowedReadFiles ?? []).map(path => realpathSync.native(path));
  if (readFiles.some(file => file.split(sep).some(part => part.startsWith('.env'))))
    throw new ForgeError('SANDBOX_UNAVAILABLE', 2, 'Cannot grant access to an environment file.');
  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
    const home = opts.allowModelCliAccess ? evaluatorHome(opts) : undefined;
    const cliState = home ? modelCliState(home) : [];
    const read = [...seatbeltReadRoots(home), ...projectReads, writeDir, temp, ...(peer ? [peer.dir] : [])];
    const denied = [...new Set([...(peer ? [dirname(peer.dir)] : []), ...(opts.readOnlyWorktree || home ? [realpathSync.native(opts.cwd)] : []),
      ...(opts.denyWriteDirs ?? []).map(p => realpathSync.native(p))])];
    const ancestors = context?.ancestors ?? [];
    const masks = opts.readOnlyWorktree || opts.isolatedInputs ? [seatbeltInputMask(realpathSync.native(opts.cwd))] : [];
    const scope = {
      writes: [writeDir, temp], denied, masks,
      readLimit: '(require-any ' + [literal('/'), ...read.map(subpath), ...readFiles.map(literal)].join(' ') + ')',
      localhost: !opts.denyLoopback && opts.allowLocalhost !== false,
    };
    scopes?.push(scope);
    const profile = [
      '(version 1)', '(allow default)', '(deny network*)',
      ...(!scope.localhost || ancestors.some(s => !s.localhost) ? [] : [
        '(allow network-bind network-inbound (local ip "localhost:*"))',
        '(allow network-outbound (remote ip "localhost:*"))',
      ]),
      '(allow network* ' + subpath(temp) + ')',
      ...(home ? ['(allow network-outbound (remote tcp "*:443"))', '(allow network-outbound ' + literal('/private/var/run/mDNSResponder') + ')',
        '(allow file-read-data ' + literal(home) + ' ' + literal(join(home, '.claude.json')) + ')'] : []),
      '(deny file-read-data)', '(allow file-read-data (literal "/") ' + read.map(subpath).join(' ') + ' ' +
        readFiles.map(path => '(literal ' + JSON.stringify(path) + ')').join(' ') + ')',
      '(deny file-read-data (regex #"/[.]env[^/]*($|/)"))',
      ...masks,
      '(deny file-write*)', '(allow file-write* ' + subpath(writeDir) + ' ' + subpath(temp) + ' (literal "/dev/null"))',
      ...(home ? ['(allow file-write* ' + cliState.map(subpath).join(' ') + ' (regex #"^' + home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[.]claude[.]json"))'] : []),
      // The project stays read-only regardless of any earlier grant.
      ...(denied.length ? ['(deny file-write* ' + denied.map(subpath).join(' ') + ')'] : []),
      ...ancestors.flatMap(parent => [
        '(deny file-read-data (require-not ' + parent.readLimit + '))',
        '(deny file-write* (require-not (require-any ' + [...parent.writes.map(subpath), literal('/dev/null')].join(' ') + ')))',
        ...parent.masks,
        ...(parent.denied.length ? ['(deny file-write* ' + parent.denied.map(subpath).join(' ') + ')'] : []),
      ]),
      ...(context ? [
        '(deny file-write* ' + subpath(context.directory) + ' ' + literal(context.firstSocket) + ')',
        '(deny file-write-unlink ' + literal(dirname(context.firstSocket)) + ')',
        '(deny network* ' + subpath(context.directory) + ' ' + literal(context.firstSocket) + ')',
        '(allow network-outbound ' + literal(context.socket) + ')',
      ] : []),
    ].join('\n');
    return ['/usr/bin/sandbox-exec', '-p', profile];
  }
  if (process.platform === 'linux' && existsSync('/usr/bin/bwrap')) {
    const args = ['/usr/bin/bwrap', '--unshare-all', ...(opts.allowModelCliAccess ? ['--share-net'] : []), '--die-with-parent', '--new-session'];
    const parents = (context?.ancestors ?? []).map(scope => scope.linux!);
    const isolated = !!opts.isolatedInputs || parents.some(parent => parent.isolated);
    const reads = [...new Set([dirname(dirname(realpathSync.native(process.execPath))), ...projectReads])];
    const denied = (opts.denyWriteDirs ?? []).filter(existsSync).map(p => realpathSync.native(p));
    const writes = [writeDir, temp];
    const grants = [...reads, ...readFiles, ...writes, ...denied];
    const protectedRoots = [...new Set(parents.flatMap(parent => parent.protectedRoots))];
    if (opts.readOnlyWorktree || opts.isolatedInputs) protectedRoots.push(projectReads[0]);
    for (const parent of parents) {
      if (grants.some(p => (!parent.reads.some(dir => within(dir,p)) && !(readFiles.includes(p) && parent.files.includes(p))) ||
          [...parent.masks.keys()].some(mask => within(mask,p)) ||
          p.split(sep).some(part => part.startsWith('.env')) || parent.protectedRoots.some(root => within(root,p) && excludedWorktreeInput(relative(root,p))))) {
        throw unavailable('Nested mount exceeds its parent.');
      }
    }
    if (context && parents.length && grants.some(p => within(p, context.directory) || within(context.directory, p)))
      throw unavailable('Cannot grant the broker directory.');
    // The last covering mount decides whether a host path is visible in the child.
    const layers: {path: string; host: boolean}[] = [];
    const hostBind = (path: string) => {
      layers.push({path, host:true});
      args.push('--ro-bind', path, path);
    };
    const hide = (flag: string, path: string) => {
      layers.push({path, host:false});
      args.push(flag, path);
    };
    const mount = (source: string, writable = false) => {
      layers.push({path:source, host:true});
      const flag = writable ? '--bind' : '--ro-bind';
      if (parents.length) {
        const fd = openLinuxPath(source);
        fds.push(fd);
        args.push(flag + '-fd', String(fds.length + 2), source);
      } else args.push(flag, source, source);
    };
    if (isolated) {
      for (const dir of ['/usr', '/bin', '/lib', '/lib64', '/sbin'].filter(existsSync)) hostBind(dir);
    } else hostBind('/');
    // Hide private homes, IPC endpoints and temporary data before re-exposing the selected worktree.
    const privateRoots = isolated ? [] : ['/home', '/root', '/run', '/tmp', '/var/tmp'].filter(existsSync);
    for (const dir of privateRoots) hide('--tmpfs', dir);
    for (const dir of reads) mount(dir);
    for (const file of readFiles) mount(file);
    hide('--dev', '/dev');
    hide('--proc', '/proc');
    for (const dir of writes) mount(dir, true);
    if (opts.allowModelCliAccess) {
      const home = evaluatorHome(opts);
      for (const dir of MODEL_CLI_READS.map(p => join(home, p)).filter(existsSync)) hostBind(dir);
      for (const dir of MODEL_CLI_STATE.map(p => join(home, p)).filter(existsSync)) mount(dir, true);
      // systemd-resolved links resolv.conf into /run, which is hidden above. Expose only the file it names.
      for (const file of ['/etc/resolv.conf', '/etc/hosts', '/etc/ssl', '/etc/ca-certificates'].filter(existsSync)) {
        hostBind(isolated ? file : realpathSync.native(file));
      }
    }
    for (const dir of denied) mount(dir);
    for (const dir of new Set((context?.ancestors ?? []).flatMap(s => s.denied)))
      if (writes.some(w => within(w, dir))) mount(dir);
    if (peer) {
      hide('--tmpfs', dirname(peer.dir));
      hostBind(peer.dir);
      args.push('--remount-ro',dirname(peer.dir));
    }
    if (context) {
      hide('--tmpfs', context.directory);
      args.push('--ro-bind', context.socket, context.firstSocket, '--remount-ro', context.directory);
    }
    if (!maskRoot) throw unavailable('Missing input mask directory.');
    // Reapply each ancestor's exclusions to every directory the child mounts from the host.
    const maskDirs = [...new Set([...projectReads, ...writes, ...denied, ...parents.flatMap(parent =>
      parent.protectedRoots.filter(root => grants.some(grant => within(grant, root))))])];
    const masks = linuxInputMasks(maskDirs, maskRoot, protectedRoots);
    for (const parent of parents) for (const [path, source] of parent.masks) {
      if (!layers.findLast(layer => within(layer.path, path))?.host) continue;
      try {
        const fd = openLinuxPath(path);
        try {
          const target = fstatSync(fd);
          if (statSync(source).isDirectory() ? !target.isDirectory() : !target.isFile()) {
            throw unavailable('Inherited mask target changed type.');
          }
        } finally { closeSync(fd); }
      } catch { throw unavailable('Cannot reapply an inherited input mask.'); }
      masks.set(path, source);
    }
    // The checker confirms each pinned inode at its no-follow path after bwrap drops capabilities.
    for (const [path, source] of masks) {
      const fd = openLinuxPath(source);
      fds.push(fd);
      const st = fstatSync(fd, {bigint:true});
      args.push('--ro-bind-fd', String(fds.length + 2), path);
      maskChecks.push('--verify-mask', [st.dev, st.ino, st.isDirectory() ? 'd' : 'f', path].join(':'));
    }
    scopes?.push({writes, denied:[...denied, ...(opts.readOnlyWorktree ? [projectReads[0]] : [])],
      localhost:!opts.denyLoopback && opts.allowLocalhost !== false, readLimit:'', masks:[],
      linux:{reads:[...reads,...writes], files:readFiles, protectedRoots, masks, isolated}});
    args.push('--cap-drop', 'ALL');
    for (const dir of privateRoots) args.push('--remount-ro', dir);
    if (isolated) args.push('--remount-ro', '/');
    args.push('--chdir', realpathSync.native(opts.cwd), '--');
    return args;
  }
  return null;
}

// Each exec starts a new process and module instance. Cache the kernel result for
// repeated checks in the daemon. Every actual command still installs a new profile.
let kernelSeatbelt: boolean | undefined;

/** Ask the kernel about this process. The launcher marker alone is not proof. */
export function seatbeltActive(): boolean {
  if (process.platform !== 'darwin') return false;
  if (kernelSeatbelt !== undefined) return kernelSeatbelt;
  try {
    const status = nativeSeatbeltStatus();
    if (status === 0 || status === 1) return kernelSeatbelt = status === 1;
  } catch { /* Missing or untrusted native runtime. */ }
  throw unavailable('Cannot query kernel Seatbelt status.');
}

/** Backend failures never retry outside the kernel sandbox. */
export async function runSandboxedCommand(argv: readonly string[], opts: SandboxOptions): Promise<CmdResult> {
  const darwin = process.platform === 'darwin';
  const inherited = process.env.FORGE_OS_SANDBOX_ACTIVE === '1';
  const active = darwin ? seatbeltActive() : process.platform === 'linux' && inherited;
  const broker = process.env.FORGE_SANDBOX_BROKER_SOCK;
  if (darwin && !active && process.env.FORGE_OS_SANDBOX_ACTIVE === '1') throw unavailable('Cannot confirm inherited Seatbelt.');
  if (active && (process.env.FORGE_OS_SANDBOX_ACTIVE !== '1' || !broker || !validBrokerSocket(broker))) {
    throw unavailable('Active sandbox has no trusted broker for a narrower command.');
  }
  const base = darwin && !active ? '/private/tmp' : tmpdir();
  const temp = realpathSync.native(mkdtempSync(join(base, 'fg-')));
  let brokerDir: string | undefined;
  try {
    if (process.platform === 'win32') {
      const {runWindowsSandbox} = await import('./windows-sandbox.ts');
      const env = safeEnv(temp, {TMP:temp, TEMP:temp, TMPDIR:temp});
      for (const key of commandEnv) if (opts.env?.[key]) env[key] = opts.env[key];
      if (opts.allowModelCliAccess) Object.assign(env, modelCliEnv(opts));
      return await runWindowsSandbox(argv, opts, temp, env);
    }
    if (darwin) mkdirSync(join(temp, 's'), {mode:0o700});
    if (active) {
      const forwarded = Object.fromEntries(Object.entries(opts.env ?? {}).filter(([key]) => commandEnv.includes(key)));
      return await requestNestedCommand(broker!, {argv:[...argv], opts:{...opts, env:forwarded}, temp, path:process.env.PATH ?? ''});
    }
    let context: BrokerContext | undefined;
    if (process.platform === 'linux' && !opts.allowModelCliAccess && existsSync('/usr/bin/bwrap')) {
      brokerDir = mkdtempSync('/tmp/fg-');
      const socket = join(brokerDir, 'b.sock');
      context = {directory:brokerDir,firstSocket:socket,socket,ancestors:[]};
    } else if (darwin && !opts.allowModelCliAccess) {
      const directory = join(temp,'b');
      mkdirSync(directory, {mode:0o700});
      const socket = join(temp,'b.sock');
      context = {directory,firstSocket:socket,socket,ancestors:[]};
    }
    const peer = stagePeerRuntime();
    try { return await launchSandbox(argv, opts, temp, peer, context); }
    finally { peer?.close(); }
  } finally {
    if (brokerDir) rmSync(brokerDir, {recursive:true,force:true});
    rmSync(temp, {recursive:true,force:true});
  }
}

const commandEnv = ['GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME',
  'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL', 'FORGE_EVALUATOR_ROLE', 'FORGE_REVIEW_INPUTS_SHA256',
  'FORGE_CHANGE_ID', 'FORGE_EVAL_PHASE', 'FORGE_AUTHOR_MODEL_FAMILY'];

async function launchSandbox(argv: readonly string[], opts: SandboxOptions, temp: string, peer: PeerRuntime | undefined, context?: BrokerContext,
  callerPath?: string, signal?: AbortSignal): Promise<CmdResult> {
  const linux = process.platform === 'linux' && existsSync('/usr/bin/bwrap');
  const maskRoot = linux ? mkdtempSync('/tmp/fg-masks-') : undefined;
  const mountFds: number[] = [];
  try {
    return await launchWithMounts(argv, opts, temp, peer, context, callerPath, signal, maskRoot, mountFds);
  } finally {
    mountFds.forEach(closeSync);
    if (maskRoot) {
      const dir = join(maskRoot, 'dir');
      if (existsSync(dir)) rmdirSync(dir);
      rmSync(maskRoot, {recursive:true,force:true});
    }
  }
}

async function launchWithMounts(argv: readonly string[], opts: SandboxOptions, temp: string, peer: PeerRuntime | undefined,
  context: BrokerContext | undefined, callerPath: string | undefined, signal: AbortSignal | undefined,
  maskRoot: string | undefined, mountFds: number[]): Promise<CmdResult> {
  const linux = maskRoot !== undefined;
  const writeDir = opts.readOnlyWorktree ? temp : realpathSync.native(opts.allowedWriteDir ?? opts.cwd);
  if (opts.readOnlyWorktree && within(realpathSync.native(opts.cwd), temp)) throw unavailable('Scratch must be outside the worktree.');
  const ancestors = context?.ancestors ?? [];
  if (ancestors.some(parent => [writeDir, temp].some(p =>
    !parent.writes.some(dir => within(dir,p)) || parent.denied.some(dir => within(dir,p))))) {
    throw unavailable('Nested write grant exceeds its parent.');
  }
  const env = safeEnv(temp, { TMPDIR: temp, TMP: temp, TEMP: temp });
  if (process.platform === 'darwin') env.FORGE_SOCKET_DIR = join(temp,'s');
  if (peer) env.FORGE_PEER_RUNTIME = peer.token;
  if (callerPath !== undefined) env.PATH = callerPath;
  if (context) env.FORGE_SANDBOX_BROKER_SOCK = linux ? context.firstSocket : context.socket;
  for (const key of commandEnv) if (opts.env?.[key]) env[key] = opts.env[key];
  if (opts.allowModelCliAccess) Object.assign(env, modelCliEnv(opts));
  if (linux && !peer) throw unavailable('Missing the native mount checker.');
  const scopes: SandboxScope[] = [], maskChecks: string[] = [];
  const prefix = sandboxPrefix(writeDir, temp, opts, context, scopes, peer, maskRoot, mountFds, maskChecks);
  const checker = (socketPolicy: boolean) => linux ?
    [join(peer!.dir, 'forge-peercred-check'), ...maskChecks, ...(socketPolicy ? ['--unix-only'] : []), '--'] : [];
  if (prefix?.[0] === '/usr/bin/sandbox-exec' || linux) {
    env.FORGE_OS_SANDBOX_ACTIVE = '1';
    if (opts.readOnlyWorktree) env.FORGE_OS_SANDBOX_PROTECTED_ROOT = realpathSync.native(opts.cwd);
  }
  const probeBackend = () => {
    if (!prefix) return;
    const probe = spawnSync(prefix[0], [...prefix.slice(1), ...checker(false), '/usr/bin/true'], {
      cwd: ancestors.length ? '/' : opts.cwd, env, timeout: 5000, encoding: 'utf8', stdio:['ignore','pipe','pipe',...mountFds],
    });
    if (probe.status !== 0) throw new ForgeError('SANDBOX_UNAVAILABLE', 2, 'Kernel sandbox preflight failed. ' + (probe.stderr || probe.error?.message || probe.signal));
  };
  // Seatbelt installs the profile before exec. A successful check proves that launch worked.
  const probeOnFailure = opts.readOnlyWorktree && process.platform === 'darwin';

  if (!prefix && (opts.readOnlyWorktree || opts.requireOsSandbox !== false)) throw new ForgeError('SANDBOX_UNAVAILABLE', 2, 'No supported kernel sandbox.');
  let command = [...argv];
  const nodeCommand = /^node(?:\.exe)?$/i.test(basename(command[0] ?? ''));
  const unixOnly = linux && !opts.allowModelCliAccess && (opts.denyLoopback || opts.allowLocalhost === false ||
    ancestors.some(parent => !parent.localhost) || nodeCommand && !opts.allowLocalhost && !!context);
  if (linux && scopes.length && unixOnly) scopes[0].localhost = false;
  // Node's isolated test worker propagates an empty --allow-fs-read when discovery has no path.
  // Node 24 accepts its default discovery glob as an operand. Node 26 also accepts a directory.
  if (nodeCommand && command.includes('--test') &&
      command.slice(1).every(arg => arg.startsWith('-')) && !command.includes('--')) {
    const extensions = command.includes('--no-strip-types') || command.includes('--no-experimental-strip-types') ? 'js,mjs,cjs' : 'js,mjs,cjs,ts,mts,cts';
    command.push(process.versions.node.startsWith('24.') ? '**/{test,test/**/*,test-*,*[._-]test}.{' + extensions + '}' : '.');
  }
  if (nodeCommand && command.includes('--permission') && peer) command.splice(1, 0, '--allow-fs-read=' + peer.dir);
  if (nodeCommand && !command.includes('--permission')) {
    const read = [realpathSync.native(opts.cwd), writeDir, temp, ...(peer ? [peer.dir] : []), ...(opts.isolatedInputs ? [] : [resolve(import.meta.dirname, '../..')]),
      ...(opts.allowedReadDirs ?? []), ...(opts.allowedReadFiles ?? []), ...(context ? [env.FORGE_SANDBOX_BROKER_SOCK!] : [])];
    const args = ['--permission', ...read.map(p => '--allow-fs-read=' + p),
      '--allow-fs-write=' + writeDir, '--allow-fs-write=' + temp];
    // Test runners can spawn workers and subprocesses inside the same kernel sandbox.
    if (prefix) args.push('--allow-child-process', '--allow-worker');
    const localNetwork = process.platform === 'darwin' || unixOnly || opts.allowLocalhost;
    if (prefix && localNetwork && process.allowedNodeEnvironmentFlags.has('--allow-net')) args.push('--allow-net');
    command = [process.execPath, ...args, ...command.slice(1)];
  }
  let close: (() => Promise<void>) | undefined;
  try {
    if (context) {
      close = await serveNestedCommands(context.socket, async (req, cancel) => {
        if (ancestors.length >= 6 || signal?.aborted || cancel.aborted) throw unavailable('Broker lifetime exceeded.');
        const childTemp = realpathSync.native(req.temp);
        if (childTemp !== req.temp || !childTemp.startsWith(temp + sep) || within(context.directory,childTemp)) {
          throw unavailable('Nested scratch outside parent scratch.');
        }
        const child = {...context, socket:join(context.directory, randomBytes(12).toString('hex')),
          ancestors:[...ancestors,...scopes]};
        const options = {...req.opts, cwd:realpathSync.native(req.opts.cwd), requireOsSandbox:true,
          timeoutMs:Math.min(req.opts.timeoutMs ?? 600000, opts.timeoutMs ?? 600000)};
        return launchSandbox(req.argv, options, childTemp, peer, child, req.path, cancel);
      });
    }
    if (!probeOnFailure) probeBackend();
    // Resolve the working directory and command only after the kernel installs the profile.
    const launched = ancestors.length ? ['/bin/sh','-c','cd "$1" && shift && exec /usr/bin/env -- "$@"','forge',opts.cwd,...command] : command;
    const result = await runCommand([...(prefix ?? []), ...checker(unixOnly), ...launched], {cwd:ancestors.length ? '/' : opts.cwd,
      input:opts.input, timeoutMs:opts.timeoutMs, env, signal, mountFds});
    if (linux && result.exitCode === 95 && result.stderr.includes('FORGE_MASK_IDENTITY_MISMATCH')) {
      throw unavailable('Mounted mask identity mismatch.');
    }
    if (probeOnFailure && result.exitCode !== 0) probeBackend();
    return { ...result, argv: [...argv] };
  } finally {
    await close?.();
    // A CLI may have started its daemon in a separate process group. Send shutdown
    // inside this command's kernel profile before its scratch directory disappears.
    const dir = join(temp, 's');
    if (prefix?.[0] === '/usr/bin/sandbox-exec' && privateSocketDirectory(dir) &&
        readdirSync(dir, {withFileTypes:true}).some(entry => entry.isSocket())) {
      const cleaned = await runCommand([...prefix, process.execPath, '--input-type=module', '-e',
        'await (' + stopScratchDaemons.toString() + ')(' + JSON.stringify(join(peer!.dir, 'forge-peercred.node')) + ')'], {cwd:'/', env, timeoutMs:3000});
      if (cleaned.exitCode !== 0) throw unavailable('Could not stop scratch daemons.');
    }
  }
}

// Executed with a clean environment by the trusted Node binary under the same Seatbelt.
async function stopScratchDaemons(addon: string) {
  const { createRequire } = await import('node:module');
  const { peerUid } = createRequire(addon)(addon);
  const fs = await import('node:fs');
  const net = await import('node:net');
  const dir = process.env.FORGE_SOCKET_DIR!;
  for (const name of fs.readdirSync(dir)) {
    if (!/^k-[0-9a-f]{12}\.sock$/.test(name)) continue;
    const path = dir + '/' + name;
    const st = fs.lstatSync(path, {throwIfNoEntry:false});
    if (!st?.isSocket() || st.uid !== process.getuid!() || (st.mode & 0o077)) continue;
    let connected = false;
    await new Promise<void>((done, fail) => {
      const socket = net.createConnection(path);
      socket.setTimeout(1000, () => socket.destroy(new Error('Shutdown timeout')));
      socket.on('connect', () => {
        const fd = (socket as typeof socket & {_handle?: {fd: number}})._handle?.fd;
        if (typeof fd !== 'number' || peerUid(fd) !== process.getuid!()) {
          socket.destroy(new Error('Untrusted daemon socket')); return;
        }
        connected = true;
        socket.write('{"op":"shutdown"}\n');
      });
      socket.on('error', error => {
        if (!['ENOENT','ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) fail(error);
      });
      socket.resume();
      socket.once('close', () => done());
    });
    if (connected) {
      const deadline = performance.now() + 1000;
      while (fs.existsSync(path) || fs.existsSync(path + '.lock')) {
        if (performance.now() >= deadline) throw new Error('Daemon did not release its socket');
        await new Promise(done => setTimeout(done, 10));
      }
    }
  }
}

export const runShellFree = (cmd: string, opts: SandboxOptions): Promise<CmdResult> =>
  runSandboxedCommand(tokenize(cmd), opts);

export const which = (bin: string): boolean => pathCandidates(bin).some(existsSync);
