import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { ForgeError, type RiskTier, type WorkflowRun } from '../contracts.ts';
import { readState } from '../ledger/epoch-store.ts';
import { runOverdrive } from '../overdrive/engine.ts';
import { git, gitHead, readYamlFile, sha256File } from '../packs/support.ts';
import { validateDomain } from '../packs/ddd.ts';
import { validateSqlContract } from '../packs/sql.ts';
import { planAndValidateCloud } from '../packs/cloud.ts';
import { classifyRestack } from '../pure/transitions.ts';

type Parser = (args: string[], definition: { strings?: string[]; flags?: string[]; repeated?: string[]; max?: number }) =>
  { pos: string[]; get(key: string): string | undefined; flag(key: string): boolean; all(key: string): string[]; need(key: string): string };
type SpecRef = { path: string; baseline_sha256: string };
type Request = { title: string; living_spec_refs: SpecRef[]; hotfix_reconciliation_debt?: { due_at?: string; reconciled: boolean } };

function invalid(message: string): never { throw new ForgeError('INVALID_ARGUMENT', 2, message); }
function gitOutput(root: string, args: string[]) {
  const result = git(root, args);
  if (!result.ok) throw new ForgeError('GIT_COMMAND_FAILED', 2, args[0] + ' failed');
  return result.out;
}
function listChanges(root: string) {
  return existsSync(join(root, 'changes')) ? readdirSync(join(root, 'changes')).filter(id =>
    /^CHG-\d{3,}$/.test(id) && existsSync(join(root, 'changes', id, 'state.json'))) : [];
}
function selected(root: string, supplied?: string) {
  const ids = supplied ? [supplied] : listChanges(root);
  if (ids.length !== 1 || !/^CHG-\d{3,}$/.test(ids[0])) return invalid('Select one change with --change CHG-NNN');
  return readState(root, ids[0]);
}
function projectPath(root: string, path: string) {
  const destination = resolve(root, path);
  if (!destination.startsWith(realpathSync(root) + sep)) return invalid('Path outside project');
  let parent = destination;
  while (!existsSync(parent)) parent = dirname(parent);
  if (realpathSync(parent) !== parent) return invalid('Project path traverses a symbolic link');
  return destination;
}
function declaration(root: string, id: string) {
  return readYamlFile(projectPath(root, join('changes', id, 'change.yaml'))) as Request;
}
function specRefs(root: string, req: Request) {
  return req.living_spec_refs.map(ref => {
    if (ref.path.split(/[\\/]/).some(part => /^\.env(?:$|\.)/.test(part))) return invalid('Invalid specification path');
    const path = projectPath(root, ref.path);
    const current = existsSync(path) ? sha256File(path) : null;
    return { ...ref, current_sha256: current, changed: current !== ref.baseline_sha256 };
  });
}
function layer(path: string) {
  if (path.startsWith('domain/')) return 'ddd';
  if (/^(db|migrations)\//.test(path)) return 'sql';
  if (/^(infra|cloud)\//.test(path)) return 'cloud';
  if (/^(test|tests)\//.test(path)) return 'tests';
  if (/^(ui|design-system)\//.test(path)) return 'ui';
  return 'app';
}
function impact(root: string, baseline: string) {
  const names = (args: string[]) => gitOutput(root, args).split('\0').filter(Boolean);
  const paths = [...new Set([...names(['diff', '--name-only', '-z', baseline, '--']),
    ...names(['ls-files', '--others', '--exclude-standard', '-z'])])].sort();
  const affected = [...new Set(paths.map(layer))];
  return { touched_paths: paths, affected_layers: affected, test_changes: paths.filter(path => layer(path) === 'tests') };
}

export async function runLifecycle(command: string, argv: string[], root: string, harness: string, parse: Parser) {
  root = realpathSync(root);
  if (command === 'plan' || command === 'change' || command === 'hotfix') {
    const hotfix = command === 'hotfix';
    if (hotfix && argv.shift() !== 'start') return invalid('Use hotfix start INCIDENT');
    const a = parse(argv, {max: 1, strings: ['goal', 'kind', 'risk-tier', 'change', 'severity', 'commander', 'diagnosis-ref', 'defect-layer'], repeated: ['check']});
    const kind = hotfix ? 'hotfix' : command === 'plan' ? 'feature' : a.need('kind');
    if (!['bugfix', 'feature', 'spec-amendment', 'refactor', 'deprecation', ...(hotfix ? ['hotfix'] : [])].includes(kind)) return invalid('Unsupported change kind');
    const incident = hotfix ? a.pos[0] ?? invalid('An incident ID is required') : undefined;
    const goal = a.get('goal') ?? (hotfix ? 'Resolve incident ' + incident : a.pos[0]) ?? (command === 'change' ? 'Implement ' + kind + ' change' : invalid('A feature is required'));
    const tier = a.get('risk-tier');
    if (tier && !['tier-0','tier-1','tier-2'].includes(tier)) return invalid('Unsupported risk tier');
    const head = gitHead(root);
    if (!head) throw new ForgeError('HEAD_REQUIRED', 2, 'Commit the project baseline first');
    const blast = impact(root, head);
    const commander = a.get('commander') ?? git(root, ['config', 'user.name']).out;
    if (hotfix && !commander) return invalid('Supply --commander for this incident');
    const current = await runOverdrive(root, harness, {goal, startOnly: true, changeId: a.get('change'),
      riskTier: tier as RiskTier | undefined, changeKind: kind as WorkflowRun['change_kind'],
      checkCommands: a.all('check').length ? a.all('check') : undefined,
      changeRequest: { ...(['bugfix','hotfix'].includes(kind) ? {defect_layer:a.get('defect-layer') ?? 'code-defect', diagnosis_ref:a.get('diagnosis-ref') ?? (incident ? 'incident:' + incident : 'git:' + head)} : {}), ...(hotfix ? {hotfix_severity: a.get('severity') ?? 'SEV1', hotfix_reconciliation_debt: {incident_id: incident, incident_commander: commander, reconciled: false}} : {}),
        blast_radius: {affected_contexts: [], affected_layers: blast.affected_layers.length ? blast.affected_layers : ['app','tests'], breaking_change: kind === 'deprecation', stale_artifacts: []} }});
    return {...current, impact: blast};
  }
  if (command === 'worktree') {
    const sub = argv.shift();
    if (sub !== 'create' && sub !== 'clean') return invalid('Use worktree create or clean');
    const a = parse(argv, {max: 1, strings: ['change']});
    const run = selected(root, a.get('change') ?? a.pos[0]);
    const path = projectPath(root, join('.forge','worktrees',run.change_id,'implementation'));
    if (sub === 'create') {
      mkdirSync(dirname(path), {recursive: true});
      gitOutput(root, ['worktree','add','--detach',path,'HEAD']);
    } else {
      if (!existsSync(path) || gitOutput(path, ['status','--porcelain','--ignored']).length) throw new ForgeError('WORKTREE_NOT_CLEAN', 2, 'Only clean Forge worktrees can be removed');
      if (!git(root, ['merge-base','--is-ancestor',gitOutput(path, ['rev-parse','HEAD']),'HEAD']).ok) throw new ForgeError('WORKTREE_UNMERGED', 2, 'Preserve the detached worktree commit first');
      gitOutput(root, ['worktree','remove',path]);
    }
    return {status: 'PASS', path, operation: sub};
  }
  const a = parse(argv, {max: command === 'reconcile' ? 1 : 0,
    strings: ['change', ...(command === 'retro' ? ['feature'] : command === 'drift' ? ['layer'] : command === 'ship' ? ['mode'] : [])],
    flags: command === 'reconcile' ? ['prepare'] : command === 'impact' ? ['check','rebase'] : command === 'ship' ? ['dry-run'] : []});
  const id = a.get('change') ?? a.pos[0];
  if (command === 'drift') {
    const which = a.get('layer') ?? 'all';
    if (!['all','spec','domain','sql','cloud'].includes(which)) return invalid('Unsupported drift layer');
    const checks: {layer: string; ok: boolean; details: unknown}[] = [];
    const check = (layer: string) => which === 'all' || which === layer;
    if (check('spec')) {
      for (const key of id ? [selected(root,id).change_id] : listChanges(root)) {
        const refs = specRefs(root,declaration(root,key));
        checks.push({layer: 'spec', ok: refs.every(r => !r.changed), details: refs});
      }
      if (existsSync(join(root,'.forge/evidence/spec-baseline.json'))) {
        const snapshot = (await import('../overdrive/spec-snapshot.ts')).specSnapshot(root, true);
        checks.push({layer:'spec', ok: snapshot.exitCode === 0, details:snapshot});
      }
    }
    if (check('domain') && existsSync(join(root,'domain/domain.yaml'))) {
      const d = validateDomain(root,harness).diagnostic;
      checks.push({layer:'domain', ok:d.exit_code === 0, details:d.findings});
    }
    if (check('sql') && existsSync(join(root,'db/sql-contract.yaml'))) {
      const d = validateSqlContract(join(root,'db/sql-contract.yaml'),undefined,harness).diagnostic;
      checks.push({layer:'sql', ok:d.exit_code === 0, details:d.findings});
    }
    if (check('cloud') && existsSync(join(root,'infra'))) {
      const cloud = await planAndValidateCloud(root,harness,{mode:'validate'});
      checks.push({layer:'cloud', ok:cloud.diagnostic.exit_code === 0, details:cloud.diagnostic.findings});
    }
    const failed = checks.some(c => !c.ok);
    return {status:failed ? 'DRIFT' : checks.length ? 'CLEAN' : 'NOT_RUN', exitCode:failed ? 1 : checks.length ? 0 : 2, checks};
  }
  if (command === 'retro') {
    const runs = id ? [selected(root,id)] : listChanges(root).map(key => readState(root,key));
    const counts = new Map<string,number>();
    for (const run of runs.filter(r => !a.get('feature') || r.feature === a.get('feature'))) {
      for (const event of run.history) if (event.note && ['FAILED','BLOCKED','IMPLEMENTING'].includes(event.to) &&
        (event.to !== 'IMPLEMENTING' || event.from === 'SELF_CHECKING' || event.from === 'EVALUATING'))
        counts.set(event.note, (counts.get(event.note) ?? 0) + 1);
    }
    return {status:'PASS', candidates:[...counts].filter(([,n]) => n >= 2).map(([reason,occurrences]) => ({reason,occurrences}))};
  }
  const run = command === 'impact' && !id ? undefined : selected(root,id);
  if (command === 'impact') {
    const base = run?.patch_identity?.base_sha ?? run?.history[0].git_sha ?? 'HEAD';
    const affected = impact(root,base);
    const absentTests = a.flag('check') && affected.affected_layers.includes('app') && !affected.test_changes.length &&
      !existsSync(join(root,'test')) && !existsSync(join(root,'tests'));
    let restack: string | undefined;
    if (a.flag('rebase')) {
      const target = git(root,['rev-parse','--verify','refs/remotes/origin/main']).out;
      if (!target) throw new ForgeError('UPSTREAM_REQUIRED',2,'Fetch origin/main for restack analysis');
      const upstream = gitOutput(root,['diff','--name-only','-z',base,target]).split('\0').filter(Boolean);
      const patch = run?.patch_identity;
      const current = gitHead(root);
      restack = classifyRestack({touchedPaths:affected.touched_paths, upstreamDeltaPaths:upstream,
        mergeTreeClean:git(root,['merge-tree','--write-tree',target,'HEAD']).ok,
        oldPatchId:patch?.patch_id ?? '', newPatchId:current === patch?.head_sha ? patch.patch_id : '',
        contractOverlap:upstream.some(p => layer(p) !== 'app' && affected.touched_paths.includes(p))});
    }
    const fail = absentTests || restack === 'case-3-full-reverify';
    return {status:fail ? 'FAIL' : 'PASS', exitCode:fail ? 1 : 0, ...affected, restack, missing_tests:absentTests};
  }
  if (!run) return invalid('A change is required');
  const request = declaration(root,run.change_id);
  const refs = specRefs(root,request);
  if (command === 'reconcile') {
    const proposal = {change_id:run.change_id, head_sha:gitHead(root), living_spec_refs:refs, impact:impact(root,run.history[0].git_sha)};
    if (a.flag('prepare')) {
      const path = projectPath(root, join('changes',run.change_id,'evidence','reconcile-proposal.json'));
      writeFileSync(path, JSON.stringify(proposal,null,2) + '\n');
      return {status:'PREPARED', proposal, path};
    }
    if (run.state === 'RECONCILING') return runOverdrive(root,harness,{goal:run.exit_predicate!.summary, changeId:run.change_id});
    return {status:refs.some(r => r.changed) ? 'NEEDS_RECONCILIATION' : 'CLEAN', proposal};
  }
  if (command !== 'ship') return invalid('Unknown lifecycle command');
  if (a.get('mode') && a.get('mode') !== 'rebuild') return invalid('Unknown ship mode');
  const head = gitHead(root);
  const approved = run.execution_mode === 'governed' ? run.approval?.verified && run.approval.target_sha === head : run.autonomy_grant?.head_sha === head;
  if (run.state !== 'READY_TO_SHIP' || !run.coverage_complete || !head || !approved ||
      refs.some(ref => ref.changed) || gitOutput(root,['status','--porcelain'])) throw new ForgeError('SHIP_NOT_READY',2,'Verify and approve the current clean revision before shipping');
  for (const key of listChanges(root)) {
    const debt = declaration(root,key).hotfix_reconciliation_debt;
    if (debt?.due_at && !debt.reconciled && Date.parse(debt.due_at) <= Date.now()) throw new ForgeError('HOTFIX_DEBT_OVERDUE',2,key);
  }
  if (a.get('mode') === 'rebuild' && !['characterization','differential','nfr'].every(k => run.exit_predicate?.check_commands.some(c => c.toLowerCase().includes(k))))
    throw new ForgeError('REBUILD_CHECKS_REQUIRED',2,'Record characterization, differential and NFR checks');
  const branch = gitOutput(root,['branch','--show-current']);
  const base = git(root,['config','--get','forge.targetBranch']).out || 'main';
  if (!branch || branch === base) throw new ForgeError('FEATURE_BRANCH_REQUIRED',2,'Ship from the verified feature branch');
  if (a.flag('dry-run')) return {status:'PASS',change_id:run.change_id,branch,base,dry_run:true};
  const gh = (args:string[]) => execFileSync('gh',args,{cwd:root,encoding:'utf8',env:{...process.env,GH_PROMPT_DISABLED:'1'},
    stdio:['ignore','pipe','pipe'],timeout:60000}).trim();
  const existing = JSON.parse(gh(['pr','list','--state','open','--base',base,'--head',branch,'--json','url,headRefOid'])) as Array<{url:string;headRefOid:string}>;
  if (existing.some(pr => pr.headRefOid !== head)) throw new ForgeError('PULL_REQUEST_HEAD_MISMATCH',2,'The open pull request has a different revision');
  const url = existing[0]?.url ?? gh(['pr','create','--base',base,'--head',branch,'--title',request.title,'--body','Verified by Forge change '+run.change_id]);
  return {status:'PASS',change_id:run.change_id,pull_request:url};
}
