import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

import publishedExport from '../../examples/external-review/coding-v2.json'

const rubric = publishedExport.evidence.rule.rubric

function sample() {
  return {
    format: 'model-eval-studio/external-review', version: 1,
    report: { id: 'report-two', version: 2, parent: { id: 'report-one', version: 1 },
      latestVersion: 3, source: 'MANUAL', overallScore: 4, qualityScore: 8.5, efficiencyScore: 7 },
    evidence: {
      status: 'available',
      binding: { reportId: 'report-two', reportVersion: 2, parentReportId: 'report-one', parentVersion: 1 },
      task: { title: '合成任务', prompt: '核对合成计数。' },
      rule: { id: 'CODING-5-3-2', version: 1, rubric: structuredClone(rubric),
        caps: { coreIncomplete: 6, unverifiableWithoutFix: 4, offTopic: 2 },
        aggregation: 'sum-then-min', rounding: 'none' },
      input: { points: { requirementCompletion: 5, codeQuality: 2, trajectoryQuality: 2 },
        conditions: { coreIncomplete: true, unverifiableWithoutFix: true, offTopic: false } },
      calculation: { rawTotal: 9, triggeredCaps: ['coreIncomplete', 'unverifiableWithoutFix'],
        cappedTotal: 4, roundingApplied: false, suggestedOverall: 4 },
      decision: { recordedOverall: 4, overrideReason: null as string | null },
    },
  }
}

const directory = mkdtempSync(join(tmpdir(), 'external-review-cli-'))
const verifier = resolve('scripts/verify-external-review.cjs')
after(() => rmSync(directory, { recursive: true, force: true }))

function verify(data: unknown, expectedCode: 0 | 1 | 2, expectedText: RegExp) {
  const file = join(directory, 'single-export.json')
  writeFileSync(file, JSON.stringify(data))
  return verifyFile(file, expectedCode, expectedText)
}

function verifyFile(file: string, expectedCode: 0 | 1 | 2, expectedText: RegExp) {
  const result = spawnSync(process.execPath, [verifier, file], { cwd: directory, encoding: 'utf8' })
  if (result.error) throw result.error
  const output = result.stdout + result.stderr
  assert.equal(result.status, expectedCode, output)
  assert.match(output, expectedText)
  return output
}

test('CLI verifies the complete browser-downloaded example', () => {
  const file = resolve('examples/external-review/coding-v2.json')
  const out = verifyFile(file, 0, /人工覆盖：最终分 3，与建议分 4 不同/)
  assert.match(out, /原始和 7/)
  assert.match(out, /采用 v2，导出时最新 v2，父版 v1/)
})

test('CLI recalculates multiple caps and shows historical, latest and parent versions', () => {
  const data = sample()
  const out = verify(data, 0, /原始和 9/)
  assert.match(out, /采用 v2，导出时最新 v3，父版 v1/)
  assert.match(out, /coreIncomplete≤6、unverifiableWithoutFix≤4/)
  assert.match(out, /规则建议分 4/)
  data.evidence.input.conditions.offTopic = true
  data.evidence.calculation.triggeredCaps.push('offTopic')
  data.evidence.calculation.cappedTotal = data.evidence.calculation.suggestedOverall = 2
  data.report.overallScore = data.evidence.decision.recordedOverall = 2
  verify(data, 0, /规则建议分 2/)
})

test('CLI preserves a raw zero even below active caps and distinguishes a documented override', () => {
  const data = sample()
  data.evidence.input.points = { requirementCompletion: 0, codeQuality: 0, trajectoryQuality: 0 }
  data.evidence.calculation.rawTotal = data.evidence.calculation.cappedTotal = data.evidence.calculation.suggestedOverall = 0
  data.report.overallScore = data.evidence.decision.recordedOverall = 1
  verify(data, 1, /覆盖理由/)
  data.evidence.decision.overrideReason = '报告量表最低为一分。'
  const out = verify(data, 0, /人工覆盖：最终分 1，与建议分 0 不同/)
  assert.match(out, /文件内部一致性不能证明来源/)
  data.report.overallScore = data.evidence.decision.recordedOverall = 0
  verify(data, 1, /人工最终分无效/)
})

test('CLI sums full uncapped points with no rounding, accepting JSON object key reordering', () => {
  const data = sample()
  data.evidence.input.points.codeQuality = 3
  data.evidence.input.conditions = { coreIncomplete: false, unverifiableWithoutFix: false, offTopic: false }
  data.evidence.calculation = { rawTotal: 10, triggeredCaps: [], cappedTotal: 10, roundingApplied: false, suggestedOverall: 10 }
  data.report.overallScore = data.evidence.decision.recordedOverall = 10
  const { rule } = data.evidence
  rule.rubric = { overallFormula: rubric.overallFormula, dimensions: rubric.dimensions, templateType: rubric.templateType }
  verify(data, 0, /命中封顶：无。.*规则建议分 10/)
})

test('CLI rejects unrecognized or incomplete rules, including altered score band text', () => {
  const data = sample()
  verify({ ...data, version: 2 }, 1, /文件格式或版本/)
  verify({ ...data, evidence: { ...data.evidence, rule: undefined } }, 1, /缺少规则/)
  const { rule } = data.evidence
  for (const altered of [
    { ...rule, version: 2 }, { ...rule, rounding: 'floor' }, { ...rule, caps: { ...rule.caps, offTopic: 6 } },
    { ...rule, minimum: 1 },
  ]) {
    verify({ ...data, evidence: { ...data.evidence, rule: altered } }, 1, /核验失败/)
  }
  rule.rubric.dimensions[0].scoreGuide[0] = '另一规则'
  verify(data, 1, /完整模板/)
})

test('CLI rejects absent or invalid per-item inputs and altered calculation outputs', () => {
  const data = sample()
  const { input, calculation } = data.evidence
  for (const points of [{}, { ...input.points, codeQuality: 2.5 }, { ...input.points, trajectoryQuality: 3 }]) {
    verify({ ...data, evidence: { ...data.evidence, input: { ...input, points } } }, 1, /分项或封顶条件|整数档/)
  }
  const conditions = { ...input.conditions, coreIncomplete: 'false' }
  verify({ ...data, evidence: { ...data.evidence, input: { ...input, conditions } } }, 1, /是\/否/)
  for (const altered of [
    { ...calculation, rawTotal: 7 }, { ...calculation, triggeredCaps: ['unverifiableWithoutFix', 'coreIncomplete'] },
    { ...calculation, cappedTotal: 5 }, { ...calculation, roundingApplied: true }, { ...calculation, suggestedOverall: 8 },
  ]) {
    verify({ ...data, evidence: { ...data.evidence, calculation: altered } }, 1, /核验失败/)
  }
})

test('CLI rejects mismatched report, version, parent and unsubstantiated final score', () => {
  const data = sample()
  const { binding } = data.evidence
  const initial = { ...data, report: { ...data.report, version: 1, parent: null },
    evidence: { ...data.evidence, binding: { ...binding, reportVersion: 1, parentReportId: null, parentVersion: null } } }
  verify(initial, 0, /采用 v1，导出时最新 v3，父版 未记录/)
  const parentless = { ...data, report: { ...data.report, parent: null },
    evidence: { ...data.evidence, binding: { ...binding, parentReportId: null, parentVersion: null } } }
  verify(parentless, 1, /缺少父版/)
  verify({ ...parentless, evidence: { status: 'unavailable', reason: 'no-versioned-inputs' } }, 2, /不可复算/)
  verify({ ...data, evidence: { ...data.evidence, task: { title: '合成任务', prompt: ' ' } } }, 1, /冻结的任务信息/)
  for (const other of [
    { ...binding, reportId: 'unrelated' }, { ...binding, reportVersion: 1 }, { ...binding, parentReportId: null },
  ]) {
    verify({ ...data, evidence: { ...data.evidence, binding: other } }, 1, /身份不匹配/)
  }
  verify({ ...data, report: { ...data.report, latestVersion: 1 } }, 1, /最新版本/)
  const later = { ...data, report: { ...data.report, version: 3, parent: { id: 'report-one', version: 2 } },
    evidence: { ...data.evidence, binding: { ...binding, reportVersion: 3 } } }
  verify(later, 1, /身份不匹配/)
  verify({ ...data, report: { ...data.report, parent: { id: 'report-one', version: 2 } } }, 1, /父版本/)
  verify({ ...data, report: { ...data.report, source: 'AI_GENERATED' } }, 1, /来源不符/)
  verify({ ...data, report: { ...data.report, overallScore: 6 } }, 1, /显示分与冻结决定不一致/)
  data.evidence.decision.overrideReason = '没有修改综合分'
  verify(data, 1, /等于建议分/)
  data.report.overallScore = data.evidence.decision.recordedOverall = 6
  data.evidence.decision.overrideReason = ' '
  verify(data, 1, /覆盖理由/)
})

test('CLI distinguishes legitimate legacy evidence gaps from damaged or unknown evidence', () => {
  const data = sample()
  for (const source of ['MANUAL', 'AI_GENERATED', 'AI_ADJUSTED', 'UNKNOWN']) {
    const report = { ...data.report, version: 1, parent: null, source }
    const out = verify({ ...data, report, evidence: { status: 'unavailable', reason: 'no-versioned-inputs' } }, 2, /不可复算/)
    assert.doesNotMatch(out, /核验通过/)
  }
  verify({ ...data, evidence: { status: 'unavailable', reason: 'invalid-evidence' } }, 1, /已保存的证据损坏/)
  verify({ ...data, evidence: { ...data.evidence, status: 'unavailable', reason: 'no-versioned-inputs' } }, 1, /已保存的证据损坏/)
  verify({ ...data, evidence: { status: 'unknown' } }, 1, /未知的证据状态/)
})

test('CLI refuses unexpected internal fields before printing the review, including nested fields', () => {
  const data = sample()
  for (const section of [data, data.report, data.report.parent, data.evidence, data.evidence.binding,
    data.evidence.task, data.evidence.input, data.evidence.calculation, data.evidence.decision]) {
    Object.assign(section, { internal: 'private-marker' })
    const out = verify(data, 1, /未定义字段/)
    assert.doesNotMatch(out, /private-marker|核验通过|report-two/)
    Reflect.deleteProperty(section, 'internal')
  }
})

test('CLI does not print a malformed file fragment on JSON syntax errors', () => {
  const file = join(directory, 'malformed-export.json')
  writeFileSync(file, 'private-marker-invalid-json')
  assert.doesNotMatch(verifyFile(file, 1, /无法读取有效 JSON/), /private-marker/)
})
