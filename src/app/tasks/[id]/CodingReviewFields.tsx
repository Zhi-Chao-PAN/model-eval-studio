'use client'

import { useCallback } from 'react'
import { Input, Label, Select } from '@/components/ui/input'
import { useAsyncResource } from '@/hooks/use-async-resource'
import { calculateCodingReview, CODING_REVIEW_RULE_V1, isCanonicalCodingRubric, type CodingPoints, type CodingConditions } from '@/lib/coding-review'

const dimensions = CODING_REVIEW_RULE_V1.rubric.dimensions.map(dimension => ({ ...dimension, key: dimension.key as keyof CodingPoints }))
const caps = [
  { key: 'coreIncomplete', label: '核心需求未完成' },
  { key: 'unverifiableWithoutFix', label: '结果不可运行或无法验证且无修复指引' },
  { key: 'offTopic', label: '明显跑题' },
] as const

export interface CodingDraft {
  points: Record<keyof CodingPoints, string>
  conditions: Record<keyof CodingConditions, string>
}

type ReviewTask = { title: string; prompt: string }
export type TaskCodingDraft = CodingDraft & { task: ReviewTask }

function emptyDraft(task: ReviewTask): TaskCodingDraft {
  return {
    task,
    points: { requirementCompletion: '', codeQuality: '', trajectoryQuality: '' },
    conditions: { coreIncomplete: '', unverifiableWithoutFix: '', offTopic: '' },
  }
}

export function readCodingDraft(draft: CodingDraft | null) {
  if (!draft) return null
  const points = {} as CodingPoints
  const conditions = {} as CodingConditions
  for (const { key, scoreRange: [min, max] } of dimensions) {
    const value = Number(draft.points[key])
    if (draft.points[key].trim() === '' || !Number.isInteger(value) || value < min || value > max) return null
    points[key] = value
  }
  for (const { key } of caps) {
    const value = draft.conditions[key]
    if (value !== 'yes' && value !== 'no') return null
    conditions[key] = value === 'yes'
  }
  return { points, conditions, result: calculateCodingReview(points, conditions) }
}

export function matchesCodingReceipt(receipt: unknown, suggestedOverall: number, overrideReason: string | null): boolean {
  return typeof receipt === 'object' && receipt !== null
    && 'suggestedOverall' in receipt && receipt.suggestedOverall === suggestedOverall
    && 'overrideReason' in receipt && receipt.overrideReason === overrideReason
}

interface Props {
  taskId: string
  independent: boolean
  draft: TaskCodingDraft | null
  setDraft: (value: TaskCodingDraft | null) => void
  review: ReturnType<typeof readCodingDraft>
}

export function CodingReviewFields({ taskId, independent, draft, setDraft, review }: Props) {
  const load = useCallback(async (signal: AbortSignal) => {
    const response = await fetch(`/api/tasks/${taskId}/rubric?reviewBasis=1`, { signal, cache: 'no-store' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || '评分规则加载失败')
    if (typeof data.reviewTask?.title !== 'string' || typeof data.reviewTask.prompt !== 'string') {
      throw new Error('未能读取评分题面')
    }
    const task: ReviewTask = { title: data.reviewTask.title, prompt: data.reviewTask.prompt }
    return { task, canonical: isCanonicalCodingRubric(data.rubric) }
  }, [taskId])
  const rubric = useAsyncResource(taskId, load)
  if (rubric.error) return <p className="text-xs text-amber-300">评分题面或规则加载失败。<button type="button" className="underline" onClick={rubric.refresh}>重新加载</button></p>
  if (!rubric.data) return <p className="text-xs text-gray-400">正在读取评分题面与规则…</p>
  if (!rubric.data.canonical) return <p className="text-xs text-gray-400">使用内置「代码开发评测（5+3+2）」完整模板后，可录入逐项分与封顶条件。</p>
  const reviewTask = rubric.data.task
  if (!reviewTask.prompt.trim()) return <p className="text-xs text-gray-400">请先在任务信息中保存题面，再按 Coding 规则评分。</p>
  return (
    <div className="space-y-3 rounded-lg border border-white/10 p-3">
      <label className="inline-flex items-center gap-2 text-sm">
        <input type="checkbox" checked={Boolean(draft)} onChange={event => setDraft(event.target.checked ? emptyDraft(reviewTask) : null)} />
        {independent ? '按 Coding 规则独立复核' : '按 Coding 规则评分'}
      </label>
      {draft && <>
        {independent && <p className="text-xs text-gray-300">基于 AI v1 创建人工修订。本次分项与封顶判断将随新版本保存。</p>}
        <details open={independent} className="text-xs text-gray-300">
          <summary className="cursor-pointer">查看本次评分题面与分档</summary>
          <p className="mt-2 font-medium">当前任务题面 · {draft.task.title}</p>
          <p className="whitespace-pre-wrap">{draft.task.prompt}</p>
          <p className="mt-2 font-medium">Coding 5+3+2 · 规则版本 {CODING_REVIEW_RULE_V1.version}</p>
          <p>{CODING_REVIEW_RULE_V1.rubric.overallFormula}</p>
          {dimensions.map(dim => <div key={dim.key} className="mt-2">
            <p className="font-medium">{dim.label}</p>
            {Object.entries(dim.scoreGuide || {}).reverse().map(([score, guide]) =>
              <p key={score}>{score} 分 · {guide}</p>)}
          </div>)}
        </details>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {dimensions.map(dim => (
            <div key={dim.key} className="space-y-1">
              <Label htmlFor={'coding-' + dim.key}>{dim.label}</Label>
              <Input id={'coding-' + dim.key} type="number" min={dim.scoreRange[0]} max={dim.scoreRange[1]} step={1}
                placeholder={dim.scoreRange.join('–')} value={draft.points[dim.key]}
                onChange={event => setDraft({ ...draft, points: { ...draft.points, [dim.key]: event.target.value } })} />
            </div>
          ))}
        </div>
        {caps.map(cap => (
          <div key={cap.key} className="flex items-center justify-between gap-2">
            <div><Label htmlFor={'coding-' + cap.key}>{cap.label}</Label>
              <span className="ml-2 text-xs text-gray-400">封顶 {CODING_REVIEW_RULE_V1.caps[cap.key]} 分</span></div>
            <Select id={'coding-' + cap.key} className="w-28 shrink-0 bg-zinc-900"
              value={draft.conditions[cap.key]}
              onChange={event => setDraft({ ...draft, conditions: { ...draft.conditions, [cap.key]: event.target.value } })}>
              <option value="">请选择</option><option value="yes">是</option><option value="no">否</option>
            </Select>
          </div>
        ))}
        <div aria-live="polite" className="space-y-1 text-sm text-indigo-200">
          {review ? <>
            <p>逐项合计 {review.result.rawTotal} 分，建议综合分 {review.result.suggestedOverall} 分。</p>
            {review.result.triggeredCaps.length > 0 && (
              <p className="text-xs">已触发{caps.filter(cap => review.conditions[cap.key]).map(cap => `「${cap.label}」${CODING_REVIEW_RULE_V1.caps[cap.key]} 分封顶`).join('、')}。</p>
            )}
            {review.result.suggestedOverall === 0 && (
              <p className="text-xs">正式综合评分范围为 1–10 分，请填写可记录的分数并说明调整理由。</p>
            )}
          </> : '填完三项分数并确认每项封顶条件后，可查看建议综合分。'}
        </div>
        <p className="text-xs text-gray-400">请在下方填写正式评分。交付效率与产物质量由评审者分别给分。</p>
      </>}
    </div>
  )
}
