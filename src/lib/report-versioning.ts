/**
 * 报告版本管理：版本号分配、生成快照、修订记录
 */

import { Prisma, type EvaluationRubric, type ModelReport, type ReportRevisionSubmission, type Task } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createHash } from 'crypto'
import { clampDbText, clampRequiredText, DB_TEXT_LIMITS } from '@/lib/utils'
import { validateScores } from '@/lib/score-validation'
import { CodingReviewError, createCodingReview, hasCodingReview, reviseCodingReview, type ReviewBinding } from '@/lib/coding-review'
import { getDefaultRubric, parseDimensions } from '@/lib/rubric-templates'

export type ReportSource = 'AI_GENERATED' | 'AI_ADJUSTED' | 'MANUAL'

export function reportReviewBinding(report: Pick<ModelReport, 'id' | 'version' | 'parentReportId'>): ReviewBinding {
  return { reportId: report.id, reportVersion: report.version, parentReportId: report.parentReportId }
}

// Task edits and insertion of the first rubric (via its FK) must be ordered
// against the review. An existing rubric is locked until the child is saved.
export async function lockCodingReviewBasis(tx: Prisma.TransactionClient, taskModelId: string) {
  const [task] = await tx.$queryRaw<Pick<Task, 'id' | 'title' | 'description' | 'category' | 'requirementType'>[]>`
    SELECT t."id", t."title", t."description", t."category", t."requirementType"
    FROM "Task" t JOIN "TaskModel" m ON m."taskId" = t."id"
    WHERE m."id" = ${taskModelId} FOR UPDATE OF t
  `
  if (!task) throw new CodingReviewError('任务已变更，请刷新后再评审。', 409)
  const [saved] = await tx.$queryRaw<Pick<EvaluationRubric, 'templateType' | 'dimensionsJson' | 'overallFormula'>[]>`
    SELECT "templateType", "dimensionsJson", "overallFormula" FROM "EvaluationRubric"
    WHERE "taskId" = ${task.id} FOR SHARE
  `
  const rubric = saved
    ? { templateType: saved.templateType, dimensions: parseDimensions(saved.dimensionsJson), overallFormula: saved.overallFormula || '' }
    : getDefaultRubric(task.category || task.requirementType)
  return { task, rubric }
}

export async function findReviewParentVersion(parentReportId: string | null, taskModelId: string): Promise<number | null> {
  if (!parentReportId) return null
  const parent = await prisma.modelReport.findFirst({ where: { id: parentReportId, taskModelId }, select: { version: true } })
  return parent?.version ?? null
}

export function reportResponseConfig(config: string | null): string | null {
  if (!config) return config
  try {
    const fields = JSON.parse(config)
    if (!fields || typeof fields !== 'object' || !Object.hasOwn(fields, 'codingReview')) return config
    delete fields.codingReview
    return Object.keys(fields).length ? JSON.stringify(fields) : null
  } catch {
    // An unreadable value cannot safely be returned as an unfiltered string.
    return null
  }
}

export interface ReportGenerationSnapshot {
  taskTitle: string
  taskDescription?: string | null
  taskBackground?: string | null
  hardMetrics?: unknown | null
  processTextHash?: string
  processTextLength?: number
  artifactAnalysisSignature?: string | null
  artifactCount?: number
  verificationSummary?: string | null
  verificationEvidenceSignature?: string | null
  generatedAt: string
  aiModel?: string
  aiProvider?: string
  tokenInput?: number
  tokenOutput?: number
  durationMs?: number
}

export interface ReportGenerationConfig {
  rubricTemplateType?: string
  rubricDimensionsJson?: string
  rubricOverallFormula?: string | null
  taskType?: string
}

/** 为 model 分配下一个报告版本号 */
export async function getNextReportVersion(taskModelId: string): Promise<number> {
  const maxVersion = await prisma.modelReport.aggregate({
    where: { taskModelId },
    _max: { version: true },
  })
  return (maxVersion._max.version || 0) + 1
}

/** Prisma 唯一约束冲突错误码（见 https://www.prisma.io/docs/reference/api-reference/error-reference#p2002） */
export function isUniqueConstraintError(err: unknown): boolean {
  return !!err && typeof err === 'object' && 'code' in err && err.code === 'P2002'
}

export function isReportVersionConflict(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false
  const target = err.meta?.target
  return Array.isArray(target) && target.includes('taskModelId') && target.includes('version')
}

export class ReportRevisionError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message)
  }
}

// Call only after observing a report for a model of this task.
export function completeScoredTask(taskId: string, db: Prisma.TransactionClient = prisma) {
  return db.task.updateMany({
    where: {
      id: taskId, status: { in: ['DRAFT', 'IN_PROGRESS'] },
      models: { some: {}, every: { reports: { some: {} } } },
    },
    data: { status: 'COMPLETED' },
  })
}

export type Submission = Pick<ReportRevisionSubmission, 'id' | 'payloadHash'>
type RevisionScope = { editedById: string; taskModelId: string; parentReportId: string | null }

export function identifyRevisionSubmission(
  key: string | null, scope: RevisionScope, changes: Record<string, unknown>,
): Submission | undefined {
  if (key === null) return undefined
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(key)) {
    throw new ReportRevisionError('Idempotency-Key 应为 1–128 位字母、数字、点、下划线或连字符', 400)
  }
  const scopeAndKey = [scope.editedById, scope.taskModelId, scope.parentReportId, key]
  // Sort at each depth so reordered scoring inputs match. Flat patches retain
  // the exact encoding used by submissions saved before structured revisions.
  const canonicalPatch = JSON.stringify(changes, (_key, value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
  return {
    id: createHash('sha256').update(JSON.stringify(scopeAndKey)).digest('hex'),
    payloadHash: createHash('sha256').update(canonicalPatch).digest('hex'),
  }
}

export async function findSubmittedReport(submission: Submission, scope: RevisionScope) {
  const prior = await prisma.reportRevisionSubmission.findUnique({
    where: { id: submission.id }, include: { report: true },
  })
  if (!prior) return null
  const { report } = prior
  if (report.taskModelId !== scope.taskModelId || report.editedById !== scope.editedById
    || report.parentReportId !== scope.parentReportId || report.source !== 'MANUAL'
    || (scope.parentReportId === null && report.version !== 1)) {
    throw new ReportRevisionError('已保存的提交与当前报告不匹配，请核对版本历史。', 409)
  }
  if (prior.payloadHash !== submission.payloadHash) {
    throw new ReportRevisionError('此提交标识已用于其他报告内容', 409)
  }
  return prior.report
}

function revisedComment(change: string | undefined, original: string): string {
  return change === undefined ? original : clampRequiredText(change, DB_TEXT_LIMITS.COMMENT)
}

/** 生成文本内容的 SHA-256 哈希（用于快照摘要） */
export function hashContent(content: string | null | undefined): string | undefined {
  if (!content) return undefined
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

/** 构建生成依据快照 */
export function buildGenerationSnapshot(opts: {
  task: { title: string; description?: string | null; backgroundUsed?: string | null }
  model: {
    hardMetricsJson?: string | null
    processText?: string | null
    artifactAnalysisJson?: string | null
    verificationScreenshotUrls?: string | null
    verificationSummary?: string | null
  }
  artifactCount?: number
  aiModel?: string
  aiProvider?: string
  tokenInput?: number
  tokenOutput?: number
  durationMs?: number
}): string {
  const snapshot: ReportGenerationSnapshot = {
    taskTitle: opts.task.title,
    taskDescription: opts.task.description,
    taskBackground: opts.task.backgroundUsed,
    hardMetrics: opts.model.hardMetricsJson
      ? safeJsonParse(opts.model.hardMetricsJson)
      : null,
    processTextHash: hashContent(opts.model.processText),
    processTextLength: opts.model.processText?.length || 0,
    artifactAnalysisSignature: extractArtifactSignature(opts.model.artifactAnalysisJson),
    artifactCount: opts.artifactCount,
    verificationSummary: opts.model.verificationSummary,
    verificationEvidenceSignature: hashContent(opts.model.verificationScreenshotUrls),
    generatedAt: new Date().toISOString(),
    aiModel: opts.aiModel,
    aiProvider: opts.aiProvider,
    tokenInput: opts.tokenInput,
    tokenOutput: opts.tokenOutput,
    durationMs: opts.durationMs,
  }
  return JSON.stringify(snapshot)
}

/** 构建生成配置快照 */
export function buildGenerationConfig(opts: {
  rubric?: { templateType: string; dimensionsJson: string; overallFormula?: string | null } | null
  taskType?: string
}): string {
  const config: ReportGenerationConfig = {
    rubricTemplateType: opts.rubric?.templateType,
    rubricDimensionsJson: opts.rubric?.dimensionsJson,
    rubricOverallFormula: opts.rubric?.overallFormula,
    taskType: opts.taskType,
  }
  return JSON.stringify(config)
}

function safeJsonParse(str: string | null | undefined): unknown {
  if (!str) return null
  try {
    return JSON.parse(str)
  } catch {
    return null
  }
}

function extractArtifactSignature(json: string | null | undefined): string | null {
  if (!json) return null
  const parsed = safeJsonParse(json)
  if (parsed && typeof parsed === 'object') {
    const sig = (parsed as Record<string, unknown>).artifactSignature
    if (typeof sig === 'string') return sig
  }
  return null
}

/**
 * 创建报告修订版（基于已有版本创建新版本）。
 * 用于人工修订、AI 调整等场景。
 */
export async function createReportRevision(opts: {
  taskModelId: string
  parentReportId: string
  source: ReportSource
  editedById?: string
  editNote?: string
  overrideReason?: string
  codingReview?: unknown
  productFeedback?: string
  overallScore?: number
  overallComment?: string
  efficiencyScore?: number
  efficiencyComment?: string
  qualityScore?: number
  qualityComment?: string
  trajectoryAnalysis?: string
  verificationScreenshotUrls?: string | null
  verificationSummary?: string | null
  generationSnapshot?: string
  generationConfig?: string
  submission?: Submission
}): Promise<ModelReport> {
  const parent = await prisma.modelReport.findFirst({
    where: { id: opts.parentReportId, taskModelId: opts.taskModelId },
    select: {
      id: true,
      version: true,
      source: true,
      parentReportId: true,
      // Prisma cannot decode a stored NaN. A supplied replacement needs no read of that score.
      overallScore: opts.overallScore === undefined,
      efficiencyScore: opts.efficiencyScore === undefined,
      qualityScore: opts.qualityScore === undefined,
      productFeedback: true,
      overallComment: true,
      efficiencyComment: true,
      qualityComment: true,
      trajectoryAnalysis: true,
      verificationScreenshotUrls: true,
      verificationSummary: true,
      generationSnapshot: true,
      generationConfig: true,
    },
  }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2023') {
      throw new ReportRevisionError('父版数据无法读取，请提交修正后的评分', 400)
    }
    throw error
  })
  if (!parent) throw new ReportRevisionError('报告不存在', 404)

  const { submission } = opts
  const scope = { editedById: opts.editedById ?? '', taskModelId: opts.taskModelId, parentReportId: opts.parentReportId }
  if (submission) {
    const previous = await findSubmittedReport(submission, scope)
    if (previous) return previous
  }

  const inheritReview = opts.source === 'MANUAL' && parent.source === 'MANUAL' && hasCodingReview(parent.generationConfig)
  const freshReview = opts.codingReview !== undefined
  if (freshReview && (opts.source !== 'MANUAL' || parent.source !== 'AI_GENERATED' || parent.version !== 1
    || parent.parentReportId !== null || hasCodingReview(parent.generationConfig))) {
    throw new ReportRevisionError('独立录入评分项须选择没有结构化评分依据的 AI 首评。', 400)
  }
  if (opts.overrideReason !== undefined && !inheritReview) {
    if (freshReview) throw new ReportRevisionError('本次逐项复核的调整理由应随评分项提交。', 400)
    throw new ReportRevisionError('只有具备结构化评分依据的人工报告才能保存综合分调整理由。', 400)
  }
  // Fetch the original score for structured overrides only. A corrected legacy NaN still skips that column.
  const parentOverall = inheritReview && opts.overallScore !== undefined
    ? (await prisma.modelReport.findUniqueOrThrow({ where: { id: parent.id }, select: { overallScore: true } })).overallScore
    : parent.overallScore
  const previousVersion = inheritReview ? await findReviewParentVersion(parent.parentReportId, opts.taskModelId) : null

  const scores = {
    overallScore: opts.overallScore === undefined ? parent.overallScore : opts.overallScore,
    efficiencyScore: opts.efficiencyScore === undefined ? parent.efficiencyScore : opts.efficiencyScore,
    qualityScore: opts.qualityScore === undefined ? parent.qualityScore : opts.qualityScore,
  }
  // A legacy parent can already have an invalid score. Only persist a fully valid result.
  const scoreError = validateScores(scores, { required: true })
  if (scoreError) throw new ReportRevisionError(scoreError, 400)
  const config = opts.generationConfig ?? parent.generationConfig
  const inheritedConfig = hasCodingReview(config) ? reportResponseConfig(config) : config

  // 使用事务 + 唯一约束冲突重试（最多 3 次），避免并发写入时 version 重复
  const MAX_RETRIES = 3
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const report = await prisma.$transaction(async tx => {
        const basis = freshReview ? await lockCodingReviewBasis(tx, opts.taskModelId) : null
        const version = await tx.modelReport.aggregate({
          where: { taskModelId: opts.taskModelId },
          _max: { version: true },
        }).then((r) => (r._max.version || 0) + 1)

        const child = await tx.modelReport.create({
          data: {
            taskModelId: opts.taskModelId,
            version,
            source: opts.source,
            parentReportId: opts.parentReportId,
            editedById: opts.editedById || null,
            submission: submission ? { create: submission } : undefined,
            editNote: clampDbText(opts.editNote ?? null, 500),
            productFeedback: revisedComment(opts.productFeedback, parent.productFeedback),
            verificationScreenshotUrls:
              opts.verificationScreenshotUrls !== undefined
                ? opts.verificationScreenshotUrls
                : parent.verificationScreenshotUrls,
            verificationSummary: opts.verificationSummary === undefined
              ? parent.verificationSummary : clampDbText(opts.verificationSummary, DB_TEXT_LIMITS.VERIFICATION),
            ...scores,
            overallComment: revisedComment(opts.overallComment, parent.overallComment),
            efficiencyComment: revisedComment(opts.efficiencyComment, parent.efficiencyComment),
            qualityComment: revisedComment(opts.qualityComment, parent.qualityComment),
            trajectoryAnalysis: opts.trajectoryAnalysis === undefined
              ? parent.trajectoryAnalysis : clampDbText(opts.trajectoryAnalysis, DB_TEXT_LIMITS.ANALYSIS),
            // An independent human review did not run the parent's AI model.
            generationSnapshot: freshReview ? null : opts.generationSnapshot ?? parent.generationSnapshot,
            generationConfig: inheritedConfig,
          },
        })
        if (!basis && !inheritReview) return child
        const generationConfig = basis
          ? createCodingReview(opts.codingReview, basis.task, basis.rubric, child.overallScore, reportReviewBinding(child), parent.version)
          : reviseCodingReview(parent.generationConfig, reportReviewBinding(parent),
            reportReviewBinding(child), parentOverall, child.overallScore, opts.overrideReason, previousVersion)
        if (generationConfig === null) {
          if (opts.overrideReason !== undefined) throw new ReportRevisionError('父版缺少可复算的评分依据。', 400)
          return child
        }
        return tx.modelReport.update({ where: { id: child.id }, data: { generationConfig } })
      })
      return report
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err
      // Another transaction may have committed this submission while we allocated a version.
      if (submission) {
        const winner = await findSubmittedReport(submission, scope)
        if (winner) return winner
      }
      if (attempt === MAX_RETRIES - 1) break
      // 等待随机时间再重试，避免再次冲突
      await new Promise(r => setTimeout(r, 20 + Math.random() * 80))
    }
  }
  throw new ReportRevisionError('报告版本冲突，请重试', 409)
}
