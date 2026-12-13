import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ForgeError } from '../contracts.ts';

function invalid(reason: string): never {
  throw new ForgeError('WINDOWS_PATH_UNAVAILABLE', 2, reason);
}

// Keep policy and ledger keys canonical. Only child-process startup uses the short spelling.
export function verifiedDirectory(target: string, link: string): string {
  if (!lstatSync(link).isSymbolicLink() || realpathSync.native(link) !== target ||
      !statSync(target).isDirectory()) invalid('The short path no longer points to the requested directory.');
  return link;
}

export function isLocalWindowsPath(directory: string): boolean {
  return /^[a-z]:\\/i.test(directory);
}

export function needsShortWindowsPath(directory: string): boolean {
  return directory.length >= 240;
}

export function windowsPath(directory: string): string {
  if (process.platform !== 'win32') invalid('This command requires Windows.');
  const target = realpathSync.native(resolve(directory));
  if (!statSync(target).isDirectory() || !isLocalWindowsPath(target)) invalid('Use a local directory.');
  if (!needsShortWindowsPath(target)) return target;
  const home = process.env.LOCALAPPDATA;
  if (!home || !isAbsolute(home)) invalid('A local application data directory is required.');
  const parent = join(home, 'ForgeHarness', 'paths');
  const name = createHash('sha256').update(target).digest('hex').slice(0,24);
  const link = join(parent, name);
  const rel = relative(target, link);
  if (link.length > 180 || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)))
    invalid('Choose a short LOCALAPPDATA directory outside the checkout.');
  if (realpathSync.native(home) !== home) invalid('The application data directory must not be redirected.');
  for (const dir of [dirname(parent), parent]) {
    try { mkdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir)
      invalid('The short path directory must not be redirected.');
  }
  try { symlinkSync(target, link, 'junction'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  return verifiedDirectory(target, link);
}

export function launchDirectory(directory: string): string {
  if (process.platform !== 'win32' || !needsShortWindowsPath(directory)) return directory;
  const current = process.cwd();
  if (!needsShortWindowsPath(current) && realpathSync.native(current) === directory) return current;
  return windowsPath(directory);
}

// Git for Windows expands junctions before reading core.longpaths. For index-only
// operations name the actual metadata explicitly and avoid worktree discovery.
export function windowsIndex(root: string) {
  if (process.platform !== 'win32') return;
  const physical = realpathSync.native(root);
  if (!needsShortWindowsPath(physical) || !lstatSync(join(physical,'.git'), {throwIfNoEntry:false})?.isDirectory()) return;
  const dir = join(launchDirectory(physical), '.git');
  return {dir, cwd:dirname(process.execPath), args:['--git-dir',dir,'--bare'], index:join(dir,'index')};
}
