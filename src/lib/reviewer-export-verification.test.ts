import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const rule = {
  inputs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], operator: '>=', threshold: 5, yes: 'Y', no: 'N',
  quality: 'max(1,hits)', efficiency: '11-batches', overall: 'round((quality+efficiency)/2)', caps: [],
}
const report = {
  qualityComment: '判定序列：["N","N","N","N","N","Y","Y","Y","Y","Y"]',
  efficiencyComment: '分批记录：[[1,2,3,4,5],[6,7,8,9,10]]',
  qualityScore: 10, efficiencyScore: 9, overallScore: 6,
}

function inspect(spec: object | null, qualityComment = report.qualityComment) {
  const dir = mkdtempSync(join(tmpdir(), 'reviewer-json-'))
  try {
    const file = join(dir, 'only-file.json')
    writeFileSync(file, JSON.stringify({
      task: { title: '独立核对样例', description: spec ? '核验规则：' + JSON.stringify(spec) : '' },
      models: [{ modelCode: 'A', report: { ...report, qualityComment } }],
    }))
    return execFileSync(process.execPath, ['scripts/verify-reviewer-exports.cjs', '--json', file], { encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('single JSON review recalculates a suggestion even when the reported total differs', () => {
  const review = inspect(rule)
  assert.ok(review.includes('质量：规则建议 10，报告记录 10'))
  assert.ok(review.includes('效率：规则建议 9，报告记录 9'))
  assert.ok(review.includes('综合：规则建议 10，报告记录 6（与规则结果不一致，差异原因无法反推）'))
  assert.ok(review.includes('无法由 JSON 确认采用版、最新版本或父子关系'))
})

test('missing rules, unknown caps and incomplete observations do not fall back to reported scores', () => {
  const noRule = inspect(null)
  for (const component of ['质量', '效率', '综合']) assert.ok(noRule.includes(component + '：不可复算'))
  const noItems = inspect(rule, '未附逐行回答')
  assert.ok(noItems.includes('质量：不可复算'))
  assert.ok(noItems.includes('效率：规则建议 9'))
  assert.ok(noItems.includes('综合：不可复算'))
  const unknownCap = inspect({ ...rule, caps: ['待解释的封顶条件'] })
  assert.ok(unknownCap.includes('质量：规则建议 10'))
  assert.ok(unknownCap.includes('综合：不可复算（额外封顶缺失或本工具无法解释）'))
})
