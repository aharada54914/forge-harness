// P8 — proof input scope (d545d22..046c987 worktree-digest.ts / quality-evidence.ts / gate-calibration.ts): control-plane
// and secret paths never perturb the fingerprint while every included byte, mode bit and directory does; symlink spelling
// (relative vs absolute) is not an input but escaping or excluded targets are refused; the verification copy reproduces
// the exact fingerprint; and a calibration receipt binds the project, its dependencies, the harness and its native bin.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { mutationResults, calibrationReceipt, verifiedCalibration, type MutationTrial } from '../../src/ledger/gate-calibration.ts';
import { inVerificationCopy } from '../../src/ledger/quality-evidence.ts';
import { excludedWorktreeInput, worktreeFingerprint } from '../../src/ledger/worktree-digest.ts';
import { array, bool, elements, frequency, hex, int, oneOf, propertyAsync, property, record, stringOf, tuple, LOWER, type Arbitrary } from './shrinking-pbt.ts';

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@localhost', GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'f@localhost', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };

function repo(t: TestContext, files: Record<string, string>, prefix = 'forge-prop-scope-') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) write(root, rel, body);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: GIT_ENV }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'fixture', '--allow-empty');
  return { root, git };
}
function write(root: string, rel: string, body: string | Buffer) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

// ---------------------------------------------------------------------------------------------------
// Excluded paths (independent segment oracle)
// ---------------------------------------------------------------------------------------------------

const SEGMENTS = ['src', 'a', '.git', '.gitignore', '.github', '.DS_Store', '.DS_Store2', '.env', '.env.local', '.envrc', 'env',
  'x.env', '.forge', 'run', 'cache', 'bin', 'evidence', 'hooks', 'staged-plugins', 'changes', 'CHG-001', 'CHG-42', 'CHG-x', 'CHG-',
  'state.json', 'reviews', '.epochs', 'decisions.tsv', 'trail-audit.json', 'trail-audit-input.json', 'transcript.jsonl',
  'state.lock', 'evidence2', 'change.yaml', 'node_modules', '.vite', '.vitest-cache', '.cache'];
const CHANGE_CONTROL = ['.epochs', 'state.lock', 'evidence', 'reviews', 'state.json', 'decisions.tsv', 'trail-audit.json',
  'trail-audit-input.json', 'transcript.jsonl'];

function excludedOracle(segs: string[]): boolean {
  if (segs.some(s => s === '.git' || s === '.DS_Store' || s.startsWith('.env'))) return true;
  if (segs.some((s, i) => s === 'node_modules' && ['.vite', '.vitest-cache'].includes(segs[i + 1]))) return true;
  if (segs[0] === '.forge' && ['run', 'cache', 'bin', 'staged-plugins', 'evidence'].includes(segs[1])) return true;
  return segs[0] === 'changes' && /^CHG-[0-9]+$/.test(segs[1] ?? '') && CHANGE_CONTROL.includes(segs[2]);
}

test('P8: excludedWorktreeInput matches an independent per-segment oracle (anywhere secrets, root-anchored control plane)', t => {
  const path = oneOf(
    array(elements(...SEGMENTS), { minLength: 1, maxLength: 5 }),
    tuple(elements('.forge', 'changes'), elements(...SEGMENTS), array(elements(...SEGMENTS), { maxLength: 2 })).map(([a, b, rest]) => [a, b, ...rest]),
    tuple(elements('CHG-001', 'CHG-7'), elements(...CHANGE_CONTROL), array(elements(...SEGMENTS), { maxLength: 2 }))
      .map(([id, c, rest]) => ['changes', id, c, ...rest]),
    tuple(array(elements(...SEGMENTS), { maxLength: 2 }), elements(...SEGMENTS)).map(([before, name]) => [...before, 'node_modules', name]),
  );
  const seen = new Set<boolean>();
  property(t, path, segs => {
    const expected = excludedOracle(segs);
    assert.equal(excludedWorktreeInput(segs.join('/')), expected, segs.join('/'));
    assert.equal(excludedWorktreeInput(join(...segs)), expected);
    seen.add(expected);
  }, { runs: 800 });
  assert.equal(seen.size, 2);
});

// ---------------------------------------------------------------------------------------------------
// Fingerprint sensitivity and invariance
// ---------------------------------------------------------------------------------------------------

const BASE_TREE: Record<string, string> = {
  'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n', 'src/nested/c.ts': 'export const c = 3;\n',
  'README.md': '# fixture\n', 'package-lock.json': '{"lockfileVersion":3}\n', 'node_modules/pkg/index.js': 'module.exports = 1;\n',
  '.forge/hooks/entry.json': '{}\n', '.forge/evidence/verify.json': '{}\n', 'changes/CHG-001/state.json': '{}\n',
  'changes/CHG-001/change.yaml': 'id: CHG-001\n',
};
const WORK_FILES = ['src/a.ts', 'src/b.ts', 'src/nested/c.ts', 'README.md', '.forge/hooks/entry.json', 'changes/CHG-001/change.yaml'];
const EXCLUDED_WRITES = ['.forge/evidence/new.json', '.forge/cache/c', '.forge/run/r.sock.json', '.forge/bin/forge-fast',
  '.forge/staged-plugins/p.json', 'changes/CHG-001/state.json', 'changes/CHG-001/.epochs/epoch-1.json', 'changes/CHG-001/reviews/r.json',
  'changes/CHG-001/transcript.jsonl', 'changes/CHG-001/trail-audit-input.json', 'changes/CHG-001/decisions.tsv', 'src/.env.local',
  '.env', '.envrc', '.DS_Store', 'src/nested/.DS_Store', 'src/nested/.git/private'];

function fixtureLink(target: string, link: string, type: 'dir' | 'file'): boolean {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}

type Mutation =
  | { kind: 'excluded'; path: string; body: string }
  | { kind: 'flip'; path: string; at: number; bit: number }
  | { kind: 'chmod'; path: string }
  | { kind: 'mkdir'; name: string }
  | { kind: 'alias'; target: string }
  | { kind: 'escape'; where: 'src' | 'node_modules'; target: 'outside' | 'parent' | 'excluded' | 'dangling' };

const mutation: Arbitrary<Mutation> = frequency<Mutation>(
  [3, tuple(elements(...EXCLUDED_WRITES), stringOf(LOWER, { maxLength: 12 })).map(([path, body]): Mutation => ({ kind: 'excluded', path, body }))],
  [3, record({ path: elements(...WORK_FILES, 'package-lock.json', 'node_modules/pkg/index.js'), at: int(0, 1000), bit: int(0, 6) })
    .map((m): Mutation => ({ kind: 'flip', ...m }))],
  [1, elements(...WORK_FILES).map((path): Mutation => ({ kind: 'chmod', path }))],
  [1, stringOf(LOWER, { minLength: 1, maxLength: 6 }).map((name): Mutation => ({ kind: 'mkdir', name }))],
  [1, elements('src/a.ts', 'src/nested', 'README.md', 'node_modules/pkg').map((target): Mutation => ({ kind: 'alias', target }))],
  [1, tuple(elements<'src' | 'node_modules'>('src', 'node_modules'), elements<'outside' | 'parent' | 'excluded' | 'dangling'>('outside', 'parent', 'excluded', 'dangling'))
    .map(([where, target]): Mutation => ({ kind: 'escape', where, target }))],
);

test('P8: excluded writes never move the fingerprint; every included byte, mode bit and directory does; reverting restores it', t => {
  const { root } = repo(t, BASE_TREE);
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-prop-outside-')));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.ts'), 'export {};\n');
  const fp = () => {
    const withDeps = worktreeFingerprint(root, true);
    assert.equal(worktreeFingerprint(root, false).digest, withDeps.digest, 'dependency scanning never changes the worktree digest');
    return withDeps;
  };
  const base = fp();
  property(t, mutation, m => {
    const undo: Array<() => void> = [];
    try {
      switch (m.kind) {
        case 'excluded': {
          const file = join(root, m.path);
          const prior = existsSync(file) ? readFileSync(file) : undefined;
          let created = file;
          while (!existsSync(dirname(created))) created = dirname(created);
          write(root, m.path, m.body);
          undo.push(() => prior ? writeFileSync(file, prior) : rmSync(created, { recursive: true }));
          assert.deepEqual(fp(), base, m.path);
          break;
        }
        case 'flip': {
          const file = join(root, m.path);
          const original = readFileSync(file);
          const bytes = Buffer.from(original);
          bytes[m.at % bytes.length] ^= 1 << m.bit;
          writeFileSync(file, bytes);
          undo.push(() => writeFileSync(file, original));
          const now = fp();
          const dependency = m.path.startsWith('node_modules/') || m.path === 'package-lock.json';
          const work = !m.path.startsWith('node_modules/');
          assert.equal(now.digest !== base.digest, work, 'worktree digest sensitivity ' + m.path);
          assert.equal(now.dependencyDigest !== base.dependencyDigest, dependency, 'dependency digest sensitivity ' + m.path);
          break;
        }
        case 'chmod': {
          if (process.platform === 'win32') break;
          const file = join(root, m.path);
          const mode = statSync(file).mode & 0o777;
          chmodSync(file, mode ^ 0o100);
          undo.push(() => chmodSync(file, mode));
          assert.notEqual(fp().digest, base.digest);
          break;
        }
        case 'mkdir': {
          const dir = join(root, 'src', 'empty-' + m.name);
          mkdirSync(dir);
          undo.push(() => rmSync(dir, { recursive: true }));
          assert.notEqual(fp().digest, base.digest);
          break;
        }
        case 'alias': {
          const link = join(root, 'src', 'alias');
          const type = statSync(join(root, m.target)).isDirectory() ? 'dir' : 'file';
          if (!fixtureLink(join('..', m.target), link, type)) break;
          undo.push(() => rmSync(link));
          const relative = fp();
          rmSync(link);
          symlinkSync(join(root, m.target), link, type);
          const absolute = fp();
          assert.notEqual(relative.digest, base.digest);
          assert.deepEqual(absolute, relative, 'symlink spelling is not an input');
          break;
        }
        case 'escape': {
          const dir = join(root, m.where === 'src' ? 'src' : 'node_modules/pkg');
          const link = join(dir, 'escape');
          const target = { outside: join(outside, 'secret.ts'), parent: join('..', '..', '..'), excluded: join(root, '.forge/evidence/verify.json'),
            dangling: join(root, 'src/missing.ts') }[m.target];
          if (!fixtureLink(target, link, m.target === 'parent' ? 'dir' : 'file')) break;
          undo.push(() => rmSync(link));
          const code = m.where === 'src' ? 'EXTERNAL_WORKTREE_SYMLINK' : 'EXTERNAL_DEPENDENCY_DIRECTORY';
          assert.throws(() => worktreeFingerprint(root, true), { code });
          if (m.where === 'src') assert.throws(() => worktreeFingerprint(root, false), { code });
          else assert.equal(worktreeFingerprint(root, false).digest, base.digest, 'installed packages are outside the worktree digest');
          break;
        }
      }
    } finally {
      for (const fn of undo.reverse()) fn();
    }
    assert.deepEqual(fp(), base, 'reverting restores the exact fingerprint');
  }, { runs: 300 });
});

// ---------------------------------------------------------------------------------------------------
// Verification copy
// ---------------------------------------------------------------------------------------------------

const treeCase = record({
  files: array(tuple(elements('src', 'src/deep', 'lib', 'tests', 'node_modules/dep', 'docs'), stringOf(LOWER, { minLength: 1, maxLength: 6 }),
    stringOf(LOWER + ' \n', { maxLength: 30 })), { minLength: 1, maxLength: 6 }),
  links: array(tuple(bool(), int(0, 5)), { maxLength: 3 }),
  dirty: array(int(0, 5), { maxLength: 3 }),
  executable: array(int(0, 5), { maxLength: 2 }),
});

test('P8: the verification copy reproduces the exact fingerprint, unstaged edits and symlinks, and never the excluded paths', async t => {
  await propertyAsync(t, treeCase, async c => {
    const files: Record<string, string> = {};
    c.files.forEach(([dir, name, body]) => { files[`${dir}/file-${name}.ts`] = body; });
    const names = Object.keys(files);
    const { root, git } = repo(t, files, 'forge-prop-copy-');
    const head = git('rev-parse', 'HEAD');
    const links = new Map<string, string>();
    c.links.forEach(([absolute, i], k) => {
      const file = names[i % names.length];
      const directory = k % 2 === 1;
      const target = directory ? dirname(file) : file;
      mkdirSync(join(root, 'tests'), { recursive: true });
      const name = 'tests/link-' + k;
      const destination = join(root, name), source = join(root, target);
      if (fixtureLink(absolute ? source : relative(dirname(destination), source) || '.', destination, directory ? 'dir' : 'file')) {
        links.set(name, target);
      }
    });
    c.dirty.forEach(i => writeFileSync(join(root, names[i % names.length]), 'dirty ' + i));
    if (process.platform !== 'win32') c.executable.forEach(i => chmodSync(join(root, names[i % names.length]), 0o755));
    EXCLUDED_WRITES.forEach(p => write(root, p, 'excluded'));
    const original = worktreeFingerprint(root, true);
    await inVerificationCopy(root, head, async cwd => {
      assert.deepEqual(worktreeFingerprint(cwd, true), original);
      for (const p of ['.git', ...EXCLUDED_WRITES]) assert.equal(existsSync(join(cwd, p)), false, 'excluded path copied: ' + p);
      for (const name of names) assert.equal(readFileSync(join(cwd, name), 'utf8'), readFileSync(join(root, name), 'utf8'));
      for (const [name, target] of links) {
        const link = join(cwd, name);
        assert.ok(lstatSync(link).isSymbolicLink());
        assert.equal(realpathSync.native(link), join(cwd, target), 'links are relocated into the copy');
      }
    });
  }, { runs: 12 });
});

// ---------------------------------------------------------------------------------------------------
// Calibration binding
// ---------------------------------------------------------------------------------------------------

const CATALOG = [
  { id: 'm1', gate_id: 'unit', check_command: 'npm test', path: 'src/a.ts', find: '1', replace: '2', test: 'tests/a.test.mjs', title: 'flip', expected: 'KILLED' },
  { id: 'm2', gate_id: 'unit', path: 'src/a.ts', find: 'a', replace: 'b', test: 'tests/a.test.mjs', title: 'rename', expected: 'INVALID_MUTANT' },
];
const PROJECT: Record<string, string> = {
  'src/a.ts': 'export const a = 1;\n', 'tests/a.test.mjs': "import 'node:test';\n", 'package.json': '{"scripts":{"test":"node --test"}}\n',
  'package-lock.json': '{}\n', 'node_modules/pkg/index.js': 'module.exports = 1;\n', '.forge/config.json': '{}\n',
  'changes/CHG-001/change.yaml': 'id: CHG-001\n', '.mutations': CATALOG.map(m => JSON.stringify(m)).join('\n') + '\n',
};
const digest = (n: number) => n.toString(16).padStart(64, 'a');
const TRIALS: MutationTrial[] = [
  { id: 'm1', executed_command: 'npm test', classification: 'KILLED', exit: 1, baseline_output_sha256: digest(1), mutant_output_sha256: digest(2) },
  { id: 'm2', classification: 'INVALID_MUTANT', exit: 1, baseline_output_sha256: digest(3), mutant_output_sha256: digest(4) },
];

type Perturbation = { where: 'project' | 'harness'; path: string; bound: boolean } | { where: 'receipt'; field: number } | { where: 'command' };
const perturbation: Arbitrary<Perturbation> = oneOf<Perturbation>(
  elements<Perturbation>(
    { where: 'project', path: 'src/a.ts', bound: true }, { where: 'project', path: 'src/new.ts', bound: true },
    { where: 'project', path: 'node_modules/pkg/index.js', bound: true }, { where: 'project', path: 'package-lock.json', bound: true },
    { where: 'project', path: '.mutations', bound: true }, { where: 'project', path: 'tests/a.test.mjs', bound: true },
    { where: 'project', path: '.forge/cache/x', bound: false }, { where: 'project', path: '.env.local', bound: false },
    { where: 'project', path: 'changes/CHG-001/state.json', bound: false },
    { where: 'harness', path: 'src/kernel.ts', bound: true }, { where: 'harness', path: '.forge/bin/forge-fast', bound: true },
    { where: 'harness', path: '.forge/bin/forge-hook', bound: true }, { where: 'harness', path: 'node_modules/typescript/lib.js', bound: true },
    { where: 'harness', path: '.forge/evidence/x.json', bound: false }, { where: 'harness', path: '.forge/cache/y', bound: false },
    { where: 'command' },
  ),
  int(0, 7).map((field): Perturbation => ({ where: 'receipt', field })),
);

test('P8: a calibration receipt verifies only while the project, its dependencies, the harness and its native bin are unchanged', t => {
  const project = repo(t, PROJECT, 'forge-prop-cal-').root;
  const harness = repo(t, { 'src/kernel.ts': 'export {};\n', '.forge/config.json': '{}\n', '.forge/bin/forge-fast': 'ELF', 'node_modules/typescript/lib.js': '1\n' }, 'forge-prop-harness-').root;
  const receiptFile = join(project, '.forge/evidence/gate-calibration.json');
  write(project, '.forge/evidence/gate-calibration.json', JSON.stringify(calibrationReceipt(project, TRIALS, harness)));
  const receipt = readFileSync(receiptFile);
  const verify = (commands = ['npm test']) => verifiedCalibration(project, harness, commands) !== undefined;
  assert.equal(verify(), true, 'the untouched receipt verifies');
  property(t, tuple(perturbation, stringOf(LOWER, { minLength: 1, maxLength: 8 })), ([p, text]) => {
    const undo: Array<() => void> = [];
    let expected: boolean;
    try {
      if (p.where === 'command') {
        assert.equal(verify(['npm test', 'npm run ' + text]), false, 'uncalibrated command');
        return;
      }
      if (p.where === 'receipt') {
        const body = JSON.parse(receipt.toString('utf8'));
        const edits: Array<() => void> = [
          () => { body.killed += 1; }, () => { body.trials[0].exit = 0; }, () => { body.trials[0].mutant_output_sha256 = digest(99); },
          () => { body.gates[0].check_commands = ['npm test', text]; }, () => { body.worktree_digest = digest(7); },
          () => { body.harness_bin_digest = digest(8); }, () => { body.trials.pop(); }, () => { body.node_version = 'v0.0.' + text.length; },
        ];
        edits[p.field]();
        writeFileSync(receiptFile, JSON.stringify(body));
        undo.push(() => writeFileSync(receiptFile, receipt));
        expected = false;
      } else {
        const root = p.where === 'project' ? project : harness;
        const file = join(root, p.path);
        const prior = existsSync(file) ? readFileSync(file) : undefined;
        write(root, p.path, (prior?.toString('utf8') ?? '') + text + '\n');
        undo.push(() => prior ? writeFileSync(file, prior) : rmSync(file));
        expected = !p.bound;
      }
      assert.equal(verify(), expected, JSON.stringify(p));
    } finally {
      for (const fn of undo.reverse()) fn();
    }
    assert.equal(verify(), true, 'reverting restores the calibration');
  }, { runs: 200 });
});

const trialEdit = record({
  row: int(0, 1),
  edit: elements('classification', 'exit-zero', 'exit-negative', 'exit-fraction', 'baseline', 'mutant', 'command', 'drop-command',
    'drop-row', 'duplicate', 'extra', 'none'),
  junk: hex(63),
});

test('P8: mutation results reject every unproven, misclassified, re-commanded or misnumbered trial set', t => {
  const project = repo(t, PROJECT, 'forge-prop-trials-').root;
  const harness = repo(t, { 'src/kernel.ts': 'export {};\n' }, 'forge-prop-h2-').root;
  property(t, trialEdit, e => {
    const trials: MutationTrial[] = TRIALS.map(r => ({ ...r }));
    const row = trials[e.row];
    switch (e.edit) {
      case 'classification': row.classification = row.classification === 'KILLED' ? 'SURVIVED' : 'KILLED'; break;
      case 'exit-zero': row.exit = 0; break;
      case 'exit-negative': row.exit = -1; break;
      case 'exit-fraction': row.exit = 1.5; break;
      case 'baseline': row.baseline_output_sha256 = e.junk; break;
      case 'mutant': row.mutant_output_sha256 = e.junk.toUpperCase() + 'A'; break;
      // Only a command-bearing (KILLED) row is bound to its command; an INVALID_MUTANT row's command is never calibrated.
      case 'command': row.executed_command = 'npm run evil'; if (e.row === 1) return; break;
      case 'drop-command': if (e.row === 0) delete row.executed_command; else return; break;
      case 'drop-row': trials.splice(e.row, 1); break;
      case 'duplicate': trials[1 - e.row] = { ...row }; break;
      case 'extra': trials.push({ ...row, id: 'm3' }); break;
      case 'none': break;
    }
    if (e.edit === 'none') assert.equal(mutationResults(project, trials, harness).status, 'PASS');
    else assert.throws(() => mutationResults(project, trials, harness), e.edit);
  }, { runs: 400 });
});
