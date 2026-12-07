import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rel, sha256, sha256File, walk } from '../packs/support.ts';

/** Pin Markdown spec inputs once, detecting added or removed documents on every subsequent check. */
export function specSnapshot(root: string, check: boolean) {
  root = realpathSync.native(root);
  const dir = join(root, 'specs');
  if (!lstatSync(dir).isDirectory()) throw new Error('SPEC_DIRECTORY_REQUIRED');
  const files = Object.fromEntries(walk(dir, name => name.endsWith('.md') && !name.split('/').some(part => part.startsWith('.')))
    .map(file => [rel(root, file), sha256File(file)]));
  if (!Object.keys(files).length) throw new Error('SPEC_INPUTS_REQUIRED');
  const digest = sha256(JSON.stringify(files));
  const parent = join(root, '.forge', 'evidence');
  for (const directory of [join(root, '.forge'), parent]) {
    if (!check && !existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error('INVALID_EVIDENCE_DIRECTORY');
  }
  const receipt = join(parent, 'spec-baseline.json');
  let recorded = false;
  if (!check && !existsSync(receipt)) {
    // Previously pinned bytes stay durable when a project starts a new baseline.
    const cache = join(root,'.forge','cache');
    if (!existsSync(cache)) mkdirSync(cache,{recursive:true,mode:0o700});
    if (!lstatSync(cache).isDirectory()) throw new Error('INVALID_CACHE_DIRECTORY');
    const blob = join(cache,'spec-baseline-' + digest + '.json');
    const content = JSON.stringify({schema:'forge-spec-baseline/v1', files, spec_baseline_sha256:digest}) + '\n';
    const pending = join(parent, '.spec-baseline-' + randomUUID());
    try {
      let source = pending;
      if (lstatSync(blob,{throwIfNoEntry:false})?.isFile() && readFileSync(blob,'utf8') === content) source = blob;
      else {
        writeFileSync(pending,content,{flag:'wx',mode:0o600,flush:true});
        try { linkSync(pending,blob); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
      }
      try { linkSync(source, receipt); recorded = true; }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
    } finally {
      rmSync(pending, {force:true});
    }
  }
  if (!lstatSync(receipt).isFile()) throw new Error('INVALID_SPEC_BASELINE');
  const saved = JSON.parse(readFileSync(receipt, 'utf8'));
  if (saved.schema !== 'forge-spec-baseline/v1' || !saved.files ||
      sha256(JSON.stringify(saved.files)) !== saved.spec_baseline_sha256) throw new Error('INVALID_SPEC_BASELINE');
  const changed = [...new Set([...Object.keys(saved.files), ...Object.keys(files)])].filter(file => files[file] !== saved.files[file]);
  return {status: changed.length ? 'DRIFT' : recorded ? 'RECORDED' : 'CLEAN', exitCode: changed.length ? 1 : 0,
    trackedFiles: Object.keys(files), changed, spec_baseline_sha256: saved.spec_baseline_sha256, outputPath: receipt};
}
