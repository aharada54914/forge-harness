import { mkdtempSync, readdirSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';
import type { CmdResult, SandboxOptions } from './support.ts';
import { excludedWorktreeInput } from '../ledger/worktree-digest.ts';
import { verifiedDirectory } from '../hostgen/windows-path.ts';
import { unavailable } from './seatbelt-broker.ts';

const canonical = realpathSync.native;

// MXC passes a command line to CreateProcessW, which requires CRT-style quoting.
export function windowsCommandLine(argv: readonly string[]): string {
  return argv.map(arg => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"').join(' ');
}

// Windows redirects TEMP into a per-container package directory on process startup.
const launchInContainer = [
  'const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");',
  'const [scratch, expected, executable, ...args] = process.argv.slice(1);',
  'if (expected) {',
  '  const {dev, ino} = fs.statSync(".", {bigint:true});',
  '  if (dev + ":" + ino !== expected) throw Error("Unexpected Windows working directory");',
  '}',
  'const rel = path.relative(scratch, process.env.TEMP);',
  'if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) throw Error("Unexpected container TEMP");',
  'fs.mkdirSync(process.env.TEMP, {recursive:true});',
  'const child = cp.spawnSync(executable, args, {stdio:"inherit", shell:false, windowsHide:true});',
  'if (child.error) throw child.error;',
  'process.exitCode = child.status ?? 1;',
].join(' ');

function pathWithin(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function commandPaths(argv: readonly string[], cwd: string) {
  const [name, ...args] = argv;
  if (!name) throw unavailable('Empty Windows command.');
  const node = canonical(process.execPath);
  if (/^node(?:\.exe)?$/i.test(name) || name === node) return {argv:[node, ...args], reads:[node]};
  if (/^npm(?:\.cmd)?$/i.test(name)) {
    const npm = canonical(join(dirname(node), 'node_modules', 'npm'));
    return {argv:[node, join(npm, 'bin', 'npm-cli.js'), ...args], reads:[node, npm]};
  }
  const candidates = /[\\/:]/.test(name) ? [resolve(cwd, name)] :
    (process.env.PATH ?? '').split(delimiter).map(dir => dir.replace(/^"(.*)"$/, '$1'))
      .filter(isAbsolute).map(dir => join(dir, /\.exe$/i.test(name) ? name : name + '.exe'));
  for (const candidate of candidates) {
    if (!/\.exe$/i.test(candidate) || !statSync(candidate, {throwIfNoEntry:false})?.isFile()) continue;
    const executable = canonical(candidate);
    return {argv:[executable, ...args], reads:[executable]};
  }
  throw unavailable('Cannot resolve native executable: ' + name);
}

function protectedEntries(roots: string[], project: string, protectedProject: boolean) {
  const denied = new Set<string>();
  const visited = new Set<string>();
  function visit(dir: string) {
    if (visited.has(dir)) return;
    visited.add(dir);
    for (const entry of readdirSync(dir, {withFileTypes:true})) {
      const file = join(dir, entry.name);
      if (/^\.env/i.test(entry.name) || entry.isSymbolicLink() ||
          protectedProject && pathWithin(project, file) && excludedWorktreeInput(relative(project, file))) {
        denied.add(file);
      } else if (entry.isDirectory()) visit(file);
    }
  }
  for (const root of roots) visit(root);
  return [...denied];
}

function collect(stream: Readable | null) {
  let size = 0;
  let truncated = false;
  const chunks: Buffer[] = [];
  stream?.on('data', (data: Buffer) => {
    const chunk = Buffer.from(data);
    const take = Math.min(1_000_000 - size, chunk.length);
    if (take < chunk.length) truncated = true;
    if (take) chunks.push(chunk.subarray(0, take));
    size += take;
  });
  return () => ({text:Buffer.concat(chunks).toString('utf8'), truncated});
}

export async function runWindowsSandbox(argv: readonly string[], opts: SandboxOptions, temp: string,
                                       environment: NodeJS.ProcessEnv): Promise<CmdResult> {
  const start = performance.now();
  const links = new Map<string, string>();
  let linkDir: string | undefined;
  try {
    const cwd = canonical(opts.cwd);
    const command = commandPaths(argv, cwd);
    const projectReads = [cwd, ...(opts.isolatedInputs ? [] : [canonical(resolve(import.meta.dirname, '../..'))]),
      ...(opts.allowedReadDirs ?? []).map(p => canonical(p))];
    const readFiles = (opts.allowedReadFiles ?? []).map(p => canonical(p));
    const readwritePaths = [temp];
    if (!opts.readOnlyWorktree) readwritePaths.push(canonical(opts.allowedWriteDir ?? cwd));
    const readonlyPaths = [...projectReads, ...readFiles, ...command.reads, canonical(process.execPath)];
    if (opts.allowModelCliAccess) {
      const state = canonical(environment.CODEX_HOME ?? join(environment.HOME!, '.codex'));
      readwritePaths.push(state);
      environment.CODEX_HOME = state;
      // The npm distribution starts its native binary from its package tree.
      if (command.argv[0] === canonical(process.execPath) && isAbsolute(command.argv[1] ?? '')) {
        readonlyPaths.push(canonical(resolve(dirname(command.argv[1]), '..')));
      }
    }
    if ([...projectReads, ...readFiles, ...command.reads, ...readwritePaths].some(p => p.split(sep).some(s => /^\.env/i.test(s)))) {
      throw unavailable('Cannot grant access to an environment file.');
    }
    const forbiddenWrites = (opts.denyWriteDirs ?? []).map(p => canonical(p));
    if (opts.readOnlyWorktree) forbiddenWrites.push(cwd);
    if (readwritePaths.some(p => forbiddenWrites.some(q => pathWithin(q, p)))) throw unavailable('Conflicting Windows write grant.');
    const scan = [...projectReads, ...readwritePaths.filter(p => p !== temp)];
    const denied = protectedEntries(scan, cwd, !!(opts.readOnlyWorktree || opts.isolatedInputs));
    for (const p of forbiddenWrites) {
      if (readwritePaths.some(write => pathWithin(write, p)) || !pathWithin(p, cwd)) denied.push(p);
    }
    if ([...readonlyPaths, ...readwritePaths].some(grant => denied.some(mask => pathWithin(mask, grant)))) {
      throw unavailable('Windows path grant overlaps a protected input.');
    }
    // MXC rejects a long grant even with a short workingDirectory. Perform all
    // policy checks on physical names, then translate grants and masks together.
    // The parent owns these junctions outside the writable scratch directory.
    for (const root of new Set(scan)) {
      if (root.length < 240) continue;
      linkDir ??= mkdtempSync(join(dirname(temp), 'forge-mxc-'));
      const link = join(linkDir, String(links.size));
      symlinkSync(dirname(root), link, 'junction');
      links.set(root, link);
    }
    const short = (p: string) => {
      for (const [root, link] of links) if (pathWithin(root,p)) return join(link, relative(dirname(root),p));
      return p;
    };
    const identity = short(cwd) === cwd ? undefined : statSync(cwd, {bigint:true});
    const request: ContainerRequest = {
      containment:{type:'processcontainer', config:{
        // cmd.exe searches PATH by enumerating the runtime directory, even for node.exe.
        filesystem:{enumeratePaths:[dirname(canonical(process.execPath))]},
        ui:{
          isolation:'container', desktopSystemControl:false, systemSettings:'none', ime:false,
        },
      }},
      command:windowsCommandLine([process.execPath, '-e', launchInContainer, '--', temp, identity ? identity.dev + ':' + identity.ino : '', ...command.argv]),
      workingDirectory:short(cwd),
      environment:{...environment, FORGE_WINDOWS_MXC:'1', NODE_OPTIONS:'--preserve-symlinks --preserve-symlinks-main'},
      timeoutMs:opts.timeoutMs ?? 600_000,
      filesystem:{readonlyPaths:[...new Set(readonlyPaths.filter(p => !readwritePaths.includes(p)).map(short))],
        readwritePaths:[...new Set(readwritePaths.map(short))], deniedPaths:denied.map(short)},
      network:{egress:{default:'deny', ...(opts.allowModelCliAccess ? {allow:[{ports:[{protocol:'tcp', port:443}]}]} : {})},
        ingress:{default:'deny', hostLoopback:opts.allowLocalhost && !opts.denyLoopback ? 'allow' : 'deny'}},
      // Node initializes Windows UI DLLs even when stdio is entirely piped.
      ui:{disable:false, clipboard:'none', allowInputInjection:false},
    };
    const {spawn} = await import('@microsoft/mxc-sdk/v1');
    for (const [root,link] of links) verifiedDirectory(dirname(root), link);
    const child = await spawn(request);
    try {
      const streams = [child.standardOutput, child.standardError];
      const [stdout, stderr] = streams.map(collect);
      const input = child.standardInput;
      if (!input && opts.input) throw unavailable('Sandbox did not provide stdin.');
      input?.on('error', () => {});
      input?.end(opts.input);
      const closePipes = () => { for (const stream of streams) stream?.destroy(); };
      const drained = Promise.all(streams.map(stream => stream && finished(stream, {cleanup:true})));
      const wait = child.wait().then(result => {
        if (result.timedOut) closePipes();
        return result;
      });
      const [result] = await Promise.all([wait, drained.catch(async error => {
        if (!(await wait).timedOut) throw error;
      })]);
      if (!result.timedOut && (result.exitCode >>> 0) === 0xc0000142) {
        throw unavailable('Windows DLL initialization failed (0xC0000142). Run the isolation check from a signed-in user desktop.');
      }
      const out = stdout(), err = stderr();
      return {argv:[...argv], exitCode:result.timedOut ? 124 : result.exitCode,
        stdout:out.text, stderr:err.text, truncated:out.truncated || err.truncated,
        timedOut:result.timedOut, durationMs:Math.round(performance.now() - start)};
    } finally { child.dispose(); }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (process.env.FORGE_WINDOWS_MXC === '1' && /0x800706D9/i.test(reason)) {
      throw unavailable('Windows refused nested MXC isolation (0x800706D9). Run forge gate-calibration from the desktop before verification.');
    }
    throw unavailable('Windows ProcessContainer: ' + reason);
  } finally {
    for (const link of links.values()) unlinkSync(link);
    if (linkDir) rmdirSync(linkDir);
  }
}
