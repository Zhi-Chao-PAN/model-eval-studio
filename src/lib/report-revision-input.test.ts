import assert from 'node:assert/strict'
import { test } from 'node:test'
import { manualRevisionInput } from './report-revision-input'

test('a manual edit carries only the submitted content fields', () => {
  assert.deepEqual(manualRevisionInput.parse({
    qualityComment: '只改一项', version: 9, source: 'AI_GENERATED', editedById: 'fixture-editor',
    parentReportId: 'fixture-parent', verificationSummary: 'fixture evidence',
  }), { qualityComment: '只改一项' })
})

test('omitting a trajectory differs from explicitly clearing it', () => {
  assert.deepEqual(manualRevisionInput.parse({}), {})
  for (const empty of [null, '', '  ']) {
    const change = manualRevisionInput.parse({ trajectoryAnalysis: empty, editNote: empty })
    assert.equal(change.trajectoryAnalysis, '未提供轨迹截图。')
    assert.equal(change.editNote, undefined)
  }
  assert.equal(manualRevisionInput.parse({ editNote: '  说明  ' }).editNote, '说明')
  assert.equal(manualRevisionInput.parse({ editNote: '字'.repeat(501) }).editNote?.length, 500)
})

test('required report fields reject explicit blanks and never coerce other types', () => {
  for (const field of ['productFeedback', 'overallComment', 'efficiencyComment', 'qualityComment']) {
    for (const value of [null, '', ' \t ', 5, {}]) {
      assert.equal(manualRevisionInput.safeParse({ [field]: value }).success, false)
    }
  }
  for (const field of ['overallScore', 'efficiencyScore', 'qualityScore']) {
    for (const value of [null, '', '8', Number.NaN, Infinity, -Infinity]) {
      assert.equal(manualRevisionInput.safeParse({ [field]: value }).success, false)
    }
  }
})
