import { CODING_RUBRIC_V1 } from './coding-rubric-v1'

const maxima = { requirementCompletion: 5, codeQuality: 3, trajectoryQuality: 2 } as const
const caps = { coreIncomplete: 6, unverifiableWithoutFix: 4, offTopic: 2 } as const
export type CodingPoints = Record<keyof typeof maxima, number>
export type CodingConditions = Record<keyof typeof caps, boolean>
export type ReviewBinding = { reportId: string; reportVersion: number; parentReportId: string | null }

export class CodingReviewError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) { super(message) }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameJson(v, b[i]))
  if (!object(a) || !object(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameJson(a[k], b[k]))
}

export function isCanonicalCodingRubric(rubric: unknown): boolean {
  return sameJson(rubric, CODING_RUBRIC_V1)
}

function readInputs(points: unknown, conditions: unknown) {
  if (!object(points) || !object(conditions)) throw new CodingReviewError('请逐项评分并判断每个封顶条件。')
  const validatedPoints = {} as CodingPoints
  const validatedConditions = {} as CodingConditions
  for (const key of Object.keys(maxima) as Array<keyof CodingPoints>) {
    const value = points[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > maxima[key]) {
      throw new CodingReviewError('逐项评分须为对应评分档位内的整数。')
    }
    validatedPoints[key] = value
  }
  for (const key of Object.keys(caps) as Array<keyof CodingConditions>) {
    const value = conditions[key]
    if (typeof value !== 'boolean') throw new CodingReviewError('请逐一确认三个封顶条件。')
    validatedConditions[key] = value
  }
  if (!sameJson(points, validatedPoints) || !sameJson(conditions, validatedConditions)) {
    throw new CodingReviewError('含有此版本规则未定义的评分输入。')
  }
  return { points: validatedPoints, conditions: validatedConditions }
}

export function calculateCodingReview(points: CodingPoints, conditions: CodingConditions) {
  const rawTotal = points.requirementCompletion + points.codeQuality + points.trajectoryQuality
  const triggeredCaps = (Object.keys(caps) as Array<keyof CodingConditions>).filter(key => conditions[key])
  const cappedTotal = Math.min(rawTotal, ...triggeredCaps.map(key => caps[key]))
  return { rawTotal, triggeredCaps, cappedTotal, roundingApplied: false as const, suggestedOverall: cappedTotal }
}

function decision(recordedOverall: number, suggested: number, reason: unknown) {
  if (!Number.isInteger(recordedOverall) || recordedOverall < 1 || recordedOverall > 10) {
    throw new CodingReviewError('报告综合分须为 1 至 10 的整数。')
  }
  if (reason != null && typeof reason !== 'string') throw new CodingReviewError('人工调整理由须为文本。')
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (text.length > 500) throw new CodingReviewError('人工调整理由最多 500 字。')
  if (recordedOverall !== suggested && !text) throw new CodingReviewError('人工综合分与建议分不同，请填写本次调整理由。')
  if (recordedOverall === suggested && text) throw new CodingReviewError('人工综合分等于建议分，请移除调整理由。')
  return { recordedOverall, overrideReason: text || null }
}

export const CODING_REVIEW_RULE_V1 = {
  id: 'CODING-5-3-2', version: 1, rubric: CODING_RUBRIC_V1, caps,
  aggregation: 'sum-then-min', rounding: 'none',
} as const

function makeEvidence(binding: ReviewBinding, task: { title: string; prompt: string },
  input: { points: CodingPoints; conditions: CodingConditions }, recordedOverall: number, reason: unknown, parentVersion: number | null) {
  const calculation = calculateCodingReview(input.points, input.conditions)
  return { status: 'available' as const, binding: { ...binding, parentVersion }, task, rule: CODING_REVIEW_RULE_V1, input, calculation,
    decision: decision(recordedOverall, calculation.suggestedOverall, reason) }
}

export function parseCodingReviewInput(input: unknown) {
  if (!object(input)) throw new CodingReviewError('缺少结构化评分输入。')
  const allowed = ['points', 'conditions', 'expectedPrompt', 'expectedTitle', 'overrideReason']
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new CodingReviewError('含有未定义的评分依据字段。')
  if (typeof input.expectedTitle !== 'string' || typeof input.expectedPrompt !== 'string') {
    throw new CodingReviewError('请提交本次评分所用的任务标题与题面。')
  }
  if (input.overrideReason != null && typeof input.overrideReason !== 'string') throw new CodingReviewError('人工调整理由须为文本。')
  return { ...readInputs(input.points, input.conditions), expectedTitle: input.expectedTitle, expectedPrompt: input.expectedPrompt,
    overrideReason: typeof input.overrideReason === 'string' ? input.overrideReason.trim() || null : null }
}

export function createCodingReview(input: unknown, task: { title: string; description: string | null },
  rubric: unknown, recordedOverall: number, binding: ReviewBinding, parentVersion: number | null = null): string {
  const review = parseCodingReviewInput(input)
  if (!isCanonicalCodingRubric(rubric)) throw new CodingReviewError('当前评分标准与 Coding 5+3+2 完整预设不一致，请重新核对。', 409)
  if (task.description !== review.expectedPrompt || task.title !== review.expectedTitle) {
    throw new CodingReviewError('题面已变化，请重新打开任务并核对后评分。', 409)
  }
  if (!task.description?.trim() || !task.title.trim()) throw new CodingReviewError('完整的任务标题与题面为必填项。')
  if (parentVersion === null
    ? binding.reportVersion !== 1 || binding.parentReportId !== null
    : !binding.parentReportId || !Number.isSafeInteger(parentVersion) || parentVersion < 1 || parentVersion >= binding.reportVersion) {
    throw new CodingReviewError('评分依据与报告版本不匹配。')
  }
  const values = { points: review.points, conditions: review.conditions }
  return JSON.stringify({ codingReview: makeEvidence(binding, { title: task.title, prompt: task.description },
    values, recordedOverall, review.overrideReason, parentVersion) })
}

function configObject(config: string | null) {
  if (!config) return null
  try {
    const data: unknown = JSON.parse(config)
    return object(data) ? data : null
  } catch { return null }
}

export function hasCodingReview(config: string | null) {
  const data = configObject(config)
  return data !== null && Object.hasOwn(data, 'codingReview')
}

type Unavailable = { status: 'unavailable'; reason: 'no-versioned-inputs' | 'invalid-evidence' }

function readEvidence(config: string | null, binding: ReviewBinding, recordedOverall: number, expectedParentVersion?: number | null): ReturnType<typeof makeEvidence> | Unavailable {
  const data = configObject(config)
  if (config !== null && !data) return { status: 'unavailable', reason: 'invalid-evidence' }
  if (!data || !Object.hasOwn(data, 'codingReview')) return { status: 'unavailable', reason: 'no-versioned-inputs' }
  const raw = data.codingReview
  const invalid = { status: 'unavailable', reason: 'invalid-evidence' } as const
  if ((binding.reportVersion === 1) !== (binding.parentReportId === null)) return invalid
  if (!object(raw) || !object(raw.binding) || !object(raw.task) || !object(raw.input) || !object(raw.decision)
    || typeof raw.task.title !== 'string' || !raw.task.title.trim()
    || typeof raw.task.prompt !== 'string' || !raw.task.prompt.trim()) return invalid
  const parentVersion = raw.binding.parentVersion
  if (parentVersion !== null && (typeof parentVersion !== 'number' || !Number.isSafeInteger(parentVersion)
    || parentVersion < 1 || parentVersion >= binding.reportVersion)) return invalid
  if ((parentVersion === null) !== (binding.parentReportId === null)
    || (expectedParentVersion !== undefined && parentVersion !== expectedParentVersion)) return invalid
  try {
    const input = readInputs(raw.input.points, raw.input.conditions)
    // Rebuild the public projection and compare it with the stored snapshot. In particular,
    // reading the same model's current template or exporting arbitrary config keys is unsafe here.
    const expected = makeEvidence(binding, { title: raw.task.title, prompt: raw.task.prompt }, input, recordedOverall, raw.decision.overrideReason, parentVersion)
    return sameJson(raw, expected) ? expected : invalid
  } catch { return invalid }
}

export function getCodingReviewSummary(config: string | null, binding: ReviewBinding, recordedOverall: number,
  expectedParentVersion?: number | null) {
  const evidence = readEvidence(config, binding, recordedOverall, expectedParentVersion)
  return evidence.status === 'available'
    ? { suggestedOverall: evidence.calculation.suggestedOverall, overrideReason: evidence.decision.overrideReason }
    : null
}

export function reviseCodingReview(parentConfig: string | null, parentBinding: ReviewBinding, childBinding: ReviewBinding,
  parentOverall: number, recordedOverall: number, overrideReason: unknown, expectedParentVersion?: number | null): string | null {
  const evidence = readEvidence(parentConfig, parentBinding, parentOverall, expectedParentVersion)
  if (evidence.status !== 'available') {
    if (evidence.reason === 'invalid-evidence') throw new CodingReviewError('父版本评分依据不完整或不匹配。', 409)
    if (overrideReason != null) throw new CodingReviewError('这份报告没有可供调整的规则建议分。')
    return null
  }
  if (childBinding.parentReportId !== parentBinding.reportId || childBinding.reportVersion <= parentBinding.reportVersion) {
    throw new CodingReviewError('评分依据与所选父版不匹配。', 409)
  }
  if (recordedOverall === parentOverall && overrideReason != null) throw new CodingReviewError('未更改综合分，保留父版调整理由。')
  const reason = recordedOverall === parentOverall ? evidence.decision.overrideReason : overrideReason
  return JSON.stringify({ codingReview: makeEvidence(childBinding, evidence.task, evidence.input, recordedOverall, reason, parentBinding.reportVersion) })
}

type ReportMetadata = {
  id: string; version: number; parent: { id: string; version: number } | null; latestVersion: number
  source: string; overallScore: number; qualityScore: number; efficiencyScore: number; invalidParent?: boolean
}

export function buildExternalReview(metadata: ReportMetadata, config: string | null) {
  const { id, version, latestVersion, overallScore, qualityScore, efficiencyScore } = metadata
  const source = ['MANUAL', 'AI_GENERATED', 'AI_ADJUSTED'].includes(metadata.source) ? metadata.source : 'UNKNOWN'
  const parent = metadata.parent ? { id: metadata.parent.id, version: metadata.parent.version } : null
  const report = { id, version, parent, latestVersion, source, overallScore, qualityScore, efficiencyScore }
  const binding = { reportId: id, reportVersion: version, parentReportId: parent?.id ?? null }
  let evidence: ReturnType<typeof readEvidence>
  if (metadata.invalidParent || (source !== 'MANUAL' && hasCodingReview(config))) {
    evidence = { status: 'unavailable', reason: 'invalid-evidence' }
  } else {
    evidence = readEvidence(config, binding, overallScore, parent?.version ?? null)
  }
  return { format: 'model-eval-studio/external-review', version: 1, report, evidence }
}
