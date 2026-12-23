import { NextResponse } from 'next/server'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { requireAuth } from '@/lib/session'
import {
  isAuthenticVerificationEvidence,
  parseVerificationEvidence,
  serializeVerificationEvidence,
  validateVerificationEvidence,
} from '@/lib/verification-evidence'
import { getNextReportVersion, isReportVersionConflict, lockCodingReviewBasis, reportResponseConfig, reportReviewBinding } from '@/lib/report-versioning'
import { CodingReviewError, createCodingReview, getCodingReviewSummary } from '@/lib/coding-review'
import { getTaskAccess, requireAccess } from '@/lib/task-access'
import { clampDbText, clampRequiredText, DB_TEXT_LIMITS, isValidCuid } from '@/lib/utils'
import { validateScores } from '@/lib/score-validation'
import { consumeRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { safeServerError } from '@/lib/api-error'

const missingProductFeedback = '未上传产物效果截图，暂无法填写产物效果反馈。'

function reportAlreadyExists() {
  return NextResponse.json({ error: '该模型已有报告，请刷新后查看或修订。' }, { status: 412 })
}

async function createStructuredFirstReport(input: unknown, data: Prisma.ModelReportUncheckedCreateInput) {
  return prisma.$transaction(async tx => {
    const { task, rubric } = await lockCodingReviewBasis(tx, data.taskModelId)
    const report = await tx.modelReport.create({ data })
    const generationConfig = createCodingReview(input, { title: task.title, description: task.description },
      rubric, report.overallScore, reportReviewBinding(report))
    return tx.modelReport.update({ where: { id: report.id }, data: { generationConfig } })
  })
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; modelId: string }> },
) {
  try {
    const session = await requireAuth()
    if (!session) return NextResponse.json({ error: '未登录' }, { status: 401 })
    const { id, modelId } = await params
    if (!isValidCuid(id) || !isValidCuid(modelId)) {
      return NextResponse.json({ error: '参数格式无效' }, { status: 400 })
    }

    const { access } = await getTaskAccess(id, session)
    const denied = requireAccess(access, 'VIEWER')
    if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status })

    const model = await prisma.taskModel.findFirst({
      where: { id: modelId, taskId: id },
      select: {
        id: true,
        reports: {
          select: {
            id: true,
            version: true,
            source: true,
            overallScore: true,
            efficiencyScore: true,
            qualityScore: true,
            createdAt: true,
          },
          orderBy: { version: 'desc' },
          take: 1,
        },
      },
    })
    if (!model) return NextResponse.json({ error: '模型不存在' }, { status: 404 })

    return NextResponse.json({ report: model.reports[0] || null })
  } catch (err) {
    const { message } = safeServerError(err, 'report-get')
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; modelId: string }> }
) {
  const session = await requireAuth()
  if (!session) return NextResponse.json({ error: '未登录' }, { status: 401 })

  const firstOnly = request.headers.get('If-None-Match') === '*'
  try {
    // Rate limit manual report creation
    const rl = await consumeRateLimit({
      scope: 'report-create',
      identifier: session.userId,
      limit: 30,
      windowMs: 10 * 60_000,
    })
    if (!rl.allowed) return rateLimitResponse(rl)

    const { id, modelId } = await params
    if (!isValidCuid(id) || !isValidCuid(modelId)) {
      return NextResponse.json({ error: '参数格式无效' }, { status: 400 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: '请求内容格式无效' }, { status: 400 })
    }

    const {
      productFeedback,
      verificationScreenshotUrls,
      verificationSummary,
      overallScore,
      overallComment,
      efficiencyScore,
      efficiencyComment,
      qualityScore,
      qualityComment,
      trajectoryAnalysis,
      codingReview,
    } = body as Record<string, unknown>

    const { access } = await getTaskAccess(id, session)
    const denied = requireAccess(access, 'EDITOR')
    if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status })

    const model = await prisma.taskModel.findFirst({
      where: { id: modelId, taskId: id },
      select: {
        id: true,
        verificationScreenshotUrls: firstOnly,
        reports: firstOnly && { select: { id: true }, take: 1 },
      },
    })
    if (!model) return NextResponse.json({ error: '模型不存在' }, { status: 404 })
    if (firstOnly && model.reports.length) return reportAlreadyExists()
    if (codingReview !== undefined && !firstOnly) {
      return NextResponse.json({ error: '结构化评分只能随首版评审提交。' }, { status: 400 })
    }
    if ('overrideReason' in body) {
      return NextResponse.json({ error: '首次评审的综合分调整理由应随结构化评分提交。' }, { status: 400 })
    }

    if (firstOnly && [overallComment, efficiencyComment, qualityComment].some(
      value => typeof value !== 'string' || !value.trim(),
    )) {
      return NextResponse.json({ error: '请填写综合、效率和质量三项评分依据。' }, { status: 400 })
    }

    // Older clients can still send the original manual report payload.
    const asString = (v: unknown): string => {
      if (v == null) return ''
      if (typeof v === 'string') return v
      return String(v)
    }
    let pfText = asString(productFeedback)
    const ocText = asString(overallComment)
    const ecText = asString(efficiencyComment)
    const qcText = asString(qualityComment)
    const taText = trajectoryAnalysis == null ? '' : asString(trajectoryAnalysis)
    const vsText = firstOnly || verificationSummary == null ? null : asString(verificationSummary)

    let storedEvidence: string | null = null
    const rawEvidence = firstOnly ? model.verificationScreenshotUrls : verificationScreenshotUrls
    if (rawEvidence !== undefined && rawEvidence !== null && rawEvidence !== '') {
      if (typeof rawEvidence !== 'string') {
        return NextResponse.json({ error: '验证截图格式无效' }, { status: 400 })
      }
      const parsed = parseVerificationEvidence(rawEvidence)
      const evidence = firstOnly ? parsed.filter(isAuthenticVerificationEvidence) : parsed
      const validationError = validateVerificationEvidence(evidence)
      if (validationError) return NextResponse.json({ error: validationError }, { status: 400 })
      storedEvidence = evidence.length ? serializeVerificationEvidence(evidence) : null
    }
    if (firstOnly) {
      if (storedEvidence && (typeof productFeedback !== 'string' || !pfText.trim() || pfText.trim() === missingProductFeedback)) {
        return NextResponse.json({ error: '请根据已上传的验收截图填写产物效果反馈。' }, { status: 400 })
      }
      if (!storedEvidence) {
        if (pfText.trim() && pfText.trim() !== missingProductFeedback) {
          return NextResponse.json({ error: '请先上传产物效果截图，或留空产物效果反馈。' }, { status: 400 })
        }
        pfText = missingProductFeedback
      }
    }

    // 统一评分校验（综合 1-10 整数步长；效率/质量 1-10 步长 0.5）
    const scoreErr = validateScores({ overallScore, efficiencyScore, qualityScore }, { required: true })
    if (scoreErr) return NextResponse.json({ error: scoreErr }, { status: 400 })

    const version = firstOnly ? 1 : await getNextReportVersion(modelId)

    const data: Prisma.ModelReportUncheckedCreateInput = {
      taskModelId: modelId,
      version,
      source: 'MANUAL',
      editedById: session.userId,
      productFeedback: clampRequiredText(pfText, DB_TEXT_LIMITS.COMMENT),
      verificationScreenshotUrls: storedEvidence,
      verificationSummary: clampDbText(vsText, DB_TEXT_LIMITS.VERIFICATION),
      overallScore: Number(overallScore),
      overallComment: clampRequiredText(ocText, DB_TEXT_LIMITS.COMMENT),
      efficiencyScore: Number(efficiencyScore),
      efficiencyComment: clampRequiredText(ecText, DB_TEXT_LIMITS.COMMENT),
      qualityScore: Number(qualityScore),
      qualityComment: clampRequiredText(qcText, DB_TEXT_LIMITS.COMMENT),
      trajectoryAnalysis: clampDbText(taText || '未提供轨迹截图。', DB_TEXT_LIMITS.ANALYSIS),
    }
    const report = codingReview === undefined
      ? await prisma.modelReport.create({ data })
      : await createStructuredFirstReport(codingReview, data)

    return NextResponse.json({
      report: {
        ...report, generationConfig: reportResponseConfig(report.generationConfig),
        codingReviewSummary: codingReview === undefined ? undefined
          : getCodingReviewSummary(report.generationConfig, reportReviewBinding(report), report.overallScore),
      },
    })
  } catch (err) {
    if (err instanceof CodingReviewError) return NextResponse.json({ error: err.message }, { status: err.status })
    if (firstOnly && isReportVersionConflict(err)) return reportAlreadyExists()
    const { message } = safeServerError(err, 'report-create')
    return NextResponse.json({ error: '保存报告失败：' + message }, { status: 500 })
  }
}
