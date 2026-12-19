import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {assess,detect} from '../src/domains/data.mjs'

const fixture=JSON.parse(readFileSync(new URL('../examples/data.json',import.meta.url),'utf8'))
test('data detection works on paths, Japanese and English goals',()=>{
  for(const path of ['a/db/q.ts','x/migrations/0001.js','table.sql','x\\prisma\\client.ts']) assert.ok(detect({paths:[path]}))
  for(const goal of ['新規モデルに一意制約を追加','旧版が動く列変更','DB選定','PostgreSQL change','ER図']) assert.ok(detect({goal}))
  assert.equal(detect({goal:'文言のみ',paths:['ui/page.tsx']}),false)
})
test('data assessment preserves input and computes nearest-rank p95',()=>{
  const old=structuredClone(fixture)
  const {findings,metrics}=assess(fixture)
  assert.deepEqual(findings,[])
  assert.equal(metrics.queries[0].p95Ms,13)
  assert.deepEqual(metrics.comparison[1].missing,['foreign-keys','transactions'])
  assert.deepEqual(fixture,old)
})
test('data design alone does not request deployment evidence',()=>{
  const result=assess({engine:fixture.engine,model:fixture.model})
  assert.deepEqual(result.findings,[])
  assert.deepEqual(result.metrics.areas,['model'])
})
for(const [code,severity,change] of [
 ['DATA_CAPABILITY','fail',x=>x.selection.requires.push('temporal-history')],
 ['DATA_ENGINE','blocked',x=>x.observedEngine='sqlite'],
 ['DATA_ENGINE','blocked',x=>x.observedVersion='16.3'],
 ['DATA_KEY','fail',x=>x.model.entities[1].primary.push('missing')],
 ['DATA_FK','fail',x=>x.model.relations[0].child='wrong'],
 ['DATA_PARENT_KEY','fail',x=>x.model.relations[0].references.reverse()],
 ['DATA_FK_TYPE','fail',x=>x.model.entities[1].columns.org='text'],
 ['DATA_CARDINALITY','fail',x=>x.model.entities[1].unique=[['org','meeting_id']]],
 ['DATA_INTEGRITY','blocked',x=>x.integrity.concurrentAttempts=1],
 ['DATA_CONSISTENCY','fail',x=>x.integrity.persisted=2],
 ['DATA_CONSISTENCY','fail',x=>x.integrity.forbiddenWrites=1],
 ['DATA_BREAKING_CHANGE','fail',x=>x.migration.destructive=true],
 ['DATA_BREAKING_CHANGE','fail',x=>x.migration.stage='contract'],
 ['DATA_APPLY_UNKNOWN','unknown',x=>x.migration.state='unknown'],
 ['DATA_COMPAT','blocked',x=>delete x.migration.legacyRoundTrip],
 ['DATA_RECONCILE','fail',x=>x.migration.afterDigest='f'.repeat(64)],
 ['DATA_LOCK','fail',x=>x.migration.lockMs=51],
 ['DATA_RESUME','fail',x=>x.migration.resumeVerified=false],
 ['DATA_P95','fail',x=>x.performance[0].p95BudgetMs=12],
 ['DATA_SAMPLE','blocked',x=>x.performance[0].samplesMs.pop()],
 ['DATA_SAMPLE','blocked',x=>x.performance[0].rows=799]
])test('data catches '+code+' '+change.toString(),()=>{
  const input=structuredClone(fixture)
  change(input)
  assert.ok(assess(input).findings.some(f=>f.code===code && f.severity===severity))
})
test('malformed data evidence is blocked',()=>{
  for (const val of [null,[],false,{},0,'bad',[null]]) {
    assert.equal(assess(val).findings[0].severity,'blocked')
    for(const key of ['model','integrity','selection','migration','performance']) {
      assert.ok(assess({...fixture,[key]:val}).findings.some(f=>f.severity==='blocked'))
    }
  }
})
test('data local SQLite enforces composite FK and uniqueness, resumes interrupted backfill, catches changed contents',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE meeting(org TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(org,id));
      CREATE TABLE note(org TEXT NOT NULL, meeting_id TEXT NOT NULL, seq INTEGER NOT NULL, original TEXT NOT NULL,
        PRIMARY KEY(org,meeting_id,seq), FOREIGN KEY(org,meeting_id) REFERENCES meeting(org,id));
      INSERT INTO meeting VALUES('a','m');
      INSERT INTO note VALUES ('a','m',1,'alpha'),('a','m',2,'beta');`)
    assert.throws(()=>db.exec("INSERT INTO note VALUES ('b','m',1,'bad')"),/FOREIGN KEY/)
    assert.throws(()=>db.exec("INSERT INTO note VALUES ('a','m',1,'bad')"),/UNIQUE/)
    const read=column=>db.prepare('SELECT org, meeting_id, seq, '+column+' AS value FROM note ORDER BY org, meeting_id, seq').all()
    const digest=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex')
    const before=read('original')
    db.exec('ALTER TABLE note ADD COLUMN copy TEXT; BEGIN; UPDATE note SET copy=original WHERE seq=1; ROLLBACK;')
    assert.ok(read('copy').every(row=>row.value===null))
    db.exec('UPDATE note SET copy=original WHERE copy IS NULL;')
    const after=read('copy')
    assert.deepEqual(before,after)
    const observed=db.prepare("EXPLAIN QUERY PLAN SELECT * FROM note WHERE org='a' AND meeting_id='m'").get().detail
    assert.match(observed,/SEARCH.*INDEX/i)
    const version=db.prepare('SELECT sqlite_version() AS v').get().v
    const run={engine:'sqlite',observedEngine:'sqlite',version,observedVersion:version,
      migration:{stage:'backfill',state:'complete',legacyClients:0,destructive:false,lockMs:0,lockBudgetMs:0,
        beforeRows:before.length,afterRows:after.length,resumeVerified:true,beforeDigest:digest(before),afterDigest:digest(after)}}
    assert.deepEqual(assess(run).findings,[])
    db.exec("UPDATE note SET copy='changed' WHERE seq=2")
    run.migration.afterDigest=digest(read('copy'))
    assert.equal(assess(run).findings[0].code,'DATA_RECONCILE')
  }finally{db.close()}
})
