import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { GET } from '@/app/demo/report/route'

test('匿名下载与本地演示导出相同的合成报告', async () => {
  const response = GET()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8')
  const disposition = response.headers.get('content-disposition') ?? ''
  assert.match(disposition, /^attachment;/)
  const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/)?.[1]
  assert.ok(encodedName)
  assert.equal(decodeURIComponent(encodedName), '收入增长率合成评估报告.md')

  const download = await response.text()
  // CI also runs on Node 20, which uses the installed TS loader for this command.
  const local = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/demo-report.cjs'], { encoding: 'utf8' })
  assert.equal(download, local)
  for (const [name, verdict] of [['A', '符合要求'], ['B', '发现错误'], ['C', '证据不足']]) {
    const section = download.split(`## 示例模型 ${name}\n`)[1]?.split('\n## ')[0]
    assert.ok(section?.includes(verdict), `示例模型 ${name} 缺少判定“${verdict}”`)
    assert.ok(section.includes('采用版本：未知 · 导出时最新版本：未知 · 来源：未知 · 基于版本：未知'))
  }
  assert.doesNotMatch(download, /(?:综合评分：|交付效率（|产物质量（)\d/)
})
