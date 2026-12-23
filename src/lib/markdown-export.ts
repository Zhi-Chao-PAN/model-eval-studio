import type { ReportTextLike } from './report-parser'

type MarkdownReport = ReportTextLike & {
  verificationSummary?: string | null
  version?: number | null
  source?: string | null
  parentVersion?: number | null
}

type MarkdownExportTask = {
  title: string
  description?: string | null
  models: ReadonlyArray<{
    modelCode: string
    displayName?: string | null
    latestVersion?: number | null
    reports?: ReadonlyArray<MarkdownReport>
  }>
}

export function formatReportVersion(version: number | null | undefined): string {
  return typeof version === 'number' && Number.isSafeInteger(version) && version > 0
    ? `v${version}`
    : '未知'
}

export function formatReportSource(source: string | null | undefined, version?: number | null): string {
  switch (source) {
    case 'AI_GENERATED': return 'AI 生成'
    case 'AI_ADJUSTED': return 'AI 调整'
    case 'MANUAL': return version === 1 ? '人工初评' : '人工修订'
    default: return '未知'
  }
}

export function formatIntegerScore(score: number | null | undefined): string {
  const value = Number(score)
  if (!Number.isFinite(value) || value <= 0) return '-'
  return String(Math.min(10, Math.max(1, Math.round(value))))
}

export function formatHalfScore(score: number | null | undefined): string {
  const value = Number(score)
  if (!Number.isFinite(value) || value <= 0) return '-'
  const normalized = Math.min(10, Math.max(1, Math.round(value * 2) / 2))
  return Number.isInteger(normalized) ? String(normalized) : normalized.toFixed(1)
}

/**
 * Build a markdown report document: title, summary table, per-model detailed analysis.
 */
export function buildMarkdownPayload(task: MarkdownExportTask, exportedAt?: Date): string {
  const lines: string[] = []
  lines.push(`# ${task.title}`)
  lines.push('')
  if (task.description) {
    lines.push(task.description)
    lines.push('')
  }
  if (exportedAt) {
    lines.push(`> 导出时间：${exportedAt.toLocaleString('zh-CN')}`)
    lines.push('')
  }
  lines.push('## 评分概览')
  lines.push('')
  lines.push('| 模型 | 综合 | 效率 | 质量 |')
  lines.push('| --- | --- | --- | --- |')
  for (const model of task.models) {
    const report = model.reports?.[0]
    if (!report) {
      lines.push(`| ${model.modelCode || model.displayName || '-'} | - | - | - |`)
      continue
    }
    lines.push(`| ${model.modelCode || model.displayName} | ${formatIntegerScore(report.overallScore)} | ${formatHalfScore(report.efficiencyScore)} | ${formatHalfScore(report.qualityScore)} |`)
  }
  lines.push('')
  lines.push('---')
  lines.push('')

  for (const model of task.models) {
    const report = model.reports?.[0]
    const name = model.displayName || model.modelCode
    lines.push(`## ${name}`)
    lines.push('')
    if (!report) {
      lines.push('*暂无评估报告*')
      lines.push('')
      continue
    }
    lines.push([
      `> 采用版本：${formatReportVersion(report.version)}`,
      `导出时最新版本：${formatReportVersion(model.latestVersion)}`,
      `来源：${formatReportSource(report.source, report.version)}`,
      `基于版本：${formatReportVersion(report.parentVersion)}`,
    ].join(' · '))
    lines.push('')
    lines.push(`**综合评分：${formatIntegerScore(report.overallScore)} / 10**`)
    lines.push('')
    if (report.productFeedback) {
      lines.push('### 产物效果反馈')
      lines.push('')
      lines.push(report.productFeedback)
      lines.push('')
    }
    lines.push(`### 交付效率（${formatHalfScore(report.efficiencyScore)} / 10）`)
    lines.push('')
    lines.push(report.efficiencyComment || '（暂无）')
    lines.push('')
    lines.push(`### 产物质量（${formatHalfScore(report.qualityScore)} / 10）`)
    lines.push('')
    lines.push(report.qualityComment || '（暂无）')
    lines.push('')
    if (report.overallComment) {
      lines.push('### 综合评价')
      lines.push('')
      lines.push(report.overallComment)
      lines.push('')
    }
    if (report.trajectoryAnalysis) {
      lines.push('### 轨迹分析')
      lines.push('')
      lines.push(report.trajectoryAnalysis)
      lines.push('')
    }
    if (report.verificationSummary) {
      lines.push('### 验证说明')
      lines.push('')
      lines.push(report.verificationSummary)
      lines.push('')
    }
    lines.push('---')
    lines.push('')
  }
  return lines.join('\n')
}
