/** Cloud change evidence reducer. Inputs are observations, never commands. */
export function detect({paths = [], goal = ''} = {}) {
  const pathRE = /(?:^|\/)(?:infra(?:structure)?|iac|cdk|cloudformation|terraform|bicep|k8s|helm|iam|cfn)(?:\/|$)|\.(?:bicep(?:param)?|tf(?:vars)?(?:\.json)?|template\.json)$|(?:^|\/)(?:cdk\.json|azure\.ya?ml|serverless\.ya?ml)$/i
  return paths.some(path => pathRE.test(path.replaceAll('\\', '/'))) ||
    /クラウド|基盤構成|可用性|インフラ|月額費用|実行ID|マルチAZ|\b(?:azure|aws|iac|terraform|bicep|cdk|cloudformation|cloud|iam|vpc|vnet|kubernetes)\b/i.test(goal)
}

const present = x => typeof x === 'string' && x.trim().length > 0
const nonnegative = x => Number.isFinite(x) && x >= 0
const positive = x => nonnegative(x) && x > 0
const digest = x => typeof x === 'string' && /^[a-f\d]{64}$/.test(x)
const domains = x => Number.isSafeInteger(x) && x > 0

function checkDesign({architecture:a, cost:c, objectives:o}, report, metrics) {
  if (!present(a?.choice) || !present(a?.rationale) || !domains(a?.failureDomains) ||
      !domains(a?.requiredDomains)) {
    report('CLOUD_DESIGN','blocked','構成案・理由・障害分離数と必要数を明記してください。')
  } else if (a.failureDomains < a.requiredDomains) {
    report('CLOUD_DOMAINS','fail','設計上の障害分離数が必要数を下回ります。')
  }
  if (!/^[A-Z]{3}$/.test(typeof c?.currency === 'string' ? c.currency : '') ||
      !nonnegative(c?.monthlyBudget) || !Array.isArray(c?.items) || !c.items.length ||
      c.items.some(x => !present(x?.name) || !nonnegative(x.monthlyQuantity) || !nonnegative(x.unitPrice))) {
    report('CLOUD_COST_INPUT','blocked','同一通貨で予算と項目ごとの月間数量・単価が必要です。')
  } else {
    const estimate = c.items.reduce((sum, x) => sum + x.monthlyQuantity * x.unitPrice, 0)
    if (!Number.isFinite(estimate) || estimate > Number.MAX_SAFE_INTEGER) {
      report('CLOUD_COST_RANGE','blocked','月額試算が数値範囲を超えています。')
    } else {
      metrics.currency = c.currency
      metrics.estimatedMonthlyCost = estimate
      metrics.budgetHeadroom = c.monthlyBudget - estimate
      if (metrics.budgetHeadroom < -Number.EPSILON * estimate * c.items.length) {
        report('CLOUD_BUDGET','fail','月額試算が予算を超えています。')
      }
    }
  }
  if (!positive(o?.availabilityPct) || o.availabilityPct > 100 || !nonnegative(o?.rtoMinutes) ||
      !nonnegative(o?.rpoMinutes) || !positive(o?.minWindowMinutes)) {
    report('CLOUD_OBJECTIVES','blocked','可用性・最小観測時間・RTO・RPOの目標値が不足しています。')
  }
}

function checkPreview({provider, preview:p}, report, metrics) {
  const azure = provider === 'azure'
  const list = azure ? p?.changes : p?.Changes
  const ready = azure ? p?.status === 'Succeeded' && !p.error :
    p?.Status === 'CREATE_COMPLETE' && p.ExecutionStatus === 'AVAILABLE' && !p.NextToken
  if (!ready || !Array.isArray(list) || !list.length || p.complete !== true ||
      (azure && (p.diagnostics?.length || p.nextLink))) {
    report('CLOUD_PREVIEW_INCOMPLETE','blocked','差分が未完了、空、未展開、または対象外です。全ページと診断情報を照合してください。')
  }
  if (!Array.isArray(list)) return
  metrics.previewResources = list.length
  metrics.destructive = 0
  metrics.unresolved = 0
  for (const [index, row] of list.entries()) {
    const r = azure ? row : row?.ResourceChange
    const id = azure ? r?.resourceId : r?.LogicalResourceId
    const action = azure ? r?.changeType : r?.Action
    const label = '差分 ' + (index + 1)
    if (!present(id)) {
      report('CLOUD_RESOURCE_ID','blocked',label + ' のリソース識別子がありません。')
    }
    const destructive = azure ? action === 'Delete' :
      action === 'Remove' || r?.Replacement === 'True' || r?.Replacement === true ||
      (present(r?.PolicyAction) && /^(?:ReplaceAnd|Delete$)/.test(r.PolicyAction))
    if (destructive) {
      metrics.destructive++
      report('CLOUD_DESTRUCTIVE','fail',label + ' に削除または置換があります。保持・復旧可能な移行計画を確認してください。')
      continue
    }
    const understood = azure ?
      ['Create','Modify','NoChange'].includes(action) && !r.unsupportedReason && !r.unsupportedReasonCode :
      (['Add','Import','SyncWithActual'].includes(action) ||
        (action === 'Modify' && (r?.Replacement === 'False' || r?.Replacement === false))) &&
      !r.ChangeSetId && (r.Replacement === undefined || r.Replacement === false || r.Replacement === 'False')
    if (!understood) {
      metrics.unresolved++
      report('CLOUD_INDETERMINATE','blocked',label + ' の影響が未確定です。未評価・条件付き置換・ネストを確認してください。')
    }
  }
}

function checkObserved({target:t, observation:v, objectives:o}, report, metrics) {
  if (!digest(t?.artifactSha256) || !present(t.environment) || !present(t.executionId) ||
      !['environment','artifactSha256','executionId'].every(key=>t[key] === v?.[key])) {
    report('CLOUD_WRONG_TARGET','blocked','観測対象の環境・成果物・実行IDが対象と一致しません。')
    return
  }
  if (v.applyState === 'unknown' || v.applyState === 'pending') {
    report('CLOUD_APPLY_UNKNOWN','unknown','変更の成否が不明です。再適用前に対象環境を照会してください。')
    return
  }
  if (v.applyState !== 'succeeded') {
    report('CLOUD_NOT_APPLIED',v.applyState === 'failed' ? 'fail' : 'blocked','変更の適用成功を確認できません。')
    return
  }
  if (!positive(v.windowMinutes) || !nonnegative(v.downtimeMinutes) || v.downtimeMinutes > v.windowMinutes ||
      v.windowMinutes < o?.minWindowMinutes) {
    report('CLOUD_WINDOW','blocked','観測時間が不足または不正です。')
  } else {
    metrics.availabilityPct = 100 * (1 - v.downtimeMinutes / v.windowMinutes)
    if (metrics.availabilityPct < o?.availabilityPct) report('CLOUD_SLO','fail','観測期間の稼働率が目標未達です。')
  }
  for (const key of ['rtoMinutes','rpoMinutes']) {
    if (!nonnegative(v[key])) report('CLOUD_RECOVERY','blocked',key + ' の実測値がありません。')
    else if (v[key] > o?.[key]) report('CLOUD_RECOVERY','fail',key + ' が目標を超過しました。')
  }
  const p = v.probes
  if (![p?.allowStatus,p?.denyStatus].every(n => Number.isInteger(n) && n >= 100 && n <= 599) ||
      !Number.isSafeInteger(p?.deniedWrites) || p.deniedWrites < 0 ||
      ![p?.readBackMatches,p?.alertFired].every(value=>typeof value === 'boolean')) {
    report('CLOUD_PROBE_MISSING','blocked','実行IDでの許可・拒否、読戻し、監視発火の記録が不足しています。')
  } else {
    if (p.allowStatus >= 300 || p.allowStatus < 200 || !p.readBackMatches)
      report('CLOUD_FUNCTIONAL','fail','正常経路の成功と保存結果を確認できません。')
    if (p.denyStatus !== 403 || p.deniedWrites !== 0)
      report('CLOUD_AUTHORIZATION','fail','権限のない操作は403かつ更新ゼロが期待値です。')
    if (!p.alertFired) report('CLOUD_MONITOR','fail','試験イベントに対する監視発火を確認できません。')
  }
}

export function assess(input) {
  const findings = []
  const metrics = {}
  const report = (code,severity,message) => findings.push({code,severity,message})
  if (!['azure','aws'].includes(input?.provider) || !['design','preview','postdeploy'].includes(input?.phase)) {
    report('CLOUD_SCOPE','blocked','provider と phase を確認してください。')
    return {findings,metrics}
  }
  metrics.phase = input.phase
  metrics.provider = input.provider
  checkDesign(input,report,metrics)
  if (input.phase !== 'design') checkPreview(input,report,metrics)
  if (input.phase === 'postdeploy') checkObserved(input,report,metrics)
  return {findings,metrics}
}
