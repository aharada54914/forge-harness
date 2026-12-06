import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, ForgeError } from '../contracts.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, GIT_OPTIONAL_LOCKS:'0'} }).trim();
}

export function optionalBytes(file: string) {
  try {
    if (fs.realpathSync.native(file) !== file) throw new ForgeError('INVALID_GIT_METADATA', EXIT_CODES.BLOCKED, 'Git metadata resolves outside its declared path');
    return fs.readFileSync(file);
  }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
}

function readHead(dir: string): string {
  let ref = optionalBytes(path.join(dir, 'HEAD'))?.toString().trim() ?? '';
  for (let depth = 0; depth < 8; depth++) {
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)) return ref;
    const name = /^ref: (refs\/[^\s\\]+)$/.exec(ref)?.[1];
    if (!name || name.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.env'))) break;
    const loose = optionalBytes(path.join(dir, name));
    if (loose) { ref = loose.toString().trim(); continue; }
    const packed = optionalBytes(path.join(dir, 'packed-refs'))?.toString().split('\n')
      .find(line => line.split(' ')[1] === name);
    if (!packed) return 'UNBORN';
    ref = packed.split(' ')[0];
  }
  throw new ForgeError('INVALID_GIT_HEAD', EXIT_CODES.BLOCKED, 'Invalid Git HEAD reference');
}

export function gitWorktree(cwd: string) {
  let root = fs.realpathSync.native(cwd);
  while (!fs.existsSync(path.join(root, '.git'))) {
    const parent = path.dirname(root);
    if (parent === root) throw new ForgeError('NOT_A_GIT_WORKTREE', EXIT_CODES.BLOCKED, cwd + ' is not inside a Git worktree');
    root = parent;
  }
  const dir = path.join(root, '.git');
  const linked = !fs.lstatSync(dir).isDirectory();
  const useGitHead = linked || fs.existsSync(path.join(dir, 'reftable'));
  const head = () => {
    if (!useGitHead) return readHead(dir);
    try { return git(root, ['rev-parse','--verify','--quiet','HEAD']); }
    catch (err) { if ((err as {status?:number}).status === 1) return 'UNBORN'; throw err; }
  };
  return {root,dir,linked,head};
}
