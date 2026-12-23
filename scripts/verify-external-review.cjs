// Standalone verifier for a single versioned review export. No app, network or database.
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')

// UTF-8 SHA-256 of the entire published CODING v1 rubric, including the score
// guides and wording. Object keys are sorted and array order is preserved.
const RUBRIC_V1 = 'cbfac59fec3cf858171550248db6dfe3b5f0decda94f5fb7d526d33a8a83e07a'
const dimensions = { requirementCompletion: 5, codeQuality: 3, trajectoryQuality: 2 }
const caps = { coreIncomplete: 6, unverifiableWithoutFix: 4, offTopic: 2 }

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonblank(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function sameKeys(a, b) {
  return object(a) && Object.keys(a).length === Object.keys(b).length && Object.keys(b).every(key => Object.hasOwn(a, key))
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (object(value)) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

// Reject unexpected fields before printing data. A valid score does not make
// an accidentally attached internal configuration appropriate for review.
function allowedFields(value, names) {
  if (object(value)) {
    check(Object.keys(value).every(key => names.includes(key)), '外审文件包含未定义字段，请重新导出并核对交付范围')
  }
}

function verify(data) {
  check(data?.format === 'model-eval-studio/external-review' && data.version === 1, '未知的外审文件格式或版本')
  const { report, evidence } = data
  allowedFields(data, ['format', 'version', 'report', 'evidence'])
  allowedFields(report, ['id', 'version', 'parent', 'latestVersion', 'source', 'overallScore', 'qualityScore', 'efficiencyScore'])
  allowedFields(report?.parent, ['id', 'version'])
  if (evidence?.status === 'available') {
    allowedFields(evidence, ['status', 'binding', 'task', 'rule', 'input', 'calculation', 'decision'])
    allowedFields(evidence.binding, ['reportId', 'reportVersion', 'parentReportId', 'parentVersion'])
    allowedFields(evidence.task, ['title', 'prompt'])
    allowedFields(evidence.input, ['points', 'conditions'])
    allowedFields(evidence.calculation, ['rawTotal', 'triggeredCaps', 'cappedTotal', 'roundingApplied', 'suggestedOverall'])
    allowedFields(evidence.decision, ['recordedOverall', 'overrideReason'])
  }
  check(object(report) && nonblank(report.id) && integer(report.version, 1), '报告身份或采用版本缺失/无效')
  check(integer(report.latestVersion, report.version), '最新版本早于采用版本或无效')
  check(report.parent === null || (object(report.parent) && nonblank(report.parent.id)
    && report.parent.id !== report.id && integer(report.parent.version, 1, report.version - 1)), '父报告身份或父版本与采用版不符')
  check(['MANUAL', 'AI_GENERATED', 'AI_ADJUSTED', 'UNKNOWN'].includes(report.source), '报告来源无效')
  check([report.overallScore, report.qualityScore, report.efficiencyScore].every(Number.isFinite), '报告显示分缺失或无效')
  const parent = report.parent === null ? '未记录' : `v${report.parent.version}（${JSON.stringify(report.parent.id)}）`
  console.log(`报告 ${JSON.stringify(report.id)}：采用 v${report.version}，导出时最新 v${report.latestVersion}，父版 ${parent}`)
  check(object(evidence), '缺少外审证据状态')
  if (evidence.status === 'unavailable') {
    check(Object.keys(evidence).length === 2 && evidence.reason === 'no-versioned-inputs', '已保存的证据损坏或不可识别，无法复算')
    console.log('不可复算：此版本没有保存结构化评分依据。不能从报告显示分反推分项、封顶或人工覆盖原因。')
    return 2
  }
  check(evidence.status === 'available', '未知的证据状态')
  check((report.version === 1) === (report.parent === null), '已保存评分依据的版本缺少父版或初版出现父版')
  const { binding, task, rule, input, calculation, decision } = evidence
  check(object(binding) && binding.reportId === report.id && binding.reportVersion === report.version
    && binding.parentReportId === (report.parent?.id ?? null)
    && binding.parentVersion === (report.parent?.version ?? null), '证据与所选报告/版本/父版身份不匹配')
  check(object(task) && nonblank(task.title) && nonblank(task.prompt), '缺少冻结的任务信息')
  check(report.source === 'MANUAL', '评分证据与报告来源不符')
  check(object(rule) && rule.id === 'CODING-5-3-2' && rule.version === 1, '不可复算：缺少规则或未知规则版本')
  check(Object.keys(rule).length === 6, '规则字段与已知 v1 规范不符')
  check(object(rule.rubric) && createHash('sha256').update(canonicalJson(rule.rubric)).digest('hex') === RUBRIC_V1,
    '完整模板与已知的 CODING v1 量表不一致')
  check(rule.aggregation === 'sum-then-min' && rule.rounding === 'none', '求和、封顶或取整规则与 v1 不符')
  check(sameKeys(rule.caps, caps) && Object.entries(caps).every(([key, limit]) => rule.caps[key] === limit), '封顶条件或阈值与 v1 不符')
  check(object(input) && sameKeys(input.points, dimensions) && sameKeys(input.conditions, caps), '分项或封顶条件不完整')

  let raw = 0
  for (const [key, max] of Object.entries(dimensions)) {
    check(integer(input.points[key], 0, max), `${key} 不在 0–${max} 的整数档内`)
    raw += input.points[key]
  }
  const triggered = Object.keys(caps).filter(key => {
    check(typeof input.conditions[key] === 'boolean', `${key} 缺少明确的是/否`)
    return input.conditions[key]
  })
  const suggested = Math.min(raw, ...triggered.map(key => caps[key]))
  check(object(calculation) && calculation.rawTotal === raw, '记录的原始和与逐项相加不符')
  check(JSON.stringify(calculation.triggeredCaps) === JSON.stringify(triggered), '记录的命中封顶与条件不符')
  check(calculation.cappedTotal === suggested && calculation.roundingApplied === false
    && calculation.suggestedOverall === suggested, '记录的封顶、取整状态或建议分与复算不符')
  console.log(`分项：需求完成度 ${input.points.requirementCompletion}/5、代码质量 ${input.points.codeQuality}/3、轨迹质量 ${input.points.trajectoryQuality}/2。原始和 ${raw}。`)
  const applied = triggered.map(key => `${key}≤${caps[key]}`).join('、') || '无'
  console.log(`命中封顶：${applied}。取原始和与所有命中上限的最小值 ${suggested}，整数无需取整。规则建议分 ${suggested}。`)
  check(integer(report.overallScore, 1, 10) && object(decision) && decision.recordedOverall === report.overallScore, '人工最终分无效或报告显示分与冻结决定不一致')
  for (const value of [report.qualityScore, report.efficiencyScore]) {
    check(typeof value === 'number' && value >= 1 && value <= 10 && Number.isInteger(value * 2), '附列的质量/效率分无效')
  }
  if (report.overallScore !== suggested) {
    check(nonblank(decision.overrideReason) && decision.overrideReason.length <= 500, '人工最终分偏离建议分，须有 1–500 字的覆盖理由')
    console.log(`人工覆盖：最终分 ${report.overallScore}，与建议分 ${suggested} 不同。记录理由 ${JSON.stringify(decision.overrideReason)}。`)
  } else {
    check(decision.overrideReason === null, '最终分等于建议分，却记录了覆盖理由')
    console.log(`人工最终分 ${report.overallScore} 与建议分一致。`)
  }
  console.log('质量分和效率分为另列的人工评分。核验通过。文件内部一致性不能证明来源、签名、评分者判断或覆盖理由的真实性。')
  return 0
}

try {
  check(process.argv.length === 3, '用法：node verify-external-review.cjs <报告.json>')
  let data
  try {
    data = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  } catch {
    // Node syntax errors can include verbatim fragments from a confidential file.
    throw new Error('无法读取有效 JSON，请核对文件路径、编码和格式')
  }
  process.exitCode = verify(data)
} catch (error) {
  console.error('核验失败：' + error.message)
  process.exitCode = 1
}
