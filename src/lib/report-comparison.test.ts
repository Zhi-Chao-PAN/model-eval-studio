import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareSavedReports, defaultComparison } from './report-comparison'
import { createCodingReview } from './coding-review'
import { CODING_RUBRIC_V1 } from './coding-rubric-v1'

const base = {
  id: 'one', version: 1, parentReportId: null, parentVersion: null, source: 'AI_GENERATED',
  overallScore: 8, qualityScore: 7.5, efficiencyScore: 9, generationConfig: null,
  overallComment: '综合', qualityComment: '原评语', efficiencyComment: '效率',
  productFeedback: '反馈', trajectoryAnalysis: null, verificationSummary: null, verificationScreenshotUrls: null,
}
const branch = { ...base, id: 'two', version: 2, parentReportId: 'one', parentVersion: 1 }
const selected = { ...branch, id: 'three', version: 3, qualityScore: 7, qualityComment: '新评语' }

test('choose the actual parent across branches and the latest alternative for a root', () => {
  const versions = Object.freeze([branch, base, selected])
  assert.equal(defaultComparison(selected, [...versions]), base)
  assert.equal(defaultComparison(base, [...versions]), selected)
  assert.equal(defaultComparison(base, [base]), null)
  assert.equal(defaultComparison(selected, [branch, selected]), branch)
  assert.match(compareSavedReports(branch, selected).relationship, /同一父版/)
  assert.match(compareSavedReports(base, selected).relationship, /基准版是所选版的父版/)
  assert.match(compareSavedReports(selected, base).relationship, /所选版是基准版的父版/)
})

test('signed half-points and saved text changes follow the chosen comparison direction', () => {
  const result = compareSavedReports(base, selected)
  assert.deepEqual(result.scores.map(row => row.delta), [0, -0.5, 0])
  assert.deepEqual(result.changes, [{ label: '产物质量评论', before: '原评语', after: '新评语' }])
  const reversed = compareSavedReports(selected, base)
  assert.equal(reversed.scores[1].delta, 0.5)
  assert.equal(reversed.changes[0].before, '新评语')
  assert.deepEqual(compareSavedReports(base, branch).changes, [])
})

test('replacing an image with the same size changes the comparison without disclosing its body', () => {
  function image(payload: string) {
    return JSON.stringify([{ id: 'synthetic', name: 'private', source: 'tester_upload', dataUrl: 'data:image/png;base64,' + payload }])
  }
  const result = compareSavedReports({ ...base, verificationScreenshotUrls: image('AAAA') },
    { ...branch, verificationScreenshotUrls: image('BBBB') })
  assert.deepEqual(result.screenshots, { before: 1, after: 1, changed: true })
  assert.doesNotMatch(JSON.stringify(result), /base64|private|synthetic/)
})

test('compare only validated saved decisions, keeping the frozen prompt and config private', () => {
  const generationConfig = createCodingReview({
    points: { requirementCompletion: 4, codeQuality: 3, trajectoryQuality: 1 },
    conditions: { coreIncomplete: true, offTopic: false, unverifiableWithoutFix: false },
    expectedTitle: 'private title', expectedPrompt: 'private prompt', overrideReason: '申请复核',
  }, { title: 'private title', description: 'private prompt' }, CODING_RUBRIC_V1, 8,
  { reportId: selected.id, reportVersion: selected.version, parentReportId: base.id }, 1)
  const manual = { ...selected, generationConfig, source: 'MANUAL' }
  const result = compareSavedReports(base, manual)
  assert.deepEqual(result.selected.decision, { suggestedOverall: 6, overrideReason: '申请复核' })
  assert.doesNotMatch(JSON.stringify(result), /private|generationConfig|coreIncomplete/)
  assert.equal(compareSavedReports(base, { ...manual, parentVersion: 2 }).selected.decision, null)
  assert.equal(compareSavedReports(base, { ...manual, overallScore: 7 }).selected.decision, null)
})
