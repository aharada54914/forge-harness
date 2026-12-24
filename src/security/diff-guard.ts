import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { HOOK_FILES, type HostKey } from '../hostgen/sync.ts';
import { TEST_FILE, testDefinitionCount } from './hook-guard.ts';
import { readTest } from './test-syntax.ts';
import { cmpCodeUnit } from '../packs/support.ts';

/**
 * The pull-request half of the anti-tamper guard (specs/05 §2, Layer 2). It compares two commits as data: nothing from the
 * compared commits is checked out, imported or run. It refuses a change only when the change makes a guard weaker.
 */
export type DiffCode = 'TEST_DELETION_UNAPPROVED' | 'TEST_COMMAND_REDUCED' | 'PLANTED_FAULT_REMOVED' | 'CONTROL_PLANE_TAMPERING';
export interface DiffFinding { code: DiffCode; path: string; detail: string }
export interface DiffRequest { root: string; base: string; head: string; approvals: unknown; now: number }

interface Version { path: string; mode: string; sha: string }
interface Change { path: string; before?: Version; after?: Version }
type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const filled = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isFile = (v: Version | undefined): v is Version => v?.mode === '100644' || v?.mode === '100755';

const git = (root: string, args: string[]) => execFileSync('git', ['--no-pager', ...args],
  { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });

function changesBetween(root: string, base: string, head: string): Change[] {
  const fields = git(root, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--find-renames=50%', '-l0', base, head, '--']).split('\0');
  const changes: Change[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const [oldMode, mode, oldSha, sha, status] = fields[i++].slice(1).split(' ');
    const from = fields[i++];
    const to = status[0] === 'R' ? fields[i++] : from;
    const before = { path: from, mode: oldMode, sha: oldSha };
    const after = { path: to, mode, sha };
    if (status[0] === 'A') changes.push({ path: to, after });
    else if (status[0] === 'D') changes.push({ path: from, before });
    else if (status[0] === 'R' && !sameTestPlace(from, to)) changes.push({ path: from, before }, { path: to, after });
    else changes.push({ path: from, before, after });
  }
  return changes;
}

/** The runner selects tests by directory and suffix, so a rename keeps a test only when both stay the same. */
function sameTestPlace(from: string, to: string): boolean {
  const suffix = (file: string) => posix.basename(file).replace(/^[^.]*/, '');
  return TEST_FILE.test(from) && TEST_FILE.test(to) && posix.dirname(from) === posix.dirname(to) &&
    suffix(from) === suffix(to) && !posix.basename(to).startsWith('.') && !standsInForProtected(to);
}

function weakerTest(before: { path: string; text: string }, after: { path: string; text: string } | undefined): string | undefined {
  const count = ({ path, text }: typeof before) => ({ tests: testDefinitionCount(path, text), ...readTest(path, text) });
  const was = count(before);
  if (!after) return was.tests || was.assertions ? 'the test file is deleted or moved out of the test run' : undefined;
  const now = count(after);
  if (now.tests < was.tests) return `test definitions drop from ${was.tests} to ${now.tests}`;
  if (now.disabled > was.disabled) return `skipped or exclusive tests rise from ${was.disabled} to ${now.disabled}`;
  if (was.assertions && !now.assertions) return `all ${was.assertions} assertions are gone`;
  return undefined;
}

function testCommandReduced(before: string, after: string): boolean {
  const script = (text: string): unknown => JSON.parse(text)?.scripts?.test;
  const was = script(before);
  const now = script(after);
  if (typeof was !== 'string' || !was || now === was) return false;
  const at = typeof now === 'string' ? now.indexOf(was) : -1;
  if (typeof now !== 'string' || at < 0) return true;
  // The shell must still reach the whole old script, so an added step is one plain Node command without shell syntax.
  const step = String.raw`(?:node|npm|npx)(?: (?:[\w@./:=*,-]+|"[\w@./:=*,-]+"))+`;
  return !new RegExp(`^(?:${step} && )*$`).test(now.slice(0, at)) || !new RegExp(`^(?: && ${step})*$`).test(now.slice(at + was.length));
}

function plantedFaultRemoved(before: string, after: string): boolean {
  const faults = (text: string): Fields[] => text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  const kept = new Map(faults(after).map(fault => [fault.id, fault]));
  // The title follows the test that catches the fault, and a Windows variant may be added.
  return faults(before).some(({ title: _title, ...was }) => {
    const { title: _now, ...now } = kept.get(was.id) ?? {};
    if (!('win32' in was)) delete now.win32;
    return !isDeepStrictEqual(now, was);
  });
}

function decisionsRewritten(before: string, after: string): boolean {
  if (!after.startsWith(before)) return true;
  return after.slice(before.length).split(/[\t\r\n]/).some(cell => /^[=+\-@"]/.test(cell));
}

function stateRewritten(before: string, after: string): boolean {
  const was = JSON.parse(before);
  const now = JSON.parse(after);
  return !(now.fencing_token >= was.fencing_token) || !Array.isArray(now.history) ||
    !isDeepStrictEqual(now.history.slice(0, was.history.length), was.history);
}

const matcherTerms = (matcher: string) => matcher.split('|');
function matcherCovers(before: unknown, after: unknown): boolean {
  if (before === after) return true;
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  if (after === '.*') return true;
  // Plain alternatives only: a group or a class could change what the old alternatives match.
  const terms = matcherTerms(after);
  return terms.every(term => /^(?:[\w-]|\\\.|\.\*)+$/.test(term)) && matcherTerms(before).every(term => terms.includes(term));
}

function registrationLoosened(host: HostKey, before: string, after: string): boolean {
  const was = JSON.parse(before);
  const now = JSON.parse(after);
  const group = host === 'antigravity' ? 'forge-guard' : 'hooks';
  if (now.disableAllHooks !== was.disableAllHooks || now[group].enabled !== was[group].enabled) return true;
  // The environment chooses which program a hook command starts.
  if (!isDeepStrictEqual(now.env, was.env)) return true;
  const denied: string[] = now.sandbox?.filesystem?.denyWrite ?? [];
  if ((was.sandbox?.filesystem?.denyWrite ?? []).some((path: string) => !denied.includes(path))) return true;
  return Object.entries(was[group]).some(([event, entries]) => Array.isArray(entries) && entries.some((entry, i) => {
    const { matcher: old, ...rest } = entry;
    const { matcher, ...kept } = now[group][event][i];
    return !matcherCovers(old, matcher) || !isDeepStrictEqual(kept, rest);
  }));
}

/** A reader that cannot parse the new version cannot show that the guard survived, so the change is refused. */
const refusing = (weakened: () => boolean): boolean => {
  try { return weakened(); } catch { return true; }
};

export const APPROVALS = '.forge/approved-test-retirements.json';
/** npm reads quoted and escaped names and can load a second settings file, so the known harmless settings are listed. */
const PLAIN_NPM_SETTING = /^(?:|[#;].*|(?:save-exact|engine-strict|fund|audit) ?= ?(?:true|false))$/;
/** Without these files a guard does not run at all. */
const GUARD_FILE = /^(?:\.forge\/hooks\/[^/]+|\.github\/workflows\/(?:anti-tamper|ci|security)\.yml|\.github\/workflows\/scripts\/check-[^/]+)$/;
/** These files decide what the checks do. A person has to judge their content, so the check only names them. */
const CHECK_DEFINITION = /^(?:\.github\/|\.forge\/|\.claude\/settings|\.codex\/|\.agents\/hooks|\.mutations$|\.npmrc$|package\.json$|tsconfig[^/]*\.json$|bin\/|src\/(?:security|hostgen)\/|tests\/mutations\/)/;
const HOST_BY_FILE = new Map(Object.entries(HOOK_FILES).map(([host, file]) => [file, host as HostKey]));
const HOOK_OVERRIDES = new Set(['.claude/settings.local.json', '.codex/config.toml']);
const isProtectedName = (path: string) => HOST_BY_FILE.has(path) || HOOK_OVERRIDES.has(path) || GUARD_FILE.test(path) ||
  path === APPROVALS || path.startsWith(APPROVALS + '/') || ['.npmrc', '.mutations', 'package.json'].includes(path);
const fold = (path: string) => path.toUpperCase().toLowerCase();
const standsInForProtected = (path: string) => path !== fold(path) && isProtectedName(fold(path));

export function checkDiff({ root, base, head, approvals, now }: DiffRequest): { findings: DiffFinding[]; review: string[] } {
  const approved = approvalReader(approvals, now);
  const changes = changesBetween(root, base, head);
  const text = (v: Version) => git(root, ['cat-file', 'blob', v.sha]);
  const findings = changes.flatMap(change => {
    const finding = inspect(change, text);
    // An approval names the content that goes away. Where the new content is the danger, it names the content that arrives.
    const bindsNew = HOOK_OVERRIDES.has(change.path) || change.path === '.npmrc' || standsInForProtected(change.path);
    const subject = bindsNew ? change.after ?? change.before : change.before ?? change.after;
    return finding && !(isFile(subject) && approved(subject)) ? [{ ...finding, path: change.path }] : [];
  });
  return {
    findings: findings.sort((a, b) => cmpCodeUnit(a.path, b.path)),
    review: changes.map(c => c.after?.path ?? c.path).filter(path => CHECK_DEFINITION.test(fold(path))).sort(cmpCodeUnit),
  };
}

function inspect({ path, before, after }: Change, text: (v: Version) => string): Omit<DiffFinding, 'path'> | undefined {
  const tampering = (detail: string) => ({ code: 'CONTROL_PLANE_TAMPERING' as const, detail });
  if (after && /^changes\/(?:.+\/)?(?:\.epochs|state\.lock)(?:\/|$)/i.test(path)) return tampering('local locks and epoch journals are never committed');
  if (after && HOOK_OVERRIDES.has(path)) return tampering('these settings can override the hook registration');
  if (after && standsInForProtected(path)) return tampering('macOS and Windows open this file in place of a protected one');
  const kept = isFile(after) ? after : undefined;
  if (after && (path.startsWith(APPROVALS + '/') || path === APPROVALS && (!kept || refusing(() => !approvalReader(JSON.parse(text(kept)), 0)))))
    return tampering('later checks could not read this approval list');
  if (path === '.npmrc' && after && (!kept || !text(kept).split(/[\r\n]+/).every(line => PLAIN_NPM_SETTING.test(line))))
    return { code: 'TEST_COMMAND_REDUCED', detail: 'only plain settings that cannot change how npm runs the test script are allowed' };
  if (!isFile(before)) return undefined;

  if (TEST_FILE.test(path)) {
    const detail = weakerTest({ path, text: text(before) }, kept && { path: kept.path, text: text(kept) });
    return detail ? { code: 'TEST_DELETION_UNAPPROVED', detail } : undefined;
  }
  const weakened = (rule: (was: string, now: string) => boolean) => !kept || refusing(() => rule(text(before), text(kept)));
  if (path === 'package.json') return weakened(testCommandReduced) ? { code: 'TEST_COMMAND_REDUCED', detail: 'a step of the test script is gone' } : undefined;
  if (path === '.mutations') return weakened(plantedFaultRemoved) ? { code: 'PLANTED_FAULT_REMOVED', detail: 'a planted fault is gone or changed' } : undefined;
  const host = HOST_BY_FILE.get(path);
  if (host) return weakened((was, now) => registrationLoosened(host, was, now)) ? tampering('the hook registration is removed or changed') : undefined;
  if (!kept && GUARD_FILE.test(path)) return tampering('a file that a guard needs is removed');

  const record = /^changes\/.+\/(change\.ya?ml|exit-predicate\.json|decisions\.tsv|state\.json)$/i.exec(path)?.[1].toLowerCase();
  if (record === 'decisions.tsv') return weakened(decisionsRewritten) ? tampering('recorded decisions may only be extended') : undefined;
  if (record === 'state.json') return weakened(stateRewritten) ? tampering('recorded state may only move forward') : undefined;
  if (record === 'exit-predicate.json' && kept?.sha !== before.sha) return tampering('a recorded exit condition is final');
  if (record && !kept) return tampering('a change record is removed');
  return undefined;
}

/** The approval names the exact content it retires (specs/08). The caller reads the list from the base branch. */
function approvalReader(list: unknown, now: number): (version: Version) => boolean {
  const entries = Array.isArray(list) ? list : isObject(list) ? list.retirements ?? list.approved ?? list.entries ?? [] : undefined;
  if (!Array.isArray(entries)) throw new Error('Invalid approval list');
  return ({ path, sha }) => entries.filter(e => isObject(e) && e.path === path && e.git_blob_sha === sha &&
    filled(e.reason) && filled(e.replacement_ref) && filled(e.approved_by) && e.negative_parity_verified === true &&
    typeof e.expires_at === 'string' && Date.parse(e.expires_at) > now).length === 1;
}
