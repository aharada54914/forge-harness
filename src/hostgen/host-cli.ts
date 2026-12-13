import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const npmPackages: Readonly<Record<string, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  copilot: '@github/copilot',
};

const inside = (root: string, file: string): boolean => {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
};

/** Resolve a host without Win32's implicit current-directory search or executing a command shell. */
export function resolveHostCli(name: string, projectRoots: string[]): [string, ...string[]] | undefined {
  if (!['claude', 'codex', 'copilot', 'agy', 'git'].includes(name)) throw new Error('Unknown host CLI: ' + name);
  const roots = projectRoots.map(root => realpathSync.native(root));
  const win = process.platform === 'win32';
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = win ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!isAbsolute(dir)) continue;
    try {
      const base = realpathSync.native(dir);
      if (roots.some(root => inside(root, base))) continue;
      const candidate = join(base, win ? name + '.exe' : name);
      if (statSync(candidate, {throwIfNoEntry: false})?.isFile()) {
        const target = realpathSync.native(candidate);
        if (roots.some(root => inside(root, target))) continue;
        accessSync(target, win ? constants.F_OK : constants.X_OK);
        return [target];
      }
      // Resolve npm's declared binary without passing arguments through cmd.exe.
      const pkg = npmPackages[name];
      if (!win || !pkg || !statSync(join(base, name + '.cmd'), {throwIfNoEntry:false})?.isFile()) continue;
      const modules = basename(base).toLowerCase() === '.bin' && basename(dirname(base)).toLowerCase() === 'node_modules'
        ? dirname(base) : join(base, 'node_modules');
      const packageDir = realpathSync.native(join(modules, pkg));
      if (roots.some(root => inside(root, packageDir))) continue;
      const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
      const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[name];
      if (manifest.name !== pkg || typeof bin !== 'string') continue;
      const target = realpathSync.native(resolve(packageDir, bin));
      if (!inside(packageDir, target) || !statSync(target).isFile() || roots.some(root => inside(root, target))) continue;
      if (/\.exe$/i.test(target)) return [target];
      // npm can hoist the Windows Codex binary beside the JS launcher. Resolve only
      // the matching package so the review sandbox can grant a single executable.
      if (name === 'codex' && (process.arch === 'x64' || process.arch === 'arm64')) {
        const arch = process.arch === 'x64' ? 'x86_64' : 'aarch64';
        const suffix = 'win32-' + process.arch;
        const native = join(dirname(packageDir), 'codex-' + suffix);
        const exe = join(native,'vendor',arch + '-pc-windows-msvc','bin','codex.exe');
        const metadata = join(native,'package.json');
        if (statSync(exe,{throwIfNoEntry:false})?.isFile()) {
          if (realpathSync.native(exe) !== exe || realpathSync.native(metadata) !== metadata ||
              roots.some(root => inside(root, exe))) continue;
          const platform = JSON.parse(readFileSync(metadata,'utf8'));
          if (platform.name !== pkg || platform.version !== manifest.version + '-' + suffix) continue;
          return [exe];
        }
      }
      if (/\.(?:mjs|cjs|js)$/i.test(target)) return [process.execPath, target];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') throw error;
    }
  }
  return undefined;
}
