import { lstatSync, readdirSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ForgeError, type WorkflowRun } from '../contracts.ts';
import { readState } from '../ledger/epoch-store.ts';
import { detectStacks, loadProjectStackConfig, STACK_PACKS } from '../packs/stacks.ts';
import { selectRoute, workflows, type RoutePath, type Stack } from '../pure/route.ts';

const names: Record<keyof typeof STACK_PACKS, Stack> = {
  'ts-biome-oxlint':'typescript', 'web-ui':'web', 'python-ruff':'python', 'go-golangci':'go', 'rust-clippy':'rust',
};
const stat = (file: string) => lstatSync(file, {throwIfNoEntry:false});
function invalid(message: string): never { throw new ForgeError('INVALID_INPUT', 2, message); }

function normalize(root: string, raw: string) {
  const path = raw.replaceAll('\\','/');
  if (!path.trim() || path.includes('\0') || (win32.parse(path).root && !isAbsolute(path)) || path.startsWith('//'))
    invalid('Expected a project path');
  const rel = relative(root, resolve(root,path));
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) invalid('Path outside project');
  let file = root;
  for (const part of rel.split(sep)) {
    file = join(file,part);
    if (stat(file)?.isSymbolicLink()) invalid('Path traverses a symbolic link');
  }
  return rel.split(sep).join('/');
}

function openChanges(root: string) {
  const changes: WorkflowRun[] = [];
  const dir = join(root,'changes');
  if (!stat(dir)?.isDirectory()) return changes;
  for (const id of readdirSync(dir).sort()) {
    const change = join(dir,id);
    if (!/^CHG-\d{3,}$/.test(id) || !stat(change)?.isDirectory()) continue;
    const epochs = join(change,'.epochs');
    if (!stat(epochs)?.isDirectory()) continue;
    if (readdirSync(epochs,{withFileTypes:true}).some(e => e.isSymbolicLink()) ||
        [join(change,'evidence'), join(root,'.forge'), join(root,'.forge/evidence')].some(p => stat(p)?.isSymbolicLink()))
      invalid('Symbolic link in ledger');
    const run = readState(root,id);
    if (!['DELIVERED','RECONCILED'].includes(run.state)) changes.push(run);
  }
  return changes;
}

export function route(root: string, request: string, files: string[], name: string | undefined) {
  const workflow = workflows.find(value => value === name);
  if (!workflow) invalid('Expected --workflow ' + workflows.join(', '));
  if (!request.trim() || request.includes('\0') || Buffer.byteLength(request) > 16384 || files.length > 256)
    invalid('Expected a non-empty request up to 16 KiB and at most 256 paths');
  root = resolve(root);
  const paths = [...new Set(files.map(file => normalize(root,file)))].sort();
  const cache = new Map<string, string[]>();
  function regularFiles(dir: string) {
    if (!cache.has(dir)) cache.set(dir, stat(dir)?.isDirectory()
      ? readdirSync(dir,{withFileTypes:true}).filter(e => e.isFile()).map(e => e.name.toLowerCase()) : []);
    return cache.get(dir)!;
  }
  function describe(path: string): RoutePath {
    const extension = extname(path).toLowerCase();
    const stacks = Object.values(STACK_PACKS).filter(pack => pack.extensions.includes(extension)).map(pack => names[pack.id]);
    let dir = dirname(join(root,path));
    const besideTla = extension === '.cfg' && (regularFiles(dir).some(f => f.endsWith('.tla')) ||
      paths.some(p => dirname(join(root,p)) === dir && /\.tla$/i.test(p)));
    let nearest: Stack[] = [];
    while (!stacks.length) {
      nearest = detectStacks(regularFiles(dir)).map(id => names[id]);
      if (nearest.length || dir === root) break;
      dir = dirname(dir);
    }
    return {path,stacks,nearest,besideTla};
  }
  const changes = openChanges(root);
  const input = {workflow, request:request.trim(), paths:paths.map(describe), stacks:[], changes};
  const result = selectRoute(input);
  if (paths.length || !result.skills.some(s => s.name === 'forge-gate')) return result;
  if (stat(join(root,'forge.config.json'))?.isSymbolicLink()) invalid('Linked project config');
  const config = loadProjectStackConfig(root, fileURLToPath(new URL('../../', import.meta.url)));
  return selectRoute({...input, stacks:config.stacks.map(id => names[id])});
}
