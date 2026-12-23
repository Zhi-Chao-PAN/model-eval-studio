'use client'

import { useCallback, useState } from 'react'
import { GitCompareArrows } from 'lucide-react'
import { useAsyncResource } from '@/hooks/use-async-resource'
import { defaultComparison, type ReportComparison } from '@/lib/report-comparison'

type Version = { id: string; version: number; parentReportId: string | null }
type Props = { modelUrl: string; selected: Version; versions: Version[] }

function useComparison(url: string | null, baseId: string | undefined, selectedId: string) {
  const load = useCallback(async (signal: AbortSignal): Promise<ReportComparison> => {
    if (!url) throw new Error('请选择基准版')
    const response = await fetch(url, { signal, cache: 'no-store' })
    if (!response.ok) throw new Error('无法读取这两版报告，请检查权限和版本记录。')
    const data = await response.json()
    if (data?.base?.id !== baseId || data?.selected?.id !== selectedId) {
      throw new Error('返回的版本与所选版本不符，请重试。')
    }
    return data
  }, [url, baseId, selectedId])
  return useAsyncResource(url, load)
}

export function ReportComparisonPanel({ modelUrl, selected, versions }: Props) {
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState('')
  const others = versions.filter(v => v.id !== selected.id)
  const base = others.find(v => v.id === choice) ?? defaultComparison(selected, versions)
  const baseId = base?.id
  const url = open && baseId ? `${modelUrl}/reports/${selected.id}?compareTo=${baseId}` : null
  const result = useComparison(url, baseId, selected.id)
  if (!base) return null

  return <section aria-label="版本差异" className="border-y border-white/10 py-2 text-xs text-gray-300">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="inline-flex items-center gap-2 rounded py-1 text-cyan-300 focus-visible:outline-2 focus-visible:outline-cyan-300">
      <GitCompareArrows size={15} aria-hidden />
      {open ? '收起版本差异' : '核对版本差异'}
    </button>
    {open && <div className="mt-2 space-y-3 pb-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">基准版
          <select value={base.id} onChange={event => setChoice(event.target.value)}
            className="rounded border border-white/20 bg-[var(--bg-soft)] px-2 py-1.5 text-white focus-visible:outline-2 focus-visible:outline-cyan-300">
            {others.map(v => <option key={v.id} value={v.id}>
              v{v.version}{selected.parentReportId === v.id ? '（父版）' : ''}
            </option>)}
          </select>
        </label>
        <span>对照所选版 v{selected.version}</span>
      </div>
      {result.loading && <p role="status">正在核对两版报告…</p>}
      {result.error && <p role="alert" className="text-amber-300">
        {result.error} <button className="underline" onClick={result.refresh}>重试对比</button>
      </p>}
      {result.data && <Comparison data={result.data} />}
    </div>}
  </section>
}

function Comparison({ data }: { data: ReportComparison }) {
  const { base, selected, screenshots, scores, changes } = data
  const changedScores = scores.filter(score => score.delta !== 0).length
  return <>
    <p role="status">{data.relationship}。{changedScores} 项评分变化，{changes.length} 段文字变化。</p>
    <table className="w-full text-right tabular-nums">
      <caption className="sr-only">从基准版到所选版的评分变化</caption>
      <thead><tr className="text-gray-400">
        <th scope="col" className="text-left">评分项</th>
        <th scope="col">v{base.version}</th>
        <th scope="col">v{selected.version}</th>
        <th scope="col">变化</th>
      </tr></thead>
      <tbody>{scores.map(score => <tr key={score.label} className="border-t border-white/10">
        <th scope="row" className="py-1.5 text-left font-normal">{score.label}</th>
        <td>{score.before}</td><td className="text-white">{score.after}</td>
        <td className={score.delta ? 'text-cyan-300' : 'text-gray-400'}>
          {score.delta === 0 ? '持平' : `${score.delta > 0 ? '+' : ''}${score.delta}`}
        </td>
      </tr>)}</tbody>
    </table>
    <p className={screenshots.changed ? 'text-amber-300' : 'text-gray-400'}>
      {screenshots.changed
        ? `验收截图有变化，基准版 ${screenshots.before} 张，所选版 ${screenshots.after} 张。`
        : `两版均有 ${screenshots.after} 张可识别的验收截图。`}
    </p>
    <div className="space-y-1.5 leading-relaxed [overflow-wrap:anywhere]">
      {[base, selected].map(({ id, version, decision }) => <p key={id}>
        v{version} · {decision ? `Coding 建议综合分 ${decision.suggestedOverall}` : '缺少可复算的 Coding 依据'}
        {decision?.overrideReason && <span className="block whitespace-pre-wrap text-amber-200">调整理由 · {decision.overrideReason}</span>}
      </p>)}
    </div>
    {changes.map(({ label, before, after }) => <details key={label} className="border-t border-white/10 pt-2">
      <summary className="cursor-pointer rounded py-1 text-white focus-visible:outline-2 focus-visible:outline-cyan-300">{label}</summary>
      <div className="mt-2 space-y-3 leading-relaxed [overflow-wrap:anywhere]">
        <div><p className="text-gray-400">基准版 v{base.version}</p>
          <p className="whitespace-pre-wrap">{before ?? '未记录'}</p></div>
        <div className="border-l-2 border-cyan-400/70 pl-2"><p className="text-cyan-300">所选版 v{selected.version}</p>
          <p className="whitespace-pre-wrap">{after ?? '未记录'}</p></div>
      </div>
    </details>)}
  </>
}
