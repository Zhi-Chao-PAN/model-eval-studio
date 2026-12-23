import assert from 'node:assert/strict'
import test from 'node:test'
import { buildDemoReportTask, evaluateGrowthAnswer, getDemoCases } from './demo-evaluation'

const calculation = { increase: 25, base: 100 }

test('growth-rate verdict requires the submitted calculation, result and percent unit', () => {
  assert.equal(evaluateGrowthAnswer({ calculation, value: 25, unit: '%' }).status, '符合要求')
  for (const [answer, missing] of [
    [{ value: 25, unit: '%' }, '计算过程'],
    [{ calculation, unit: '%' }, '数值'],
    [{ calculation, value: 25 }, '百分比单位'],
  ] as const) {
    const result = evaluateGrowthAnswer(answer)
    assert.equal(result.status, '证据不足')
    assert.ok(result.evidence.includes(missing))
  }
  assert.equal(evaluateGrowthAnswer({ note: '我已经完成计算，结果符合要求。' }).status, '证据不足')
})

test('wrong operands, units or percentages cannot pass on a matching number alone', () => {
  assert.equal(evaluateGrowthAnswer({ calculation: { increase: 125, base: 100 }, value: 25, unit: '%' }).status, '发现错误')
  assert.equal(evaluateGrowthAnswer({ calculation: { increase: 25, base: 125 }, value: 25, unit: '%' }).status, '发现错误')
  assert.equal(evaluateGrowthAnswer({ calculation, value: 25, unit: '元' }).status, '发现错误')
  const wrongPercent = evaluateGrowthAnswer({ value: 125, unit: '%' })
  assert.equal(wrongPercent.status, '发现错误')
  assert.match(wrongPercent.evidence, /100 个百分点/)
})

test('download task uses the same original answers, verdicts and evidence as the demo page', () => {
  const cases = getDemoCases()
  assert.deepEqual(cases.map(({ status }) => status), ['符合要求', '发现错误', '证据不足'])
  const task = buildDemoReportTask()
  assert.deepEqual(task.models.map(model => model.modelCode), ['A', 'B', 'C'])
  for (const [index, model] of task.models.entries()) {
    const item = cases[index]
    const [report] = model.reports
    assert.equal(model.displayName, item.displayName)
    assert.equal(report.overallComment, item.status)
    assert.ok(report.qualityComment.includes(item.answer))
    assert.ok(report.qualityComment.includes(item.evidence))
    assert.deepEqual([report.overallScore, report.qualityScore, report.efficiencyScore], [null, null, null])
  }
  assert.deepEqual(buildDemoReportTask(), task)
})
