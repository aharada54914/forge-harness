import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeDomainContentSha256, lockDomain, renderStatechart, validateDomain } from '../../src/packs/ddd.ts';
import { planAndValidateCloud, renderCloudDeliveryWorkflow, renderCloudWorkflow } from '../../src/packs/cloud.ts';
import { evaluatePreToolHook } from '../../src/security/hook-guard.ts';
import { validateSqlContract } from '../../src/packs/sql.ts';
import { parseYaml } from '../../src/packs/yaml.ts';
import { canonicalizeJcs, jcsSha256 } from '../../src/pure/jcs.ts';
import { harness, put, schema, tempRepo } from './fixtures.ts';

test('Verified-Locked binds signed independent reviews and JCS content', t => {
  const repo = realpathSync(tempRepo(t));
  const trustHome = tempRepo(t);
  const account = os.userInfo();
  const info = t.mock.method(os, 'userInfo', () => ({...account, homedir:trustHome}));
  syncBuiltinESMExports();
  t.after(() => { info.mock.restore(); syncBuiltinESMExports(); });

  const graph = schema('domain-graph').examples[0];
  const file = put(repo, 'domain/domain.yaml', graph);
  const hash = computeDomainContentSha256(graph);
  const expected = structuredClone(graph);
  delete expected.meta.status;
  assert.equal(hash, jcsSha256(expected));
  for (const role of ['domain-reviewer-a','domain-reviewer-b']) {
    const {privateKey,publicKey} = generateKeyPairSync('ed25519');
    const payload = {role,repository:repo,actor:role,run_id:'run-'+role,read_only:true,verdict:'PASS',content_sha256:hash};
    const signature = sign(null, Buffer.from(canonicalizeJcs(payload)), privateKey);
    put(trustHome, '.config/forge/domain-trust/'+role+'.pem', publicKey.export({type:'spki',format:'pem'}));
    put(repo, 'domain/reviews/'+role+'.json', {...payload, signature:signature.toString('base64')});
  }
  const lock = lockDomain(repo, harness, {overdrive:true});
  assert.equal(lock.status,'Verified-Locked', JSON.stringify(lock.diagnostic.findings));
  const locked = parseYaml(readFileSync(file, 'utf8')) as {meta:{lock_proof:{content_sha256:string}}; contexts:{responsibility:string}[]};
  assert.equal(locked.meta.lock_proof.content_sha256, hash);
  assert.equal(validateDomain(repo,harness).effectiveStatus, 'Verified-Locked');
  locked.contexts[0].responsibility = 'Changed accepted behavior';
  put(repo,'domain/domain.yaml',locked);
  assert.equal(validateDomain(repo,harness).effectiveStatus,'Draft');
  assert.ok(validateDomain(repo,harness).diagnostic.findings.some(f => f.code === 'DOMAIN_LOCK_STALE'));
});
test('TLA checks invariants and marks broken states visibly', async t => {
  const repo = tempRepo(t);
  const src = [
    '---- MODULE Orders ----', 'VARIABLE state', 'Init == state = "open"',
    'Next == state\' = "closed"', 'Safety == state \\in {"open", "closed"}', '====',
  ].join('\n');
  const path = put(repo,'Orders.tla',src);
  const check = await renderStatechart(path,{});
  assert.equal(check.verdict,'PASS',check.markdown);
  put(repo,'Orders.tla',src.replace('state\' = "closed"', 'state\' = "lost"'));
  const broken = await renderStatechart(path,{});
  assert.equal(broken.exitCode,1,broken.markdown);
  assert.equal(broken.verdict,'BROKEN_UNSOUND');
  assert.deepEqual(broken.violations,['Safety']);
  assert.match(broken.mermaid,/BROKEN_UNSOUND/);
  const view = put(repo,'view.json',{states:{lost:''}});
  assert.equal((await renderStatechart(path,{viewPath:view})).verdict,'INVALID_INPUT');
});
test('Lean surfaces sorry, custom axioms and their dependents in the diagram', async t => {
  const repo = tempRepo(t);
  const path = put(repo,'Orders.lean', 'axiom unchecked : False\ntheorem uncheckedOrder : False := unchecked\ntheorem missingOrder : True := by sorry\n');
  const result = await renderStatechart(path,{});
  assert.equal(result.exitCode,1,result.markdown);
  assert.equal(result.verdict,'UNPROVEN');
  for (const name of ['unchecked', 'uncheckedOrder', 'missingOrder']) {
    assert.ok(result.violations.includes(name));
    const line = result.mermaid.split('\n').find(s => s.includes(name + ':'));
    assert.match(line ?? '', /BROKEN_UNSOUND/);
  }
});
test('expand rejects destructive SQL and requires applicable mutations', t => {
  const repo = tempRepo(t);
  const contract = schema('sql-contract').examples[0];
  const file = put(repo,'db/sql-contract.yaml',contract);
  const migration = 'db/migrations/001.sql';
  put(repo,migration,'ALTER TABLE public.invoices DROP COLUMN memo;');
  const validation = () => validateSqlContract(file, undefined, harness);
  const expand = validation();
  assert.ok(expand.diagnostic.findings.some(f => f.code === 'SQL_DESTRUCTIVE_DDL_WITHOUT_EXPAND_CONTRACT'));
  put(repo,migration,'CREATE TABLE public.invoices (id integer, memo text);');
  const additive = validation();
  assert.deepEqual(additive.plan?.required.map(r=>r.category), ['role','execution-limits']);
  assert.ok(additive.diagnostic.findings.some(f => f.code === 'SQL_MUTATION_SET_MISSING'));
  const catalog = ['role','execution-limits'].map(category => JSON.stringify({id:category,category,target:'public.invoices',expected_failing_test:category})).join('\n');
  put(repo,contract.mutation_check_ref,catalog);
  assert.equal(validation().diagnostic.status,'PASS', JSON.stringify(validation().diagnostic.findings));
  put(repo,migration,"CREATE TABLE public.invoices (id integer PRIMARY KEY, tenant_id integer, memo text);\nCOMMENT ON COLUMN public.invoices.memo IS '@forge-classification pii';");
  const classified = validation();
  assert.deepEqual(classified.plan?.required.map(r=>r.category).sort(),['constraint','execution-limits','pii','rls','role']);
  assert.ok(classified.diagnostic.findings.some(f=>f.code === 'SQL_MUTATION_TARGET_MISSING'));
  put(repo,migration,'ALTER TABLE public.invoices DROP COLUMN memo;');
  contract.change_kind = 'destructive-ddl';
  contract.compatibility = {phase:'contract', dual_version_safe:false, predecessor_expand_ref:'CHG-010'};
  put(repo,'db/sql-contract.yaml',contract);
  const contractPhase = validation();
  assert.equal(contractPhase.diagnostic.status,'PASS',JSON.stringify(contractPhase.diagnostic.findings));
  delete contract.compatibility.predecessor_expand_ref;
  put(repo,'db/sql-contract.yaml',contract);
  assert.equal(validation().diagnostic.status,'FAIL');
});
test('cloud workflow binds synth, attest, preview and apply jobs and executes the previewed change set', () => {
  const intents = schema('cloud-intent').examples;
  const pin = 'forge/example/.github/workflows/delivery.yml@' + 'a'.repeat(40);
  const workflow = parseYaml(renderCloudWorkflow(intents,pin)) as {jobs:Record<string, {permissions:unknown; needs:string; with:{environment:string}; uses:string}>};
  assert.equal(Object.keys(workflow.jobs).length,8);
  for (const intent of intents) {
    const unit = intent.unit_id;
    assert.deepEqual(workflow.jobs['synth-'+unit].permissions,{contents:'read'});
    for (const [stage,prev] of [['attest','synth'],['preview','attest'],['apply','preview']]) {
      const job = workflow.jobs[stage+'-'+unit];
      assert.equal(job.needs,prev+'-'+unit);
      assert.equal(job.with.environment,intent.environment+'-'+stage);
      assert.equal(job.uses,pin);
    }
  }
  const delivery = parseYaml(renderCloudDeliveryWorkflow()) as {jobs:{apply:{steps:{run?:string}[]}}};
  const steps = delivery.jobs.apply.steps.map((step:{run?:string}) => step.run ?? '').join('\n');
  assert.match(steps,/aws cloudformation execute-change-set --change-set-name "\$ref"/);
  assert.match(steps,/EXECUTE_COMPLETE[\s\S]*describe-stacks[^\n]*Stacks\[0\]\.StackId[\s\S]*describe-stack-resources[^\n]*PhysicalResourceId/);
  assert.match(steps,/az deployment group create[^\n]*--output json[\s\S]*provisioningState=="Succeeded"[\s\S]*outputResources\[\]\.id/);
  assert.match(steps,/completed=\$\(date[\s\S]*completed_at:\$completed[\s\S]*provider_resource_id:\$id,provider_resource_ids:\$ids/);
  assert.doesNotMatch(steps,/\bcdk deploy\b/);
});
test('cloud trust rejects the attest environment for provider credentials', async t => {
  const repo = tempRepo(t);
  const intent = schema('cloud-intent').examples[1];
  put(repo,intent.stack_path+'/cloud-intent.yaml',intent);
  const pin = 'forge/example/.github/workflows/delivery.yml@'+'a'.repeat(40);
  const credential = (stage: string) => ({issuer:'https://token.actions.githubusercontent.com',audiences:['api://AzureADTokenExchange'],
    subject:'repo:forge/example:environment:staging-'+stage+':job_workflow_ref:'+pin});
  const rules = async (stage: string) => {
    put(repo,'iam/oidc-trust.json',credential(stage));
    const r = await planAndValidateCloud(repo,harness,{mode:'plan',attesterWorkflow:pin});
    return r.diagnostic.findings.filter(f => f.code === 'CLOUD_OIDC_TRUST_INVALID');
  };
  assert.equal((await rules('apply')).length,0);
  assert.equal((await rules('attest')).length,1);
});
const actionRefs = (text: string) => [...text.matchAll(/^\s*(?:- )?uses: *"?([^"\s]+)"?/gm)].map(m => m[1]);
test('generated cloud workflows pin every action to a commit', () => {
  const pin = 'forge/example/.github/workflows/delivery.yml@' + 'a'.repeat(40);
  for (const text of [renderCloudWorkflow(schema('cloud-intent').examples,pin), renderCloudDeliveryWorkflow()]) {
    const refs = actionRefs(text);
    assert.ok(refs.length > 5);
    for (const ref of refs) assert.match(ref,/^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/);
  }
});
test('a published delivery workflow stays valid after an action update, and an unlisted action version does not', async t => {
  const repo = realpathSync(tempRepo(t));
  const intent = schema('cloud-intent').examples[1];
  put(repo,intent.stack_path+'/cloud-intent.yaml',intent);
  const mirror = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git',['-c','user.name=t','-c','user.email=t@example.test',...args],{cwd:mirror,encoding:'utf8'}).trim();
  git('init','-q');
  const accepted = async (text: string) => {
    put(mirror,'.github/workflows/delivery.yml',text);
    git('add','-A'); git('commit','-qm','Delivery','--allow-empty');
    const pin = 'forge/example/.github/workflows/delivery.yml@' + git('rev-parse','HEAD');
    const r = await planAndValidateCloud(repo,harness,{mode:'plan',writeWorkflow:true,attesterWorkflow:pin,trustedWorkflowCheckout:mirror});
    return !r.diagnostic.findings.some(f => /pinned workflow does not implement/.test(f.message));
  };
  const current = renderCloudDeliveryWorkflow();
  const legacy = Object.entries({'actions/upload-artifact':'v4','actions/download-artifact':'v4','actions/attest-build-provenance':'v2',
    'aws-actions/configure-aws-credentials':'v4','azure/login':'v2'})
    .reduce((text,[name,tag]) => text.replace(new RegExp(name+'@[\\w.]+','g'),name+'@'+tag),current);
  assert.ok(await accepted(current));
  assert.ok(await accepted(legacy));
  assert.equal(await accepted(current.replace(/azure\/login@[\w.]+/g,'azure/login@'+'b'.repeat(40))),false);
  assert.equal(await accepted(current.replace(/azure\/login@/g,'other/login@')),false);
  assert.equal(await accepted(current.replace(/azure\/login@[\w.]+/g,'azure/login@v2@other')),false);
});
test('the cloud skills and the manifest need no vendor plugin or MCP server', () => {
  const manifest = JSON.parse(readFileSync(join(harness,'forge-manifest.json'),'utf8'));
  assert.deepEqual(manifest.mcpServers ?? [],[]);
  for (const name of ['forge-cloud-azure','forge-cloud-aws']) {
    const text = readFileSync(join(harness,'skills',name,'SKILL.md'),'utf8');
    assert.doesNotMatch(text,/@azure\/mcp|Azure Skills|Agent Toolkit|managed MCP|READ_OPERATIONS_ONLY/i);
    assert.match(text,/Vendor plugins and MCP servers are optional/);
    assert.match(text,/references\/verification\.md/);
  }
});
test('unknown vendor MCP tools get an advisory warning', () => {
  for (const tool of ['mcp__aws__aws___renamed_tool','mcp__aws-api__call_aws','mcp__azure__storage','mcp__azure__brand_new_tool']) {
    const verdict = evaluatePreToolHook(JSON.stringify({tool_name:tool,tool_input:{command:'storage_account_create'}}),{cwd:harness,forceHost:'claude-code'});
    assert.deepEqual([verdict.allowed, verdict.exitCode, verdict.stdout], [true, 0, ''], tool);
    assert.match(verdict.stderr, /^forge warning: HOOK_UNINSPECTED/, tool);
  }
});
