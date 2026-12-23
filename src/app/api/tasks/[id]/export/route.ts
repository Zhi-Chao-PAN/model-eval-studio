import type { Task, TaskModel, ModelReport } from '@prisma/client'
import { NextResponse } from 'next/server'
import JSZip from 'jszip'
import { prisma } from '@/lib/prisma'
import { requireAuth } from '@/lib/session'
import { logAudit } from '@/lib/audit'
import { apiError, safeServerError } from '@/lib/api-error'
import { getTaskAccess, requireAccess } from '@/lib/task-access'
import { consumeRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { contentDisposition } from '@/lib/download-filename'
import { buildMarkdownPayload, formatIntegerScore, formatHalfScore, formatReportVersion } from '@/lib/markdown-export'
import { buildExternalReview } from '@/lib/coding-review'
import { isValidCuid } from '@/lib/utils'

export const runtime = 'nodejs'

type ExportReport = Pick<ModelReport, 'id' | 'createdAt' | 'productFeedback' | 'verificationSummary' | 'efficiencyScore' | 'efficiencyComment' | 'qualityScore' | 'qualityComment' | 'overallScore' | 'overallComment' | 'trajectoryAnalysis'>
type ExportTask = Pick<Task, 'id' | 'title' | 'description' | 'requirementType' | 'status' | 'currentStep' | 'createdAt' | 'updatedAt'> & { models: (Pick<TaskModel, 'id' | 'modelCode' | 'displayName' | 'hardMetricsJson'> & { reports: ExportReport[] })[] }
type SubmissionTask = { models?: { modelCode: string; displayName?: string | null; reports?: (Partial<Omit<ModelReport, 'createdAt' | 'updatedAt' | 'productFeedback'>> & { productFeedback?: string | null })[] }[] }

type ExportFormat = 'zip' | 'json' | 'csv' | 'md' | 'submission-md' | 'external-review'

function resolveFormat(searchParams: URLSearchParams): ExportFormat {
  // A request for external review must never fall through to a broader export.
  if (searchParams.getAll('format').some(format => format.toLowerCase() === 'external-review')) return 'external-review'
  const raw = (searchParams.get('format') || 'zip').toLowerCase()
  // Submission scope: either the explicit `format=submission-md` alias or
  // `format=md&scope=submission` — both produce the lightweight per-model
  // 5-module payload suitable for pasting into the external platform form.
  const scope = (searchParams.get('scope') || '').toLowerCase()
  if (scope === 'submission') return 'submission-md'
  if (raw === 'json') return 'json'
  if (raw === 'csv') return 'csv'
  if (raw === 'md' || raw === 'markdown') return 'md'
  if (raw === 'submission-md' || raw === 'submission') return 'submission-md'
  return 'zip'
}

/**
 * Build a "submission" markdown: only the model name + the five required
 * modules (产品效果反馈 / 交付效率 / 产物质量 / 综合评价 / 轨迹分析), so it can
 * be pasted into the external evaluation platform form without extra context.
 *
 * Intentionally omits: task title, task description, export time, scoring
 * overview table, generationSnapshot, verificationSummary, system notes,
 * debug info, and any raw model "think" content.
 */
export function buildSubmissionMarkdownPayload<T extends SubmissionTask>(task: T): string {
  const lines: string[] = []
  for (const model of task.models || []) {
    const report = model.reports?.[0]
    const modelName = model.displayName || model.modelCode
    lines.push(`## ${modelName}`)
    lines.push('')
    if (!report) {
      lines.push('*暂无评估报告*')
      lines.push('')
      continue
    }
    lines.push(`### ${SUBMISSION_SECTION_TITLES.product}`)
    lines.push('')
    lines.push(report.productFeedback || MISSING_PRODUCT_FEEDBACK)
    lines.push('')

    lines.push(`### ${SUBMISSION_SECTION_TITLES.efficiency}`)
    lines.push('')
    lines.push(`评分：${formatHalfScore(report.efficiencyScore)}/10`)
    lines.push('')
    lines.push(report.efficiencyComment || '（暂无）')
    lines.push('')

    lines.push(`### ${SUBMISSION_SECTION_TITLES.quality}`)
    lines.push('')
    lines.push(`评分：${formatHalfScore(report.qualityScore)}/10`)
    lines.push('')
    lines.push(report.qualityComment || '（暂无）')
    lines.push('')

    lines.push(`### ${SUBMISSION_SECTION_TITLES.overall}`)
    lines.push('')
    lines.push(`评分：${formatIntegerScore(report.overallScore)}/10`)
    lines.push('')
    lines.push(report.overallComment || '（暂无）')
    lines.push('')

    lines.push(`### ${SUBMISSION_SECTION_TITLES.trajectory}`)
    lines.push('')
    lines.push(report.trajectoryAnalysis || MISSING_TRAJECTORY_PLACEHOLDER)
    lines.push('')
  }
  return lines.join('\n').trimEnd() + '\n'
}

export const SUBMISSION_SECTION_TITLES = {
  product: '产物效果反馈',
  efficiency: '交付效率',
  quality: '产物质量',
  overall: '综合评价',
  trajectory: '轨迹分析',
} as const

export const MISSING_PRODUCT_FEEDBACK = '未上传产物效果截图，暂无法填写产物效果反馈。'
export const MISSING_TRAJECTORY_PLACEHOLDER = '未提供轨迹截图。'

function buildReportText(modelCode: string, report: ExportReport): string {
  return `====================================
评估对象：${modelCode}
====================================

【产物效果反馈】
${report.productFeedback || '（暂无）'}


【模型交付效率是否符合预期？】
评分：${formatHalfScore(report.efficiencyScore)} / 10
评论：
${report.efficiencyComment || '（暂无）'}


【模型的产物质量怎么样】
评分：${formatHalfScore(report.qualityScore)} / 10
评论：
${report.qualityComment || '（暂无）'}


【模型的综合表现怎么样】
评分：${formatIntegerScore(report.overallScore)} / 10
评论：
${report.overallComment || '（暂无）'}


【轨迹分析】
${report.trajectoryAnalysis || '未提供轨迹截图。'}
`
}

/**
 * 构建完整 JSON 导出结构：任务信息 + 所有模型 + 最新报告 + 硬指标
 */
function buildJsonPayload(task: ExportTask) {
  return {
    task: {
      id: task.id,
      title: task.title,
      description: task.description,
      requirementType: task.requirementType,
      status: task.status,
      currentStep: task.currentStep,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    },
    exportedAt: new Date().toISOString(),
    models: task.models.map((model) => {
      const report = model.reports?.[0] || null
      return {
        id: model.id,
        modelCode: model.modelCode,
        displayName: model.displayName,
        hardMetrics: model.hardMetricsJson ? safeJsonParse(model.hardMetricsJson) : null,
        report: report ? {
          id: report.id,
          createdAt: report.createdAt,
          productFeedback: report.productFeedback,
          verificationSummary: report.verificationSummary,
          efficiencyScore: report.efficiencyScore,
          efficiencyComment: report.efficiencyComment,
          qualityScore: report.qualityScore,
          qualityComment: report.qualityComment,
          overallScore: report.overallScore,
          overallComment: report.overallComment,
          trajectoryAnalysis: report.trajectoryAnalysis,
        } : null,
      }
    }),
  }
}

function safeJsonParse(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}

/**
 * 构建 CSV 横向对比表：每个模型一行，包含各项评分和关键信息
 */
function buildCsvPayload(task: ExportTask): string {
  const headers = [
    '模型编码',
    '显示名称',
    '综合评分',
    '效率评分',
    '质量评分',
    '综合评语',
    '效率评语',
    '质量评语',
    '产物效果反馈',
    '轨迹分析',
    '报告生成时间',
  ]

  const rows = task.models.map((model) => {
    const report = model.reports?.[0] || null
    return [
      model.modelCode || '',
      model.displayName || '',
      report ? formatIntegerScore(report.overallScore) : '-',
      report ? formatHalfScore(report.efficiencyScore) : '-',
      report ? formatHalfScore(report.qualityScore) : '-',
      report ? (report.overallComment || '') : '',
      report ? (report.efficiencyComment || '') : '',
      report ? (report.qualityComment || '') : '',
      report ? (report.productFeedback || '') : '',
      report ? (report.trajectoryAnalysis || '') : '',
      report ? report.createdAt : '',
    ].map(csvEscape)
  })

  return [headers.map(csvEscape).join(','), ...rows.map((r: string[]) => r.join(','))].join('\n')
}

function csvEscape(value: unknown): string {
  if (value == null) return ''
  const str = String(value)
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function sanitizeFilename(name: string): string {
  // 去除文件名中的非法字符，保留中文、字母、数字、下划线、短横线
  const sanitized = name.replace(/[\\/:*?"<>|\s]+/g, '_')
  return Array.from(sanitized).slice(0, 80).join('') || 'task-export'
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const query = new URL(request.url).searchParams
  const format = resolveFormat(query)
  const response = await exportTask(request, params, query, format)
  // A grant, revocation or logout can change the result for the identical download URL.
  if (format === 'external-review') response.headers.set('Cache-Control', 'private, no-store')
  return response
}

async function exportTask(request: Request, params: Promise<{ id: string }>, query: URLSearchParams, format: ExportFormat) {
  const startedAt = Date.now()
  let auditStatus: 'success' | 'error' = 'error'
  let auditError: string | null = null
  let modelCount = 0
  let taskTitle = ''
  let taskId: string | null = null
  let userId: string | null = null

  try {
  const session = await requireAuth()
  if (!session) return apiError('未登录', 401)
  userId = session.userId
  const { id } = await params
  if (!isValidCuid(id)) return apiError('任务 ID 无效', 400)
  taskId = id

  // Export builds a ZIP in memory and serializes all task data; moderate
  // rate limit to prevent CPU/memory abuse.
  const rl = await consumeRateLimit({
    scope: 'task-export',
    identifier: session.userId,
    limit: 20,
    windowMs: 10 * 60_000,
  })
  if (!rl.allowed) return rateLimitResponse(rl)

  const { access } = await getTaskAccess(id, session)
  const denied = requireAccess(access, 'VIEWER')
  if (denied) {
    auditError = denied.error
    return apiError(denied.error, denied.status)
  }

  const modelId = query.get('modelId')
  const reportId = query.get('reportId')
  if (format === 'external-review') {
    if (!isValidCuid(modelId) || !isValidCuid(reportId) || query.has('scope') ||
        ['format', 'modelId', 'reportId'].some(key => query.getAll(key).length !== 1)) {
      auditError = '外审导出需要单独的格式、模型 ID 和报告 ID'
      return apiError(auditError, 400)
    }
    const modelScope = { taskModelId: modelId, taskModel: { taskId: id } }
    const [report, latest] = await prisma.$transaction([
      prisma.modelReport.findFirst({
        where: { id: reportId, ...modelScope },
        select: {
          id: true, version: true, source: true, generationConfig: true,
          overallScore: true, qualityScore: true, efficiencyScore: true,
          parentReportId: true,
          parentReport: { where: modelScope, select: { id: true, version: true } },
        },
      }),
      prisma.modelReport.aggregate({ where: modelScope, _max: { version: true } }),
    ], { isolationLevel: 'RepeatableRead' })
    if (!report || latest._max.version === null) {
      auditError = '所选报告不存在'
      return apiError(auditError, 404)
    }
    const payload = buildExternalReview({
      id: report.id, version: report.version, parent: report.parentReport, latestVersion: latest._max.version,
      source: report.source, overallScore: report.overallScore, qualityScore: report.qualityScore,
      efficiencyScore: report.efficiencyScore, invalidParent: report.parentReportId !== null && !report.parentReport,
    }, report.generationConfig)
    modelCount = 1
    auditStatus = 'success'
    return new NextResponse(JSON.stringify(payload, null, 2), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': contentDisposition(`external-review-v${report.version}.json`),
      },
    })
  }
  if (modelId !== null || reportId !== null) {
    if (format !== 'md' || !isValidCuid(modelId) || !isValidCuid(reportId)) {
      auditError = '导出指定版本需要完整 Markdown 格式及有效的模型和报告 ID'
      return apiError(auditError, 400)
    }
  }

  const taskQuery = prisma.task.findUnique({
    where: { id },
    select: {
      id: true,
      title: true,
      description: true,
      requirementType: true,
      status: true,
      currentStep: true,
      createdAt: true,
      updatedAt: true,
      models: {
        ...(modelId ? { where: { id: modelId } } : {}),
        select: {
          id: true,
          modelCode: true,
          displayName: true,
          hardMetricsJson: true,
          reports: {
            ...(reportId ? { where: { id: reportId } } : {}),
            select: {
              id: true,
              version: true,
              source: true,
              parentReport: format === 'md' && {
                where: { taskModel: { taskId: id } },
                select: { version: true, taskModelId: true },
              },
              createdAt: true,
              productFeedback: true,
              verificationSummary: true,
              efficiencyScore: true,
              efficiencyComment: true,
              qualityScore: true,
              qualityComment: true,
              overallScore: true,
              overallComment: true,
              trajectoryAnalysis: true,
            },
            orderBy: { version: 'desc' },
            take: 1,
          },
        },
        orderBy: { createdAt: 'asc' },
      },
    },
  })
  // Read the chosen revision and the same model's maximum version from one snapshot.
  const [task, latestForSelection] = modelId && reportId
    ? await prisma.$transaction([
        taskQuery,
        prisma.modelReport.aggregate({
          where: { taskModelId: modelId, taskModel: { taskId: id } },
          _max: { version: true },
        }),
      ], { isolationLevel: 'RepeatableRead' })
    : [await taskQuery, null]
  if (!task) {
    auditError = '任务不存在'
    return apiError('任务不存在', 404)
  }

  const selectedModel = task.models[0]
  const selectedReport = selectedModel?.reports[0]
  if (reportId && !selectedReport) {
    auditError = '所选报告不存在'
    return apiError(auditError, 404)
  }

  taskTitle = task.title
  modelCount = task.models.length
  const baseFilename = sanitizeFilename(task.title)
  auditStatus = 'success'

  if (format === 'json') {
    const payload = buildJsonPayload(task)
    return new NextResponse(JSON.stringify(payload, null, 2), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': contentDisposition(`${baseFilename}.json`),
      },
    })
  }

  if (format === 'csv') {
    const csv = buildCsvPayload(task)
    // 添加 BOM 以便 Excel 正确识别 UTF-8 中文
    const bomCsv = '\uFEFF' + csv
    return new NextResponse(bomCsv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': contentDisposition(`${baseFilename}.csv`),
      },
    })
  }

  if (format === 'md') {
    const models = task.models.map(model => {
      const report = model.reports[0]
      return {
        modelCode: model.modelCode,
        displayName: model.displayName,
        latestVersion: latestForSelection ? latestForSelection._max.version : report?.version,
        reports: report ? [{
          ...report,
          parentVersion: report.parentReport?.taskModelId === model.id ? report.parentReport.version : null,
        }] : [],
      }
    })
    const markdown = buildMarkdownPayload({ title: task.title, description: task.description, models }, new Date())
    const filename = reportId
      ? `${baseFilename}-${sanitizeFilename(selectedModel.modelCode)}-${formatReportVersion(selectedReport.version)}.md`
      : `${baseFilename}.md`
    return new NextResponse(markdown, {
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': contentDisposition(filename),
      },
    })
  }

  if (format === 'submission-md') {
    const markdown = buildSubmissionMarkdownPayload(task)
    return new NextResponse(markdown, {
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': contentDisposition(`${baseFilename}-submission.md`, 'inline'),
      },
    })
  }

  // ZIP 格式（默认）
  const zip = new JSZip()
  zip.file('README.txt', `任务：${task.title}\n导出时间：${new Date().toLocaleString('zh-CN')}\n\n本压缩包包含该任务下所有模型的评估报告（5 模块格式）。\n`)

  for (const model of task.models) {
    const report = model.reports[0]
    if (report) {
      const text = buildReportText(model.modelCode, report)
      zip.file(`${sanitizeFilename(model.modelCode)}-评估报告.txt`, text)
    }
  }

  const buffer = await zip.generateAsync({ type: 'uint8array' })

  return new NextResponse(new Uint8Array(buffer), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': contentDisposition(`${baseFilename}.zip`),
    },
  })
  } catch (err) {
    auditStatus = 'error'
    const { message } = safeServerError(err, 'task-export')
    auditError = message
    return apiError('导出任务失败：' + message, 500)
  } finally {
    logAudit(request, {
      action: 'EXPORT',
      userId,
      taskId,
      status: auditStatus,
      error: auditError,
      durationMs: Date.now() - startedAt,
      detail: { modelCount, title: taskTitle, format },
    })
  }
}
