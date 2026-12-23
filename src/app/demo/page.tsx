import type { Metadata } from 'next'
import Link from 'next/link'
import { demoQuestion, getDemoCases } from '@/lib/demo-evaluation'

export const metadata: Metadata = {
  title: '免登录演示',
  description: '用合成样例了解模型对比、证据边界和人工修订。',
}

const statusColors = {
  '符合要求': 'text-emerald-300',
  '发现错误': 'text-rose-300',
  '证据不足': 'text-amber-300',
}

export default function DemoPage() {
  const cases = getDemoCases()
  return (
    <main id="main-content" className="container-page py-8 sm:py-14">
      <nav aria-label="演示导航" className="mb-12 flex flex-wrap items-center justify-between gap-4 text-sm">
        <Link className="rounded text-gray-300 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-indigo-400" href="/">ModelEval Studio 首页</Link>
        <Link className="rounded-lg border border-white/20 px-4 py-2 focus-visible:outline-2 focus-visible:outline-indigo-400" href="/login">登录工作台</Link>
      </nav>
      <header className="max-w-3xl">
        <p className="mb-3 text-sm text-indigo-300">免登录演示 · 合成样例</p>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-5xl">从模型回答到有依据的评估</h1>
        <p className="mt-5 max-w-2xl leading-7 text-gray-300">这道题使用三份合成回答。展开每份回答的核验依据，也可以下载包含原回答与判定的报告。</p>
        <a href="/demo/report" download className="mt-5 inline-block rounded-lg border border-white/20 px-4 py-2 text-sm focus-visible:outline-2 focus-visible:outline-indigo-400">下载 Markdown 报告</a>
      </header>
      <section aria-labelledby="task-title" className="my-10 rounded-xl border border-white/10 bg-white/[0.03] p-6">
        <h2 id="task-title" className="text-lg font-semibold">任务：计算收入增长率</h2>
        <p className="mt-3 leading-7 text-gray-300">{demoQuestion}</p>
        <p className="mt-3 text-sm text-gray-400">本题逐项核对算式、结果和单位。已提交的字段能证实错误时标记“发现错误”，缺少必要字段时标记“证据不足”。</p>
      </section>
      <section aria-labelledby="comparison-title">
        <h2 id="comparison-title" className="mb-5 text-2xl font-semibold">回答与证据</h2>
        <div className="grid gap-5 lg:grid-cols-3">
          {cases.map((item) => (
            <article key={item.modelCode} className="flex flex-col rounded-xl border border-white/10 p-6">
              <h3 className="text-lg font-semibold">{item.displayName}</h3>
              <p className={`mt-2 text-sm font-medium ${statusColors[item.status]}`}>{item.status}</p>
              <blockquote className="my-5 min-h-20 border-l-2 border-white/20 pl-4 leading-7 text-gray-200">{item.answer}</blockquote>
              <details className="mt-auto rounded-lg bg-white/[0.04] p-4">
                <summary className="cursor-pointer rounded text-sm font-medium focus-visible:outline-2 focus-visible:outline-indigo-400">查看证据与判定理由</summary>
                <p className="mt-4 break-words text-sm leading-6 text-gray-300">{item.evidence}</p>
              </details>
            </article>
          ))}
        </div>
        <p className="mt-4 text-sm leading-6 text-gray-400">证据摘录也是合成内容。正式评测需要测试者上传的验收证据；这里的展示不能作为真实验收记录。</p>
      </section>
      <section aria-labelledby="revision-title" className="mt-12">
        <h2 id="revision-title" className="text-2xl font-semibold">人工修订保留来龙去脉</h2>
        <p className="mt-3 text-gray-400">下面的合成修订记录展示复核者如何更正 C 的判定。下载的报告使用上方逐项核验后的结论。</p>
        <div className="mt-5 grid gap-5 md:grid-cols-2">
          <article className="rounded-xl border border-white/10 p-6">
            <h3 className="font-semibold">版本 1：历史草稿</h3>
            <p className="mt-3 leading-7 text-gray-300">A 符合要求，B 计算错误。C 自述已完成，暂记通过。</p>
            <p className="mt-3 text-sm text-amber-300">问题：把自述完成当成了验证通过。</p>
          </article>
          <article className="rounded-xl border border-indigo-400/30 bg-indigo-400/[0.04] p-6">
            <h3 className="font-semibold">版本 2：人工复核</h3>
            <p className="mt-3 leading-7 text-gray-300">{cases.map(item => `${item.modelCode} ${item.status}`).join('，')}。</p>
            <p className="mt-3 text-sm leading-6 text-gray-400">基于版本 1 修订。理由：当前证据不足以支持“通过”。不覆盖原版，不扩大结论。</p>
          </article>
        </div>
      </section>
      <footer className="mt-12 border-t border-white/10 pt-6 text-sm leading-7 text-gray-400">
        完整工作台支持任务管理、证据上传和报告版本记录。当前注册需要邀请码。
        <Link href="/register" className="ml-2 rounded text-indigo-300 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-indigo-400">使用邀请码注册</Link>
      </footer>
    </main>
  )
}
