'use client'

import type { TaskView } from '@/lib/task-types'
import type { ReportTextLike } from '@/lib/report-parser'
import { selectReportForView } from '@/lib/report-selection'
import { formatReportSource, formatReportVersion } from '@/lib/markdown-export'
import { useAsyncResource } from '@/hooks/use-async-resource'
import { errorMessage } from '@/lib/api-error'
import { useEffect, useMemo, useCallback, useRef, useState } from 'react'
import Link from 'next/link'
import {
  AlertTriangle, Activity, Award, Check, ChevronDown, ChevronUp, Copy,
  Download, FileCheck2, ListChecks, Pencil, History, Home,
  RefreshCw, Send, ShieldCheck, Sparkles, Star, Zap,
  Clock, Edit3, X, Lightbulb,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input, Textarea, Label } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { WorkingStatus } from '@/components/working-status'
import { VerificationEvidencePanel } from '@/components/tasks/VerificationEvidencePanel'
import { cn, isValidCuid } from '@/lib/utils'
import { isAuthenticVerificationEvidence, parseVerificationEvidence } from '@/lib/verification-evidence'
import { ReportComparisonPanel } from './ReportComparisonPanel'
import { CodingReviewFields, matchesCodingReceipt, readCodingDraft, type TaskCodingDraft } from './CodingReviewFields'

interface ReportVersion {
  id: string
  version: number
  source: string
  parentReportId: string | null
  editedById: string | null
  editNote: string | null
  overallScore: number
  efficiencyScore: number
  qualityScore: number
  createdAt: string
  updatedAt: string
}

interface ReportDetail extends ReportVersion {
  productFeedback: string
  verificationScreenshotUrls: string | null
  verificationSummary: string | null
  overallComment: string
  efficiencyComment: string
  qualityComment: string
  trajectoryAnalysis: string | null
  generationSnapshot?: unknown
  generationConfig?: unknown
  codingReviewSummary: { suggestedOverall: number; overrideReason: string | null } | null
}

interface Props {
  task: TaskView
  onRefresh: () => void
  onPrev?: () => void
}

type ReportSection = {
  key: string
  title: string
  icon: React.ComponentType<{ className?: string }>
  accent: 'indigo' | 'amber' | 'cyan' | 'violet' | 'emerald'
  score?: number
  scoreMode?: 'integer' | 'half'
  content: string
}

type ActiveJob = {
  modelId: string
  mode: 'generate' | 'adjust'
  phase: string
  startedAt: number
  abort: () => void
  streamText: string
}

type ModelSummary = {
  id: string
  code: string
  overall: number
  efficiency: number
  quality: number
  artifactCount: number
  hasReport: boolean
  jobActive: boolean
}

const PHASE_TEXT: Record<string, string> = {
  reusing_artifact_analysis: '正在复用已完成的产物预分析...',
  analyzing_images: '正在解读产物效果截图...',
  analyzing_files: '正在逐份分析产物文件...',
  analyzing_file: '正在分析当前产物文件...',
  synthesizing: '正在汇总全部产物分析...',
  generating_report: '正在撰写评估报告...',
  repairing_report: '正在校验并修复报告结构...',
  adjusting_report: '正在根据您的反馈调整报告...',
  saving: '正在保存报告...',
}

const PHASE_DOT: Record<string, 'indigo' | 'cyan' | 'emerald' | 'amber'> = {
  analyzing_images: 'cyan',
  analyzing_files: 'cyan',
  analyzing_file: 'cyan',
  synthesizing: 'indigo',
  generating_report: 'indigo',
  repairing_report: 'amber',
  adjusting_report: 'indigo',
  saving: 'emerald',
}

const ACCENT_MAP: Record<string, { text: string; bg: string; ring: string }> = {
  indigo:  { text: 'text-indigo-300',  bg: 'bg-indigo-500/10',  ring: 'ring-indigo-500/30' },
  amber:   { text: 'text-amber-300',   bg: 'bg-amber-500/10',   ring: 'ring-amber-500/30' },
  cyan:    { text: 'text-cyan-300',    bg: 'bg-cyan-500/10',    ring: 'ring-cyan-500/30' },
  violet:  { text: 'text-violet-300',  bg: 'bg-violet-500/10',  ring: 'ring-violet-500/30' },
  emerald: { text: 'text-emerald-300', bg: 'bg-emerald-500/10', ring: 'ring-emerald-500/30' },
}

const emptyReportForm = {
  overallScore: '', overallComment: '', efficiencyScore: '', efficiencyComment: '',
  qualityScore: '', qualityComment: '', productFeedback: '', trajectoryAnalysis: '', editNote: '',
}

function tierClass(score: number): 'green' | 'amber' | 'red' | 'muted' {
  if (!score) return 'muted'
  if (score >= 8) return 'green'
  if (score >= 6) return 'amber'
  return 'red'
}

function tierText(score: number): string {
  if (!score) return 'text-gray-500'
  if (score >= 8) return 'text-emerald-300'
  if (score >= 6) return 'text-amber-300'
  return 'text-red-300'
}

function formatScore(score: number | undefined, mode: 'integer' | 'half' = 'half'): string {
  const value = Number(score || 0)
  if (!value) return '-'
  if (mode === 'integer') return String(Math.min(10, Math.max(1, Math.round(value))))
  const normalized = Math.min(10, Math.max(1, Math.round(value * 2) / 2))
  return Number.isInteger(normalized) ? String(normalized) : normalized.toFixed(1)
}

function buildSectionCopyText(section: ReportSection): string {
  if (section.score !== undefined) {
    return [section.title, '评分：' + formatScore(section.score, section.scoreMode) + '分', section.content].join('\n')
  }
  return [section.title, section.content].join('\n')
}

export default function StepReport({ task, onRefresh }: Props) {
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null)
  const [activeJobs, setActiveJobs] = useState<Record<string, ActiveJob>>({})
  const [adjustText, setAdjustText] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [note, setNote] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(null)
  const [streamPreview, setStreamPreview] = useState<Record<string, string>>({})
  const abortRefs = useRef<Record<string, AbortController>>({})

  // 版本历史相关
  const [reportSelection, setSelectedReportId] = useState<string | null>(null)
  const [versionsOpen, setVersionsOpen] = useState(false)
  const [reviseFormError, setReviseFormError] = useState<string | null>(null)

  // 人工修订相关
  const [editorMode, setEditorMode] = useState<'initial' | 'revision' | null>(null)
  const reviseOpen = editorMode !== null
  const reviseDialog = useRef<HTMLDialogElement>(null)
  const revisionDraft = useRef<{
    url: string
    parent: ReportTextLike | null
    attempt?: { body: string; key: string }
  } | null>(null)
  const [editorContext, setEditorContext] = useState<{
    independentCodingReview: boolean
    parentScore?: number
    parentReview: ReportDetail['codingReviewSummary']
  } | null>(null)
  const [codingDraft, setCodingDraft] = useState<TaskCodingDraft | null>(null)
  const [overrideReason, setOverrideReason] = useState('')
  const [savedWithoutReceipt, setSavedWithoutReceipt] = useState(false)
  const [reviseForm, setReviseForm] = useState(emptyReportForm)
  const [reviseSaving, setReviseSaving] = useState(false)
  const codingInput = readCodingDraft(codingDraft)
  const suggestedOverall = codingInput?.result.suggestedOverall ?? editorContext?.parentReview?.suggestedOverall
  const enteredOverall = reviseForm.overallScore.trim() ? Number(reviseForm.overallScore) : null
  const needsOverrideReason = suggestedOverall != null && enteredOverall != null && enteredOverall !== suggestedOverall
    && (codingDraft !== null || enteredOverall !== editorContext?.parentScore)

  const models = useMemo(() => task.models || [], [task.models])
  const currentModelId = selectedModelId ?? models[0]?.id ?? null

  useEffect(() => () => {
    Object.values(abortRefs.current).forEach(ctrl => ctrl.abort())
  }, [])

  useEffect(() => {
    const dialog = reviseDialog.current
    if (!reviseOpen || !dialog) return
    dialog.showModal()
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      dialog.close()
      document.body.style.overflow = prev
    }
  }, [reviseOpen])

  const selectedModel = models.find((model) => model.id === currentModelId)
  const latestReport = selectedModel?.reports?.[0]
  const activeJob = currentModelId ? activeJobs[currentModelId] : undefined
  const isGenerating = Boolean(activeJob && activeJob.mode === 'generate')
  const isAdjusting = Boolean(activeJob && activeJob.mode === 'adjust')
  const testerEvidenceCount = selectedModel
    ? parseVerificationEvidence(selectedModel.verificationScreenshotUrls).filter(isAuthenticVerificationEvidence).length
    : 0
  const hasTesterEvidence = testerEvidenceCount > 0

  const selectedReportId = String(reportSelection ?? latestReport?.id ?? '')
  const loadVersions = useCallback(async (signal: AbortSignal): Promise<ReportVersion[]> => {
    const res = await fetch(`/api/tasks/${task.id}/models/${currentModelId}/reports`, { signal })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || '版本列表加载失败')
    return data.reports || []
  }, [task.id, currentModelId])
  const versions = useAsyncResource(
    currentModelId && latestReport ? `${task.id}:${currentModelId}:${latestReport.id}` : null,
    loadVersions,
  )
  const reportVersions = versions.data || []
  const versionsLoading = versions.loading
  const versionsError = versions.error
  const loadReportVersions = versions.refresh

  const loadDetail = useCallback(async (signal: AbortSignal): Promise<ReportDetail | null> => {
    const res = await fetch(`/api/tasks/${task.id}/models/${currentModelId}/reports/${selectedReportId}`, { signal })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || '版本详情加载失败')
    return data.report || null
  }, [task.id, currentModelId, selectedReportId])
  const detail = useAsyncResource(
    currentModelId && selectedReportId ? `${task.id}:${currentModelId}:${selectedReportId}` : null,
    loadDetail,
  )
  const selectedReportDetail = detail.data
  const detailLoading = detail.loading
  const detailError = detail.error

  // 查看的报告：如果选了历史版本就显示历史的，否则显示最新的
  const viewedReport = selectReportForView(selectedReportId, latestReport, selectedReportDetail)
  // The saved detail can arrive before the refreshed task or version list.
  const latestListed = reportVersions[0] ?? latestReport
  const newestKnown = viewedReport && latestListed && viewedReport.version > latestListed.version
    ? viewedReport : latestListed

  const SECTION_DEFS: Array<Omit<ReportSection, 'score' | 'content'>> = [
    { key: 'product',     title: '产物效果反馈',     icon: Sparkles,    accent: 'cyan' },
    { key: 'efficiency',  title: '交付效率',         icon: Zap,         accent: 'amber', scoreMode: 'half' },
    { key: 'quality',     title: '产物质量',         icon: ShieldCheck, accent: 'violet', scoreMode: 'half' },
    { key: 'overall',     title: '综合评价',         icon: Award,       accent: 'emerald', scoreMode: 'integer' },
    { key: 'trajectory',  title: '轨迹分析',         icon: Activity,    accent: 'indigo' },
  ]

  const reportSections: ReportSection[] = viewedReport ? [
    { ...SECTION_DEFS[0], content: viewedReport.productFeedback || '' },
    { ...SECTION_DEFS[1], score: viewedReport.efficiencyScore, content: viewedReport.efficiencyComment || '' },
    { ...SECTION_DEFS[2], score: viewedReport.qualityScore,    content: viewedReport.qualityComment || '' },
    { ...SECTION_DEFS[3], score: viewedReport.overallScore,    content: viewedReport.overallComment || '' },
    { ...SECTION_DEFS[4], content: viewedReport.trajectoryAnalysis || (selectedModel?.processText ? selectedModel.processText : '未提供轨迹截图。') },
  ] : []

  function openReportEditor(mode: 'initial' | 'revision') {
    if (!currentModelId || !task.canEditReports) return
    if ((mode === 'revision' && selectedReportDetail?.id !== selectedReportId) || (mode === 'initial' && latestReport)) return
    const parent = mode === 'revision' ? selectedReportDetail ?? null : null
    const modelUrl = `/api/tasks/${task.id}/models/${currentModelId}`
    // A background refresh may advance the latest report while this dialog is open.
    revisionDraft.current = {
      url: parent ? `${modelUrl}/reports/${parent.id}` : `${modelUrl}/report`,
      parent,
    }
    setEditorContext({
      independentCodingReview: parent?.source === 'AI_GENERATED' && parent.version === 1 && parent.parentReportId === null,
      parentScore: parent?.overallScore,
      parentReview: parent?.codingReviewSummary ?? null,
    })
    setCodingDraft(null)
    setOverrideReason('')
    setSavedWithoutReceipt(false)
    setReviseFormError(null)
    setReviseForm(parent ? {
      overallScore: String(parent.overallScore),
      overallComment: parent.overallComment || '',
      efficiencyScore: String(parent.efficiencyScore),
      efficiencyComment: parent.efficiencyComment || '',
      qualityScore: String(parent.qualityScore),
      qualityComment: parent.qualityComment || '',
      productFeedback: parent.productFeedback || '',
      trajectoryAnalysis: parent.trajectoryAnalysis || '',
      editNote: '',
    } : emptyReportForm)
    setEditorMode(mode)
  }

  async function submitRevise() {
    const draft = revisionDraft.current
    if (!draft || reviseSaving || savedWithoutReceipt) return
    const parent = draft.parent
    const unconfirmed = '保存结果未确认。可以保留当前内容，原样重试。'
    // 前端校验评分范围
    const overallScore = Number(reviseForm.overallScore)
    const efficiencyScore = Number(reviseForm.efficiencyScore)
    const qualityScore = Number(reviseForm.qualityScore)
    const validateScore = (val: number, label: string, step: number) => {
      if (isNaN(val) || val < 1 || val > 10) return label + '必须在 1–10 之间'
      const multiples = 1 / step
      if (Math.round(val * multiples) / multiples !== val) return label + '的步长必须为 ' + step
      return null
    }
    const errs = [
      validateScore(overallScore, '综合评分', 1),
      validateScore(efficiencyScore, '交付效率', 0.5),
      validateScore(qualityScore, '产物质量', 0.5),
    ].filter(Boolean) as string[]
    if (errs.length > 0) {
      setReviseFormError(errs.join('；'))
      return
    }
    if (!parent && [reviseForm.overallComment, reviseForm.efficiencyComment, reviseForm.qualityComment].some(text => !text.trim())) {
      setReviseFormError('请为综合、效率和质量三项评分填写依据。')
      return
    }
    setReviseFormError(null)
    try {
      const body: Record<string, unknown> = {}
      if (needsOverrideReason && !overrideReason.trim()) {
        setReviseFormError('正式综合分与建议分不同，请填写综合分调整理由。')
        return
      }
      if (codingDraft) {
        if (!codingInput) {
          setReviseFormError('请填写三个维度范围内的整数分，并为每项封顶条件明确选择是或否。')
          return
        }
        body.codingReview = {
          points: codingInput.points, conditions: codingInput.conditions,
          expectedPrompt: codingDraft.task.prompt, expectedTitle: codingDraft.task.title,
          ...(needsOverrideReason ? { overrideReason: overrideReason.trim() } : {}),
        }
      } else if (parent && needsOverrideReason) body.overrideReason = overrideReason.trim()
      if (reviseForm.editNote.trim()) body.editNote = reviseForm.editNote.trim().slice(0, 500)
      for (const field of ['productFeedback', 'overallComment', 'efficiencyComment', 'qualityComment'] as const) {
        if (reviseForm[field] !== (parent?.[field] || '')) body[field] = reviseForm[field]
      }
      if (reviseForm.trajectoryAnalysis !== (parent?.trajectoryAnalysis || '')) {
        body.trajectoryAnalysis = reviseForm.trajectoryAnalysis.trim() ? reviseForm.trajectoryAnalysis : '未提供轨迹截图。'
      }
      if (overallScore !== parent?.overallScore) {
        body.overallScore = overallScore
      }
      if (efficiencyScore !== parent?.efficiencyScore) {
        body.efficiencyScore = efficiencyScore
      }
      if (qualityScore !== parent?.qualityScore) {
        body.qualityScore = qualityScore
      }
      if (Object.keys(body).length === 0) {
        setReviseFormError('没有修改可保存。请修改报告内容或填写修订说明。')
        return
      }

      setReviseSaving(true)
      const payload = JSON.stringify(body)
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (draft.attempt?.body !== payload) {
        const bytes = crypto.getRandomValues(new Uint8Array(16))
        draft.attempt = { body: payload, key: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') }
      }
      headers['Idempotency-Key'] = draft.attempt.key
      if (!parent) headers['If-None-Match'] = '*'
      const res = await fetch(draft.url, {
        method: 'POST',
        headers,
        body: payload,
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        if (!parent && res.status === 412) {
          onRefresh()
          setReviseFormError('此模型已有首评。请复制需保留的草稿，再关闭窗口查看已保存的版本。')
          return
        }
        const reason = typeof data?.error === 'string' ? data.error : `保存失败（HTTP ${res.status}）`
        setReviseFormError(res.status >= 500 ? `${reason}。${unconfirmed}` : reason)
        return
      }
      if (!isValidCuid(data?.report?.id)) {
        setReviseFormError(unconfirmed)
        return
      }

      setSelectedReportId(data.report.id)
      if (codingInput && !matchesCodingReceipt(data.report.codingReviewSummary,
        codingInput.result.suggestedOverall, needsOverrideReason ? overrideReason.trim() : null)) {
        setSavedWithoutReceipt(true)
        setReviseFormError('报告已创建，但服务未确认结构化评分依据。可复制保留草稿，关闭后在版本历史下载外审 JSON 核对。')
        onRefresh()
        return
      }
      showNote('ok', parent ? '修订已保存为新版本' : '已保存人工初评')
      setEditorMode(null)
      onRefresh()
      // 重新加载版本列表
      if (currentModelId) loadReportVersions()
    } catch {
      setReviseFormError(unconfirmed)
    } finally {
      setReviseSaving(false)
    }
  }

  function sourceBadgeColor(source: string): string {
    switch (source) {
      case 'AI_GENERATED': return 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
      case 'AI_ADJUSTED': return 'bg-violet-500/15 text-violet-300 border-violet-500/30'
      case 'MANUAL': return 'bg-amber-500/15 text-amber-300 border-amber-500/30'
      default: return 'bg-gray-500/15 text-gray-300 border-gray-500/30'
    }
  }

  function showNote(type: 'ok' | 'warn' | 'err', text: string, timeout = type === 'err' ? 8000 : 3000) {
    setNote({ type, text })
    window.setTimeout(() => setNote(null), timeout)
  }

  function cancelJob(modelId: string) {
    const ctrl = abortRefs.current[modelId]
    if (ctrl) ctrl.abort()
  }

  async function runReportStream({
    modelId, mode, body,
  }: {
    modelId: string
    mode: 'generate' | 'adjust'
    body: Record<string, unknown>
  }) {
    cancelJob(modelId)
    const ctrl = new AbortController()
    abortRefs.current[modelId] = ctrl

    if (mode === 'generate') {
      setActiveJobs(prev => ({ ...prev, [modelId]: { modelId, mode, phase: 'analyzing_images', startedAt: Date.now(), abort: () => cancelJob(modelId), streamText: '' } }))
    } else {
      setActiveJobs(prev => ({ ...prev, [modelId]: { modelId, mode, phase: 'adjusting_report', startedAt: Date.now(), abort: () => cancelJob(modelId), streamText: '' } }))
    }

    try {
      const res = await fetch('/api/tasks/' + task.id + '/generate-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })

      if (!res.ok || !res.body) {
        const errText = await res.text().catch(() => '')
        let errMsg = '生成评估报告失败，请稍后重试'
        try {
          const parsed = JSON.parse(errText)
          if (parsed?.error) errMsg = parsed.error
        } catch {
          // Non-JSON error response (HTML error page, etc.) — use generic message
        }
        showNote('err', errMsg)
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      const updateJob = (patch: Partial<ActiveJob>) => {
        setActiveJobs(prev => {
          const cur = prev[modelId]
          if (!cur) return prev
          return { ...prev, [modelId]: { ...cur, ...patch } }
        })
      }

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        let event = 'message'
        let dataLines: string[] = []
        for (const line of lines) {
          if (line.startsWith('event:')) {
            event = line.slice(6).trim()
            dataLines = []
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim())
          } else if (line === '') {
            if (dataLines.length) {
              const dataStr = dataLines.join('\n')
              try {
                const data = JSON.parse(dataStr)
                if (event === 'phase') {
                  updateJob({ phase: data.name || '' })
                } else if (event === 'delta') {
                  setStreamPreview(prev => {
                    const next = { ...prev, [modelId]: (prev[modelId] || '') + (data.text || '') }
                    updateJob({ streamText: next[modelId] })
                    return next
                  })
                } else if (event === 'replace') {
                  const replacement = data.text || ''
                  setStreamPreview(prev => ({ ...prev, [modelId]: replacement }))
                  updateJob({ streamText: replacement })
                } else if (event === 'done') {
                  setStreamPreview(prev => { const copy = { ...prev }; delete copy[modelId]; return copy })
                  onRefresh()
                  showNote('ok', mode === 'adjust' ? '报告已调整' : '评估报告生成完成')
                } else if (event === 'error') {
                  showNote('err', data.message || '生成失败')
                }
              } catch { /* ignore parse errors */ }
              event = 'message'
              dataLines = []
            }
          }
        }
      }
    } catch (err) {
      if ((err instanceof Error ? err.name : undefined) !== 'AbortError') {
        showNote('err', errorMessage(err) || String(err))
      }
    } finally {
      setActiveJobs(prev => { const copy = { ...prev }; delete copy[modelId]; return copy })
      delete abortRefs.current[modelId]
    }
  }

  function generateReport(modelId: string) {
    if (!hasTesterEvidence) {
      showNote('warn', '未上传产物效果截图，将先生成交付效率、产物质量、综合评价和轨迹分析；产物效果反馈会标记为待补齐。', 6000)
    }
    runReportStream({ modelId, mode: 'generate', body: { modelId } })
  }

  function adjustReport(modelId: string) {
    if (!adjustText.trim()) return
    runReportStream({ modelId, mode: 'adjust', body: { modelId, adjustInstruction: adjustText } })
  }

  function fallbackCopy(text: string, cb: () => void) {
    try {
      const ta = document.createElement('textarea')
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'
      document.body.appendChild(ta); ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
      cb()
    } catch {
      showNote('warn', '复制失败，请手动选择复制', 2500)
    }
  }

  async function copySection(section: ReportSection) {
    const text = buildSectionCopyText(section)
    const done = () => {
      setCopiedKey(section.key)
      window.setTimeout(() => setCopiedKey(null), 1600)
    }
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(text); done(); return } catch { /* fall through */ }
    }
    fallbackCopy(text, done)
  }

  const liveStreamText = currentModelId ? (streamPreview[currentModelId] || '') : ''

  // Build per-model score summary
  const modelSummaries: ModelSummary[] = models.map((model): ModelSummary => {
    const report = model.reports?.[0]
    return {
      id: model.id,
      code: model.modelCode,
      overall: report?.overallScore || 0,
      efficiency: report?.efficiencyScore || 0,
      quality: report?.qualityScore || 0,
      artifactCount: Array.isArray(model.artifacts) ? model.artifacts.length : 0,
      hasReport: Boolean(report),
      jobActive: Boolean(activeJobs[model.id]),
    }
  })

  const sel = modelSummaries.find((s: ModelSummary) => s.id === currentModelId)

  return (
    <div className="space-y-5 animate-rise">
      {/* === HEADER ROW === */}
      <div className="flex items-start justify-between flex-wrap gap-4">
        <div className="flex items-start gap-3">
          <div className="h-11 w-11 rounded-xl bg-gradient-to-br from-cyan-500/20 to-indigo-500/20 border border-white/10 flex items-center justify-center flex-shrink-0 relative">
            <div className="absolute inset-0 rounded-xl bg-gradient-to-br from-cyan-400/20 to-transparent blur-md" />
            <FileCheck2 className="h-5 w-5 text-cyan-300 relative z-10" />
          </div>
          <div>
            <h2 className="display text-xl sm:text-2xl tracking-tight">评估报告</h2>
            <p className="text-sm text-gray-400 mt-1 max-w-2xl">
              以「我是测试者本人」的视角，基于本地验收截图与上传产物，输出可一键粘贴到外部评测平台的 5 模块评估报告：
              产物效果反馈、交付效率、产物质量、综合评价、轨迹分析。
            </p>
          </div>
        </div>

        {/* Tip */}
        <div className="flex items-start gap-2 panel-inset p-3 w-full">
          <Lightbulb className="h-4 w-4 text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="text-[12px] text-gray-400 leading-relaxed">
            <span className="text-gray-300 font-medium">操作指引：</span>
            在模型卡片中点击「人工录入首评」即可填写分数和依据。配置 AI 后也可以点击「生成评估报告」。
            保存报告后可比较不同模型的评分，在版本历史中查看或导出修订。
            <span className="block mt-1.5 text-cyan-200/80">
              其中「产物效果反馈」必须基于测试者上传的本地验收截图；「轨迹分析」在未上传执行轨迹截图时将明确显示「未提供轨迹截图」。
            </span>
          </div>
        </div>

        {/* Prerequisite warnings */}
        {models.length === 0 && (
          <div className="flex items-start gap-2 p-3 rounded-lg border border-amber-500/20 bg-amber-500/[0.05]">
            <AlertTriangle className="h-4 w-4 text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="text-[12px] text-amber-200/80 leading-relaxed">
              尚未添加任何待测模型。请先在「截图分析」步骤上传看板截图识别模型，或在「产物分析」步骤手动添加模型代号。
            </div>
          </div>
        )}
        {models.length > 0 && !models.some((m) => m.artifacts?.length > 0) && (
          <div className="flex items-start gap-2 p-3 rounded-lg border border-amber-500/20 bg-amber-500/[0.05]">
            <AlertTriangle className="h-4 w-4 text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="text-[12px] text-amber-200/80 leading-relaxed">
              模型尚未上传产物。建议先在「产物分析」步骤为每个模型上传输出产物，以获得更准确的评估结果。
            </div>
          </div>
        )}

        {/* Model tabs */}
        {models.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap">
            {modelSummaries.map((m: ModelSummary) => {
              const isActive = currentModelId === m.id
              return (
                <button
                  key={m.id}
                  onClick={() => { setSelectedModelId(m.id); setSelectedReportId(null) }}
                  className={cn('step-pill', isActive && 'active')}
                >
                  <span className="mono">{m.code}</span>
                  {m.hasReport && <Star className="h-3 w-3 fill-current text-amber-400" />}
                  {m.jobActive && <span className="h-1.5 w-1.5 rounded-full bg-indigo-400 animate-pulse" />}
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* === NOTE BANNER === */}
      {note && (
        <div className={cn(
          'flex items-start gap-2 px-4 py-2.5 rounded-xl border text-sm select-text break-words animate-rise',
          note.type === 'ok'
            ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
            : note.type === 'warn'
              ? 'bg-amber-500/10 border-amber-500/20 text-amber-200'
              : 'bg-red-500/10 border-red-500/20 text-red-300',
        )}>
          {note.type === 'ok'
            ? <Check className="h-4 w-4 flex-shrink-0 mt-0.5" />
            : <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />}
          <span>{note.text}</span>
        </div>
      )}

      {/* === COMPLETION BANNER === */}
      {models.length > 0 && models.every((m) => Array.isArray(m.reports) && m.reports.length > 0) && (
        <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 panel p-4 border-emerald-500/20 bg-emerald-500/[0.04]">
          <div className="flex items-center gap-2 flex-1">
            <Check className="h-5 w-5 text-emerald-400 flex-shrink-0" />
            <div>
              <div className="text-sm font-medium text-emerald-200">评估已完成！</div>
              <div className="text-xs text-emerald-300/70 mt-0.5">所有 {models.length} 个模型的评估报告已生成完毕，你可以导出或分享结果。</div>
            </div>
          </div>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <Link href="/dashboard" className="w-full sm:w-auto">
              <Button variant="secondary" className="w-full sm:w-auto">
                <Home className="h-3.5 w-3.5" /> 返回工作台
              </Button>
            </Link>
          </div>
        </div>
      )}

      {/* === SCORE OVERVIEW ROW === */}
      {models.length > 0 && (
        <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 xl:grid-cols-4">
          {modelSummaries.map((m: ModelSummary) => {
            const tier = tierClass(m.overall)
            const isActive = currentModelId === m.id
            return (
              <button
                key={m.id}
                onClick={() => { setSelectedModelId(m.id); setSelectedReportId(null) }}
                className={cn(
                  'score-tile text-left cursor-pointer group',
                  tier,
                  isActive && 'ring-1 ring-white/20',
                )}
              >
                <div className="relative z-10">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[11px] uppercase tracking-wider text-gray-500 mono">综合</span>
                    <div className="flex items-center gap-1">
                      {m.hasReport && <Star className="h-3 w-3 fill-current text-amber-400/70" />}
                      {m.jobActive && <span className="h-1.5 w-1.5 rounded-full bg-indigo-400 animate-pulse" />}
                    </div>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <span className="mono text-[13px] text-gray-300 font-medium truncate">{m.code}</span>
                  </div>
                  <div className="flex items-baseline gap-1 mt-2">
                    <span className={cn('display text-4xl tabular leading-none', tierText(m.overall))}>
                      {formatScore(m.overall, 'integer')}
                    </span>
                    {m.overall > 0 && <span className="text-[10px] text-gray-400 mono mb-1">/10</span>}
                  </div>
                  <div className="flex gap-3 mt-2.5 text-[11px] text-gray-500 mono">
                    <span>效率 <span className={tierText(m.efficiency)}>{formatScore(m.efficiency)}</span></span>
                    <span className="text-gray-700">·</span>
                    <span>质量 <span className={tierText(m.quality)}>{formatScore(m.quality)}</span></span>
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}

      {/* === MAIN CONTENT AREA === */}
      {selectedModel ? (
        <div className="space-y-4">
          {/* Action bar */}
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div className="flex items-center gap-2">
              <span className="mono text-sm font-medium text-white bg-white/[0.06] px-2.5 py-1 rounded-lg border border-white/10">
                {selectedModel.modelCode}
              </span>
              {sel && sel.artifactCount > 0 && (
                <Badge variant="muted" className="gap-1">
                  <ListChecks className="h-3 w-3" />
                  {sel.artifactCount} 项产物
                </Badge>
              )}
            </div>
            {!isGenerating && !isAdjusting && (
              <div className="flex items-center gap-2">
                {latestReport && (
                  <>
                    {task.canEditReports && <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openReportEditor('revision')}
                      disabled={!selectedReportDetail || selectedReportDetail.id !== selectedReportId}
                      title="人工修订评分和评论"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                      人工修订
                    </Button>}
                    {task.canEditReports && detailError && <Button variant="ghost" size="sm" onClick={detail.refresh}>重试加载版本详情</Button>}
                    {newestKnown && selectedReportId !== newestKnown.id && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setSelectedReportId(newestKnown.id)
                        }}
                      >
                        回到最新版
                      </Button>
                    )}
                  </>
                )}
                <Button
                  variant={latestReport ? 'secondary' : 'primary'}
                  size="sm"
                  onClick={() => generateReport(selectedModel.id)}
                  title={!hasTesterEvidence ? '未上传截图时会先生成除产物效果反馈外的其他模块' : undefined}
                >
                  {latestReport ? <RefreshCw className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
                  {latestReport ? '重新生成' : '生成评估报告'}
                </Button>
              </div>
            )}
          </div>

          {/* Working status */}
          {activeJob && (
            <WorkingStatus
              phase={PHASE_TEXT[activeJob.phase] || activeJob.phase}
              hint={activeJob.phase === 'saving' ? '写入数据库...' : undefined}
              startedAt={activeJob.startedAt}
              onCancel={() => cancelJob(selectedModel.id)}
              dotColor={PHASE_DOT[activeJob.phase] || 'indigo'}
            />
          )}

          {/* Two-column dashboard body */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* LEFT COLUMN — model summary + screenshots */}
            <div className="space-y-4 lg:col-span-1">
              {/* Model summary panel */}
              <div className="panel p-4">
                <div className="flex items-center gap-2 mb-3">
                  <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-indigo-500/20 to-violet-500/20 border border-white/10 flex items-center justify-center">
                    <Award className="h-3.5 w-3.5 text-indigo-300" />
                  </div>
                  <h4 className="text-[13px] font-medium text-white">模型概览</h4>
                </div>
                <div className="space-y-2.5">
                  <div className="flex justify-between items-center text-[12px]">
                    <span className="text-gray-500">模型编码</span>
                    <span className="mono text-gray-200">{selectedModel.modelCode}</span>
                  </div>
                  <div className="flex justify-between items-center text-[12px]">
                    <span className="text-gray-500">产物数量</span>
                    <span className="text-gray-200">{sel?.artifactCount ?? 0} 项</span>
                  </div>
                  <div className="flex justify-between items-center text-[12px]">
                    <span className="text-gray-500">报告状态</span>
                    <span className={cn(
                      'mono',
                      latestReport ? 'text-emerald-300' : isGenerating ? 'text-cyan-300' : 'text-gray-500',
                    )}>
                      {isGenerating ? '生成中...' : latestReport ? '已生成' : '未生成'}
                    </span>
                  </div>
                  {latestReport && (
                    <>
                      <div className="h-px bg-white/[0.06] my-1" />
                      <div className="flex justify-between items-center text-[12px]">
                        <span className="text-gray-500">综合评分</span>
                        <span className={cn('tabular display text-lg', tierText(latestReport.overallScore))}>
                          {formatScore(latestReport.overallScore, 'integer')}
                          <span className="text-[10px] text-gray-400 font-normal ml-0.5">/10</span>
                        </span>
                      </div>
                    </>
                  )}
                </div>
              </div>

              <VerificationEvidencePanel
                taskId={task.id}
                model={selectedModel}
                fallbackEvidenceRaw={latestReport?.verificationScreenshotUrls}
                onRefresh={onRefresh}
                onNotice={showNote}
              />

              {/* 版本历史面板 */}
              {latestReport && (
                <div className="panel p-4">
                  <button
                    className="w-full flex items-center gap-2 text-left"
                    onClick={() => setVersionsOpen(!versionsOpen)}
                  >
                    <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-amber-500/20 to-orange-500/20 border border-white/10 flex items-center justify-center flex-shrink-0">
                      <History className="h-3.5 w-3.5 text-amber-300" />
                    </div>
                    <div className="flex-1">
                      <h4 className="text-[13px] font-medium text-white">版本历史</h4>
                      <p className="text-[11px] text-gray-400">
                        {reportVersions.length} 个版本
                        {viewedReport && ` · 当前查看：${formatReportVersion(viewedReport.version)}`}
                        {' · 最新：'}{formatReportVersion(newestKnown?.version)}
                      </p>
                    </div>
                    {versionsOpen
                      ? <ChevronUp className="h-4 w-4 text-gray-500" />
                      : <ChevronDown className="h-4 w-4 text-gray-500" />
                    }
                  </button>

                  {versionsOpen && (
                    <div className="mt-3 space-y-2 border-t border-white/[0.07] pt-3">
                      {versionsLoading ? (
                        <div className="text-xs text-gray-500 text-center py-2">加载中...</div>
                      ) : versionsError ? (
                        <div className="text-xs text-amber-400 text-center py-2 flex flex-col items-center gap-1">
                          <AlertTriangle className="h-3.5 w-3.5" />
                          {versionsError}
                          <button onClick={() => currentModelId && loadReportVersions()} className="underline hover:text-amber-300">重试</button>
                        </div>
                      ) : reportVersions.length === 0 ? (
                        <div className="text-xs text-gray-500 text-center py-2">暂无版本记录</div>
                      ) : (
                        <div className="space-y-1.5 max-h-64 overflow-y-auto">
                          {reportVersions.map((v) => {
                            const isActive = (selectedReportId || latestReport?.id) === v.id
                            const isLatest = v.id === newestKnown?.id
                            return (
                              <button
                                key={v.id}
                                aria-pressed={isActive}
                                onClick={() => {
                                  setSelectedReportId(v.id)
                                }}
                                className={cn(
                                  'w-full text-left p-2 rounded-lg border transition-all',
                                  isActive
                                    ? 'border-amber-500/40 bg-amber-500/10'
                                    : 'border-white/[0.05] bg-white/[0.02] hover:bg-white/[0.04]'
                                )}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-[11px] font-mono text-gray-400">v{v.version}</span>
                                    {isLatest && (
                                      <span className="text-[9px] px-1 py-0.5 rounded bg-emerald-500/20 text-emerald-300">最新</span>
                                    )}
                                  </div>
                                  <span className={cn(
                                    'text-[10px] px-1.5 py-0.5 rounded border',
                                    sourceBadgeColor(v.source)
                                  )}>
                                    {formatReportSource(v.source, v.version)}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between mt-1">
                                  <div className="flex items-center gap-1 text-[10px] text-gray-500">
                                    <Clock className="h-3 w-3" />
                                    {new Date(v.createdAt).toLocaleString('zh-CN', {
                                      month: 'short', day: 'numeric',
                                      hour: '2-digit', minute: '2-digit'
                                    })}
                                  </div>
                                  <div className="text-[11px] font-mono">
                                    <span className={tierText(v.overallScore)}>{formatScore(v.overallScore, 'integer')}</span>
                                    <span className="text-gray-400">/10</span>
                                  </div>
                                </div>
                                {v.editNote && (
                                  <div className="text-[10px] text-gray-500 mt-1 truncate">
                                    备注：{v.editNote}
                                  </div>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}

                      {detailLoading && (
                        <div className="text-[10px] text-gray-500 text-center py-1 animate-pulse">
                          正在加载版本详情...
                        </div>
                      )}
                      {detailError && (
                        <div className="text-[10px] text-amber-400 text-center py-1 flex items-center justify-center gap-1">
                          <AlertTriangle className="h-3 w-3" /> {detailError}
                        </div>
                      )}

                      {selectedReportDetail && reportVersions.length > 1 && (
                        <ReportComparisonPanel key={selectedReportDetail.id}
                          modelUrl={`/api/tasks/${task.id}/models/${selectedModel.id}`}
                          selected={selectedReportDetail} versions={reportVersions} />
                      )}

                      {viewedReport && <div className="space-y-1">
                        <a
                          href={`/api/tasks/${task.id}/export?format=md&modelId=${selectedModel.id}&reportId=${viewedReport.id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded py-1 text-xs text-indigo-300 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-indigo-400"
                        >
                          <Download className="h-3.5 w-3.5" />
                          导出所选版本 Markdown
                        </a>
                        <div>
                          <a
                            href={`/api/tasks/${task.id}/export?format=external-review&modelId=${selectedModel.id}&reportId=${viewedReport.id}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 rounded py-1 text-xs text-indigo-300 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-indigo-400"
                          >
                            <Download className="h-3.5 w-3.5" />
                            导出所选版本外审 JSON
                          </a>
                          <p className="text-[11px] text-gray-400">文件包含此版本已冻结的题面与评分输入。缺失的依据会标明未知，请核对后再交付。</p>
                        </div>
                      </div>}

                      {/* 生成依据摘要 */}
                      {selectedReportDetail?.generationSnapshot != null && (
                        <GenerationSnapshotSummary snapshot={selectedReportDetail.generationSnapshot as Record<string, unknown>} />
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* RIGHT COLUMN — report modules */}
            <div className="space-y-3 lg:col-span-2">
              {/* Live streaming preview */}
              {(isGenerating || isAdjusting) && liveStreamText && (
                <div className="module-card relative overflow-hidden">
                  <div className="absolute inset-0 pointer-events-none bg-gradient-to-br from-cyan-500/[0.03] to-indigo-500/[0.03]" />
                  <div className="absolute top-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-cyan-400/40 to-transparent" />
                  <div className="relative z-10">
                    <div className="flex items-center gap-2 mb-2">
                      <Sparkles className="h-3.5 w-3.5 text-cyan-300 animate-pulse" />
                      <span className="text-[12px] font-medium text-cyan-200">
                        {isAdjusting ? '正在调整报告...' : '实时生成中'}
                      </span>
                      <span className="ml-auto flex items-center gap-1 text-[10px] text-gray-500">
                        <span className="h-1 w-1 rounded-full bg-cyan-400 animate-pulse" />
                        streaming
                      </span>
                    </div>
                    <pre className="text-[13px] text-gray-300 whitespace-pre-wrap leading-relaxed font-mono max-h-72 overflow-y-auto scrollbar-thin pr-2">
                      {liveStreamText}
                      <span className="inline-block w-1.5 h-4 bg-cyan-400 animate-pulse align-middle ml-0.5" />
                    </pre>
                  </div>
                </div>
              )}

              {/* Report module cards */}
              {latestReport && !viewedReport && !isGenerating && !isAdjusting ? (
                <div className="panel p-8 text-center text-sm text-gray-400" role="status">
                  {detailLoading ? '正在加载所选版本…' : (detailError || '所选报告版本不可用，请重试或返回最新版。')}
                  {!detailLoading && <Button variant="ghost" size="sm" onClick={detail.refresh}>重试</Button>}
                </div>
              ) : viewedReport && !isGenerating && !isAdjusting ? (
                <div className="space-y-3">
                  {reportSections.map(section => {
                    const Icon = section.icon
                    const accent = ACCENT_MAP[section.accent]
                    return (
                      <div key={section.key} className="module-card group/card">
                        <div className="flex items-start justify-between gap-3 mb-3">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className={cn(
                              'h-8 w-8 rounded-lg border flex items-center justify-center flex-shrink-0',
                              accent.bg,
                              'border-white/10',
                            )}>
                              <Icon className={cn('h-4 w-4', accent.text)} />
                            </div>
                            <div className="min-w-0">
                              <h5 className="text-[13px] font-medium text-white leading-tight">{section.title}</h5>
                              {section.score !== undefined && (
                                <div className="flex items-baseline gap-1 mt-0.5">
                                  <span className={cn('display text-xl tabular leading-none', tierText(section.score))}>
                                    {formatScore(section.score, section.scoreMode)}
                                  </span>
                                  <span className="text-[10px] text-gray-400 mono">/ 10</span>
                                </div>
                              )}
                            </div>
                          </div>
                          <button
                            onClick={() => copySection(section)}
                            className="opacity-0 group-hover/card:opacity-100 transition-opacity p-1.5 rounded-md hover:bg-white/5 text-gray-500 hover:text-gray-300 flex-shrink-0"
                            title="复制内容"
                          >
                            {copiedKey === section.key
                              ? <Check className="h-3.5 w-3.5 text-emerald-400" />
                              : <Copy className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                        <p className="text-[13px] text-gray-300 whitespace-pre-wrap leading-relaxed pl-[42px]">
                          {section.content || <span className="text-gray-400 italic">（暂无内容）</span>}
                        </p>
                      </div>
                    )
                  })}

                  {/* Adjust section */}
                  <div className="panel p-4 mt-2">
                    <div className="flex items-center gap-2 mb-3">
                      <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-indigo-500/20 to-fuchsia-500/20 border border-white/10 flex items-center justify-center">
                        <Pencil className="h-3.5 w-3.5 text-indigo-300" />
                      </div>
                      <h4 className="text-[13px] font-medium text-white">调整报告</h4>
                    </div>
                    <div className="flex gap-2">
                      <Input
                        value={adjustText}
                        onChange={event => setAdjustText(event.target.value)}
                        placeholder="例如：综合评分改为 8 分，产物质量部分补充工具可用性问题"
                        className="bg-white/[0.03] border-white/[0.08]"
                        onKeyDown={event => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault()
                            adjustReport(selectedModel.id)
                            setAdjustText('')
                          }
                        }}
                      />
                      <Button
                        onClick={() => { adjustReport(selectedModel.id); setAdjustText('') }}
                        loading={isAdjusting}
                        loadingText="提交中..."
                        disabled={!adjustText.trim()}
                        size="sm"
                      >
                        <Send className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>
              ) : !isGenerating && !isAdjusting ? (
                /* Empty state — no report yet */
                <div className="panel p-10 flex flex-col items-center justify-center text-center">
                  <div className="relative mb-4">
                    <div className="absolute inset-0 bg-gradient-to-br from-cyan-500/20 to-indigo-500/20 blur-xl rounded-full" />
                    <div className="relative h-14 w-14 rounded-2xl bg-gradient-to-br from-cyan-500/15 to-indigo-500/15 border border-white/10 flex items-center justify-center">
                      <FileCheck2 className="h-7 w-7 text-cyan-300" />
                    </div>
                  </div>
                  <h4 className="text-[15px] font-medium text-white mb-1.5">
                    尚未生成 <span className="mono text-cyan-300">{selectedModel.modelCode}</span> 的评估报告
                  </h4>
                  {task.canEditReports && <>
                    <p className="text-[13px] text-gray-500 max-w-sm mb-5">
                      核对模型产物后，可按任务标准录入综合、效率、质量三项评分。
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button onClick={() => openReportEditor('initial')} size="sm">
                        <Edit3 className="h-3.5 w-3.5" />
                        人工录入首评
                      </Button>
                      <Button onClick={() => generateReport(selectedModel.id)} size="sm" variant="secondary">
                        <Sparkles className="h-3.5 w-3.5" />
                        开始生成评估报告
                      </Button>
                    </div>
                  </>}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : (
        <div className="panel p-12 text-center">
          <AlertTriangle className="h-6 w-6 mx-auto mb-2 text-gray-400" />
          <p className="text-sm text-gray-500">暂无待测模型，请先完成第 3 / 4 步</p>
        </div>
      )}

      {/* 人工修订弹窗 */}
      {reviseOpen && (
        <dialog
          ref={reviseDialog}
          className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none items-center justify-center bg-transparent p-4 text-gray-100 open:flex backdrop:bg-black/60 backdrop:backdrop-blur-sm"
          aria-labelledby="revise-dialog-title"
          onClick={(e) => { if (!reviseSaving && e.target === e.currentTarget) setEditorMode(null) }}
          onCancel={(e) => {
            e.preventDefault()
            if (!reviseSaving) setEditorMode(null)
          }}
        >
          <div className="panel bg-zinc-900 p-5 w-full max-w-2xl max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-amber-500/20 to-orange-500/20 border border-white/10 flex items-center justify-center">
                  <Edit3 className="h-4 w-4 text-amber-300" />
                </div>
                <div>
                  <h3 id="revise-dialog-title" className="font-medium">{editorMode === 'initial' ? '人工录入首评' : '人工修订报告'}</h3>
                  <p className="text-xs text-gray-500">{editorMode === 'initial'
                    ? `为 ${selectedModel?.modelCode} 填写评分和依据，保存为 v1。`
                    : '将创建一个新版本，原版本保留'}</p>
                </div>
              </div>
              <button
                onClick={() => setEditorMode(null)}
                disabled={reviseSaving}
                className="p-1.5 rounded-md hover:bg-white/5 text-gray-500 hover:text-gray-300"
                aria-label={editorMode === 'initial' ? '关闭首评弹窗' : '关闭修订弹窗'}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <fieldset className="space-y-4" disabled={reviseSaving}>
              {(editorMode === 'initial' || editorContext?.independentCodingReview) && (
                <CodingReviewFields taskId={task.id} independent={editorMode === 'revision'}
                  draft={codingDraft} setDraft={setCodingDraft} review={codingInput} />
              )}
              {editorMode === 'revision' && editorContext?.parentReview && (
                <div className="space-y-1 rounded-lg border border-white/10 p-3 text-sm">
                  <p>冻结建议综合分 {editorContext.parentReview.suggestedOverall} 分，所选版本综合评分 {editorContext.parentScore} 分。</p>
                  {editorContext.parentReview.overrideReason && (
                    <p className="whitespace-pre-wrap text-xs text-gray-400">所选版本调整理由 · {editorContext.parentReview.overrideReason}</p>
                  )}
                </div>
              )}
              <div className="grid grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="revision-overall-score">综合评分</Label>
                  <Input
                    id="revision-overall-score"
                    type="number"
                    min={1}
                    max={10}
                    step={1}
                    value={reviseForm.overallScore}
                    onChange={e => setReviseForm(p => ({ ...p, overallScore: e.target.value }))}
                    className="bg-white/[0.02] border-white/[0.07] text-center"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="revision-efficiency-score">交付效率</Label>
                  <Input
                    id="revision-efficiency-score"
                    type="number"
                    min={1}
                    max={10}
                    step={0.5}
                    value={reviseForm.efficiencyScore}
                    onChange={e => setReviseForm(p => ({ ...p, efficiencyScore: e.target.value }))}
                    className="bg-white/[0.02] border-white/[0.07] text-center"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="revision-quality-score">产物质量</Label>
                  <Input
                    id="revision-quality-score"
                    type="number"
                    min={1}
                    max={10}
                    step={0.5}
                    value={reviseForm.qualityScore}
                    onChange={e => setReviseForm(p => ({ ...p, qualityScore: e.target.value }))}
                    className="bg-white/[0.02] border-white/[0.07] text-center"
                  />
                </div>
              </div>

              {needsOverrideReason && <div className="space-y-1.5">
                <Label htmlFor="coding-override-reason">综合分调整理由</Label>
                <Textarea id="coding-override-reason" value={overrideReason} maxLength={500} onChange={event => setOverrideReason(event.target.value)} rows={2} />
              </div>}
              <div className="space-y-1.5">
                <Label htmlFor="revision-product-feedback">产物效果反馈</Label>
                <Textarea
                  id="revision-product-feedback"
                  placeholder={editorMode === 'initial' ? '已上传验收截图时填写截图所示结果。未上传时留空。' : undefined}
                  value={reviseForm.productFeedback}
                  onChange={e => setReviseForm(p => ({ ...p, productFeedback: e.target.value }))}
                  rows={3}
                  className="bg-white/[0.02] border-white/[0.07] text-sm"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="revision-overall-comment">综合评价</Label>
                <Textarea
                  id="revision-overall-comment"
                  value={reviseForm.overallComment}
                  onChange={e => setReviseForm(p => ({ ...p, overallComment: e.target.value }))}
                  rows={3}
                  className="bg-white/[0.02] border-white/[0.07] text-sm"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="revision-efficiency-comment">交付效率评论</Label>
                  <Textarea
                    id="revision-efficiency-comment"
                    value={reviseForm.efficiencyComment}
                    onChange={e => setReviseForm(p => ({ ...p, efficiencyComment: e.target.value }))}
                    rows={3}
                    className="bg-white/[0.02] border-white/[0.07] text-sm"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="revision-quality-comment">产物质量评论</Label>
                  <Textarea
                    id="revision-quality-comment"
                    value={reviseForm.qualityComment}
                    onChange={e => setReviseForm(p => ({ ...p, qualityComment: e.target.value }))}
                    rows={3}
                    className="bg-white/[0.02] border-white/[0.07] text-sm"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="revision-trajectory-analysis">轨迹分析</Label>
                <Textarea
                  id="revision-trajectory-analysis"
                  value={reviseForm.trajectoryAnalysis}
                  onChange={e => setReviseForm(p => ({ ...p, trajectoryAnalysis: e.target.value }))}
                  rows={3}
                  className="bg-white/[0.02] border-white/[0.07] text-sm"
                />
              </div>

              {editorMode === 'revision' && <div className="space-y-1.5">
                <Label htmlFor="revision-edit-note">修订说明</Label>
                <Input
                  id="revision-edit-note"
                  value={reviseForm.editNote}
                  onChange={e => setReviseForm(p => ({ ...p, editNote: e.target.value }))}
                  placeholder="为什么要修改？（可选）"
                  className="bg-white/[0.02] border-white/[0.07]"
                />
              </div>}
            </fieldset>

            {reviseFormError && (
              <div role="alert" className="mt-4 text-xs px-3 py-2 rounded-lg border bg-red-500/10 text-red-300 border-red-500/20 flex items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
                <span>{reviseFormError}</span>
              </div>
            )}
            <div className="flex items-center justify-end gap-2 mt-5 pt-4 border-t border-white/[0.07]">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setEditorMode(null)}
                disabled={reviseSaving}
              >
                {savedWithoutReceipt ? '关闭并核对报告' : '取消'}
              </Button>
              <Button
                size="sm"
                onClick={submitRevise}
                disabled={savedWithoutReceipt}
                loading={reviseSaving}
                loadingText="提交中..."
              >
                {editorMode === 'initial' ? '保存首评' : '保存为新版本'}
              </Button>
            </div>
          </div>
        </dialog>
      )}
    </div>
  )
}

function GenerationSnapshotSummary({ snapshot }: { snapshot: Record<string, unknown> }) {
  return (
    <div className="border-t border-white/[0.07] pt-3 mt-3">
      <div className="text-[11px] text-gray-400 font-medium mb-2">生成依据</div>
      <div className="space-y-1 text-[10px] text-gray-500">
        <div className="flex justify-between">
          <span>生成时间</span>
          <span className="text-gray-400">
            {snapshot.generatedAt
              ? new Date(snapshot.generatedAt as string).toLocaleString('zh-CN')
              : '-'}
          </span>
        </div>
        <div className="flex justify-between">
          <span>AI 模型</span>
          <span className="text-gray-400 font-mono">
            {(snapshot.aiModel as string) || '-'}
          </span>
        </div>
        <div className="flex justify-between">
          <span>产物数量</span>
          <span className="text-gray-400">
            {(snapshot.artifactCount as number) || 0} 项
          </span>
        </div>
        {snapshot.tokenInput != null && typeof snapshot.tokenInput === 'number' && (
          <div className="flex justify-between">
            <span>Token 消耗</span>
            <span className="text-gray-400 font-mono">
              {(snapshot.tokenInput as number) + ((snapshot.tokenOutput as number) || 0)}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
