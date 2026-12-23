import { launchDirectory, windowsIndex } from '../hostgen/windows-path.ts';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { resolveHostCli } from '../hostgen/host-cli.ts';
import { GUARDED_TOOLS, verifyHookRegistration } from '../hostgen/sync.ts';
import { activeWaiver, executableCode, isScannableSource, scanAntiAlibi } from './anti-alibi.ts';
export { scanAntiAlibi } from './anti-alibi.ts';
import { BASE_PROTECTED_CONFIGS, effectiveProtectedConfigs, loadProjectStackConfig } from '../packs/stacks.ts';
import { parseYaml } from '../packs/yaml.ts';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { validBrokerSocket } from '../packs/seatbelt-broker.ts';
import { safeEnv, seatbeltActive } from '../packs/support.ts';
import * as path from 'node:path';
import type { HookEvalResult, HostId } from '../contracts.ts';

/**
 * 4-host PreToolUse guard (specs/05 Layer 1, design/02 §1 & §2.1). Fail-closed: any parse error or
 * unexpected payload is a deny. Output is ASCII-only JSON so Windows PowerShell 5.1 pipes cannot
 * mangle it.
 */

const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const MAX_DECODE_DEPTH = 3;

interface Violation {
  code: string;
  detail: string;
  remediation: string;
}

interface GuardContext {
  cwd: string;
  reason?: string;
  ps?: boolean;
  protectedConfigs: string[];
  blockNoVerify: boolean;
  toolCwd?: string;
  env: NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------------------------------
// stat/mtime-cached reads (shared with the warm daemon)
// ---------------------------------------------------------------------------------------------------

interface CacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  text: string;
}
const fileCache = new Map<string, CacheEntry>();
const cacheCounters = { hits: 0, misses: 0 };

/** Returns file text, re-reading only when (mtime, size, inode) changed; null when absent. */
export function readFileCached(abs: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      fileCache.delete(abs);
      return null;
    }
    throw e;
  }
  const hit = fileCache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) {
    cacheCounters.hits++;
    return hit.text;
  }
  cacheCounters.misses++;
  const text = fs.readFileSync(abs, 'utf8');
  fileCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, text });
  return text;
}

export function fileCacheStats(): { entries: number; hits: number; misses: number } {
  return { entries: fileCache.size, ...cacheCounters };
}

// ---------------------------------------------------------------------------------------------------
// Host payload normalization
// ---------------------------------------------------------------------------------------------------

interface NormalizedCall {
  host: HostId;
  toolName: string;
  args: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseArgs(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (isObject(v)) return v;
  if (typeof v === 'string') {
    try {
      const parsed: unknown = JSON.parse(v);
      if (isObject(parsed)) return parsed;
      throw new Error('expected object');
    } catch (err) {
      // Only plain command strings may use the Copilot string form.
      if (!v.trim() || /^[{[\"]/.test(v.trim())) throw err;
    }
    return { command: v };
  }
  if (Array.isArray(v)) return { command: v };
  throw new Error('tool arguments must be an object or string');
}

const CODEX_TOOLS = new Set(['apply_patch', 'shell', 'local_shell', 'shell_command', 'exec_command', 'unified_exec', 'container.exec']);

export function normalizePayload(raw: unknown): NormalizedCall {
  if (!isObject(raw)) throw new Error('hook payload must be a JSON object');
  if (isObject(raw.toolCall)) {
    const name = raw.toolCall.name;
    if (typeof name !== 'string') throw new Error('toolCall.name missing');
    return { host: 'antigravity', toolName: name, args: parseArgs(raw.toolCall.args) };
  }
  if (typeof raw.toolName === 'string') {
    return { host: 'copilot', toolName: raw.toolName, args: parseArgs(raw.toolArgs) };
  }
  if (typeof raw.tool_name === 'string') {
    const codex =
      CODEX_TOOLS.has(raw.tool_name) || 'codex' in raw || typeof raw.turn_id === 'string' || /codex/i.test(String(raw.client ?? ''));
    return { host: codex ? 'codex' : 'claude-code', toolName: raw.tool_name, args: parseArgs(raw.tool_input) };
  }
  throw new Error('unrecognized PreToolUse payload');
}

// ---------------------------------------------------------------------------------------------------
// Tool classification
// ---------------------------------------------------------------------------------------------------

const SHELL_TOOLS = new Set<string>(GUARDED_TOOLS.shell.map(s => s.toLowerCase()));
const FILE_TOOLS = new Set<string>(GUARDED_TOOLS.file.map(s => s.toLowerCase()));
const READ_ONLY_TOOLS = new Set([
  'read', 'view', 'glob', 'grep', 'ls', 'read_file', 'view_file', 'list_dir', 'list_directory', 'codebase_search',
  'grep_search', 'find_by_name', 'search', 'websearch', 'webfetch', 'todowrite', 'notebookread', 'view_file_outline',
  'view_code_item', 'read_url_content', 'search_web', 'read_bash', 'read_powershell', 'stop_bash', 'list_bash',
]);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'delete', 'rm']);

const PATH_KEYS = [
  'file_path', 'filePath', 'filepath', 'path', 'Path', 'target_file', 'TargetFile', 'targetFile', 'notebook_path', 'AbsolutePath',
  'absolute_path', 'file', 'filename', 'destination', 'new_path', 'old_path', 'source', 'SourceFile', 'DestinationFile', 'newPath', 'oldPath',
];
const NEW_CONTENT_KEYS = [
  'content', 'new_string', 'new_str', 'file_text', 'newText', 'text', 'CodeContent', 'ReplacementContent', 'insert_text',
  'contents', 'new_source',
];
const OLD_CONTENT_KEYS = ['old_string', 'old_str', 'oldText', 'TargetContent'];

function stringsAt(obj: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v) && v.every(x => typeof x === 'string')) out.push(...v);
    else if (Object.hasOwn(obj, k)) throw new Error('Invalid file tool field');
  }
  return out;
}

function nestedEdits(args: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const k of ['edits', 'ReplacementChunks', 'chunks', 'changes']) {
    const v = args[k];
    if (Array.isArray(v) && v.every(isObject)) out.push(...v);
    else if (Object.hasOwn(args, k)) throw new Error('Invalid nested edits');
  }
  return out;
}

function commandText(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
    // Codex shell argv: ["bash", "-lc", "<script>"] — inspect the script itself.
    if (v.length >= 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(v[0]) && /^-[a-z]*c[a-z]*$/.test(v[1])) return v.slice(2).join(' ');
    return v.join(' ');
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------
// Protected path policy
// ---------------------------------------------------------------------------------------------------

const PROTECTED_PATHS: ReadonlyArray<[RegExp, string]> = [
  [/(^|\/)changes\/(.+\/)?state\.json$/, 'workflow ledger state.json'],
  [/(^|\/)changes\/(.+\/)?\.epochs(\/|$)/, 'epoch journal (.epochs)'],
  [/(^|\/)changes\/(.+\/)?state\.lock(\.evicted\.[^/]*)?(\/|$)/, 'change lock (state.lock)'],
  [/(^|\/)\.forge(\/|$)/, '.forge control plane'],
  [/(^|\/)\.claude\/settings[^/]*\.json$/, 'Claude Code hook settings'],
  [/(^|\/)\.codex\/(hooks\.json|config\.toml)$/, 'Codex hook configuration'],
  [/(^|\/)\.github\/hooks(\/|$)/, 'Copilot hook configuration'],
  [/(^|\/)\.agents\/hooks\.json$/, 'Antigravity hook configuration'],
  [/^schemas(\/|$)/, 'contract schemas'],
  [/^(?:\.claude|\.codex|\.agents)(?:\/|$)/, 'host configuration'],
  [/^(?:agents\.md|\.github\/copilot-instructions\.md)$/, 'host instructions'],
  [/^changes\/.+\/(?:change\.ya?ml|decisions\.tsv)$/, 'change ledger'],
  [/^docs\/workflow-improvements\/wfi-[^/]+\.ya?ml$/, 'workflow improvement ledger'],
];
const TEST_FILE =
  /(?:(^|\/)(__tests__|tests?|e2e|spec)\/.+\.(?:[cm]?[jt]sx?|py|go|rb|java|cs|rs|kt|swift|php|sh)$)|(?:\.(test|spec)\.[cm]?[jt]sx?$)|(?:(^|\/)test_[^/]+\.py$)|(?:_test\.(go|py|rb)$)|(?:Tests?\.(java|cs|kt)$)/i;

/** Resolve one component at a time. A symlink must be followed before a subsequent '..'. */
function targetPath(raw: string, ctx: GuardContext): string {
  if (!raw.trim() || raw.includes('\0')) throw new Error('Invalid path');
  const text = raw.replace(/\\/g, '/').replace(/^\$\{?pwd\}?\//i, './');
  let current = path.isAbsolute(text) ? path.parse(text).root : fs.realpathSync.native(ctx.toolCwd ?? ctx.cwd);
  for (const segment of text.slice(path.isAbsolute(text) ? current.length : 0).split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { current = path.dirname(current); continue; }
    current = path.join(current, segment);
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (entry && (process.platform === 'win32' || entry.isSymbolicLink())) current = fs.realpathSync.native(current);
  }
  return current;
}

function normalizePath(raw: string, ctx: GuardContext, mutating = false): string {
  const file = targetPath(raw, ctx);
  if (mutating) {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (st?.isFile() && st.nlink !== 1) throw new Error('Ambiguous hard-linked mutation target');
  }
  const root = fs.realpathSync.native(ctx.cwd);
  const rel = path.relative(root, file).replace(/\\/g, '/');
  // Preserve protection of a managed pathname even when the file itself is a symlink.
  const lexical = path.relative(root, path.resolve(ctx.toolCwd ?? root, raw.replace(/\\/g, '/'))).replace(/\\/g, '/');
  if (protectedReason(rel, ctx) || isProtectedConfig(rel, ctx)) return rel;
  if (PROTECTED_PATHS.some(([pattern]) => pattern.test(lexical.toLowerCase())) ||
      /^domain\/domain\.ya?ml$/i.test(lexical) || TEST_FILE.test(lexical) || isProtectedConfig(lexical, ctx)) return lexical;
  return rel;
}

function protectedReason(rel: string, ctx: GuardContext): string | undefined {
  rel = rel.toLowerCase();
  for (const [re, label] of PROTECTED_PATHS) if (re.test(rel)) return label;
  if (/^domain\/domain\.ya?ml$/.test(rel) && domainLocked(ctx)) return 'Locked/Verified-Locked domain/domain.yaml';
  return undefined;
}

function isProtectedConfig(rel: string, ctx: GuardContext): boolean {
  const name = path.posix.basename(rel).toLowerCase();
  return ctx.protectedConfigs.some(pattern => {
    const glob = pattern.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
    const target = glob.includes('/') ? rel.toLowerCase() : name;
    return target === glob || /[*?{[(+!@]/.test(glob) && path.matchesGlob(target, glob);
  });
}

function protectedWrite(rel: string, ctx: GuardContext): Violation | undefined {
  const label = protectedReason(rel, ctx);
  if (label) return tamper(label, rel);
  if (isProtectedConfig(rel, ctx)) return {
    code: 'CONFIG_PROTECTION', detail: 'ERROR: protected configuration. WHY: configuration determines which quality checks run',
    remediation: `FIX: Fix the source code instead of modifying protected linter/formatter/test configuration (${rel}). Human PR required for config changes.`,
  };
}

function domainLocked(ctx: GuardContext): boolean {
  for (const name of ['domain.yaml', 'domain.yml']) {
    const text = readFileCached(path.join(ctx.cwd, 'domain', name));
    if (text !== null) {
      const domain = parseYaml(text);
      if (!isObject(domain)) throw new Error('Invalid domain document');
      const status = isObject(domain.meta) ? domain.meta.status : domain.status;
      if (status === 'Verified-Locked' || status === 'Locked') return true;
    }
  }
  return false;
}

function inspectDirectory(raw: string, ctx: GuardContext): Violation | undefined {
  const dir = targetPath(raw, ctx);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const pending = [dir];
  let visited = 0;
  while (pending.length) {
    for (const entry of fs.readdirSync(pending.pop()!, { withFileTypes: true })) {
      if (++visited > 2000) throw new Error('Directory mutation too large to inspect');
      const file = path.join(entry.parentPath, entry.name);
      const rel = normalizePath(file, ctx);
      const violation = protectedWrite(rel, ctx);
      if (violation) return violation;
      if (TEST_FILE.test(rel) && !testDeletionApproved(rel, ctx)) return testDeletion(rel);
      if (entry.isDirectory()) pending.push(file);
    }
  }
}

function approvedEntries(ctx: GuardContext, file: string): Array<Record<string, unknown>> {
  const text = readFileCached(path.join(ctx.cwd, '.forge', file));
  if (text === null) return [];
  const data: unknown = JSON.parse(text);
  const list = Array.isArray(data) ? data : isObject(data) ? (data.retirements ?? data.approved ?? data.entries ?? []) : [];
  if (!Array.isArray(list)) return [];
  return list.map((e) => (typeof e === 'string' ? { path: e } : isObject(e) ? e : {}));
}

function testDeletionApproved(rel: string, ctx: GuardContext): boolean {
  const matched = approvedEntries(ctx, 'approved-test-retirements.json').filter(e => {
    const expires = typeof e.expires_at === 'string' ? Date.parse(e.expires_at) : NaN;
    return typeof e.path === 'string' && normalizePath(e.path, { ...ctx, toolCwd: ctx.cwd }) === rel &&
      Number.isFinite(expires) && expires > Date.now() && typeof e.reason === 'string' && e.reason.trim() !== '' &&
      ctx.reason === e.reason && typeof e.approved_by === 'string' && e.approved_by.trim() !== '' &&
      typeof e.replacement_ref === 'string' && e.replacement_ref.trim() !== '' && e.negative_parity_verified === true;
  });
  if (matched.length !== 1) return false;
  const data = fs.readFileSync(path.resolve(ctx.cwd, rel));
  const hash = matched[0].git_blob_sha;
  if (typeof hash !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) return false;
  return createHash(hash.length === 40 ? 'sha1' : 'sha256').update('blob ' + data.length + '\0').update(data).digest('hex') === hash;
}

const tamper = (label: string, target: string): Violation => ({
  code: 'CONTROL_PLANE_TAMPERING',
  detail: `direct modification of ${label} (${target}) is forbidden`,
  remediation: 'Use the forge CLI (or a human CODEOWNERS PR) for control-plane updates.',
});

const testDeletion = (target: string, detail = `deleting test file ${target} is not approved`): Violation => ({
  code: 'TEST_DELETION_UNAPPROVED',
  detail,
  remediation: 'Register the retirement in .forge/approved-test-retirements.json via a human PR first.',
});

// Definitions in executable code only: comments and string contents cannot pad the count.
const TEST_DEFINITION = /(?:^|[^\w$.])(?:test|it)\s*\(|^[ \t]*(?:async[ \t]+)?def[ \t]+test\w*[ \t]*\(|^[ \t]*func[ \t]+Test\w*[ \t]*\(|@Test\b|#\[(?:tokio::)?test\]/gm;

export function testDefinitionCount(rel: string, text: string): number {
  return (executableCode(rel, text).match(TEST_DEFINITION) ?? []).length;
}

/** A test edit is allowed when it keeps or adds test definitions; a reduction is a partial retirement. */
function testReduction(rel: string, before: string, after: string, ctx: GuardContext): Violation | undefined {
  if (!TEST_FILE.test(rel)) return undefined;
  const was = testDefinitionCount(rel, before);
  const now = testDefinitionCount(rel, after);
  if (now >= was || testDeletionApproved(rel, ctx)) return undefined;
  return testDeletion(rel, `editing test file ${rel} reduces its test definitions from ${was} to ${now}`);
}

function testOverwrite(raw: string, rel: string, ctx: GuardContext): Violation | undefined {
  if (!TEST_FILE.test(rel) || !fs.existsSync(targetPath(raw, ctx)) || testDeletionApproved(rel, ctx)) return undefined;
  return testDeletion(rel, `overwriting test file ${rel} with uninspected content is not approved`);
}

// ---------------------------------------------------------------------------------------------------
// Anti-Alibi (specs/05 §6, specs/01 §5.2)
// ---------------------------------------------------------------------------------------------------

/** Existing violations are matched once each. A waiver must identify a location in the complete file. */
function alibiViolation(rel: string, added: string, preexisting: string, ctx: GuardContext, fullFile = false): Violation | undefined {
  const pending = scanAntiAlibi(rel, added);
  if (!pending.length) return undefined;
  const old = scanAntiAlibi(rel, preexisting);
  const waivers = fullFile ? JSON.parse(readFileCached(path.join(ctx.cwd, '.forge', 'waivers.json')) ?? '[]') : [];
  const finding = pending.find(f => {
    const i = old.findIndex(prior => prior.rule === f.rule && prior.excerpt === f.excerpt);
    if (i < 0) return !activeWaiver(waivers, rel, f, Date.now(), ctx.cwd);
    old.splice(i, 1);
    return false;
  });
  if (!finding) return undefined;
  const suppression = finding.rule === 'ALIBI_SUPPRESSION';
  return {
    code: finding.rule,
    detail: `${rel}:${finding.line} adds an unapproved ${suppression ? 'suppression' : 'excuse comment'}`,
    remediation: suppression
      ? 'Fix the underlying type/lint error (narrow the type, correct the API usage) instead of suppressing it.'
      : 'Fix the root cause instead of documenting a workaround; link a tracked issue ID if the cause is external.',
  };
}

// ---------------------------------------------------------------------------------------------------
// apply_patch inspection
// ---------------------------------------------------------------------------------------------------

interface PatchFile {
  op: 'add' | 'update' | 'delete' | 'move';
  file: string;
  added: string[];
  removed: string[];
  movedAway?: boolean;
}

function parsePatch(text: string): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | undefined;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (header) {
      current = { op: header[1].toLowerCase() as PatchFile['op'], file: header[2].trim(), added: [], removed: [] };
      files.push(current);
    } else if (move) {
      if (!current || current.op !== 'update') throw new Error('Unexpected move');
      current.movedAway = true;
      files.push({ op: 'move', file: move[1].trim(), added: [], removed: [] });
    } else if (current && line.startsWith('+')) {
      current.added.push(line.slice(1));
    } else if (current && line.startsWith('-')) {
      current.removed.push(line.slice(1));
    } else if (line && !['*** Begin Patch', '*** End Patch', '*** End of File'].includes(line) &&
               !(current?.op === 'update' && (line.startsWith('@@') || line.startsWith(' ')))) throw new Error('Invalid patch line');
  }
  return files;
}

export function editedPaths(call: NormalizedCall): string[] {
  const name = call.toolName.toLowerCase();
  if (name === 'apply_patch') {
    const patch = commandText(call.args.command ?? call.args.input ?? call.args.patch) ?? '';
    return parsePatch(patch).filter(f => f.op !== 'delete' && !f.movedAway).map(f => f.file);
  }
  if (!FILE_TOOLS.has(name) || DELETE_TOOLS.has(name) || call.args.command === 'view') return [];
  return [...stringsAt(call.args, [...PATH_KEYS, 'paths']), ...nestedEdits(call.args).flatMap(e => stringsAt(e, PATH_KEYS))];
}

function checkPatch(text: string, ctx: GuardContext): Violation | undefined {
  const files = parsePatch(text);
  if (!files.length || !text.trim().startsWith('*** Begin Patch') || !text.trimEnd().endsWith('*** End Patch')) throw new Error('Invalid patch');
  for (const f of files) {
    const rel = normalizePath(f.file, ctx, true);
    const violation = protectedWrite(rel, ctx);
    if (violation) return violation;
    if (TEST_FILE.test(rel)) {
      const exists = fs.existsSync(targetPath(f.file, ctx));
      if ((f.op === 'delete' || f.movedAway) && !testDeletionApproved(rel, ctx)) return testDeletion(rel);
      if (f.op === 'move') {
        const v = testOverwrite(f.file, rel, ctx);
        if (v) return v;
      }
      if (f.op === 'add' && exists) {
        const v = testReduction(rel, readFileCached(targetPath(f.file, ctx)) ?? '', f.added.join('\n'), ctx);
        if (v) return v;
      }
      if (f.op === 'update' && !f.movedAway) {
        const v = testReduction(rel, f.removed.join('\n'), f.added.join('\n'), ctx);
        if (v) return v;
      }
    }
    if (f.added.length) {
      const v = alibiViolation(rel, f.added.join('\n'), f.removed.join('\n'), ctx, f.op === 'add');
      if (v) return v;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------
// Shell / PowerShell inspection
// ---------------------------------------------------------------------------------------------------

const ENCODED_FLAG = /^[-/](?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i;
const LIVE_SECRET_NAMES = 'DATABASE_URL|PGPASSWORD|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AZURE_CLIENT_SECRET';
const LIVE_SECRET_REF = new RegExp(
  String.raw`\$\{?(?:${LIVE_SECRET_NAMES})\b|\benv:(?:${LIVE_SECRET_NAMES})\b|%(?:${LIVE_SECRET_NAMES})%|\bprintenv\s+(?:${LIVE_SECRET_NAMES})\b`,
  'i',
);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '.', '(local)']);
const PROTECTED_BRANCH = /^(?:main|master|release\/.+)$/;
const READ_ONLY_HEADS = new Set([
  'cat', 'less', 'more', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ls', 'stat', 'wc', 'jq', 'yq', 'file',
  'diff', 'cmp', 'sha256sum', 'shasum', 'md5', 'md5sum', 'test', '[', 'echo', 'printf', 'realpath', 'readlink', 'basename',
  'dirname', 'tree', 'du', 'sed', 'awk', 'find', 'get-content', 'gc', 'type', 'select-string', 'sls', 'get-childitem',
  'gci', 'dir', 'test-path', 'get-item', 'gi', 'get-filehash', 'resolve-path', 'measure-object', 'write-output',
  'write-host', 'pwd', 'get-location', 'true', 'false', 'forge', 'forge-fast', 'forge-hook',
]);
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'blame', 'rev-parse', 'grep', 'cat-file', 'check-ignore']);
// Local history operations. Their path operands are still checked; clean, reset and config are excluded
// because they can delete untracked control-plane files or install executable configuration.
const LOCAL_GIT = new Set(['add', 'commit', 'checkout', 'switch', 'merge', 'branch', 'stash', 'restore', 'tag', 'init',
  'fetch', 'pull', 'worktree', 'cherry-pick', 'merge-base', 'rev-list', 'describe', 'shortlog', 'reflog', 'remote']);
// Project toolchains. Their effects are not inspectable, so every argument, redirection and inline script is
// checked against the control plane instead.
const DEV_HEADS = new Set(['node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'tsc', 'cc', 'clang', 'gcc', 'make',
  'python', 'python3', 'pytest', 'go', 'cargo']);
const INLINE_FLAG = /^(?:-[a-z]*[ecp]|--eval(?:=.*)?|--print(?:=.*)?|--command(?:=.*)?|-c)$/i;
const INLINE_PROTECTED = /changes\/[^\s]*(?:state\.json|\.epochs|state\.lock|change\.ya?ml|decisions\.tsv)|\.forge(?![\w-])|\.claude\/settings|\.codex\/(?:hooks\.json|config\.toml)|\.github\/hooks|\.agents\/hooks\.json|(?:^|[^\w-])schemas\/|domain\/domain\.ya?ml|(?:^|\/)agents\.md|copilot-instructions\.md|workflow-improvements\/wfi-/i;
const INLINE_OBFUSCATION = /fromcharcode|\batob\(|base64|\\x[0-9a-f]{2}|\\u\{?[0-9a-f]{4}|\beval\(|\bfunction\(|newfunction|string\.raw|decodeuri|codecs\.|__import__|\bexec\(|\bcompile\(|getattr\(|chr\(/i;
const MOVE_HEADS = new Set(['mv', 'move', 'move-item', 'mi', 'rename-item', 'ren', 'rni']);
const COPY_HEADS = new Set(['cp', 'copy', 'copy-item', 'cpi']);
const OVERWRITE_HEADS = new Set(['tee', 'truncate', 'set-content', 'out-file', 'new-item', 'ni']);
const DELETE_HEADS = new Set(['rm', 'unlink', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri', 'shred', 'trash']);
const WRAPPER_HEADS = new Set(['command', '&', '.']);
// Reports where each NAME resolves without running it. Only plain names match, because a shell can run or
// write something while it expands any other argument.
const COMMAND_LOOKUP =
  /^(?:(?:(?:\/usr)?\/bin\/)?which(?: +-a)?|command +-[vV])((?: +[A-Za-z0-9_][A-Za-z0-9_.+-]*)+)(?: *[12]?> *\/dev\/null)?$/;
const FILE_COMMANDS = new Set(['cp', 'mv', 'mkdir', 'touch', 'tee', 'truncate', 'copy', 'move', 'copy-item', 'cpi',
  'move-item', 'mi', 'rename-item', 'ren', 'rni', 'new-item', 'ni', 'set-content', 'add-content', 'out-file']);
const DB_HEADS = new Set(['psql', 'pgcli', 'sqlcmd', 'mysql', 'mariadb', 'mysqlsh', 'invoke-sqlcmd']);
const SHELL_WRAPPER =
  /^\s*(?:(?:ba|z|da|k)?sh\s+-(?:c|lc)|(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?:NoProfile|NonInteractive|NoLogo))*\s+[-/](?:c|command)|cmd(?:\.exe)?\s+\/[ck])\s+([\s\S]+)$/i;

/** Splits on shell punctuation so quoted/concatenated paths surface as individual tokens. */
function pathTokens(statement: string): string[] {
  const tokens = statement.match(/"[^"]*"|'[^']*'|[^\s"'\x60;|&<>(){},=]+/g) ?? [];
  return tokens.map(t => t.replace(/^["']|["']$/g, '').replace(/^-[a-z]+:/i, '')).filter(Boolean);
}

function shellWords(statement: string): string[] {
  const words = statement.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
  return words.map(w => w.replace(/["']/g, '')).filter(Boolean);
}

function splitStatements(command: string): string[] {
  const parts: string[] = [];
  let start = 0, quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) {
        quote = '';
        if (command[i + 1] && !/[\s;|&<>]/.test(command[i + 1])) throw new Error('Unsupported concatenated word');
      }
      continue;
    }
    if (c === '"' || c === "'") {
      if (i && !/[\s;|&<>]/.test(command[i - 1])) throw new Error('Unsupported concatenated word');
      quote = c;
      continue;
    }
    if (c === '>' || c === '<') {
      if (command[i + 1] === c) i++;
      if (!/^[ \t]*[^\s<>&;|]/.test(command.slice(i + 1))) throw new Error('Unsupported redirection');
      continue;
    }
    if (![';', '|', '&', '\n'].includes(c)) continue;
    const statement = command.slice(start, i).trim();
    if (!statement && c === '&' && command[i + 1] !== '&') continue; // PowerShell call operator
    if (!statement && c !== '\n') throw new Error('Missing command');
    if (statement) parts.push(statement);
    if ((c === '|' || c === '&') && command[i + 1] === c) i++;
    if ((c === '|' || c === '&') && !command.slice(i + 1).trim()) throw new Error('Missing next command');
    start = i + 1;
  }
  if (quote) throw new Error('Unbalanced command quotes');
  const tail = command.slice(start).trim();
  if (tail) parts.push(tail);
  if (!parts.length) throw new Error('Empty command');
  return parts;
}

function headOf(words: string[]): { head: string; rest: string[] } {
  let i = 0;
  while (i < words.length && WRAPPER_HEADS.has(words[i].toLowerCase())) i++;
  const executable = words[i] ?? '';
  if (/[\\/]/.test(executable) && !/^\/(?:usr\/)?bin\/[A-Za-z0-9_-]+$/.test(executable))
    throw new Error('Untrusted executable path');
  const head = path.basename(executable).toLowerCase().replace(/\.exe$/, '');
  return { head, rest: words.slice(i + 1) };
}

function gitSubcommand(rest: string[]): { sub: string; args: string[] } {
  let i = 0;
  while (i < rest.length && rest[i].startsWith('-')) i += rest[i] === '-C' || rest[i] === '-c' ? 2 : 1;
  return { sub: (rest[i] ?? '').toLowerCase(), args: rest.slice(i + 1) };
}

function bypassesHooks(sub: string, args: string[]): boolean {
  if (!['commit', 'merge', 'push', 'cherry-pick', 'revert'].includes(sub)) return false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg === '--no-verify') return true;
    if (['--message', '--file', '--author', '--date', '--reuse-message', '--reedit-message'].includes(arg)) { i++; continue; }
    if (sub !== 'commit' || !/^-[^-]/.test(arg)) continue;
    for (let j = 1; j < arg.length; j++) {
      if (arg[j] === 'n') return true;
      if ('mFCct'.includes(arg[j])) {
        if (j === arg.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

function isReadOnlyStatement(head: string, rest: string[], statement: string): boolean {
  if (head === 'git') return READ_ONLY_GIT.has(gitSubcommand(rest).sub);
  if (!READ_ONLY_HEADS.has(head)) return false;
  if ((head === 'sed' || head === 'perl') && /\s-[a-z]*i/i.test(statement)) return false;
  if (head === 'awk' && /-i\s*inplace/i.test(statement)) return false;
  if (head === 'find' && /\s-(?:delete|exec|execdir|ok|okdir|fprint)\b/i.test(statement)) return false;
  return true;
}

function redirectTargets(statement: string, overwriteOnly = false): string[] {
  const out: string[] = [];
  const re = /(?:^|[^<>&-])(?:[0-9*]|&)?(>>?)\|?\s*("[^"]+"|'[^']+'|[^\s;|&<>"']+)/g;
  for (let m = re.exec(statement); m; m = re.exec(statement)) {
    if (overwriteOnly && m[1] === '>>') continue;
    if (!/^&[0-9]$/.test(m[2]) && m[2] !== '/dev/null' && m[2].toLowerCase() !== '$null') out.push(m[2].replace(/^["']|["']$/g, ''));
  }
  return out;
}

/** Inline interpreter scripts (node -e, python -c, ...) may not name or assemble control-plane paths. */
function inlineScriptViolation(head: string, words: string[], statement: string, ctx: GuardContext): Violation | undefined {
  if (!DEV_HEADS.has(head) || !words.some(w => INLINE_FLAG.test(w))) return undefined;
  if (INLINE_OBFUSCATION.test(statement)) {
    return { code: 'OBFUSCATED_COMMAND', detail: `${head} inline script assembles or decodes code at run time`,
      remediation: 'Put the script in a project file so its arguments and outputs can be inspected.' };
  }
  const plain = statement.toLowerCase().replace(/[\\,]/g, '/').replace(/["'`+\s]/g, '');
  const hit = INLINE_PROTECTED.exec(plain);
  if (!hit) {
    if (/writeFile|appendFile|createWriteStream|unlink|rename|truncate|\bopen\s*\([^)]*,\s*['"][wax+]/i.test(statement)) {
      for (const literal of statement.matchAll(/(['"])([^'"\n]+)\1/g)) {
        const v = protectedWrite(normalizePath(literal[2], ctx), ctx);
        if (v) return v;
      }
    }
    return undefined;
  }
  return tamper('the control plane from an inline ' + head + ' script', hit[0].replace(/^[^\w.]/, ''));
}

function currentBranch(cwd: string): string | undefined {
  try {
    let gitDir = path.join(cwd, '.git');
    if (fs.statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (m) gitDir = path.resolve(cwd, m[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8');
    return /^ref:\s*refs\/heads\/(.+)$/m.exec(head)?.[1].trim();
  } catch {
    return undefined;
  }
}

function checkGitPush(args: string[], ctx: GuardContext): Violation | undefined {
  let force = false;
  let lease = false;
  let destructive = false;
  const positional: string[] = [];
  for (const a of args) {
    const lower = a.toLowerCase();
    if (lower.startsWith('--force-with-lease') || lower === '--force-if-includes') lease = true;
    else if (lower === '--force' || /^-[a-z]*f[a-z]*$/i.test(a)) force = true;
    else if (['--delete', '-d', '--mirror', '--all', '--prune'].includes(lower)) destructive = true;
    else if (!a.startsWith('-')) positional.push(a);
  }
  const refspecs = positional.slice(1);
  if (refspecs.some((r) => r.startsWith('+'))) force = true;
  if (refspecs.some((r) => r.startsWith(':'))) destructive = true;
  if (!force && !lease && !destructive) return undefined;
  const current = currentBranch(ctx.cwd) ?? '';
  const targets = (refspecs.length ? refspecs : ['HEAD']).map((r) => {
    const dst = r.replace(/^\+/, '').split(':').pop()!.replace(/^refs\/heads\//, '');
    return dst === 'HEAD' || dst === '' ? current : dst;
  });
  const hit = targets.find((d) => d === '' || PROTECTED_BRANCH.test(d));
  if (hit === undefined) return undefined;
  return {
    code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
    detail: `history-rewriting push to ${hit || 'an unresolved branch'} (shared/default branch one-way door)`,
    remediation: 'Only --force-with-lease to your own PR branch is allowed; open a PR for shared branches.',
  };
}

function dbHosts(head: string, words: string[], statement: string): string[] {
  const hosts: string[] = [];
  const valueAfter = (flag: RegExp): void => {
    words.forEach((w, i) => {
      if (flag.test(w) && words[i + 1]) hosts.push(words[i + 1]);
    });
  };
  if (head === 'psql' || head === 'pgcli' || head === 'mysql' || head === 'mariadb' || head === 'mysqlsh') {
    valueAfter(/^(?:-h|--host)$/);
    for (const w of words) {
      const glued = /^-h(.+)$/.exec(w);
      if (glued) hosts.push(glued[1]);
    }
  }
  if (head === 'sqlcmd') valueAfter(/^-S$/i);
  if (head === 'invoke-sqlcmd') valueAfter(/^-(?:serverinstance|hostname)$/i);
  for (const m of statement.matchAll(/--host=([^\s"']+)/gi)) hosts.push(m[1]);
  for (const m of statement.matchAll(/\bhost=([^\s"';]+)/gi)) hosts.push(m[1]);
  for (const m of statement.matchAll(/\b(?:server|data source)=([^;"']+)/gi)) hosts.push(m[1]);
  for (const m of statement.matchAll(/\b(?:postgres(?:ql)?|mysql|mariadb|sqlserver|mssql|mongodb(?:\+srv)?):\/\/(?:[^@\s/]*@)?(\[[^\]]+\]|[^:/\s?"']+)/gi)) {
    hosts.push(m[1]);
  }
  return hosts.map((h) => h.trim().toLowerCase().replace(/^tcp:/, '').replace(/[,\\].*$/, '').replace(/:\d+$/, ''));
}

const cloudWrite = (detail: string): Violation => ({
  code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
  detail,
  remediation: 'Cloud writes run only through the CI OIDC 4-stage pipeline (synth -> attest -> preview -> apply).',
});

function checkOneWayDoors(head: string, rest: string[], words: string[], statement: string, ctx: GuardContext): Violation | undefined {
  if (head === 'git') {
    const { sub, args } = gitSubcommand(rest);
    if (sub === 'push') return checkGitPush(args, ctx);
  }
  const lw = words.map((w) => w.toLowerCase().replace(/\.(cmd|exe)$/, ''));
  const after = (word: string, ops: string[]): boolean => {
    const i = lw.indexOf(word);
    return i >= 0 && lw.slice(i + 1).some((w) => ops.includes(w));
  };
  if (after('cdk', ['deploy', 'destroy'])) return cloudWrite('direct cdk deploy/destroy');
  if (after('terraform', ['apply', 'destroy'])) return cloudWrite('terraform apply/destroy');
  const cfn = lw.indexOf('cloudformation');
  if (cfn >= 0) {
    const op = lw.slice(cfn + 1).find((w) => !w.startsWith('-'));
    const inCi = ctx.env.CI === 'true' && ctx.env.GITHUB_ACTIONS === 'true';
    if (op === 'execute-change-set' && !inCi) return cloudWrite('aws cloudformation execute-change-set outside CI');
    if (op && ['create-stack', 'update-stack', 'delete-stack', 'deploy'].includes(op)) return cloudWrite(`aws cloudformation ${op}`);
  }
  if (head === 'az' && lw.includes('deployment') && lw.some((w) => w === 'create' || w === 'delete')) {
    return cloudWrite('az deployment create/delete');
  }
  if (head === 'az' && lw.includes('group') && lw.includes('delete')) return cloudWrite('az group delete');
  if (/^(?:new-az\w*deployment|remove-az\w+|set-az\w+)$/.test(head)) return cloudWrite(`${head} (Azure PowerShell write)`);

  if (DB_HEADS.has(head)) {
    const remote = dbHosts(head, words, statement).find((h) => !LOCAL_HOSTS.has(h) && !h.startsWith('(localdb)'));
    if (remote) {
      return {
        code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
        detail: `${head} connection to non-local host ${remote}`,
        remediation: 'Use the isolated --internal container database (forge sql verify) or forge sql handoff.',
      };
    }
  }
  const lower = statement.toLowerCase();
  if (((/\bflyway\b/.test(lower) && /\bmigrate\b/.test(lower)) || /\bprisma\s+migrate\s+deploy\b/.test(lower)) &&
    !/localhost|127\.0\.0\.1/.test(lower)) {
    return {
      code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
      detail: 'schema migration against a non-local database',
      remediation: 'Run migrations only against the isolated container via forge sql verify.',
    };
  }
  return undefined;
}

function composedTargets(head: string, args: string[], ctx: GuardContext): string[] {
  const rename = ['rename-item', 'ren', 'rni'].includes(head);
  const create = head === 'new-item' || head === 'ni';
  const transfer = ['copy-item', 'move-item', 'cpi', 'mi', 'cp', 'mv', 'copy', 'move'].includes(head);
  if (!rename && !create && !transfer) return [];
  const named = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].toLowerCase();
    if (['-path', '-literalpath', '-destination', '-newname', '-name', '-itemtype', '-value'].includes(flag)) {
      if (!args[i + 1]) throw new Error('Missing cmdlet argument');
      named.set(flag, args[++i]);
    } else if (!flag.startsWith('-')) positional.push(args[i]);
  }
  const source = named.get('-literalpath') ?? named.get('-path') ?? positional.shift();
  const destination = named.get('-destination') ?? named.get('-newname') ?? named.get('-name') ?? positional.pop();
  if (!source || !destination) return [];
  if (rename) return [path.join(path.dirname(targetPath(source, ctx)), destination)];
  if (create) return [path.join(targetPath(source, ctx), destination)];
  const dir = targetPath(destination, ctx);
  return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? [path.join(dir, path.basename(targetPath(source, ctx)))] : [];
}

/** Permit commands whose effects can be checked without executing repository code. */
function inspectable(head: string, args: string[], words: string[]): boolean {
  if (head === 'git') {
    return (READ_ONLY_GIT.has(args[0]) || LOCAL_GIT.has(args[0]) || ['push', 'rm', 'mv'].includes(args[0])) &&
      !args.some(a => /^(?:--(?:exec|ext-diff|textconv|upload-pack|receive-pack|output|config|no-index|open-files-in-pager|paginate|template|git-dir|work-tree)|-O|-P$)/.test(a));
  }
  if (head === 'forge' || head === 'forge-fast' || head === 'forge-hook' || DEV_HEADS.has(head)) return true;
  if (head === 'find') return !args.some(w => /^-(?:exec|ok|fprint|fprintf|fls|delete)/i.test(w));
  if (head === 'rg') return !args.some(w => /^--(?:pre|hostname-bin|search-zip)/.test(w)) && !args.includes('-z');
  if (['awk', 'sed', 'yq', 'jq', 'less', 'more', 'ag'].includes(head)) return false;
  if (head === 'test' || head === '[') return !words.includes('-exec');
  return READ_ONLY_HEADS.has(head) || DELETE_HEADS.has(head) || FILE_COMMANDS.has(head);
}

function checkStatement(statement: string, ctx: GuardContext, depth: number): Violation | undefined {
  const wrapped = SHELL_WRAPPER.exec(statement);
  if (wrapped && depth >= MAX_DECODE_DEPTH) throw new Error('Excessive nested commands');
  if (wrapped) {
    const ps = /^\s*(?:pwsh|powershell)(?:\.exe)?\s/i.test(statement);
    return checkCommand(wrapped[1].replace(/^["']|["']$/g, ''), { ...ctx, ps }, depth + 1);
  }
  const words = shellWords(statement);
  const { head, rest } = headOf(words);
  if (head === 'pwsh' || head === 'powershell') {
    const flag = rest.findIndex(word => ENCODED_FLAG.test(word));
    if (flag < 0 || flag !== rest.length - 2 ||
        !rest.slice(0, flag).every(arg => /^-(NoLogo|NoProfile|NonInteractive)$/i.test(arg)))
      throw new Error('Unsupported PowerShell invocation');
    const script = decodeEncodedCommand(rest[flag + 1]);
    if (script === undefined || depth >= MAX_DECODE_DEPTH) {
      return { code: 'OBFUSCATED_COMMAND', detail: 'PowerShell script could not be decoded for inspection',
        remediation: 'Pass the command in plain text.' };
    }
    return checkCommand(script, { ...ctx, ps: true }, depth + 1);
  }
  if (!head || ['eval', 'iex', 'invoke-expression', 'start-process', 'saps', 'source'].includes(head))
    throw new Error('Uninspectable command invocation');
  const git = head === 'git' ? gitSubcommand(rest) : undefined;
  if (ctx.blockNoVerify && git && bypassesHooks(git.sub, git.args)) return {
    code: 'HOOK_BYPASS_ATTEMPT', detail: 'ERROR: Git hook bypass requested. WHY: local hooks enforce repository checks',
    remediation: 'FIX: Run Git with verification enabled and resolve any reported failures.',
  };
  const door = checkOneWayDoors(head, rest, words, statement, ctx);
  if (door) return door;
  const inline = inlineScriptViolation(head, words, statement, ctx);
  if (inline) return inline;

  const overwritten = new Set(redirectTargets(statement, true));
  for (const target of redirectTargets(statement)) {
    if (/[*?`$%~]/.test(target)) throw new Error('Dynamic redirection target');
    const rel = normalizePath(target, ctx, true);
    const violation = protectedWrite(rel, ctx);
    if (violation) return violation;
    if (overwritten.has(target)) {
      const v = testOverwrite(target, rel, ctx);
      if (v) return v;
    }
  }
  const targets = [...pathTokens(statement).filter(t => !t.startsWith('-')), ...composedTargets(head, rest, ctx)];
  const mutating = !isReadOnlyStatement(head, rest, statement);
  // Statement boundaries are approximate (an escaped separator, a PowerShell line continuation), so a lookup's
  // names may be operands of the command before it. The path checks for written files therefore apply to them;
  // checks that depend on an operand's position or meaning do not see them.
  const lookup = COMMAND_LOOKUP.exec(statement)?.[1].trim().split(/ +/);
  // Hard-link ambiguity matters for files the command itself rewrites, not for toolchain arguments.
  const fileMutation = mutating && (lookup !== undefined || FILE_COMMANDS.has(head) || DELETE_HEADS.has(head));
  const rels = targets.map(t => normalizePath(t, ctx, fileMutation));
  if (mutating) {
    // Quoted '*' and '?' are literal text (for example a commit message), not globs.
    const unquoted = (statement.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map(w => w.replace(/"[^"]*"|'[^']*'/g, ''));
    if (/(?:^|[\s"'=])(?:~|\$(?!\{?pwd\}?[/\\])|%[a-z0-9_]+%)/i.test(statement) ||
        unquoted.slice(1).some(w => /[*?]/.test(w))) throw new Error('Dynamic command arguments');
    for (const rel of rels) {
      const label = protectedReason(rel, ctx);
      if (label) return tamper(label, rel);
    }
    let configTargets: string[] = [];
    if (COPY_HEADS.has(head)) {
      const dest = rest.findIndex(arg => arg.toLowerCase() === '-destination');
      configTargets = [dest >= 0 ? rest[dest + 1] : rest.at(-1), ...composedTargets(head, rest, ctx)]
        .filter(target => target !== undefined);
    } else if (fileMutation || ['sed', 'awk', 'perl'].includes(head) || git && ['mv', 'rm', 'restore', 'checkout'].includes(git.sub)) {
      configTargets = targets;
    } else if (['tsc', 'cc', 'clang', 'gcc', 'go'].includes(head)) {
      configTargets = rest.flatMap((arg, i) => {
        if (['-o', '--outFile', '--out'].includes(arg)) return rest.slice(i + 1, i + 2);
        const attached = /^(?:-o|--outFile=|--out=)(.+)$/.exec(arg);
        return attached ? [attached[1]] : [];
      });
    }
    for (const target of configTargets) {
      const violation = protectedWrite(normalizePath(target, ctx), ctx);
      if (violation) return violation;
    }
  }
  // A lookup passes only when none of its names is an existing file or directory here.
  if (lookup && !lookup.some(name => fs.lstatSync(targetPath(name, ctx), { throwIfNoEntry: false }))) return undefined;
  if (!inspectable(head, rest, words)) throw new Error('Unsupported shell command');
  const operands = (git ? git.args : rest).filter(t => !t.startsWith('-'));
  if (DELETE_HEADS.has(head) || MOVE_HEADS.has(head) || git?.sub === 'rm' || git?.sub === 'mv') {
    const sources = DELETE_HEADS.has(head) || git?.sub === 'rm' ? operands : operands.slice(0, -1);
    for (const target of sources) {
      const nested = inspectDirectory(target, ctx);
      if (nested) return nested;
      const rel = normalizePath(target, ctx);
      if (TEST_FILE.test(rel) && fs.existsSync(targetPath(target, ctx)) && !testDeletionApproved(rel, ctx)) return testDeletion(rel);
    }
  }
  // Commands that replace an existing file's bytes cannot show what remains, so a test file needs approval.
  const replaced: string[] = [];
  if (MOVE_HEADS.has(head) || COPY_HEADS.has(head) || git?.sub === 'mv') {
    replaced.push(...operands.slice(-1), ...composedTargets(head, rest, ctx));
  } else if (OVERWRITE_HEADS.has(head) && !rest.some(w => /^-{1,2}a(?:ppend)?$/i.test(w))) {
    replaced.push(...operands);
  } else if (git && ['checkout', 'restore'].includes(git.sub)) {
    replaced.push(...operands);
  }
  for (const target of replaced) {
    const v = testOverwrite(target, normalizePath(target, ctx), ctx);
    if (v) return v;
  }
  return undefined;
}

function decodeEncodedCommand(payload: string): string | undefined {
  const bytes = Buffer.from(payload, 'base64');
  if (!bytes.length || bytes.length % 2 || bytes.toString('base64') !== payload) return;
  try {
    const script = new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
    if (!/[\u0000-\u0008\u000e-\u001f]/.test(script)) return script;
  } catch { /* Invalid UTF-16 surrogate pair. */ }
}

/** Inspect escaped letters conservatively. Other escape grammars require a full PowerShell parser. */
function powerShellSpelling(command: string): { text: string; ambiguous: boolean } {
  let text = '', quote = '', ambiguous = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '`' && quote !== "'") {
      const next = command[++i];
      if (!next || !/[a-z]/i.test(next)) throw new Error('Unsupported PowerShell escape');
      if (/[abefnrtuv]/.test(next)) ambiguous = true;
      text += next;
    } else {
      if (c === '"' || c === "'") {
        if (!quote) quote = c;
        else if (c === quote) quote = '';
      }
      text += c;
    }
  }
  return { text, ambiguous };
}

const OBFUSCATION: readonly RegExp[] = [
  /\b(?:iex|invoke-expression)\b[\s\S]*(?:frombase64string|\[char\]|-join|\[scriptblock\]::create|-f\s)/i,
  /(?:frombase64string|\[char\]|-join|\[scriptblock\]::create)[\s\S]*\|\s*(?:iex|invoke-expression)\b/i,
  /\bbase64\s+(?:-d|-D|--decode)\b[^|]*\|\s*(?:ba|z|da|k)?sh\b/i,
  /\beval\s+["'`]?\$\(\s*echo\b[^)]*\|\s*base64\s+(?:-d|-D|--decode)/i,
];

function checkCommand(command: string, ctx: GuardContext, depth = 0): Violation | undefined {
  if (!command.trim() || command.length > 256 * 1024 || command.includes('\0')) throw new Error('Empty or invalid command');
  const psWrapper = /^(?:pwsh|powershell)(?:\.exe)?(?:\s+-(?:NoProfile|NonInteractive|NoLogo))*\s+-(?:command|c)\s+'([^']*)'$/i.exec(command.trim());
  if (psWrapper) {
    if (depth >= MAX_DECODE_DEPTH) throw new Error('Excessive nested commands');
    return checkCommand(psWrapper[1], { ...ctx, ps: true }, depth + 1);
  }
  let ambiguous = false;
  if (ctx.ps && command.includes('`')) {
    const spelling = powerShellSpelling(command);
    command = spelling.text;
    ambiguous = spelling.ambiguous;
  }
  // Braces in quoted arguments are data in both shells (no brace expansion inside quotes). Keep all
  // expansion syntax ($, backticks, process substitution) visible.
  const syntax = command.replace(/"[^"$`]*"|'[^']*'/g, literal => literal.replace(/[{}]/g, ''));
  if (/\$\(|\$\{|[{}]|(?:^|\s)[<>]\(|\\\r?\n/.test(syntax) || (!ctx.ps && command.includes('`')))
    throw new Error('Uninspectable shell expansion');
  if (/^(?:[^"']|"(?:\\.|[^"\\])*"|'[^']*')*$/.test(command) === false)
    throw new Error('Unbalanced command quotes');
  // A leading `cd DIR &&` scopes the rest of the command (it runs only if the change succeeded), so
  // relative paths resolve from DIR. A `;` separator would run the rest from the original directory.
  const leadingCd = /^\s*(?:cd|chdir|set-location|pushd|push-location)\s+("[^"$`]+"|'[^']+'|(?!~)[^\s;&|"'$`%*?]+)\s*&&\s*(\S[\s\S]*)$/i.exec(command);
  if (leadingCd) {
    if (depth >= MAX_DECODE_DEPTH) throw new Error('Excessive nested commands');
    const dir = fs.realpathSync.native(targetPath(leadingCd[1].replace(/^["']|["']$/g, ''), ctx));
    const rel = path.relative(fs.realpathSync.native(ctx.cwd), dir);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Working directory outside project');
    if (!fs.statSync(dir).isDirectory()) throw new Error('Invalid working directory');
    return checkCommand(leadingCd[2], { ...ctx, toolCwd: dir }, depth + 1);
  }
  if (/(?:^|[;&|]\s*)(?:cd|chdir|set-location|pushd|push-location)\s+[^;&|]+[;&|]/i.test(command))
    throw new Error('Use a structured working directory');
  if (/(?:^|[;|&]\s*)(?:iex|invoke-expression|start-process|saps)(?=\s|$)/i.test(command) ||
      /(?:^|[;|\s])(?:&|\.)\s+(?:\$|\(|[`"']?[^\s]*[\\/])/m.test(command)) throw new Error('Dynamic process invocation');
  if (ctx.ps && /\$\(|@\(|\[scriptblock\]|--%|::|(?:^|[;|]\s*)\.\s+\S+/i.test(command))
    throw new Error('Uninspectable PowerShell syntax');
  for (const variant of new Set([command, command.replace(/\^(.)/g, '$1')])) {
    if (OBFUSCATION.some((re) => re.test(variant))) {
      return {
        code: 'OBFUSCATED_COMMAND',
        detail: 'dynamic evaluation of encoded or assembled script text',
        remediation: 'Run the intended command directly so the guard can inspect it.',
      };
    }
    if (LIVE_SECRET_REF.test(variant)) {
      return {
        code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
        detail: 'command references a live database/cloud credential variable',
        remediation: 'Use isolated container credentials; live credentials must not be read or echoed.',
      };
    }
    if (/^\*\*\* (?:Add|Update|Delete) File: /m.test(variant)) {
      const v = checkPatch(variant, ctx);
      if (v) return v;
    }
    for (const statement of splitStatements(variant)) {
      const v = checkStatement(statement, ctx, depth);
      if (v) return v;
    }
    const sourceTarget = redirectTargets(variant)
      .map((t) => normalizePath(t, ctx))
      .find((t) => isScannableSource(t));
    if (sourceTarget) {
      const v = alibiViolation(sourceTarget, variant, '', ctx);
      if (v) return v;
    }
  }
  if (ambiguous) throw new Error('Ambiguous PowerShell escape');
  return undefined;
}

// ---------------------------------------------------------------------------------------------------
// MCP inspection
// ---------------------------------------------------------------------------------------------------

const CLOUD_SERVER =
  /aws|azure|gcp|gcloud|google[-_]?cloud|cloudflare|vercel|netlify|heroku|terraform|pulumi|cdk|k8s|kubernetes|eks|aks|gke|supabase|neon|planetscale|firebase|digitalocean/i;
const MUTATING_VERBS = new Set([
  'create', 'update', 'delete', 'put', 'deploy', 'execute', 'apply', 'destroy', 'remove', 'terminate', 'drop', 'run',
  'modify', 'patch', 'write', 'insert', 'upsert', 'start', 'stop', 'reboot', 'invoke', 'set', 'attach', 'detach',
  'scale', 'restore', 'purge', 'publish', 'promote', 'rollback',
]);
const COPILOT_BUILTINS = new Set([
  'bash', 'powershell', 'write_bash', 'write_powershell', 'read_bash', 'read_powershell', 'stop_bash', 'apply_patch',
  'view', 'create', 'edit', 'str_replace', 'str_replace_editor', 'web_fetch', 'report_intent', 'think',
]);

function mcpIdentity(call: NormalizedCall): { server: string; tool: string } | undefined {
  const n = call.toolName;
  const dunder = /^mcp__(.+?)__(.+)$/.exec(n);
  if (dunder) return { server: dunder[1], tool: dunder[2] };
  if (n === 'call_mcp_tool') {
    const a = call.args;
    return {
      server: String(a.ServerName ?? a.server_name ?? a.serverName ?? a.server ?? ''),
      tool: String(a.ToolName ?? a.tool_name ?? a.toolName ?? a.tool ?? ''),
    };
  }
  const single = /^mcp_([^_]+)_(.+)$/.exec(n);
  if (single) return { server: single[1], tool: single[2] };
  if (call.host === 'copilot' && n.includes('-') && !COPILOT_BUILTINS.has(n.toLowerCase())) {
    const i = n.indexOf('-');
    return { server: n.slice(0, i), tool: n.slice(i + 1) };
  }
  return undefined;
}

function checkMcp(server: string, tool: string): Violation | undefined {
  if (`${server}__${tool}`.toLowerCase().includes('aws___run_script') || (/aws/i.test(server) && /run_?script/i.test(tool))) {
    return {
      code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
      detail: 'aws___run_script executes arbitrary code with cloud credentials',
      remediation: 'Use read-only AWS MCP tools; cloud writes go through CI OIDC.',
    };
  }
  if (!CLOUD_SERVER.test(server) && !CLOUD_SERVER.test(tool)) return undefined;
  const verb = tool
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .find((w) => MUTATING_VERBS.has(w));
  if (!verb) return undefined;
  return {
    code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
    detail: `mutating cloud MCP tool ${server}/${tool} (${verb})`,
    remediation: 'Cloud MCP servers are read-only; run writes through the CI OIDC apply job.',
  };
}

// ---------------------------------------------------------------------------------------------------
// Direct file tools
// ---------------------------------------------------------------------------------------------------

/** The file text after a full write or a sequence of exact replacements; undefined when it cannot be derived. */
function editedText(args: Record<string, unknown>, edits: Record<string, unknown>[], before: string): string | undefined {
  const pairs: Array<{ old?: string; next: string; all: boolean }> = [];
  for (const source of [args, ...edits]) {
    const olds = stringsAt(source, OLD_CONTENT_KEYS);
    const news = stringsAt(source, NEW_CONTENT_KEYS);
    if (!olds.length && !news.length) continue;
    if (olds.length > 1 || news.length !== 1) return undefined;
    pairs.push({ old: olds[0], next: news[0], all: source.replace_all === true || source.AllowMultiple === true });
  }
  if (!pairs.length) return undefined;
  let text = before;
  for (const { old, next, all } of pairs) {
    if (old === undefined) {
      if (pairs.length !== 1) return undefined;
      text = next;
    } else {
      if (!old || !text.includes(old)) return undefined;
      text = all ? text.split(old).join(next) : text.replace(old, () => next);
    }
  }
  return text;
}

function checkFileTool(call: NormalizedCall, ctx: GuardContext): Violation | undefined {
  const name = call.toolName.toLowerCase();
  const edits = nestedEdits(call.args);
  const paths = [...stringsAt(call.args, PATH_KEYS), ...edits.flatMap((e) => stringsAt(e, PATH_KEYS))];
  paths.push(...stringsAt(call.args, ['paths']));
  if (!paths.length || paths.some(p => !p.trim())) throw new Error('Missing file target');
  const moving = /move|rename/.test(name);
  if (moving && paths.length !== 2) throw new Error('Missing move source or destination');
  const contents = [...stringsAt(call.args, NEW_CONTENT_KEYS), ...edits.flatMap(e => stringsAt(e, NEW_CONTENT_KEYS))];
  if (!DELETE_TOOLS.has(name) && !moving && !contents.length) throw new Error('Missing file edit content');
  for (const raw of paths) {
    const rel = normalizePath(raw, ctx, true);
    const violation = protectedWrite(rel, ctx);
    if (violation) return violation;
    if (DELETE_TOOLS.has(name) || moving) {
      const nested = inspectDirectory(raw, ctx);
      if (nested) return nested;
    }
    if (!TEST_FILE.test(rel)) continue;
    if (DELETE_TOOLS.has(name) || moving) {
      if (!testDeletionApproved(rel, ctx)) return testDeletion(rel);
    } else if (fs.existsSync(targetPath(raw, ctx))) {
      const before = readFileCached(targetPath(raw, ctx)) ?? '';
      const after = paths.length === 1 ? editedText(call.args, edits, before) : undefined;
      const v = after === undefined ? testOverwrite(raw, rel, ctx) : testReduction(rel, before, after, ctx);
      if (v) return v;
    }
  }
  const added = contents.join('\n');
  if (!added || paths.length === 0) return undefined;
  let previous = [...stringsAt(call.args, OLD_CONTENT_KEYS), ...edits.flatMap((e) => stringsAt(e, OLD_CONTENT_KEYS))].join('\n');
  if (!isScannableSource(normalizePath(paths[0], ctx))) return undefined;
  const fullFile = !previous && !edits.length;
  if (fullFile) previous = readFileCached(targetPath(paths[0], ctx)) ?? '';
  return alibiViolation(normalizePath(paths[0], ctx), added, previous, ctx, fullFile);
}

// ---------------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------------

function inspect(call: NormalizedCall, ctx: GuardContext): Violation | undefined {
  const name = call.toolName.toLowerCase();
  const mcp = mcpIdentity(call);
  if (mcp) {
    if (!mcp.server.trim() || !mcp.tool.trim()) throw new Error('Missing MCP identity');
    const door = checkMcp(mcp.server, mcp.tool);
    if (door) return door;
    if (/^(get|list|read|describe|search|find|view)(?:[A-Z_\-]|$)/.test(mcp.tool)) return;
    throw new Error('Unrecognized MCP operation');
  }
  if (name === 'apply_patch') {
    const text = commandText(call.args.command) ?? commandText(call.args.input) ?? commandText(call.args.patch) ?? '';
    return checkPatch(text, ctx);
  }
  if (SHELL_TOOLS.has(name)) {
    const a = call.args;
    const cmd =
      commandText(a.command) ?? commandText(a.cmd) ?? commandText(a.CommandLine) ?? commandText(a.commandLine) ?? commandText(a.script);
    if (cmd === undefined) throw new Error('shell tool call without a command');
    return checkCommand(cmd, { ...ctx, ps: /powershell|pwsh/.test(name) });
  }
  if (READ_ONLY_TOOLS.has(name)) return undefined;
  if (name === 'str_replace_editor' && call.args.command === 'view') return undefined;
  if (FILE_TOOLS.has(name)) return checkFileTool(call, ctx);
  throw new Error('Unrecognized tool');
}

export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function denyResult(host: HostId, detected: HostId, v: Violation): HookEvalResult {
  const detail = `${v.code}: ${v.detail}. ${v.remediation}`;
  let reason = detail.slice(0, 1000);
  if (host === 'antigravity') {
    let remaining = 512 - asciiJson({ decision: 'deny', reason: '' }).length - 1;
    reason = '';
    for (const character of detail) {
      const bytes = asciiJson(character).length - 2;
      if (bytes > remaining) break;
      reason += character;
      remaining -= bytes;
    }
  }
  const base = { allowed: false, reason, code: v.code, detectedHost: detected, stderr: `${reason}\n` };
  switch (host) {
    case 'antigravity':
      return { ...base, exitCode: 0, stdout: `${asciiJson({ decision: 'deny', reason })}\n` };
    case 'copilot':
      return { ...base, exitCode: 2, stdout: `${asciiJson({ permissionDecision: 'deny', permissionDecisionReason: reason })}\n` };
    case 'codex':
      return { ...base, exitCode: 2, stdout: `${asciiJson({ permissionDecision: 'deny', reason })}\n` };
    case 'claude-code':
      return {
        ...base,
        exitCode: 2,
        stdout: `${asciiJson({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
        })}\n`,
      };
  }
}

function allowResult(host: HostId, detected: HostId): HookEvalResult {
  const stdout = host === 'antigravity' ? `${asciiJson({ decision: 'allow' })}\n` : '';
  return { allowed: true, exitCode: 0, stdout, stderr: '', detectedHost: detected };
}

export function evaluatePreToolHook(
  rawStdin: string,
  opts: { cwd?: string; forceHost?: HostId; env?: NodeJS.ProcessEnv } = {},
): HookEvalResult {
  const fallbackHost: HostId = opts.forceHost ?? 'claude-code';
  let detected: HostId = fallbackHost;
  try {
    if (Buffer.byteLength(rawStdin, 'utf8') > MAX_STDIN_BYTES) throw new Error('payload too large');
    const raw: unknown = JSON.parse(rawStdin);
    if (isObject(raw)) {
      if ('toolCall' in raw) detected = 'antigravity';
      else if ('toolName' in raw || 'toolArgs' in raw) detected = 'copilot';
    }
    const call = normalizePayload(raw);
    if (!call.toolName.trim()) throw new Error('Missing tool identifier');
    detected = call.host;
    const cwd = opts.cwd ?? process.cwd();
    const reason = call.args.retirement_reason ?? call.args.reason ?? (isObject(raw) ? raw.reason : undefined);
    const config = loadProjectStackConfig(cwd, path.resolve(import.meta.dirname, '../..'));
    const ctx: GuardContext = { cwd, protectedConfigs: [...BASE_PROTECTED_CONFIGS, ...effectiveProtectedConfigs(config)],
      blockNoVerify: config.plankton?.blockNoVerify !== false, reason: typeof reason === 'string' ? reason : undefined, env: opts.env ?? process.env };
    const workdir = call.args.workdir ?? call.args.cwd ?? call.args.Cwd ?? (isObject(raw) ? raw.tool_cwd ?? raw.cwd : undefined);
    if (workdir !== undefined) {
      if (typeof workdir !== 'string') throw new Error('Invalid working directory');
      ctx.toolCwd = fs.realpathSync.native(targetPath(workdir, ctx));
    }
    const violation = inspect(call, ctx);
    const host = opts.forceHost ?? call.host;
    return violation ? denyResult(host, detected, violation) : allowResult(host, detected);
  } catch {
    return denyResult(opts.forceHost ?? detected, detected, {
      code: 'HOOK_FAIL_CLOSED',
      detail: 'the PreToolUse payload could not be parsed or inspected',
      remediation: 'Retry with a well-formed tool call; the guard never fails open.',
    });
  }
}

// ---------------------------------------------------------------------------------------------------
// Isolation preflight (forge doctor --isolation-preflight — specs/05 §2.0, design/02 §1.3)
// ---------------------------------------------------------------------------------------------------

function hostHookFiles(cwd: string): Record<HostId, string[]> {
  const exists = (rel: string): boolean => fs.existsSync(path.join(cwd, rel));
  let copilot: string[] = [];
  try {
    copilot = fs
      .readdirSync(path.join(cwd, '.github', 'hooks'))
      .filter((n) => n.endsWith('.json'))
      .map((n) => `.github/hooks/${n}`);
  } catch {
    copilot = [];
  }
  return {
    'claude-code': ['.claude/settings.json', '.claude/settings.local.json'].filter(exists),
    codex: ['.codex/hooks.json'].filter(exists),
    copilot,
    antigravity: ['.agents/hooks.json'].filter(exists),
  };
}

function activeHosts(cwd: string, env: NodeJS.ProcessEnv): Set<HostId> {
  const active = new Set<HostId>();
  const keys = Object.keys(env);
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT) active.add('claude-code');
  if (keys.some((k) => k.startsWith('CODEX_'))) active.add('codex');
  if (keys.some((k) => k.startsWith('COPILOT_') || k.startsWith('GITHUB_COPILOT'))) active.add('copilot');
  if (keys.some((k) => k.startsWith('ANTIGRAVITY_') || k.startsWith('AGY_'))) active.add('antigravity');
  const dirs: Array<[HostId, string]> = [
    ['claude-code', '.claude'],
    ['codex', '.codex'],
    ['copilot', '.github/hooks'],
    ['antigravity', '.agents'],
  ];
  for (const [host, dir] of dirs) if (fs.existsSync(path.join(cwd, dir))) active.add(host);
  return active;
}

/** Ask Codex for the effective feature flag and host-owned trust decision for this project hook. */
export async function codexTrustPreflight(cwd: string): Promise<boolean> {
  const root = fs.realpathSync.native(cwd);
  const source = path.join(root, '.codex', 'hooks.json');
  const entry = JSON.parse(fs.readFileSync(source, 'utf8')).hooks.PreToolUse[0];
  const expectedCommand = process.platform === 'win32' ? entry.hooks[0].commandWindows : entry.hooks[0].command;
  const command = resolveHostCli('codex', [root]);
  if (!command) return false;
  const [executable, ...prefix] = command;
  const child = spawn(executable, [...prefix, 'app-server', '--stdio'], { cwd: launchDirectory(root), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => child.stdout.destroy());
  const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + '\n');
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'forge', version: '1' }, capabilities: { experimentalApi: true } } });
    const lines = createInterface({ input: child.stdout });
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.error) return false;
      if (msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'config/read', params: { cwd: root, includeLayers: false } });
      } else if (msg.id === 2) {
        if (msg.result?.config?.features?.hooks === false) return false;
        send({ id: 3, method: 'hooks/list', params: { cwds: [root] } });
      } else if (msg.id === 3) {
        const project = msg.result?.data?.find((v: Record<string, unknown>) => v.cwd === root);
        return project?.errors?.length === 0 && project.hooks.some((h: Record<string, unknown>) =>
          h.key === source + ':pre_tool_use:0:0' && h.sourcePath === source && h.command === expectedCommand &&
          h.matcher === entry.matcher && h.async === false && h.enabled === true && h.trustStatus === 'trusted');
      }
    }
    return false;
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
  }
}

function codexRegistered(cwd: string, env: NodeJS.ProcessEnv): boolean {
  // The preflight API is synchronous. Keep the stdio protocol and its timeout in a dedicated process.
  const script = 'const m = await import(process.argv[1]); process.exitCode = (await m.codexTrustPreflight(process.argv[2])) ? 0 : 1';
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'LOCALAPPDATA', 'TEMP', 'TMPDIR', 'CODEX_HOME'])
    if (env[key] !== undefined) childEnv[key] = env[key];
  childEnv.PATH ??= process.env.PATH;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script, import.meta.url, cwd], {
    env: childEnv, cwd: launchDirectory(cwd), timeout: 7500, stdio: 'ignore', windowsHide: true,
  }).status === 0;
}

function hookConfigIssue(host: HostId, cwd: string, files: string[], env: NodeJS.ProcessEnv): string | undefined {
  if (files.length === 0) return `${host}: no PreToolUse hook configuration found`;
  try {
    for (const rel of files) {
      const config: unknown = JSON.parse(fs.readFileSync(path.join(cwd, rel), 'utf8'));
      if (!isObject(config) || config.disableAllHooks === true) throw new Error('invalid or disabled hook configuration');
      if (config.hooks !== undefined && !isObject(config.hooks)) throw new Error('malformed hooks');
    }
    verifyHookRegistration(cwd, host);
  } catch (err) {
    return host + ': ' + (err instanceof Error ? err.message : 'hook verification failed');
  }
  if (host === 'codex' && !codexRegistered(fs.realpathSync.native(cwd), env))
    return 'codex: the host did not confirm an enabled, trusted Forge registration for this project';
  return undefined;
}

function nonLocalUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host !== '' && !LOCAL_HOSTS.has(host);
  } catch {
    return value.trim() !== '';
  }
}

const CREDENTIAL_CHECKS: ReadonlyArray<[string, (v: string) => boolean]> = [
  ...['DATABASE_URL', 'DIRECT_URL', 'POSTGRES_URL', 'MYSQL_URL', 'MONGODB_URI', 'REDIS_URL'].map(name => [name, nonLocalUrl] as [string, typeof nonLocalUrl]),
  ...['AWS_ACCESS_KEY_ID', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AZURE_FEDERATED_TOKEN_FILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_OAUTH_ACCESS_TOKEN',
    'CLOUDSDK_AUTH_ACCESS_TOKEN', 'ARM_CLIENT_SECRET', 'ARM_OIDC_TOKEN', 'MYSQL_PWD', 'SQLCMDPASSWORD', 'PGPASSFILE',
    'AZURE_STORAGE_CONNECTION_STRING', 'CLOUDFLARE_API_TOKEN', 'VERCEL_TOKEN', 'KUBECONFIG'].map(name =>
      [name, (v: string) => v.trim() !== ''] as [string, (v: string) => boolean]),
  ['PGPASSWORD', (v) => v.trim() !== ''],
  ['AWS_SECRET_ACCESS_KEY', (v) => v.trim() !== ''],
  ['AWS_SESSION_TOKEN', (v) => v.trim() !== ''],
  ['AZURE_CLIENT_SECRET', (v) => v.trim() !== ''],
  ['AWS_PROFILE', (v) => v.trim() !== '' && v.trim() !== 'forge-ro'],
];

function kernelDenied(error: unknown, write = false): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EACCES' || code === 'EPERM' || (write && code === 'EROFS');
}

function writeDenied(file: string): boolean {
  let fd: number;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) { return kernelDenied(error, true); }
  try { fs.closeSync(fd); }
  finally { fs.unlinkSync(file); }
  return false;
}

function inheritedSeatbeltBoundary(cwd: string, secret: string): boolean {
  const hooks = path.join(cwd, '.forge', 'hooks');
  const parent = fs.statSync(hooks, {throwIfNoEntry:false})?.isDirectory() ? hooks : cwd;
  if (!writeDenied(path.join(parent, '.seatbelt-probe-' + randomUUID()))) return false;
  try { fs.readFileSync(secret); return false; }
  catch (error) { if (!kernelDenied(error)) return false; }
  return writeDenied(path.join('/private/tmp', 'forge-unscoped-probe-' + randomUUID()));
}

// Linux masks environment files with /dev/null; nodev mounts may deny the open instead.
function brokerKernelBoundary(outer: string, target: string, secret: string, env: NodeJS.ProcessEnv, broker: string): boolean {
  const control = path.join(outer, 'control'), blocked = path.join(target, 'probe');
  const script = [
    'const {runSandboxedCommand} = await import(process.argv[1]);',
    'const [cwd, target, control, blocked, secret] = process.argv.slice(2);',
    'const run = argv => runSandboxedCommand(argv, {cwd, denyWriteDirs:[target], requireOsSandbox:true, timeoutMs:5000});',
    'const allowed = await run(["/usr/bin/touch", control]);',
    'const write = await run(["/usr/bin/touch", blocked]);',
    'const read = await run(["/usr/bin/wc", "-c", secret]);',
    'const denied = r => !r.timedOut && r.exitCode === 1 &&',
    '  /Operation not permitted|Permission denied|Read-only file system/i.test(r.stderr);',
    'const masked = r => denied(r) || process.platform === "linux" && !r.timedOut && r.exitCode === 0 &&',
    '  /^0\\s/.test(r.stdout.trimStart());',
    'process.exitCode = !allowed.timedOut && allowed.exitCode === 0 && denied(write) && masked(read) ? 0 : 1;',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script,
    new URL('../packs/support.ts', import.meta.url).href, outer, target, control, blocked, secret], {
    cwd:outer, env:{...safeEnv(outer), LC_ALL:'C', FORGE_SANDBOX_BROKER_SOCK:broker,
      FORGE_OS_SANDBOX_ACTIVE:env.FORGE_OS_SANDBOX_ACTIVE ?? process.env.FORGE_OS_SANDBOX_ACTIVE,
      FORGE_PEER_RUNTIME:env.FORGE_PEER_RUNTIME ?? process.env.FORGE_PEER_RUNTIME}, timeout:20000, stdio:'ignore',
  });
  // A Seatbelt caller cannot read the secret back; a Linux /dev/null mask needs the host file intact.
  return child.status === 0 && fs.existsSync(control) && !fs.existsSync(blocked) &&
    (process.platform !== 'linux' || fs.readFileSync(secret, 'utf8') === 'synthetic');
}

function kernelBoundaryAvailable(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(),'forge-boundary-')));
  try {
    const target = path.join(outer,'protected');
    fs.mkdirSync(target);
    if (process.platform === 'win32') {
      const secret = path.join(target, '.env.probe');
      fs.writeFileSync(secret, 'synthetic', {flag:'wx'});
      fs.writeFileSync(path.join(target, 'control.txt'), 'readable', {flag:'wx'});
      const test = [
        'const fs = require("node:fs"); const path = require("node:path");',
        'if (fs.readFileSync("control.txt","utf8") !== "readable") throw Error("checkout read control failed");',
        'fs.writeFileSync(path.join(process.env.TEMP, "control"), "ok");',
        'function denied(f) { try { f(); return false; } catch(e) { return ["EPERM","EACCES","EROFS","ENOENT"].includes(e.code); } }',
        'if (!denied(() => fs.writeFileSync("blocked","x"))) throw Error("worktree write was permitted");',
        'if (!denied(() => fs.readFileSync(".env.probe"))) throw Error("protected read was permitted");',
        'process.stdout.write("verified");',
      ].join(' ');
      const runner = 'const {runSandboxedCommand} = await import(process.argv[1]);' +
        'const r = await runSandboxedCommand([process.execPath,"-e",process.argv[3]],' +
        '{cwd:process.argv[2], readOnlyWorktree:true, isolatedInputs:true, timeoutMs:15000});' +
        'if (r.exitCode !== 0) process.stderr.write("probe exit " + r.exitCode + " " + r.stderr.slice(0,600));' +
        'process.exitCode = (r.exitCode === 0 && !r.timedOut && r.stdout === "verified") ? 0 : 1;';
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', runner,
        new URL('../packs/support.ts', import.meta.url).href, target, test], {
        cwd:outer, env:safeEnv(outer), timeout:30000, windowsHide:true, encoding:'utf8',
        stdio:['ignore','ignore','pipe'],
      });
      if (result.status !== 0) throw Error(result.stderr?.trim().slice(0, 700) || result.error?.message || 'Windows probe failed');
      return !fs.existsSync(path.join(target, 'blocked'));
    }
    const linux = process.platform === 'linux';
    const seatbelt = process.platform === 'darwin' && seatbeltActive();
    if (seatbelt || linux && (env.FORGE_OS_SANDBOX_ACTIVE ?? process.env.FORGE_OS_SANDBOX_ACTIVE) === '1') {
      const secret = path.join(outer, '.env.seatbelt-probe');
      fs.writeFileSync(secret, 'synthetic', {flag:'wx', mode:0o600});
      const broker = env.FORGE_SANDBOX_BROKER_SOCK ?? process.env.FORGE_SANDBOX_BROKER_SOCK;
      if (broker === undefined) return seatbelt && inheritedSeatbeltBoundary(cwd, secret);
      return validBrokerSocket(broker) && brokerKernelBoundary(outer, target, secret, env, broker);
    }
    const blocked = path.join(target,'probe'), control = path.join(outer,'control');
    // Linux sandboxes bind by descriptor, so the probe requires the same bwrap options.
    const prefix = process.platform === 'darwin' ? ['/usr/bin/sandbox-exec','-p',
      '(version 1)(allow default)(deny file-write* (literal ' + JSON.stringify(blocked) + '))'] :
      linux ? ['/usr/bin/bwrap','--unshare-all','--die-with-parent','--ro-bind','/','/',
        '--bind-fd','3',outer,'--ro-bind-fd','4',target,'--'] : [];
    if (!prefix.length) return false;
    const fds: number[] = [];
    try {
      if (linux) for (const dir of [outer, target]) fds.push(fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY));
      const result = spawnSync(prefix[0],[...prefix.slice(1),'/bin/sh','-c',
        '/usr/bin/touch "$1" && /usr/bin/touch "$2"', 'probe',control,blocked],
        {env:{LC_ALL:'C'},encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe',...fds]});
      return result.status === 1 && fs.existsSync(control) && !fs.existsSync(blocked) &&
        /Operation not permitted|Read-only file system|Permission denied/i.test(result.stderr);
    } finally { fds.forEach(fd => fs.closeSync(fd)); }
  } finally { fs.rmSync(outer,{recursive:true,force:true}); }
}

function inspectEnvironmentFiles(cwd: string, issues: string[]) {
  function scan(dir: string) {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (entry.name === '.git') continue;
      const file = path.join(dir,entry.name);
      const rel = path.relative(cwd,file).split(path.sep).join('/');
      if (entry.isDirectory()) { scan(file); continue; }
      if (!entry.name.startsWith('.env')) continue;
      if (!entry.isFile()) {
        issues.push('UNISOLATED_LIVE_CREDENTIALS: cannot inspect environment file ' + rel);
        continue;
      }
      let fd: number | undefined;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
        const vars = parseEnv(fs.readFileSync(fd,'utf8'));
        for (const [name,live] of CREDENTIAL_CHECKS) {
          const value = vars[name];
          if (value !== undefined && live(value)) issues.push('UNISOLATED_LIVE_CREDENTIALS: ' + name + ' in ' + rel);
        }
      } catch { issues.push('UNISOLATED_LIVE_CREDENTIALS: cannot inspect environment file ' + rel); }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
  }
  scan(cwd);
}

export function runIsolationPreflight(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  autonomous = false,
): { ok: boolean; code?: string; issues: string[] } {
  const issues: string[] = [];

  const files = hostHookFiles(cwd);
  const active = activeHosts(cwd, env);
  if (active.size === 0) issues.push('HOOK_BYPASS_DETECTED: no host PreToolUse hook registration found');
  for (const host of active) {
    const issue = hookConfigIssue(host, cwd, files[host], env);
    if (issue) issues.push(`HOOK_BYPASS_DETECTED: ${issue}`);
  }

  // Values are never reported: only variable names and the file that holds them.
  for (const [name, live] of CREDENTIAL_CHECKS) {
    const v = env[name];
    if (v !== undefined && live(v)) issues.push(`UNISOLATED_LIVE_CREDENTIALS: ${name} in process environment`);
  }
  // ls-files reads Git's index. It does not open the working files, even for symbolic links.
  const index = windowsIndex(cwd);
  const tracked = spawnSync('git', [...(index?.args ?? []), 'ls-files', '-z', '--', '.env*', ':(glob)**/.env*'], {
    cwd: index?.cwd ?? launchDirectory(cwd),
    env: index ? {...process.env, GIT_INDEX_FILE:index.index} : process.env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (tracked.status === 0) {
    for (const file of tracked.stdout.split('\0').filter(Boolean))
      issues.push('UNISOLATED_LIVE_CREDENTIALS: tracked environment file ' + file);
  } else if (fs.existsSync(path.join(cwd, '.git')) || tracked.error) {
    issues.push('ISOLATION_CHECK_INCOMPLETE: cannot inspect the Git index');
  }
  try { inspectEnvironmentFiles(cwd,issues); }
  catch { issues.push('ISOLATION_CHECK_INCOMPLETE: cannot enumerate worktree environment files'); }
  if (autonomous || active.has('antigravity') || active.has('copilot')) {
    try { if (!kernelBoundaryAvailable(cwd, env)) throw new Error(); }
    catch (error) {
      const detail = process.platform === 'win32' && error instanceof Error ? error.message : '';
      issues.push('ISOLATION_BOUNDARY_UNAVAILABLE: kernel write-deny probe failed' + (detail ? ' (' + detail + ')' : ''));
    }
  }

  return { ok: issues.length === 0, code: issues[0]?.split(':')[0], issues };
}
