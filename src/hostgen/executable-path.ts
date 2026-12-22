import { posix, win32 } from 'node:path';

type PathOptions = {platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; absoluteOnly?: boolean; unquote?: boolean; extensions?: readonly string[]};
export function pathCandidates(names: string | readonly string[] | null, {platform = process.platform, env = process.env, absoluteOnly = false, unquote = true,
  extensions = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD').split(';') : ['']}: PathOptions = {}) {
  const path = platform === 'win32' ? win32 : posix;
  const dirs = (env.PATH ?? '').split(path.delimiter).map(dir => platform === 'win32' && unquote ? dir.replace(/^"(.*)"$/, '$1') : dir)
    .filter(dir => dir !== '' && (!absoluteOnly || path.isAbsolute(dir)));
  // Host resolution canonicalizes raw directories before checking executables.
  return names === null ? dirs : dirs.flatMap(dir => [names].flat().flatMap(name => extensions.map(ext => path.join(dir,name + ext))));
}
