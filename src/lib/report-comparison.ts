import type { ModelReport } from '@prisma/client'
import { getCodingReviewSummary } from './coding-review'
import { isAuthenticVerificationEvidence, parseVerificationEvidence } from './verification-evidence'

const scoreLabels = { overallScore: '综合评分', qualityScore: '产物质量', efficiencyScore: '交付效率' }
const textLabels = {
  overallComment: '综合评价', qualityComment: '产物质量评论', efficiencyComment: '交付效率评论',
  productFeedback: '产物效果反馈', trajectoryAnalysis: '轨迹分析', verificationSummary: '验收摘要',
}

type Version = Pick<ModelReport, 'id' | 'version' | 'parentReportId'>
type SavedReview = Pick<ModelReport, keyof Version | keyof typeof scoreLabels | keyof typeof textLabels
  | 'source' | 'generationConfig' | 'verificationScreenshotUrls'> & { parentVersion: number | null }

export function defaultComparison(selected: Version, choices: Version[]) {
  const parent = choices.find(v => v.id === selected.parentReportId && v.version < selected.version)
  // Branches can skip version numbers. Never infer parentage from the previous number.
  return parent ?? choices.filter(v => v.id !== selected.id).sort((a, b) => b.version - a.version)[0] ?? null
}

function relationship(base: Version, selected: Version) {
  if (selected.parentReportId === base.id && base.version < selected.version) return '基准版是所选版的父版'
  if (base.parentReportId === selected.id && selected.version < base.version) return '所选版是基准版的父版'
  if (selected.parentReportId && selected.parentReportId === base.parentReportId) return '两版基于同一父版'
  return '两版没有直接修订关系'
}

function scoringDecision(report: SavedReview) {
  if (report.source !== 'MANUAL') return null
  return getCodingReviewSummary(report.generationConfig, {
    reportId: report.id, reportVersion: report.version, parentReportId: report.parentReportId,
  }, report.overallScore, report.parentVersion)
}

function screenshots(review: SavedReview) {
  return parseVerificationEvidence(review.verificationScreenshotUrls).filter(isAuthenticVerificationEvidence)
}

/** Only emit saved review fields. No raw screenshots, author, prompt, configuration or live task fallbacks. */
export function compareSavedReports(base: SavedReview, selected: SavedReview) {
  const scores = (Object.keys(scoreLabels) as Array<keyof typeof scoreLabels>).map(key => ({
    label: scoreLabels[key], before: base[key], after: selected[key], delta: selected[key] - base[key],
  }))
  const changes = (Object.keys(textLabels) as Array<keyof typeof textLabels>)
    .filter(key => base[key] !== selected[key])
    .map(key => ({ label: textLabels[key], before: base[key], after: selected[key] }))
  const before = screenshots(base)
  const after = screenshots(selected)
  return {
    base: { id: base.id, version: base.version, decision: scoringDecision(base) },
    selected: { id: selected.id, version: selected.version, decision: scoringDecision(selected) },
    relationship: relationship(base, selected), scores, changes,
    screenshots: { before: before.length, after: after.length, changed: JSON.stringify(before) !== JSON.stringify(after) },
  }
}

export type ReportComparison = ReturnType<typeof compareSavedReports>
