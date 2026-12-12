import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {observeSqlState} from '../src/packs/sql.ts';
import {jcsSha256,sha256Hex} from '../src/pure/jcs.ts';
import {commitTree,git,internals,scratch} from './fixture.ts';
import {done,search,type Step} from './search.ts';

export async function observations() {
  const tmp=scratch(),root=tmp.root,harness=fileURLToPath(new URL('../',import.meta.url));
  const {providerObservation}=await internals('../src/packs/cloud.ts',['providerObservation']);
  try {
    git(root,['init','-q','-b','main']);
    const write=(p:string,s:string)=>{mkdirSync(dirname(join(root,p)),{recursive:true});writeFileSync(join(root,p),s);};
    const contract=JSON.parse(readFileSync(join(harness,'schemas/sql-contract.schema.json'),'utf8')).examples[0];
    contract.database_id='fixture-db';
    write('db/sql-contract.yaml',JSON.stringify(contract));
    const migrations=['invoices','invoice_lines'].map((name,i)=>{
      const path='db/migrations/00'+(i+1)+'.sql',body='CREATE TABLE public.'+name+' (id integer);';
      write(path,body);return {path,sha256:sha256Hex(body)};
    });
    write(contract.mutation_check_ref,['role','execution-limits'].map(category=>JSON.stringify({id:category,category,target:'public.invoices',expected_failing_test:category})).join('\n'));
    git(root,['add','-A']);const head=commitTree(root,git(root,['write-tree']),'observation');git(root,['update-ref','HEAD',head]);
    const now=Date.now(), iso=(offset:number)=>new Date(now+offset).toISOString();
    const applied=migrations.map(m=>m.path),hash=jcsSha256(migrations);
    const input=jcsSha256({schema:'forge-sql-observe/v1',engine:contract.engine,database_id:contract.database_id,
      migrations,migrations_sha256:hash,execution_limits:contract.execution_limits});
    const snapshot={database_id:contract.database_id,engine:contract.engine,execution_limits:contract.execution_limits,
      migrations_sha256:hash,input_sha256:input,applied_migrations:applied,partial_ddl_detected:false,
      active_queries:[],open_transactions:[],blocking_locks:[],invalid_indexes:[],schema_objects:[]};
    const cases:{pack:string;time:string;set:string;engine:boolean;limits:boolean;actual:string;expected:string}[]=[];
    const times={old:-360000,before:-20000,completed:-10000,now:0,future:60000};
    for(const [time,offset] of Object.entries(times)) for(const [set,resources] of Object.entries({exact:applied,prefix:applied.slice(0,1),extra:[...applied,'extra']}))
      for(const engine of [false,true]) for(const limits of [false,true]) {
        const telemetry={...snapshot,observed_at:iso(offset),engine:engine?contract.engine:{},execution_limits:limits?contract.execution_limits:{},applied_migrations:resources};
        write('telemetry.json',JSON.stringify(telemetry));
        const result=await observeSqlState(join(root,'db/sql-contract.yaml'),undefined,harness,
          {observationFile:join(root,'telemetry.json'),minObservedAt:iso(times.completed)});
        if (!result.observation) throw Error('Invalid observation fixture '+JSON.stringify(result.diagnostic));
        const actual=String(result.observation.db_state);
        const expected=['completed','now'].includes(time) && limits && engine?(set==='exact'?'IN_SYNC':set==='prefix'?'PENDING':'DRIFTED'):'UNKNOWN';
        cases.push({pack:'SQL',time,set,engine,limits,expected,actual});
      }
    write('telemetry.json',JSON.stringify({...snapshot,observed_at:iso(times.completed)}));
    for(const [bound,exit] of [[iso(times.completed),0],[iso(0),3],[iso(times.future),3],['invalid',3]] as const) {
      const cli=spawnSync(process.execPath,[join(harness,'bin/forge.mjs'),'sql','observe','--since',bound,
        '--observation-file',join(root,'telemetry.json'),'--json'],{cwd:root,encoding:'utf8'});
      if(cli.status!==exit || (exit===3 && !cli.stdout.includes('SQL_STATE_UNKNOWN')))
        throw Error('SQL completion bound failed: '+JSON.stringify({bound,exit,status:cli.status,stdout:cli.stdout,stderr:cli.stderr}));
    }
    write('observe.cjs',"process.stdout.write(require('node:fs').readFileSync('cloud.json'))");
    const intent={unit_id:'sample',environment:'fixture',provider:'aws'};
    const receipt={provider_resource_id:'stack',provider_resource_ids:['A','B'],provider_change_ref:'change',
      source_revision:head,preview_sha256:'a'.repeat(64),applied_at:iso(-30000),completed_at:iso(-10000),issued_at:iso(-10000)};
    for(const [time,offset] of Object.entries(times)) for(const [set,resources] of Object.entries({
      exact:['B','A'],missing:['A'],extra:['A','B','C'],changeRef:['A','change']})) {
      write('cloud.json',JSON.stringify({...intent,...receipt,provider_resource_ids:resources,observed_at:iso(offset),
        stack_status:'UPDATE_COMPLETE',in_progress_operations:[],drift_status:'IN_SYNC',resource_health:'HEALTHY',contract_outputs_verified:true}));
      const result=await providerObservation(root,intent,receipt,{observerCommand:'node observe.cjs',now},true);
      cases.push({pack:'Cloud',time,set,engine:true,limits:true,expected:set==='exact' && ['completed','now'].includes(time)?'VERIFIED':'UNKNOWN',actual:result==='IN_SYNC'?'VERIFIED':result});
    }
    const report=search('SideEffectObservation',cases.map((c,i)=>({i,phase:c.pack==='SQL'?'UNKNOWN':'SYNTHESIZED',finished:false})),s=>{
      if(s.finished) return [done(s)];
      const c=cases[s.i],chain:Record<string,string>={SYNTHESIZED:'ATTESTED',ATTESTED:'PREVIEW_READY',PREVIEW_READY:'APPLIED'};
      const edges:Step<typeof s>[]=[];
      if(chain[s.phase]) edges.push({action:chain[s.phase],to:{...s,phase:chain[s.phase]}});
      else edges.push({action:'observe '+JSON.stringify(c),to:{...s,phase:c.actual,finished:true},
        violation:c.actual!==c.expected?(c.pack==='SQL' && c.time==='before'?'SqlObservationPredatesCompletion':'ObservationMismatch'):undefined});
      if(s.phase==='APPLIED') edges.push({action:'uncertain outcome',to:{...s,phase:'UNKNOWN'}});
      return edges;
    });
    report.checks=cases.length+4;return report;
  } finally {tmp.close();}
}
