// Compare an independently supplied contract with isolated, ordered operation traces.
export function detect({ paths = [], goal = '' } = {}) {
  const source = /(?:^|\/)(?:api|backend|services?|domain|handlers?|controllers?|functions?|integrations?|workers?|jobs?|queues?|webhooks?|use-?cases?|routes?|endpoints?)(?:\/|\.)|(?:^|\/)(?:openapi|swagger|asyncapi)(?:[.-]|$)|(?:service|controller|handler|worker|consumer|producer)\.(?:[cm]?[tj]s|py|go|rs|java|cs|kt)$/i
  return paths.some(p => source.test(p.replaceAll('\\', '/'))) ||
    /api(?:設計|連携|サーバ|の|を|と|で|$)|\b(?:apis?|openapi|asyncapi|backend|webhooks?|endpoints?|idempotenc[ey]|retries|retry|oauth|queue|worker|grpc|graphql|rpc)\b|バックエンド|エンドポイント|外部連携|業務ロジック|状態遷移|認証|認可|権限|非同期|再送|冪等|リトライ|二重送信|重複実行|アプリ開発/i.test(goal)
}

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const text = v => typeof v === 'string' && v.trim().length > 0
const count = n => Number.isSafeInteger(n) && n >= 0
const http = n => Number.isInteger(n) && n >= 100 && n <= 599
const success = n => n >= 200 && n <= 299
const types = new Set(['string', 'number', 'boolean', 'object', 'array', 'integer', 'null'])
const fits = (value, type) => {
  if (type === 'integer') return Number.isSafeInteger(value)
  if (type === 'array') return Array.isArray(value)
  if (type === 'object') return object(value)
  if (type === 'null') return value === null
  return typeof value === type
}
const validApi = v => object(v) && text(v.method) && /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(v.method)
  && text(v.path) && v.path.startsWith('/') && object(v.responseFields)
  && Object.entries(v.responseFields).every(([name,t]) => text(name) && types.has(t))
const validCase = c => object(c) && text(c.id) && text(c.role) && http(c.status)
  && text(c.from) && text(c.to) && count(c.effects) && c.effects <= 1
const validEvent = e => object(e) && ['send','lookup'].includes(e.kind)
  && ['committed','absent','unknown'].includes(e.result) && text(e.key) && text(e.payload)
const validTrace = t => object(t) && text(t.id) && text(t.role) && http(t.status)
  && Array.isArray(t.states) && t.states.length > 0 && t.states.every(text)
  && count(t.writes) && count(t.effects) && Array.isArray(t.events) && t.events.every(validEvent)

function replay(trace, issue, metrics) {
  let last = 'absent'
  let attempts = 0
  const first = trace.events[0]
  for (const event of trace.events) {
    if (event.key !== first.key || event.payload !== first.payload)
      issue('APP_IDEMPOTENCY', 'fail', '同一要求の再送キーまたは内容が変化した')
    if (event.kind === 'send') {
      if (last === 'unknown') issue('APP_BLIND_RETRY', 'fail', '成否不明のまま再送した')
      if (last === 'committed') issue('APP_RESEND', 'fail', '確定後に外部更新を再実行した')
      if (attempts++) metrics.retries++
    } else {
      metrics.lookups++
      if (!attempts) issue('APP_EVENT_ORDER', 'blocked', '先行する送信記録がない')
      if (last === 'committed' && event.result !== 'committed')
        issue('APP_INCONSISTENT_LOOKUP', 'fail', '確定した結果が後続照会と矛盾する')
    }
    last = event.result
  }
  if (last === 'unknown') {
    metrics.unresolved++
    issue('APP_OUTCOME_UNKNOWN', 'unknown', '外部処理が未確定。再送前に同じキーで照会する')
  } else if (trace.effects !== Number(last === 'committed')) {
    issue('APP_EFFECT_TRACE', 'fail', '外部確定記録と保存先で観測した件数が一致しない')
  }
  return last
}

export function assess(input) {
  const findings = []
  const metrics = { cases: 0, evaluated: 0, retries: 0, lookups: 0, unresolved: 0, denied: 0 }
  const report = { findings, metrics }
  const add = (code, severity, message) => findings.push({ code, severity, message })
  const { operation: op, baseline, cases, observations } = input ?? {}
  if (!validApi(op) || (baseline !== undefined && !validApi(baseline))
    || !Array.isArray(op.allowedRoles) || !op.allowedRoles.every(text)
    || !Array.isArray(op.transitions) || !op.transitions.every(x => Array.isArray(x) && x.length === 2 && x.every(text))
    || typeof op.external !== 'boolean' || !Array.isArray(cases) || !cases.length || !cases.every(validCase)
    || new Set(cases.map(c => c.id)).size !== cases.length) {
    add('APP_CONTRACT', 'blocked', '操作定義・旧契約・期待シナリオの形式または一意性を確認する')
    return report
  }
  metrics.cases = cases.length
  if (baseline && (baseline.method !== op.method || baseline.path !== op.path ||
    Object.entries(baseline.responseFields).some(([k,t]) => op.responseFields[k] !== t)))
    add('APP_BREAKING_API', 'fail', '旧クライアントが利用する経路または成功応答の項目・型が変化した')
  const allowed = role => !op.allowedRoles.length || op.allowedRoles.includes(role)
  if (!cases.some(c => allowed(c.role) && success(c.status)))
    add('APP_SUCCESS_COVERAGE', 'blocked', '許可された正常経路が未定義')
  if (op.external && !cases.some(c => allowed(c.role) && success(c.status) && c.effects === 1))
    add('APP_EXTERNAL_COVERAGE', 'blocked', '外部更新が実際に確定する正常経路が未定義')
  if (op.allowedRoles.length && !cases.some(c => !allowed(c.role)))
    add('APP_DENIAL_COVERAGE', 'blocked', '権限不足の検証が未定義')
  if (!Array.isArray(observations) || !observations.every(validTrace)) {
    add('APP_OBSERVATIONS', 'blocked', '状態・更新数・送信履歴を含む観測記録が必要')
    return report
  }
  const byId = new Map(observations.map(t => [t.id,t]))
  if (byId.size !== observations.length || [...byId.keys()].some(id => !cases.some(c => c.id === id)))
    add('APP_TRACE_SET', 'blocked', '重複または未定義の観測IDがある')
  for (const [index,c] of cases.entries()) {
    const issue = (code,severity,message) => add(code, severity, `検証${index + 1}　${message}`)
    const t = byId.get(c.id)
    if (!t || t.role !== c.role) {
      issue('APP_MISSING_CASE', 'blocked', '指定した権限の観測記録がない')
      continue
    }
    metrics.evaluated++
    if (c.status !== t.status) issue('APP_STATUS', 'fail', 'HTTP応答コードが期待と異なる')
    if (success(t.status) && Object.entries(op.responseFields).some(([k,type]) =>
      !object(t.body) || !Object.hasOwn(t.body,k) || !fits(t.body[k],type)))
      issue('APP_RESPONSE', 'fail', '成功応答に必須の項目または型が欠けている')
    if (!allowed(t.role)) {
      metrics.denied++
      if (![401,403,404].includes(t.status) || t.writes || t.effects || t.events.length || t.states.some(s => s !== c.from))
        issue('APP_ACCESS', 'fail', '権限不足で拒否されなかったか、拒否時に業務状態・外部処理が変化した')
    }
    if (t.states[0] !== c.from || t.states.some((to,i) => i > 0 && t.states[i-1] !== to &&
      !op.transitions.some(([a,b]) => a === t.states[i-1] && b === to)))
      issue('APP_TRANSITION', 'fail', '開始状態または遷移が許容範囲外')
    if (new Set(t.states).size > 1 && !t.writes)
      issue('APP_STATE_WRITE', 'fail', '永続状態が変化したのに更新件数がゼロ')
    if (!op.external && (t.events.length || t.effects || c.effects))
      issue('APP_UNEXPECTED_EXTERNAL', 'fail', '外部更新なしの契約で外部処理が発生')
    const uncertain = replay(t, issue, metrics) === 'unknown'
    if (t.effects > c.effects || (!uncertain && t.effects !== c.effects))
      issue('APP_EFFECTS', 'fail', '外部の副作用件数が期待と異なる')
    if (!uncertain && t.states.at(-1) !== c.to)
      issue('APP_FINAL', 'fail', '業務上の完了状態に到達していない')
  }
  if (op.external && !observations.some(t => t.events.some(e => e.kind === 'send' && e.result === 'unknown')))
    add('APP_TIMEOUT_COVERAGE', 'warn', '応答消失時の復旧が未検証')
  return report
}
