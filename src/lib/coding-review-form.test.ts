import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchesCodingReceipt, readCodingDraft, type CodingDraft } from '../app/tasks/[id]/CodingReviewFields'

test('unanswered cap conditions and blank points must not become a zero or a no', () => {
  const draft: CodingDraft = {
    points: { requirementCompletion: '3', codeQuality: '2', trajectoryQuality: '2' },
    conditions: { coreIncomplete: 'yes', unverifiableWithoutFix: 'yes', offTopic: 'no' },
  }
  assert.equal(readCodingDraft(draft)?.result.suggestedOverall, 4)
  assert.equal(readCodingDraft({ ...draft, conditions: { ...draft.conditions, offTopic: '' } }), null)
  assert.equal(readCodingDraft({ ...draft, points: { ...draft.points, codeQuality: '' } }), null)
})

test('a successful first-report response must acknowledge the same recommendation and override', () => {
  const reason = '合成验收中的调整理由'
  assert.equal(matchesCodingReceipt(undefined, 4, reason), false)
  assert.equal(matchesCodingReceipt({ suggestedOverall: 3, overrideReason: reason }, 4, reason), false)
  assert.equal(matchesCodingReceipt({ suggestedOverall: 4, overrideReason: null }, 4, reason), false)
  assert.equal(matchesCodingReceipt({ suggestedOverall: 4, overrideReason: reason }, 4, reason), true)
  assert.equal(matchesCodingReceipt({ suggestedOverall: 7 }, 7, null), false)
  assert.equal(matchesCodingReceipt({ suggestedOverall: 7, overrideReason: null }, 7, null), true)
})
