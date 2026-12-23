import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireAuth } from '@/lib/session'
import { apiError, safeServerError } from '@/lib/api-error'
import {
  createReportRevision, findReviewParentVersion, identifyRevisionSubmission,
  reportResponseConfig, reportReviewBinding, ReportRevisionError,
} from '@/lib/report-versioning'
import { CodingReviewError, getCodingReviewSummary, hasCodingReview, parseCodingReviewInput } from '@/lib/coding-review'
import { compareSavedReports } from '@/lib/report-comparison'
import { manualRevisionInput } from '@/lib/report-revision-input'
import { getTaskAccess, requireAccess } from '@/lib/task-access'
import { consumeRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { isValidCuid } from '@/lib/utils'

// 获取单条报告详情（含生成依据快照）
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; modelId: string; reportId: string }> },
) {
  try {
    const session = await requireAuth()
    if (!session) return apiError('未登录', 401)
    const { id, modelId, reportId } = await params
    if (!isValidCuid(id) || !isValidCuid(modelId) || !isValidCuid(reportId)) {
      return apiError('参数格式无效', 400)
    }

    const { access } = await getTaskAccess(id, session)
    const denied = requireAccess(access, 'VIEWER')
    if (denied) return apiError(denied.error, denied.status)

    const model = await prisma.taskModel.findFirst({
      where: { id: modelId, taskId: id },
      select: { id: true },
    })
    if (!model) return apiError('模型不存在', 404)

    const targets = new URL(request.url).searchParams.getAll('compareTo')
    if (targets.length) {
      const [baseId] = targets
      if (targets.length !== 1 || !isValidCuid(baseId) || baseId === reportId) {
        return apiError('请选择另一个有效的基准版', 400)
      }
      const rows = await prisma.modelReport.findMany({
        where: { taskModelId: modelId, id: { in: [baseId, reportId] } },
        select: {
          id: true, version: true, parentReportId: true, source: true, generationConfig: true,
          overallScore: true, qualityScore: true, efficiencyScore: true,
          overallComment: true, qualityComment: true, efficiencyComment: true,
          productFeedback: true, trajectoryAnalysis: true, verificationSummary: true, verificationScreenshotUrls: true,
          parentReport: { select: { taskModelId: true, version: true } },
        },
      })
      const reviews = rows.map(row => ({
        ...row, parentVersion: row.parentReport?.taskModelId === modelId ? row.parentReport.version : null,
      }))
      const base = reviews.find(row => row.id === baseId)
      const selected = reviews.find(row => row.id === reportId)
      if (!base || !selected) return apiError('报告不存在', 404)
      return NextResponse.json(compareSavedReports(base, selected), {
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }

    const report = await prisma.modelReport.findFirst({
      where: { id: reportId, taskModelId: modelId },
    })
    if (!report) return apiError('报告不存在', 404)

    let generationSnapshot: unknown = null
    let generationConfig: unknown = null
    try {
      if (report.generationSnapshot) generationSnapshot = JSON.parse(report.generationSnapshot)
      const config = reportResponseConfig(report.generationConfig)
      if (config) generationConfig = JSON.parse(config)
    } catch {
      // 解析失败不影响主流程（快照损坏时继续返回其余字段）
    }

    return NextResponse.json({
      report: {
        ...report, generationSnapshot, generationConfig,
        codingReviewSummary: report.source === 'MANUAL' && hasCodingReview(report.generationConfig)
          ? getCodingReviewSummary(report.generationConfig, reportReviewBinding(report), report.overallScore,
            await findReviewParentVersion(report.parentReportId, modelId))
          : null,
      },
    }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (err) {
    const { message } = safeServerError(err, 'report-detail')
    return apiError(message, 500)
  }
}

// 基于某版本创建人工修订版
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; modelId: string; reportId: string }> },
) {
  try {
    const session = await requireAuth()
    if (!session) return apiError('未登录', 401)

    // Rate limit report revisions
    const rl = await consumeRateLimit({
      scope: 'report-revision',
      identifier: session.userId,
      limit: 30,
      windowMs: 10 * 60_000,
    })
    if (!rl.allowed) return rateLimitResponse(rl)

    const { id, modelId, reportId } = await params
    if (!isValidCuid(id) || !isValidCuid(modelId) || !isValidCuid(reportId)) {
      return apiError('参数格式无效', 400)
    }

    const { access } = await getTaskAccess(id, session)
    const denied = requireAccess(access, 'EDITOR')
    if (denied) return apiError(denied.error, denied.status)

    const model = await prisma.taskModel.findFirst({
      where: { id: modelId, taskId: id },
      select: { id: true },
    })
    if (!model) return apiError('模型不存在', 404)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return apiError('请求内容格式无效', 400)
    }
    const changes = manualRevisionInput.safeParse(body)
    if (!changes.success) return apiError(changes.error.issues[0].message, 400)
    const codingReview = 'codingReview' in body ? parseCodingReviewInput(body.codingReview) : undefined
    const patch = { ...changes.data, codingReview }
    const scope = { taskModelId: modelId, parentReportId: reportId, editedById: session.userId }
    const report = await createReportRevision({
      ...patch,
      ...scope,
      source: 'MANUAL',
      submission: identifyRevisionSubmission(request.headers.get('Idempotency-Key'), scope, patch),
    })

    return NextResponse.json({ report: {
      ...report, generationConfig: reportResponseConfig(report.generationConfig),
      codingReviewSummary: codingReview === undefined ? undefined
        : getCodingReviewSummary(report.generationConfig, reportReviewBinding(report), report.overallScore,
          await findReviewParentVersion(report.parentReportId, modelId)),
    } })
  } catch (err) {
    if (err instanceof ReportRevisionError || err instanceof CodingReviewError) return apiError(err.message, err.status)
    const { message } = safeServerError(err, 'report-revision')
    return apiError('创建修订版失败：' + message, 500)
  }
}
