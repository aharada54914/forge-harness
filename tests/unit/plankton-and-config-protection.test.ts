import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, {type TestContext} from 'node:test';
import { HOST_IDS } from '../../src/contracts.ts';
import { computeWorktreeStateDigest } from '../../src/ledger/worktree-digest.ts';
import { renderHookFile } from '../../src/hostgen/sync.ts';
import { checkedHook } from '../adversarial/check-hook.ts';
import { analyzeAiAntiPatterns, computeRoutingTier, evaluatePostToolHook, evaluateStopHook, type ToolRunner } from '../../src/security/plankton-hook.ts';

const harnessRoot = resolve(import.meta.dirname, '../..');
function project(t: TestContext) {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-plankton-')));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  return {cwd, harnessRoot};
}
function put(cwd: string, name: string, text: string) {
  const file = join(cwd, name);
  mkdirSync(dirname(file), {recursive:true});
  writeFileSync(file, text);
}
const config = (cwd: string, fields: Record<string, unknown>) =>
  put(cwd, 'forge.config.json', JSON.stringify({schema:'forge-config/v1', ...fields}));
const call = (tool_name: string, tool_input: Record<string, unknown>) => JSON.stringify({tool_name, tool_input});
const edit = (file_path: string) => call('Write', {file_path, content:'export {}'});
const shell = (command: string) => call('Bash', {command});

test('protected config writes are denied while reads and source edits pass', t => {
  const opts = project(t);
  config(opts.cwd, {stacks:[], protectedConfigs:['policy/*.lock']});
  const names = ['biome.json', 'tsconfig.json', 'pyproject.toml', 'lefthook.yml', '.mutations', 'policy/deps.lock',
    'pkg/oxlint.json', '.oxlintrc.json', '.eslintrc.cjs', 'eslint.config.mjs', '.prettierrc.yml', 'biome.jsonc', '.ruff.toml',
    'ruff.toml', '.golangci.yaml', '.golangci.toml', '.golangci.json', '.golangci.yml', 'Cargo.toml', 'rustfmt.toml',
    '.rustfmt.toml', '.clippy.toml', 'clippy.toml', '.swiftlint.yml', '.pre-commit-config.yaml', 'forge.config.json'];
  for (const file of names) {
    for (const payload of [edit(file), call('Edit', {Path:file, new_string:'x'}), shell('echo x > ' + file), shell('rm ' + file),
      call('apply_patch', {input:'*** Begin Patch\n*** Delete File: ' + file + '\n*** End Patch'})]) {
      const decision = checkedHook(payload, opts);
      assert.equal(decision.code, 'CONFIG_PROTECTION', payload);
    }
    for (const read of [call('Read', {file_path:file}), shell('cat ' + file)]) assert.equal(checkedHook(read, opts).code, undefined);
  }
  for (const cmd of ['gcc module.c -o tsconfig.json', 'tee -a biome.json',
    `node -e "require('fs').writeFileSync('biome.json', '{}')"`]) {
    assert.equal(checkedHook(shell(cmd), opts).code, 'CONFIG_PROTECTION', cmd);
  }
  for (const payload of [edit('src/example.ts'), edit('notes.md'), edit('data.json'), shell('tsc -p tsconfig.json'),
    call('str_replace_editor', {command:'view', path:'biome.json'}),
    shell('cp tsconfig.json backup.json')]) assert.equal(checkedHook(payload, opts).code, undefined);
  put(opts.cwd, 'forge.config.json', '{"stacks":false}');
  assert.equal(checkedHook(edit('src/example.ts'), opts).code, 'HOOK_UNINSPECTED');
});

test('Git hook bypass flags are denied only in option position', t => {
  const opts = project(t);
  const decide = (cmd: string) => checkedHook(shell('git ' + cmd), opts);
  for (const sub of ['commit', 'merge', 'push', 'cherry-pick', 'revert']) assert.equal(decide(sub + ' --no-verify').code, 'HOOK_BYPASS_ATTEMPT');
  for (const cmd of ['commit -an', 'commit -nm hi', 'commit -n -m "x"']) assert.equal(decide(cmd).code, 'HOOK_BYPASS_ATTEMPT');
  for (const cmd of ['log -n 5', 'diff', 'commit -am "ok"', 'commit -m "--no-verify"', 'commit -m "ok"', 'commit -- -n']) assert.equal(decide(cmd).code, undefined, cmd);
  config(opts.cwd, {plankton:{blockNoVerify:false}});
  assert.equal(decide('commit -n').code, undefined);
});

test('the analyzer uses TS syntax, counts comment lines and masks credential literals', () => {
  const types = 'function f(x: any, xs: Array<any>, ys: any[]) { return <any>x; }';
  for (const ext of ['ts', 'mts', 'cts', 'tsx']) {
    const text = ext === 'tsx' ? types.replace('<any>x','x') : types;
    assert.equal(analyzeAiAntiPatterns('a.' + ext, text).filter(d => d.rule === 'AI_EXPLICIT_ANY').length, ext === 'tsx' ? 3 : 4);
    assert.deepEqual(analyzeAiAntiPatterns('a.' + ext, text, {blockExplicitAny:false}), []);
  }
  assert.deepEqual(analyzeAiAntiPatterns('a.ts', 'const s = "x: any"; // x: any'), []);
  const flood = [...Array<string>(14).fill('// note'), ...Array<string>(6).fill('f();')].join('\n');
  const warning = analyzeAiAntiPatterns('a.ts', flood);
  assert.equal(warning[0].rule, 'AI_COMMENT_FLOOD');
  assert.equal(warning[0].severity, 'warning');
  assert.equal(computeRoutingTier(warning), 'fast');
  assert.deepEqual(analyzeAiAntiPatterns('a.ts', flood, {maxCommentRatio:0.7}), []);
  const rust = '// #[allow(clippy::pedantic)]\n#![allow(dead_code)]\n#[allow(clippy::all)]';
  assert.deepEqual(analyzeAiAntiPatterns('a.rs', rust).map(d => [d.rule,d.line]), [['RUST_ALLOW_ATTRIBUTE',2],['RUST_ALLOW_ATTRIBUTE',3]]);
  for (const fake of ['AKIA' + 'A'.repeat(16), 'ghp_' + 'z'.repeat(36), 'sk-' + 'z'.repeat(20), '-----BEGIN ' + 'RSA PRIVATE KEY-----']) {
    const ds = analyzeAiAntiPatterns('a.ts', 'const value = "' + fake + '";');
    assert.equal(ds[0].rule, 'AI_PLAINTEXT_SECRET');
    assert.equal(computeRoutingTier(ds), 'high');
    assert.ok(!JSON.stringify(ds).includes(fake));
  }
});

test('formatters run before structured lint and host feedback uses the formatted text', t => {
  const opts = project(t);
  config(opts.cwd, {stacks:['ts-biome-oxlint','web-ui']});
  const file = '注文.tsx';
  const fake = 'ghp_' + 'x'.repeat(36);
  const calls: string[] = [];
  const runner: ToolRunner = (bin, args, cwd, writable) => {
    calls.push(bin + ' ' + args[0]);
    if (writable) {
      assert.equal(writable, join(cwd, file));
      put(cwd, file, 'let x: any;\nconst s = "' + fake + '";');
      return {exitCode:0, stdout:''};
    }
    return {exitCode:1, stdout:JSON.stringify({diagnostics: bin === 'oxlint' ?
      [{code:'ox-rule', message:'bad ' + fake, labels:[{span:{line:2}}]}] : [{category:'biome-rule', description:'lint', location:{span:[12,13]}}]})};
  };
  for (const host of HOST_IDS) {
    put(opts.cwd, file, 'export {};');
    calls.length = 0;
    const payload = host === 'antigravity' ? JSON.stringify({toolCall:{name:'write_to_file',args:{TargetFile:file}}}) :
      host === 'copilot' ? JSON.stringify({toolName:'create',toolArgs:JSON.stringify({path:file})}) :
      host === 'codex' ? call('apply_patch', {command:'*** Begin Patch\n*** Update File: ' + file + '\n@@\n+x\n*** End Patch'}) : edit(file);
    const result = evaluatePostToolHook(payload, {...opts, runner});
    assert.deepEqual(calls, ['biome format', 'oxlint --fix', 'oxlint --format', 'biome lint']);
    assert.equal(result.detectedHost, host);
    assert.equal(result.formatted, true);
    assert.equal(result.routingTier, 'high');
    assert.deepEqual(result.diagnostics.map(d => d.rule), ['ox-rule','biome-rule','AI_EXPLICIT_ANY','AI_PLAINTEXT_SECRET']);
    assert.equal(result.diagnostics[0].line, 2);
    assert.ok(!JSON.stringify(result).includes(fake));
    assert.match(result.stdout, /^[\x20-\x7e]+\n$/);
    const body = JSON.parse(result.stdout);
    const context = host === 'claude-code' ? body.hookSpecificOutput : body;
    assert.equal(context.hookEventName, 'PostToolUse');
    assert.match(context.additionalContext, /ERROR:.*AI_EXPLICIT_ANY[\s\S]*WHY:[\s\S]*FIX:[\s\S]*EXAMPLE:/);
    if (host !== 'claude-code') assert.deepEqual([body.decision, body.routingTier, body.diagnosticCount], ['allow','high',4]);
  }
});

test('Ruff, golangci and line-delimited Clippy output map to the edited file', t => {
  const opts = project(t);
  config(opts.cwd, {stacks:['python-ruff','go-golangci','rust-clippy'], plankton:{autoFormat:false}});
  for (const [file, output] of [
    ['file.py', JSON.stringify([{code:'F401', message:'unused', location:{row:7}}])],
    ['file.go', JSON.stringify({Issues:[{FromLinter:'unused', Text:'unused', Pos:{Filename:'file.go', Line:7}}]})],
    ['file.rs', '{"reason":"build-finished"}\n' + JSON.stringify({reason:'compiler-message', message:{message:'unused', level:'warning',
      code:{code:'dead_code'}, spans:[{is_primary:true,file_name:'file.rs',line_start:7}]}})],
  ]) {
    put(opts.cwd, file, '');
    const r = evaluatePostToolHook(edit(file), {...opts, runner:() => ({exitCode:1,stdout:output})});
    assert.deepEqual(r.diagnostics.map(d => [d.file,d.line]), [[file,7]]);
    assert.equal(r.routingTier, 'standard');
  }
});

test('disabled, non-edit, missing and escaping targets are silent and the diagnostic cap is honored', t => {
  const opts = project(t);
  const outside = project(t);
  put(outside.cwd, 'a.ts', 'let x: any;');
  symlinkSync(outside.cwd, join(opts.cwd, 'outside'), 'junction');
  put(opts.cwd, 'a.ts', 'let x: any;\nlet y: any;');
  const runner: ToolRunner = () => { throw new Error('unavailable'); };
  for (const payload of [call('Read',{path:'a.ts'}), edit('outside/a.ts'), edit(join(outside.cwd,'a.ts')), edit('missing.ts')]) {
    assert.equal(evaluatePostToolHook(payload, {...opts,runner}).stdout, '');
  }
  config(opts.cwd, {plankton:{enabled:false}});
  assert.equal(evaluatePostToolHook(edit('a.ts'), opts).stdout, '');
  config(opts.cwd, {stacks:['ts-biome-oxlint'], plankton:{maxDiagnostics:1}});
  const result = evaluatePostToolHook(edit('a.ts'), {...opts, runner});
  assert.equal(result.formatted, false);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.routingTier, 'standard');
});

test('the stop loop guard always permits the next stop', t => {
  const opts = project(t);
  put(opts.cwd, 'changes/CHG-001/state.json', '{"state":"IMPLEMENTING"}');
  for (const forceHost of HOST_IDS) assert.deepEqual(evaluateStopHook('{"stop_hook_active":true}', {...opts,forceHost}), {
    allowStop:true, exitCode:0, stdout:'', stderr:'', reason:'stop_hook_active loop guard', detectedHost:forceHost,
  });
});

test('stopping requires a fresh passing receipt from every active change', t => {
  const opts = project(t);
  execFileSync('git', ['init','-q',opts.cwd]);
  const stop = () => evaluateStopHook('{}', opts);
  assert.ok(stop().allowStop);
  assert.equal(evaluateStopHook('[]', opts).allowStop, false);
  for (const [id,state] of [['001','IMPLEMENTING'],['002','SELF_CHECKING'],['003','DELIVERED']]) put(opts.cwd, 'changes/CHG-' + id + '/state.json', JSON.stringify({state}));
  const evidence = (id: string, status: string) => put(opts.cwd, 'changes/CHG-' + id + '/evidence/verify.json',
    JSON.stringify({status,worktree_digest:computeWorktreeStateDigest(opts.cwd)}));
  for (const forceHost of HOST_IDS) {
    const r = evaluateStopHook('{}', {...opts,forceHost});
    assert.equal(r.exitCode, forceHost === 'antigravity' ? 0 : 2);
    assert.equal(JSON.parse(r.stdout).decision, forceHost === 'antigravity' ? 'deny' : 'block');
    assert.match(r.reason!, /forge verify --change CHG-001/);
  }
  evidence('001','PASS');
  assert.match(stop().reason!, /CHG-002/);
  evidence('002','FAIL');
  assert.equal(stop().allowStop, false);
  evidence('002','PASS');
  assert.ok(stop().allowStop);
  put(opts.cwd, 'changed.ts', 'export {};');
  assert.equal(stop().allowStop, false);
});

test('CLI aliases dispatch each event and host registration preserves external hooks', t => {
  const opts = project(t);
  put(opts.cwd, 'file.ts', 'let x: any;');
  for (const event of ['pre','pre-tool','post','post-tool','stop']) {
    const input = event.startsWith('pre') ? edit('biome.json') : event.startsWith('post') ? edit('file.ts') : '{}';
    const child = spawnSync(process.execPath, [join(harnessRoot,'bin/forge.mjs'),'hook',event,'--host','codex'],
      {cwd:opts.cwd,input,encoding:'utf8'});
    assert.equal(child.status, 0, child.stderr);
    if (event.startsWith('pre')) {
      assert.equal(child.stdout, '');
      assert.equal(child.stderr.trimEnd(), 'forge warning: CONFIG_PROTECTION');
    }
    if (event.startsWith('post')) assert.equal(JSON.parse(child.stdout).hookEventName, 'PostToolUse');
    if (event === 'stop') assert.equal(child.stdout, '');
  }
  for (const host of HOST_IDS) {
    const base = JSON.parse(readFileSync(join(harnessRoot, {'claude-code':'.claude/settings.json',codex:'.codex/hooks.json',
      copilot:'.github/hooks/forge-hooks.json',antigravity:'.agents/hooks.json'}[host]),'utf8'));
    const group = host === 'antigravity' ? 'forge-guard' : 'hooks';
    const stop = host === 'copilot' ? 'agentStop' : 'Stop';
    base[group][stop] = [{type:'command',command:'external'}];
    const rendered = renderHookFile(host, opts.cwd, undefined, false, JSON.stringify(base));
    assert.equal(renderHookFile(host, opts.cwd, undefined, false, rendered), rendered);
    assert.equal(JSON.parse(rendered)[group][stop][1].command, 'external');
  }
});

test('sandboxed Claude Code commands cannot write the files that only a person or manifest sync changes', () => {
  const render = (existing: string | null) => renderHookFile('claude-code', '/project', undefined, false, existing);
  const denied = (text: string): string[] => JSON.parse(text).sandbox.filesystem.denyWrite;
  const fresh = render(null);
  // The hook launcher starts a binary from .forge/bin, so a command that can write it can answer for the hook.
  for (const path of ['./AGENTS.md', './.forge/bin', './.forge/hooks', './.forge/approved-test-retirements.json', './.forge/waivers.json', './.codex', './.github/hooks'])
    assert.ok(denied(fresh).includes(path), path);
  // The forge CLI runs inside the same sandbox and writes the ledger, receipts and caches.
  for (const path of denied(fresh)) assert.doesNotMatch(path, /^\.\/(?:changes|\.forge|\.claude|\.git)?\/?$/, path);
  // Turning the sandbox on or off stays the user's choice.
  assert.deepEqual(Object.keys(JSON.parse(fresh).sandbox), ['filesystem']);
  const own = {sandbox: {enabled: true, network: {allowedDomains: ['example.com']}, filesystem: {allowWrite: ['/tmp/build'], denyWrite: ['/etc', './AGENTS.md']}}};
  const merged = render(JSON.stringify(own));
  const {filesystem, ...rest} = JSON.parse(merged).sandbox;
  assert.deepEqual(rest, {enabled: true, network: own.sandbox.network});
  assert.deepEqual(filesystem.allowWrite, ['/tmp/build']);
  assert.deepEqual([...filesystem.denyWrite].sort(), [...new Set(['/etc', ...denied(fresh)])].sort());
  assert.equal(render(merged), merged);
  for (const empty of ['{"sandbox":null}', '{"sandbox":{"filesystem":null}}']) assert.deepEqual(JSON.parse(render(empty)), JSON.parse(fresh));
  assert.throws(() => render('{"sandbox":{"filesystem":{"denyWrite":"/etc"}}}'));
  for (const host of HOST_IDS.filter(h => h !== 'claude-code'))
    assert.equal('sandbox' in JSON.parse(renderHookFile(host, '/project', undefined, false, null)), false, host);
});
