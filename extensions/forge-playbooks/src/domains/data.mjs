const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const text = x => typeof x === 'string' && x.trim().length > 0
const count = n => Number.isSafeInteger(n) && n >= 0
const duration = n => Number.isFinite(n) && n >= 0
const list = a => Array.isArray(a) && a.length > 0
const names = a => list(a) && a.every(text) && new Set(a).size === a.length
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
const same = (a,b) => a.length === b.length && a.every((s,i) => s === b[i])
const areas = ['selection','model','integrity','migration','performance']

export function detect({paths = [], goal = ''} = {}) {
  return paths.some(p => /(?:^|\/)(?:db|databases?|migrations?|alembic|prisma|flyway|liquibase|drizzle)\/|\.(?:sql|prisma|dbml|erd)$/i.test(p.replaceAll('\\','/'))) ||
    /データベース|データ移行|スキーマ|一意制約|インデックス|クエリ|列(?:追加|変更|削除)|テーブル設計|マイグレーション|データ整合性|外部キー|主キー|正規化|ER図|\b(?:db|sql|database|migrations?|ddl|postgres(?:ql)?|mysql|dataverse|sqlite|rdbms)\b|(?:DB|SQL)(?:設計|選定|移行)/iu.test(goal)
}

function select(engine, s, issue, metrics) {
  if (!object(s) || !names(s.requires) || !list(s.candidates) || !text(s.rationale) ||
      !s.candidates.every(c => object(c) && text(c.engine) && names(c.capabilities)) ||
      !names(s.candidates.map(c => c.engine)))
    return issue('DATA_OPTIONS','blocked','必要な能力、候補ごとの対応能力、採用理由を確認してください。')
  const comparison = s.candidates.map(c => ({engine:c.engine, missing:s.requires.filter(r => !c.capabilities.includes(r))}))
  metrics.comparison = comparison
  const choice = comparison.find(c => c.engine === engine)
  if (!choice) issue('DATA_CHOICE','blocked','採用対象が候補の一覧にありません。')
  else if (choice.missing.length) issue('DATA_CAPABILITY','fail','採用対象に不足する条件　'+choice.missing.join('、'))
}

function model(m, issue, metrics) {
  if (!object(m) || !list(m.entities) || !Array.isArray(m.relations))
    return issue('DATA_MODEL','blocked','エンティティと関連の定義が必要です。')
  const entities = new Map()
  for (const e of m.entities) {
    if (!object(e) || !text(e.name) || !text(e.owner) || !object(e.columns) ||
        !Object.keys(e.columns).every(k => text(k) && text(e.columns[k])) ||
        !names(e.primary) || !Array.isArray(e.unique) || !e.unique.every(names))
      return issue('DATA_ENTITY','blocked','所有者、列の型、主キー、一意キーの定義を確認してください。')
    if (entities.has(e.name)) return issue('DATA_DUPLICATE_ENTITY','fail','重複したエンティティ　'+e.name)
    for (const key of [e.primary,...e.unique]) {
      if (!key.every(k => Object.hasOwn(e.columns,k))) issue('DATA_KEY','fail',e.name+' のキーに存在しない列があります。')
    }
    entities.set(e.name,e)
  }
  metrics.entities = entities.size
  metrics.relations = m.relations.length
  for (const r of m.relations) {
    if (!object(r) || !text(r.child) || !text(r.parent) || !names(r.columns) || !names(r.references) ||
        !['one','many'].includes(r.childrenPerParent))
      return issue('DATA_RELATION','blocked','関連には参照元、参照先、双方の列、親ごとの子の多重度を指定してください。')
    const parent=entities.get(r.parent), child=entities.get(r.child)
    const label=r.child+' → '+r.parent
    if (!parent || !child || r.columns.length!==r.references.length ||
        !r.columns.every(k=>Object.hasOwn(child.columns,k)) || !r.references.every(k=>Object.hasOwn(parent.columns,k))) {
      issue('DATA_FK','fail',label+' の参照列またはエンティティが不正です。')
      continue
    }
    if (![parent.primary,...parent.unique].some(k=>same(k,r.references))) issue('DATA_PARENT_KEY','fail',label+' の参照先が一意キーと一致しません。')
    if (!r.columns.every((k,i)=>child.columns[k]===parent.columns[r.references[i]])) issue('DATA_FK_TYPE','fail',label+' の論理型が一致しません。')
    const single = [child.primary,...child.unique].some(k=>k.every(col=>r.columns.includes(col)))
    if ((r.childrenPerParent==='one') !== single) issue('DATA_CARDINALITY','fail',label+' の多重度と子の一意制約が矛盾します。')
  }
}

function integrity(i,issue) {
  if (!object(i) || !count(i.orphans) || !count(i.duplicates) || !count(i.concurrentAttempts) ||
      i.concurrentAttempts<2 || !count(i.accepted) || !count(i.persisted) || !count(i.forbiddenWrites))
    return issue('DATA_INTEGRITY','blocked','同一キーへの同時登録と権限拒否後の残存件数を確認してください。')
  if (i.orphans || i.duplicates || i.forbiddenWrites || i.accepted!==1 || i.persisted!==1)
    issue('DATA_CONSISTENCY','fail','重複、孤立、越権更新、または同一キーへの登録結果に異常があります。')
}

function migration(m,issue,metrics) {
  if (m?.state==='unknown') return issue('DATA_APPLY_UNKNOWN','unknown','適用結果が不明です。再適用前に現在のバージョンと履歴を照合してください。')
  if (!object(m) || m.state!=='complete' || !['expand','backfill','contract','offline'].includes(m.stage) ||
      !count(m.legacyClients) || !duration(m.lockMs) || !duration(m.lockBudgetMs) ||
      !count(m.beforeRows) || !count(m.afterRows) || !digest(m.beforeDigest) || !digest(m.afterDigest) ||
      typeof m.destructive!=='boolean' || typeof m.resumeVerified!=='boolean')
    return issue('DATA_MIGRATION','blocked','移行段階、旧版利用、ロック、比較対象行と内容の照合、再開試験が不足しています。')
  metrics.lockMs=m.lockMs
  if ((m.destructive && ['expand','backfill'].includes(m.stage)) || (m.legacyClients && ['contract','offline'].includes(m.stage)))
    issue('DATA_BREAKING_CHANGE','fail','移行段階または旧版の存在と破壊的変更が両立しません。')
  if (m.legacyClients && m.legacyRoundTrip!==true)
    issue('DATA_COMPAT',m.legacyRoundTrip===false?'fail':'blocked','旧版の読み書き互換性を実証できません。')
  if (m.lockMs>m.lockBudgetMs) issue('DATA_LOCK','fail','ロック時間が予算を超えました。')
  if (m.beforeRows!==m.afterRows || m.beforeDigest!==m.afterDigest)
    issue('DATA_RECONCILE','fail','移行前後の対象件数または正規化した内容が異なります。')
  if (!m.resumeVerified) issue('DATA_RESUME','fail','中断後の再開試験に失敗しました。')
}

function performance(p,issue,metrics) {
  if (!list(p) || !names(p.map(q=>q?.id))) return issue('DATA_QUERIES','blocked','代表クエリの一意な識別子が必要です。')
  metrics.queries=[]
  for (const q of p) {
    if (!text(q.plan) || !count(q.rows) || !count(q.minRows) || !count(q.minSamples) || q.minSamples<1 ||
        !duration(q.p95BudgetMs) || !list(q.samplesMs) || !q.samplesMs.every(duration) ||
        q.rows<q.minRows || q.samplesMs.length<q.minSamples) {
      issue('DATA_SAMPLE','blocked',q.id+' の実行計画、データ量、計測数、予算を確認してください。')
      continue
    }
    const sorted=q.samplesMs.slice().sort((a,b)=>a-b)
    const p95Ms=sorted[Math.ceil(sorted.length*0.95)-1]
    metrics.queries.push({id:q.id,p95Ms,samples:sorted.length,rows:q.rows})
    if (p95Ms>q.p95BudgetMs) issue('DATA_P95','fail',q.id+' の95パーセンタイルが予算を超えました。')
  }
}

export function assess(input) {
  const findings=[], metrics={areas:[]}
  const issue=(code,severity,message)=>findings.push({code,severity,message})
  if (!object(input) || !text(input.engine) || !areas.some(k=>Object.hasOwn(input,k))) {
    issue('DATA_INPUT','blocked','対象エンジンと確認対象が必要です。')
    return {findings,metrics}
  }
  metrics.areas=areas.filter(k=>Object.hasOwn(input,k))
  const allowed=['engine','version','observedEngine','observedVersion',...areas]
  if (Object.keys(input).some(k=>!allowed.includes(k))) issue('DATA_FIELD','blocked','未知の検証項目があります。')
  if (metrics.areas.some(k=>!['selection','model'].includes(k)) &&
      (input.engine!==input.observedEngine || !text(input.version) || input.version!==input.observedVersion))
    issue('DATA_ENGINE','blocked','対象と同じエンジン・バージョンでの観測が必要です。')
  if ('selection' in input) select(input.engine,input.selection,issue,metrics)
  if ('model' in input) model(input.model,issue,metrics)
  if ('integrity' in input) integrity(input.integrity,issue)
  if ('migration' in input) migration(input.migration,issue,metrics)
  if ('performance' in input) performance(input.performance,issue,metrics)
  return {findings,metrics}
}
