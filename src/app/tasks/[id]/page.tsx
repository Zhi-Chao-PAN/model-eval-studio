'use client'
import type { ArtifactView, TaskView } from '@/lib/task-types'
import { errorMessage } from '@/lib/api-error'
import { useCallback, useState, useEffect, useRef, useMemo } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  ArrowLeft, Download, Trash2, Loader2, Check, CheckCircle, Share2,
  AlertTriangle, Sparkles, X, FileJson, FileSpreadsheet, FileText, ChevronDown, Copy,
} from 'lucide-react'
import StepInfo from './StepInfo'
import StepScreenshot from './StepScreenshot'
import StepArtifact from './StepArtifact'
import StepReport from './StepReport'
import StepDesign from './StepDesign'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/components/ui/toast'
import { KeyboardShortcutsButton, type ShortcutItem } from '@/components/ui/KeyboardShortcutsButton'
import { DesktopStepSidebar, MobileStepBar } from '@/components/tasks/StepSidebar'
import { ChatPanel } from '@/components/chat/ChatPanel'
import { SharePanel } from '@/components/tasks/SharePanel'
import { filterConversationMessages } from '@/lib/task-messages'
import { cn, formatRelativeTime } from '@/lib/utils'
import {
  consumeGPrefix,
  isTypingTarget,
  nextStepKey,
} from '@/lib/keyboard-shortcuts'
import {
  isAuthenticVerificationEvidence,
  parseVerificationEvidence,
} from '@/lib/verification-evidence'

const STEPS = [
  { key: 'DESIGN', label: '任务设计', desc: 'AI 辅助设计评测题' },
  { key: 'INFO', label: '任务信息', desc: '确认任务基本信息' },
  { key: 'SCREENSHOT', label: '看板识别', desc: '上传执行过程 & 看板' },
  { key: 'ARTIFACT', label: '产物分析', desc: '上传各模型产物' },
  { key: 'REPORT', label: '评估报告', desc: '生成最终评估报告' },
] as const

interface ChatMessage {
  id: string
  role: string
  content: string
  step: string
  modelId?: string | null
}

function mergeTaskUpdate(previous: TaskView | null, updated: Partial<TaskView>): TaskView | null {
  if (
    typeof previous !== 'object' || previous === null ||
    typeof updated !== 'object' || updated === null
  ) return previous

  const previousTask = previous
  const updatedTask = updated

  return {
    ...previousTask,
    ...updatedTask,
    attachments: updatedTask.attachments ?? previousTask.attachments,
    models: updatedTask.models ?? previousTask.models,
    messages: updatedTask.messages ?? previousTask.messages,
  }
}

export default function TaskPage() {
  const params = useParams()
  return <TaskEditor key={String(params.id)} taskId={String(params.id)} />
}

function TaskEditor({ taskId }: { taskId: string }) {
  const router = useRouter()

  const [task, setTask] = useState<TaskView | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [currentStep, setCurrentStep] = useState<string>('DESIGN')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [chatInput, setChatInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [streamingContent, setStreamingContent] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [duplicating, setDuplicating] = useState(false)
  const [mdCopied, setMdCopied] = useState(false)
  const exportMenuRef = useRef<HTMLDivElement>(null)
  const [chatOpen, setChatOpen] = useState(true)
  const chatEndRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const loadTaskSeqRef = useRef(0)
  const autoReportedRef = useRef<Set<string>>(new Set())
  const [autoReportNote, setAutoReportNote] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)
  const autoReportNoteTimerRef = useRef<number | null>(null)
  const [messagesError, setMessagesError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [stepError, setStepError] = useState<string | null>(null)

  async function readJsonResponse(res: Response) {
    const text = await res.text().catch(() => '')
    if (!text) return {}
    try {
      return JSON.parse(text)
    } catch {
      // Non-JSON response (likely HTML error page from Next.js) — return generic error
      return { error: '服务器返回了非预期内容' }
    }
  }

  const loadTask = useCallback(async (options: { forceStep?: string; keepStep?: boolean } = {}) => {
    const seq = ++loadTaskSeqRef.current

    return fetch('/api/tasks/' + taskId).then(async (res) => {
      const data = await readJsonResponse(res)
      setLoadError(null)
      if (seq !== loadTaskSeqRef.current) return
      if (data.task) {
        setTask(data.task)
        if (!options.keepStep) setCurrentStep(options.forceStep || data.task.currentStep || 'DESIGN')
      } else if (res.status === 404) {
        router.push('/dashboard')
      } else if (res.status === 401) {
        router.push('/login?next=' + encodeURIComponent('/tasks/' + taskId))
      } else if (!res.ok) {
        setLoadError(data.error || '任务加载失败，请稍后重试')
      }
    }).catch((e) => {
      setLoadError(errorMessage(e) || '网络异常，任务加载失败，请稍后重试')
    }).finally(() => {
      if (seq === loadTaskSeqRef.current) setLoading(false)
    })
  }, [taskId, router])

  const loadMessages = useCallback(async () => {
    return fetch('/api/tasks/' + taskId + '/messages').then(async (res) => {
      const data = await readJsonResponse(res)
      if (!res.ok) {
        setMessagesError(data.error || '消息加载失败')
        return
      }
      setMessagesError(null)
      if (data.messages) setMessages(data.messages)
    }).catch((e) => {
      setMessagesError(errorMessage(e) || '消息加载失败')
    })
  }, [taskId])

  // ---- auto-report: 产物分析完成后自动生成报告 ----

  const showAutoReportNote = useCallback((type: 'ok' | 'err', text: string, timeout = type === 'err' ? 15000 : 6000) => {
    if (autoReportNoteTimerRef.current) {
      window.clearTimeout(autoReportNoteTimerRef.current)
      autoReportNoteTimerRef.current = null
    }
    setAutoReportNote({ type, text })
    autoReportNoteTimerRef.current = window.setTimeout(() => {
      setAutoReportNote(null)
    }, timeout)
  }, [])

  const triggerAutoReport = useCallback(async (modelId: string, modelCode: string) => {
    return fetch('/api/tasks/' + taskId + '/generate-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId }),
      }).then(async (res) => {
      if (!res.ok) {
        const data = await readJsonResponse(res)
        showAutoReportNote('err', `「${modelCode}」自动生成报告失败: ${data.error || '未知错误'}`)
        autoReportedRef.current.delete(modelId)
      }
      if (res.ok) showAutoReportNote('ok', `「${modelCode}」评估报告已自动生成`)
      void loadTask()
    }).catch(() => {
      showAutoReportNote('err', `「${modelCode}」自动生成报告失败，请稍后在报告步骤手动重试`)
      autoReportedRef.current.delete(modelId)
    })
  }, [taskId, showAutoReportNote, loadTask])

  useEffect(() => { loadTask(); loadMessages() }, [loadTask, loadMessages])
  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [messages, streamingContent, currentStep, chatOpen])

  // Update document title with task name
  useEffect(() => {
    const original = document.title
    if (task?.title) {
      document.title = task.title + ' · ModelEval Studio'
    }
    return () => { document.title = original }
  }, [task?.title])

  // Clean up any in-flight chat stream and auto-report timer on unmount
  useEffect(() => () => {
    abortRef.current?.abort()
    if (autoReportNoteTimerRef.current) window.clearTimeout(autoReportNoteTimerRef.current)
  }, [])

  // 点击外部关闭导出菜单
  useEffect(() => {
    if (!exportMenuOpen) return
    function handleClickOutside(e: MouseEvent) {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [exportMenuOpen])

  // 自动报告：检测刚完成的产物分析，自动触发报告生成
  useEffect(() => {
    if (!task?.models) return
    const models = task.models
    for (const model of models) {
      const run = model.artifactAnalysisRuns?.[0]
      if (!run || run.status !== 'COMPLETED') continue
      if (autoReportedRef.current.has(model.id)) continue

      // 检查是否有真实验证截图（tester_upload 来源）
      const evidence = parseVerificationEvidence(model.verificationScreenshotUrls)
      const hasAuthenticEvidence = evidence.some(isAuthenticVerificationEvidence)

      // 检查是否已有报告
      const hasReport = Array.isArray(model.reports) && model.reports.length > 0

      if (hasAuthenticEvidence && !hasReport) {
        autoReportedRef.current.add(model.id)
        void triggerAutoReport(model.id, model.modelCode)
      } else if (!hasAuthenticEvidence) {
        // 没有验证截图的也标记一下，避免反复检查
        autoReportedRef.current.add(model.id)
      }
    }
  }, [task?.models, triggerAutoReport])

  // 有正在运行的分析时，轮询刷新任务数据（驱动 auto-report 检测）
  const hasRunningAnalysis = task?.models?.some((m) => {
    const status = m.artifactAnalysisRuns?.[0]?.status
    return status === 'QUEUED' || status === 'RUNNING'
  })
  useEffect(() => {
    if (!hasRunningAnalysis) return
    const timer = window.setInterval(() => {
      void loadTask()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [hasRunningAnalysis, loadTask])

  const chatMessages = filterConversationMessages(messages, task || {})

  function handleTaskUpdate(updated: Partial<TaskView>) {
    setTask((previous) => mergeTaskUpdate(previous, updated))
    if (updated.currentStep) setCurrentStep(updated.currentStep)
  }

  function addSavedArtifacts(modelId: string, saved: ArtifactView[]) {
    // A detail read started before this save can still contain the old file list.
    loadTaskSeqRef.current += 1
    setTask(current => current && ({
      ...current,
      models: current.models.map(model => {
        if (model.id !== modelId) return model
        const ids = new Set(model.artifacts.map(file => file.id))
        const added = saved.filter(file => !ids.has(file.id)).map(({ id, name, size, createdAt }) => ({ id, name, size, createdAt }))
        return { ...model, artifacts: [...model.artifacts, ...added] }
      }),
    }))
  }

  const goToStep = useCallback((stepKey: string) => {
    if (stepKey === currentStep) return
    loadTaskSeqRef.current += 1
    const previousStep = currentStep
    setCurrentStep(stepKey)
    setStepError(null)
    fetch('/api/tasks/' + taskId, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentStep: stepKey }),
    }).then(readJsonResponse).then(data => {
      if (data.task) setTask((previous) => mergeTaskUpdate(previous, data.task))
      else {
        setStepError(data.error || '步骤切换失败，请稍后重试')
        setCurrentStep(previousStep)
      }
    }).catch(() => {
      setStepError('步骤切换失败，请检查网络连接后重试')
      setCurrentStep(previousStep)
    })
  }, [currentStep, taskId])

  // 详情页全局快捷键：
  // - j / k        在 STEPS 里前后切换当前步骤（向前/向后）
  // - g d          回到 dashboard
  // - g s          打开设置
  // `?` 与 Escape 由 KeyboardShortcutsButton 内部托管，避免重复绑定。
  // 注意：`g` 是前缀键，1.5s 内的下一个字母才会被消费。
  useEffect(() => {
    let gPrefixAt: number | null = null
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (isTypingTarget(e.target)) return
      // 单键：j / k 切换 step
      if (e.key === 'j' || e.key === 'J') {
        const next = nextStepKey(STEPS, currentStep, 1)
        if (next) { e.preventDefault(); goToStep(next) }
        return
      }
      if (e.key === 'k' || e.key === 'K') {
        const next = nextStepKey(STEPS, currentStep, -1)
        if (next) { e.preventDefault(); goToStep(next) }
        return
      }
      // g 前缀双键
      const r = consumeGPrefix(e, gPrefixAt)
      if (r.isPrefixStart) {
        gPrefixAt = r.nextPrefixAt
        return
      }
      if (r.matched === 'd') {
        e.preventDefault()
        gPrefixAt = null
        router.push('/dashboard')
        return
      }
      if (r.matched === 's') {
        e.preventDefault()
        gPrefixAt = null
        router.push('/settings')
        return
      }
      // 其它键不消费 prefix，但 prefix 已超时由 consumeGPrefix 自己判定
      if (r.matched) gPrefixAt = null
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [currentStep, goToStep, router])

  // 共享浮层要展示的快捷键清单。和上面 handler 严格对齐。
  const SHORTCUTS: ShortcutItem[] = [
    { keys: ['J'], label: '下一步骤' },
    { keys: ['K'], label: '上一步骤' },
    { keys: ['G', 'D'], label: '回到工作台' },
    { keys: ['G', 'S'], label: '打开设置' },
    { keys: ['?'], label: '显示/隐藏此面板' },
    { keys: ['Esc'], label: '关闭弹层' },
  ]

  async function handleChatSend() {
    if (!chatInput.trim() || streaming) return
    const text = chatInput.trim()
    setChatInput(''); setStreaming(true); setStreamingContent('')
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const res = await fetch('/api/tasks/' + taskId + '/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, step: currentStep }),
        signal: controller.signal,
      })
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || '对话服务暂不可用，请稍后重试')
      }
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''; let acc = ''
      let completed = false
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const events = buffer.split('\n\n')
        buffer = events.pop() || ''
        for (const ev of events) {
          let eventName = 'message'; let dataLine = ''
          for (const line of ev.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLine = line.slice(5).trim()
          }
          if (!dataLine) continue
          let payload: { text?: string; message?: ChatMessage | string }
          try {
            payload = JSON.parse(dataLine)
          } catch {
            continue
          }
          if (eventName === 'user-message' && typeof payload.message !== 'string' && payload.message) setMessages(p => [...p, payload.message as ChatMessage])
          else if (eventName === 'delta' && payload.text) { acc += payload.text; setStreamingContent(acc) }
          else if (eventName === 'done') {
            completed = true
            if (typeof payload.message !== 'string' && payload.message) setMessages(p => [...p, payload.message as ChatMessage])
            setStreamingContent('')
          } else if (eventName === 'error') throw new Error(typeof payload.message === 'string' ? payload.message : '对话出错')
        }
      }
      if (!completed) setStreamingContent('')
    } catch (err) {
      if ((err instanceof Error ? err.name : undefined) !== 'AbortError') {
        const msg = errorMessage(err) || '对话失败，请稍后重试'
        // Don't display raw technical errors from SSE stream in chat UI
        const safeMsg = /^[A-Za-z\u4e00-\u9fa5]/.test(msg) && msg.length < 200 ? msg : '对话出现异常，请稍后重试'
        setMessages(p => [...p, { id: 'err-' + Date.now(), role: 'system', content: safeMsg, step: currentStep }])
      }
      setStreamingContent('')
    } finally { setStreaming(false); abortRef.current = null }
  }

  function abortChat() { abortRef.current?.abort() }

  async function handleDelete() {
    if (!deleteConfirm) {
      setDeleteConfirm(true)
      setDeleteError(null)
      setTimeout(() => setDeleteConfirm(false), 3000)
      return
    }
    try {
      const res = await fetch('/api/tasks/' + taskId, { method: 'DELETE' })
      if (!res.ok) {
        const data = await readJsonResponse(res)
        setDeleteError(data.error || '删除失败')
        setDeleteConfirm(false)
        return
      }
      router.push('/dashboard')
      router.refresh()
    } catch (e) {
      setDeleteError(errorMessage(e) || '删除失败，请重试')
      setDeleteConfirm(false)
    }
  }

  function handleExport(format: 'zip' | 'json' | 'csv' | 'md') {
    setExportMenuOpen(false)
    window.open('/api/tasks/' + taskId + '/export?format=' + format, '_blank', 'noopener,noreferrer')
  }

  async function handleDuplicate() {
    setDuplicating(true)
    try {
      const res = await fetch('/api/tasks/' + taskId + '/duplicate', { method: 'POST' })
      const data = await readJsonResponse(res)
      if (!res.ok) throw new Error(data.error || '复制失败')
      router.push('/tasks/' + data.id)
      router.refresh()
    } catch (e) {
      toast.error(errorMessage(e) || '复制任务失败，请稍后重试')
    } finally {
      setDuplicating(false)
    }
  }

  async function copyMarkdownReport() {
    try {
      // Use the submission-scoped export so the clipboard only contains
      // each model's five submission modules — no task title, overview
      // table, export timestamp, or system notes. The full `format=md`
      // export remains available via the "导出" menu.
      const res = await fetch('/api/tasks/' + taskId + '/export?format=md&scope=submission')
      if (!res.ok) throw new Error('导出失败')
      const text = await res.text()
      await navigator.clipboard.writeText(text)
      setMdCopied(true)
      setTimeout(() => setMdCopied(false), 2000)
      toast.success('提交版报告已复制到剪贴板（仅含 5 模块正文）')
    } catch (e) {
      toast.error('复制失败：' + (errorMessage(e) || '请检查浏览器剪贴板权限'))
    }
  }

  // Compute which steps are actually completed based on task data
  const completedSteps = useMemo(() => {
    const set = new Set<string>()
    if (!task) return set

    // DESIGN: completed if user has a description (either AI-generated or custom) or has explicitly progressed past it
    if (currentStep !== 'DESIGN') set.add('DESIGN')

    // INFO: completed if title and description exist
    if (task.title && task.description) set.add('INFO')

    // SCREENSHOT: completed if models exist (either from screenshot analysis or manually added)
    const models = Array.isArray(task.models) ? task.models : []
    if (models.length > 0) set.add('SCREENSHOT')

    // ARTIFACT: completed if at least one model has artifacts uploaded AND analyzed
    const hasArtifacts = models.some((m) =>
      Array.isArray(m.artifacts) && m.artifacts.length > 0
    )
    if (hasArtifacts) set.add('ARTIFACT')

    // REPORT: completed if any model has a report
    const hasReport = models.some((m) =>
      Array.isArray(m.reports) && m.reports.length > 0
    )
    if (hasReport) set.add('REPORT')

    return set
  }, [task, currentStep])

  function renderStepContent() {
    if (!task) return null
    switch (currentStep) {
      case 'DESIGN': return <StepDesign task={task} onUpdate={handleTaskUpdate} onGoToInfo={() => goToStep('INFO')} />
      case 'INFO': return <StepInfo task={task} onUpdate={handleTaskUpdate} onNext={() => goToStep('SCREENSHOT')} onPrev={() => goToStep('DESIGN')} />
      case 'SCREENSHOT': return <StepScreenshot task={task} onRefresh={() => loadTask({ forceStep: 'SCREENSHOT' })} onNext={() => goToStep('ARTIFACT')} onPrev={() => goToStep('INFO')} />
      case 'ARTIFACT': return <StepArtifact task={task} onSaved={addSavedArtifacts} onRefresh={() => loadTask({ keepStep: true })} onNext={() => goToStep('REPORT')} onPrev={() => goToStep('SCREENSHOT')} />
      case 'REPORT': return <StepReport task={task} onRefresh={() => loadTask({ forceStep: 'REPORT' })} onPrev={() => goToStep('ARTIFACT')} />
      default: return null
    }
  }
  if (loading) {
    return (
      <div>
        <div className="flex items-center gap-2 mb-4">
          <Loader2 className="h-4 w-4 text-indigo-400 animate-spin" />
          <span className="text-sm text-gray-400">正在加载任务数据...</span>
        </div>
        <Skeleton className="h-8 w-1/3 mb-4" />
        <Skeleton className="h-4 w-1/4 mb-8" />
        <div className="grid grid-cols-12 gap-6">
          <Skeleton className="col-span-3 h-64 rounded-xl" />
          <Skeleton className="col-span-9 h-96 rounded-xl" />
        </div>
      </div>
    )
  }

  if (!task) {
    if (loadError) {
      return (
        <div className="panel p-8 text-center text-sm text-red-300">
          <AlertTriangle className="h-6 w-6 mx-auto mb-3" />
          <div className="font-medium mb-1">任务加载失败</div>
          <div className="text-gray-400">{loadError}</div>
          <Button variant="secondary" size="sm" className="mt-4" onClick={() => router.push('/dashboard')}>
            返回任务列表
          </Button>
        </div>
      )
    }
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <Loader2 className="h-6 w-6 text-gray-500 animate-spin" />
      </div>
    )
  }

  return (
    <div className="pb-20 lg:pb-6 relative min-h-[80vh]">
      {/* Auto-report notification */}
      {autoReportNote && (
        <div className={cn(
          'fixed top-4 right-4 z-50 px-4 py-3 rounded-xl shadow-2xl backdrop-blur-md max-w-sm text-sm border',
          autoReportNote.type === 'ok'
            ? 'bg-emerald-500/20 border-emerald-500/30 text-emerald-200'
            : 'bg-red-500/20 border-red-500/30 text-red-200',
        )}>
          {autoReportNote.text}
        </div>
      )}

      {/* Inline error banners */}
      {stepError && (
        <div className="mb-4 panel p-3 border-red-500/30 bg-red-500/5 flex items-center gap-2 text-sm text-red-300">
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />
          <span className="flex-1">{stepError}</span>
          <button onClick={() => setStepError(null)} className="text-red-400/70 hover:text-red-300 text-xs">关闭</button>
        </div>
      )}
      {deleteError && (
        <div className="mb-4 panel p-3 border-red-500/30 bg-red-500/5 flex items-center gap-2 text-sm text-red-300">
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />
          <span className="flex-1">{deleteError}</span>
          <button onClick={() => setDeleteError(null)} className="text-red-400/70 hover:text-red-300 text-xs">关闭</button>
        </div>
      )}
      {messagesError && (
        <div className="mb-4 text-xs text-amber-400/80 flex items-center gap-1.5">
          <AlertTriangle className="h-3 w-3" /> 对话历史加载失败：{messagesError}
          <button onClick={loadMessages} className="underline hover:text-amber-300 ml-1">重试</button>
        </div>
      )}
      {/* Top header bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
        <div className="flex items-start gap-3 min-w-0">
          <Link href="/dashboard" className="text-gray-500 hover:text-white transition-colors p-1.5 -ml-1.5 flex-shrink-0 mt-0 rounded-lg hover:bg-white/5">
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <div className="min-w-0">
            <h1 className="display text-2xl sm:text-3xl text-white tracking-tight truncate">
              {task.title || '未命名任务'}
              {task.status === 'COMPLETED' && (
                <span className="ml-2 inline-flex items-center gap-1 align-middle text-[11px] px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/25 text-emerald-300 font-normal">
                  <CheckCircle className="h-3 w-3" /> 已完成
                </span>
              )}
            </h1>
            <div className="flex items-center gap-2 text-[11px] text-gray-500 mt-2 flex-wrap">
              <span className="mono px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10">
                {task.models?.length || 0} 个模型
              </span>
              <span className="mono px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10">
                创建 {new Date(task.createdAt).toLocaleDateString('zh-CN')}
              </span>
              <span className="mono px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10">
                更新 {formatRelativeTime(task.updatedAt)}
              </span>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0 self-start sm:self-auto">
          <Button variant="secondary" size="sm" onClick={() => setShareOpen(true)}>
            <Share2 className="h-3.5 w-3.5" /> 共享
          </Button>
          <div className="relative" ref={exportMenuRef}>
            <Button variant="secondary" size="sm" onClick={() => setExportMenuOpen(v => !v)}>
              <Download className="h-3.5 w-3.5" /> 导出
              <ChevronDown className={cn('h-3 w-3 transition-transform', exportMenuOpen && 'rotate-180')} />
            </Button>
            {exportMenuOpen && (
              <div className="absolute right-0 top-full mt-1 w-52 rounded-xl border border-white/10 bg-[#0f0f17] shadow-xl z-30 overflow-hidden">
                <button
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-gray-200 hover:bg-white/[0.06] text-left"
                  onClick={() => handleExport('zip')}
                >
                  <Download className="h-4 w-4 text-gray-400" />
                  <div>
                    <div className="font-medium">ZIP 报告包</div>
                    <div className="text-[11px] text-gray-500">所有模型的 TXT 评估报告</div>
                  </div>
                </button>
                <button
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-gray-200 hover:bg-white/[0.06] text-left border-t border-white/5"
                  onClick={() => handleExport('json')}
                >
                  <FileJson className="h-4 w-4 text-gray-400" />
                  <div>
                    <div className="font-medium">JSON 结构化数据</div>
                    <div className="text-[11px] text-gray-500">任务 + 模型 + 报告完整数据</div>
                  </div>
                </button>
                <button
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-gray-200 hover:bg-white/[0.06] text-left border-t border-white/5"
                  onClick={() => handleExport('csv')}
                >
                  <FileSpreadsheet className="h-4 w-4 text-gray-400" />
                  <div>
                    <div className="font-medium">CSV 横向对比表</div>
                    <div className="text-[11px] text-gray-500">各模型评分一键对比</div>
                  </div>
                </button>
                <button
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-gray-200 hover:bg-white/[0.06] text-left border-t border-white/5"
                  onClick={() => handleExport('md')}
                >
                  <FileText className="h-4 w-4 text-gray-400" />
                  <div>
                    <div className="font-medium">Markdown 报告</div>
                    <div className="text-[11px] text-gray-500">各模型最新报告及评分概览</div>
                  </div>
                </button>
              </div>
            )}
          </div>
          <KeyboardShortcutsButton shortcuts={SHORTCUTS} />
          <Button variant="secondary" size="sm" onClick={handleDuplicate} disabled={duplicating} title="复制任务">
            {duplicating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Copy className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline ml-1.5">复制</span>
          </Button>
          <Button variant="secondary" size="sm" onClick={copyMarkdownReport} id="copy-md-btn" title={mdCopied ? '已复制到剪贴板' : '复制 Markdown 报告到剪贴板'}>
            {mdCopied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <FileText className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline ml-1.5">{mdCopied ? '已复制' : '复制 MD'}</span>
          </Button>
          <Button
            variant={deleteConfirm ? 'danger' : 'ghost'}
            size="sm"
            onClick={handleDelete}
          >
            {deleteConfirm
              ? <><Check className="h-3.5 w-3.5" /> 再次确认</>
              : <><Trash2 className="h-3.5 w-3.5" /> 删除</>}
          </Button>
        </div>
      </div>

      {/* Mobile step bar */}
      <div className="lg:hidden mb-4">
        <MobileStepBar steps={STEPS} currentStep={currentStep} onChange={goToStep} completedSteps={completedSteps} />
      </div>

      {/* Main grid: sidebar + content */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:gap-6">
        <aside className="hidden lg:block lg:col-span-3 xl:col-span-2">
          <DesktopStepSidebar steps={STEPS} currentStep={currentStep} onChange={goToStep} completedSteps={completedSteps} />
        </aside>

        <main className="lg:col-span-9 xl:col-span-10 min-w-0">
          {renderStepContent()}
        </main>
      </div>

      {/* FAB Chat trigger */}
      <button
        onClick={() => setChatOpen(v => !v)}
        className="fab-trigger fixed bottom-6 right-6 z-50"
        aria-label="打开对话助手"
      >
        {chatOpen ? <X className="h-5 w-5" /> : <Sparkles className="h-5 w-5" />}
        {streaming && <span className="badge">●</span>}
      </button>

      {/* Chat sheet */}
      {chatOpen && (
        <>
          <div
            className="fixed inset-0 bg-black/40 backdrop-blur-sm z-40 lg:hidden"
            onClick={() => setChatOpen(false)}
          />
          <div className="sheet z-40">
            <ChatPanel
              currentStepLabel={STEPS.find(s => s.key === currentStep)?.label || ''}
              messages={chatMessages}
              streamingContent={streamingContent}
              streaming={streaming}
              input={chatInput}
              onInputChange={setChatInput}
              onSend={handleChatSend}
              onAbort={abortChat}
              endRef={chatEndRef}
              onClose={() => setChatOpen(false)}
            />
          </div>
        </>
      )}

      {/* 共享面板 */}
      {shareOpen && (
        <SharePanel taskId={taskId} onClose={() => setShareOpen(false)} />
      )}
    </div>
  )
}
