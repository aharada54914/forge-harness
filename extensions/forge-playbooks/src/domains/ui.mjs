import policy from '../../profiles/dads-policy.json' with { type: 'json' }
import catalog from '../../profiles/dads-components.json' with { type: 'json' }

const rules = new Map(policy.rules.map(r => [r.id, r]))
const fields = {
  button: ['target', 'priority'], link: ['link'],
  'input-text': ['label', 'error', 'announce'], textarea: ['label', 'error', 'announce'],
  table: ['table', 'scroll'], 'file-upload': ['upload'], 'progress-indicator': ['progress'],
  'notification-banner': ['notice'], 'modal-dialog': ['dialog']
}
const list = x => Array.isArray(x) ? x : []
const named = x => typeof x === 'string' && x.trim().length > 0
const record = x => x && typeof x === 'object' && !Array.isArray(x)
const finite = x => Number.isFinite(x) && x > 0

export function detect({ paths = [], goal = '' } = {}) {
  return /画面|アクセシビリティ|フロントエンド|文言|操作性|ボタン|デザインシステム|\b(ui|ux|dads|wcag|accessibility|frontend|a11y|power\s?apps)\b/i.test(goal) ||
    list(paths).some(path => /(?:^|[/\\])(?:screens|components|views|frontend|styles|pages|ui)[/\\]|\.(?:tsx|jsx|vue|svelte|css|scss|html?|msapp|pa\.yaml)$/i.test(path))
}

// Resolve the dependency closure against the bundled, pinned DADS sample catalog.
export function resolveComponents(ids) {
  const result = new Set()
  function visit(id) {
    if (!named(id) || !Object.hasOwn(catalog.dependencies, id)) throw new Error('Unknown DADS component')
    if (result.has(id)) return
    result.add(id)
    catalog.dependencies[id].forEach(visit)
  }
  ids.forEach(visit)
  return [...result]
}

export function contrast(fg, bg) {
  const luminance = hex => {
    const rgb = hex.slice(1).match(/../g).map(x => Number.parseInt(x, 16) / 255)
      .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2]
  }
  if (![fg, bg].every(v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v))) return null
  const [lo, hi] = [luminance(fg), luminance(bg)].sort((a,b) => a-b)
  return (hi + .05) / (lo + .05)
}

export function assess(input) {
  const x = record(input) ? input : {}
  const findings = []
  const issue = (code, message, severity = 'blocked') => findings.push({ code, severity, message })
  const observe = (flag, code, message) => {
    if (flag !== true) issue(code, message, flag === false ? 'fail' : 'blocked')
  }
  if (!['web','native','powerapps'].includes(x.platform) || !named(x.build)) issue('UI_TARGET', '対象のプラットフォームとビルドを指定してください。')
  const flow = record(x.flow) ? x.flow : {}
  if (!named(flow.task) || !named(flow.role) || !named(flow.trace) || flow.build !== x.build ||
      list(flow.path).length < 2 || !flow.path.every(named)) issue('UI_FLOW', '利用者、主作業、画面遷移、対象版の操作記録が必要です。')
  observe(flow.completed, 'UI_TASK', '主作業を最後まで実行し、期待結果を照合してください。')
  observe(flow.order, 'UI_ORDER', '情報の表示順、読み上げ順、操作順の整合を確認してください。')
  if (flow.changesData === true) observe(flow.readBack, 'UI_READBACK', '保存後に再取得して結果を照合してください。')
  else if (flow.changesData !== false) issue('UI_EFFECT', '更新を伴う操作か指定してください。')
  if (!list(x.states).length || !x.states.every(named)) issue('UI_STATES', '対象状態を指定してください。')
  for (const state of new Set(list(x.states).filter(named))) {
    const result = list(flow.states).filter(y => y?.id === state)
    if (!result.length) issue('UI_STATE_MISSING', state + ' の操作を確認してください。')
    for (const r of result) observe(r.passed, 'UI_STATE', state + ' の操作結果を確認してください。')
  }
  let components = []
  if (!Array.isArray(x.components)) issue('UI_COMPONENT_LIST', '対象部品の一覧を指定してください。')
  try { components = resolveComponents(list(x.components)) }
  catch { issue('UI_COMPONENT', 'DADS部品名が不明です。ローカル部品との対応を確認してください。') }
  const required = new Set(['text','body','focus','color','fluid','zoom','spacing'])
  for (const c of components) for (const id of fields[c] ?? []) required.add(id)
  if (typeof x.reading !== 'boolean' || typeof x.boundaries !== 'boolean') issue('UI_PROFILE', '読み物と識別に必要な境界の有無を指定してください。')
  if (x.reading) required.add('leading')
  if (x.boundaries) required.add('boundary')
  const measured = new Set()
  const samples = list(x.web?.samples)
  if (x.platform === 'web') {
    if (x.web?.build !== x.build || !named(x.web?.trace)) issue('UI_WEB_BUILD', 'Web測定の版と記録を確認してください。')
    for (const [index, sample] of samples.entries()) {
      if (!record(sample) || !['text','boundary','target','reading'].includes(sample.kind)) {
        issue('UI_SAMPLE', '測定対象 ' + index + ' を特定できません。')
        continue
      }
      function check(id, value) {
        required.add(id)
        if (finite(value)) measured.add(id)
        const rule = rules.get(id)
        if (!finite(value) || value < rule.min) {
          const observed = finite(value) ? String(value) : '測定不能'
          issue('UI_' + id.toUpperCase(), '#' + index + ' ' + observed + ' / ' + rule.min + ' ' + rule.check,
            !finite(value) ? 'blocked' : id === 'body' ? 'warn' : 'fail')
        }
      }
      if (sample.kind === 'target') {
        check('target', finite(sample.width) && finite(sample.height) ? Math.min(sample.width, sample.height) : null)
      } else if (sample.kind === 'boundary') check('boundary', contrast(sample.fg, sample.bg))
      else {
        check('text', contrast(sample.fg, sample.bg))
        check('body', sample.px)
        if (sample.kind === 'reading') check('leading', finite(sample.linePx) && finite(sample.px) ? sample.linePx / sample.px : null)
      }
    }
    for (const id of required) {
      if (rules.get(id).min && !measured.has(id)) issue('UI_MEASURE', '測定結果が不足しています。' + id)
    }
  }
  // For non-Web targets require platform-specific verification in place of CSS measurements.
  const manual = [...required].filter(id => x.platform !== 'web' || rules.get(id).method !== 'auto')
  for (const id of manual) {
    const rows = list(x.reviews).filter(r => r?.id === id)
    if (!rows.length || rows.some(r=>!named(r.trace) || r.build !== x.build)) issue('UI_REVIEW', id + ' の対象版の証拠が必要です。' + rules.get(id).check)
    for (const row of rows) observe(row.passed, 'UI_REVIEW_' + id.toUpperCase(), rules.get(id).check)
  }
  const devices = list(x.requiredDevices)
  if (!Array.isArray(x.requiredDevices) || !devices.every(named) || (x.platform !== 'web' && !devices.length)) {
    issue('UI_DEVICE_LIST', '対象実機を指定してください。Webで不要な場合のみ空配列を使えます。')
  }
  for (const id of new Set(devices.filter(named))) {
    const rows = list(x.devices).filter(r => r?.id === id && r.physical === true && r.platform === x.platform &&
      r.build === x.build && r.task === flow.task && named(r.os) && named(r.trace))
    if (!rows.length) issue('UI_DEVICE', id + ' で対象版の主作業を実行した実機記録が必要です。')
    for (const row of rows) observe(row.passed, 'UI_DEVICE_TASK', id + ' で主作業を完了できません。')
  }
  return { findings, metrics: { dads:policy.version, components, requiredRules:[...required], reviewRules:manual,
    webSamples:x.platform === 'web' ? samples.length : 0, requiredDevices:devices.length } }
}
