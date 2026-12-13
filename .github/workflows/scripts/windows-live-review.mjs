// Interactive desktop only. Never use personal accounts on a PR runner.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveHostCli } from '../../../src/hostgen/host-cli.ts';
import { modelFamily } from '../../../src/pure/model-family.ts';
import { runSandboxedCommand } from '../../../src/packs/support.ts';

const harness = resolve(import.meta.dirname, '../../..');
const cli = join(harness, 'bin/forge.mjs');
const live = process.argv[2] === '--live';
if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.GITHUB_ACTIONS ||
    process.argv.length !== 3 || (!live && process.argv[2] !== '--preflight')) {
  throw Error('Use --preflight or --live from a Windows x64 desktop outside Actions.');
}
const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-live-')));
try {
  const host = name => {
    const args = resolveHostCli(name, [cwd, harness]);
    if (!args) throw Error('Install ' + name + ' outside this repository.');
    return args;
  };
  const claude = host('claude'), codex = host('codex'), git = host('git');
  const invoke = ([exe,...args], timeout = 30000) =>
    spawnSync(exe, args, {cwd, encoding:'utf8', timeout, windowsHide:true, shell:false});
  const checked = (args, label, timeout) => {
    const result = invoke(args, timeout);
    if (result.status !== 0) {
      // Report Forge's error code without exposing provider output or account details.
      let code, reason;
      if (label.startsWith('forge ')) {
        try {
          const failure = JSON.parse(result.stdout);
          code = failure.code;
          if (code === 'PERSPECTIVE_INCOMPLETE' && typeof failure.message === 'string') {
            reason = failure.message.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,1000);
          }
        } catch { /* no JSON response */ }
      }
      const detail = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ' (' + code + ')' : '';
      throw Error(label + ' failed, exit ' + (result.status ?? result.error?.code) + detail + (reason ? ' ' + reason : ''));
    }
    return result.stdout;
  };
  const forge = (...args) => JSON.parse(checked([process.execPath,cli,...args,'--json'], 'forge ' + args[0], 240000));
  checked([...git,'init','-q','-b','main'],'git init');
  writeFileSync(join(cwd,'add.mjs'),'export const add = (a,b) => a - b;\n');
  checked([...git,'add','add.mjs'],'git add');
  checked([...git,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','baseline'],'git commit');
  forge('init',cwd);
  const claudeReady = invoke([...claude,'auth','status','--text']).status === 0;
  const codexStatus = await runSandboxedCommand([...codex,'login','status'], {
    cwd, readOnlyWorktree:true, requireOsSandbox:true, allowModelCliAccess:true, timeoutMs:30000,
  });
  const codexReady = codexStatus.exitCode === 0 && !codexStatus.timedOut && !codexStatus.truncated;
  console.log(JSON.stringify({claudeReady,codexReady,live}));
  if (!claudeReady || !codexReady) {
    console.error('Sign in on this desktop with claude auth login and codex login. No model calls made.');
    process.exitCode = 78;
  } else if (live) {
    const prompt = [
      'Write a self-contained implementation specification for a small Node.js 24 ESM fixture. No tools.',
      'The only source file add.mjs contains: export const add = (a,b) => a - b;',
      'The caller guarantees integer operands in [-100,100]. Specify mathematical addition, including boundary sums.',
      'Preserve the named export and signature. Validation and inputs outside the contract are out of scope.',
      'Describe the minimal code change, risks, compatibility, assumptions and any open questions.',
      'Include a complete add.test.mjs using node:test and node:assert/strict importing ./add.mjs.',
      'Cover zero, both signs, mixed signs in both orders, and both boundaries with explicit expected results.',
      'Explain how node --test detects the existing defect and how to verify the fix. No dependencies.',
    ].join(' ');
    const author = JSON.parse(checked([...claude,'-p',prompt,'--output-format','json','--tools','',
      '--no-session-persistence','--strict-mcp-config','--mcp-config','{"mcpServers":{}}'], 'Claude specification', 120000));
    const model = Object.keys(author.modelUsage ?? {}).find(name => modelFamily(name) === 'anthropic');
    if (!model || author.is_error || typeof author.result !== 'string' || !author.result.trim()) throw Error('No attributed Claude specification.');
    // The goal is a 512-character summary. Bind the full specification to the
    // reviewed Git tree and include it explicitly in the evaluator's checkout.
    const spec = 'SPEC.md';
    writeFileSync(join(cwd,spec),author.result,{flag:'wx'});
    checked([...git,'-c','core.autocrlf=false','add','--',spec],'git add spec');
    checked([...git,'-c','core.autocrlf=false','-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Record specification','--',spec],'git commit spec');
    if (checked([...git,'show','HEAD:'+spec],'git show spec') !== author.result) throw Error('Specification changed.');
    const plan = forge('plan','--goal','Fix add(a,b) according to SPEC.md and verify with node --test.',
      '--risk-tier','tier-1','--check','node --test');
    const args = ['eval','--change',plan.changeId,'--phase','spec'];
    const inputs = forge(...args,'--print-inputs');
    const review = forge(...args,'--author-model',model,'--allow-model-cli','--review-file','add.mjs','--review-file',spec);
    const row = review.evaluators?.[0];
    if (review.status !== 'PASS' || review.independence !== 'INDEPENDENT' || row?.model_family !== 'openai' ||
        row.verdict !== 'PASS' || row.review_inputs_sha256 !== inputs.inputs_sha256 || !row.session_sha256 ||
        !row.digest_before || row.digest_before !== row.digest_after) throw Error('Independent review was not verified.');
    console.log(JSON.stringify({status:review.status,independence:review.independence,author:model,
      reviewer:row.model_id,inputs:row.review_inputs_sha256,session:row.session_sha256}));
  }
} finally {
  rmSync(cwd,{recursive:true,force:true,maxRetries:5});
}
