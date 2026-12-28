// A person who follows only the README must finish one change, and each stop must name the next step.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { calibrationHarness, harness, put, tempRepo } from './fixtures.ts';

const identity = {GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'test@localhost', GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'test@localhost'};
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], {encoding:'utf8', env:{...process.env, ...identity}});
const cli = join(harness, 'bin/forge.mjs');
const row = {id:'units', gate_id:'pricing', check_command:'npm run check', path:'src/price.mjs', find:'a * b', replace:'a',
  test:'test/price.test.mjs', title:'prices every unit', expected:'KILLED'};

test('an uncalibrated verify names the missing step before a second failure stops the change', t => {
  const root = tempRepo(t);
  const forge = (...args: string[]) => JSON.parse(spawnSync(process.execPath, [cli, ...args, '--json'], {cwd:root, encoding:'utf8', timeout:60000}).stdout);
  const detail = () => forge('verify').checks.find((c: {name:string}) => c.name === 'gate-calibration').detail;
  git(root, 'init', '-qb', 'main');
  put(root, 'package.json', {type:'module', scripts:{test:'node --test'}});
  put(root, 'src/price.mjs', 'export const price = (a, b) => a * b;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Fixture');
  assert.match(detail(), /no \.mutations/);
  put(root, '.mutations', JSON.stringify(row) + '\n');
  assert.match(detail(), /check_command equal to "npm test"/);
  const control = forge('gate-calibration');
  assert.equal(control.code, 'CALIBRATION_FAILED');
  assert.match(JSON.stringify(control), /INVALID_MUTANT/);
  assert.doesNotMatch(JSON.stringify(control), /run-mutations\.ts/);
  put(root, '.mutations', JSON.stringify({...row, check_command:'npm test'}) + '\n');
  assert.match(detail(), /run forge gate-calibration/);
  put(root, '.mutations', 'not json\n');
  assert.match(detail(), /not readable/);
});

test('the first change of the README reaches VERIFIED with only the commands on the page',
  {skip: process.platform === 'win32' || process.platform === 'linux' && !existsSync('/usr/bin/bwrap')}, t => {
  const page = readFileSync(join(harness, 'README.md'), 'utf8');
  const section = page.slice(page.indexOf('**3. '), page.indexOf('**4. '));
  // The page alternates between files to write and commands to run.
  const steps = [...section.matchAll(/(?:^`([^`\n]+)`\n\n)?^```(\w+)\n([\s\S]*?)^```/gm)];
  assert.ok(steps.some(([, , , body]) => body.includes('forge verify')), 'README step 3 is missing');
  const install = calibrationHarness(t), root = tempRepo(t), bin = tempRepo(t);
  git(root, 'init', '-qb', 'main');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'Start');
  const forge = `forge() { '${process.execPath}' '${join(install, 'bin/forge.mjs')}' "$@"; }\n`;
  const {NODE_TEST_CONTEXT: _, ...outer} = process.env;
  const env = {...outer, ...identity, HOME:bin, PATH:dirname(process.execPath) + delimiter + process.env.PATH};
  const bash = (script: string) => spawnSync('bash', ['-c', forge + script], {cwd:root, encoding:'utf8', env, timeout:180000});
  assert.equal(bash('forge init').status, 0);
  const statuses: (number | null)[] = [];
  let output = '';
  for (const [, file, language, body] of steps) {
    if (language !== 'sh') { assert.ok(file, body); put(root, file, body); continue; }
    const result = bash(body);
    statuses.push(result.status);
    output += result.stdout + result.stderr;
  }
  // The first group ends with the test that must fail before the fix.
  assert.deepEqual(statuses, [1, 0], output);
  assert.match(output, /✖ quantity is part of the total/);
  assert.equal(JSON.parse(readFileSync(join(root, 'changes/CHG-001/evidence/verify.json'), 'utf8')).code, 'VERIFIED');
});
