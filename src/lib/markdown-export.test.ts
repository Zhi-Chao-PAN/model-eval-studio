import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildMarkdownPayload } from './markdown-export'

const task = {
  title: '收入增长率',
  models: [
    { modelCode: 'A', reports: [{ overallScore: 8, efficiencyScore: 7.5, qualityScore: 9 }] },
    { modelCode: 'C', reports: [{ overallScore: null, verificationSummary: '证据不足' }] },
    { modelCode: 'D', reports: [] },
  ],
}

test('Markdown export preserves reported scores, missing values and verification notes', () => {
  const markdown = buildMarkdownPayload(task)
  assert.ok(markdown.includes('| A | 8 | 7.5 | 9 |'))
  assert.ok(markdown.includes('| C | - | - | - |'))
  assert.ok(markdown.includes('### 验证说明\n\n证据不足'))
  assert.ok(markdown.includes('## D\n\n*暂无评估报告*'))
  assert.doesNotMatch(markdown, /导出时间/)
})

test('the workbench can include its export timestamp', () => {
  const date = new Date('2026-01-01T00:00:00Z')
  assert.ok(buildMarkdownPayload(task, date).includes('> 导出时间：' + date.toLocaleString('zh-CN')))
})

test('two revisions from v1 retain their own provenance, scores and comments', () => {
  const privateFields = {
    editedById: 'PRIVATE_EDITOR',
    editNote: 'PRIVATE_NOTE',
    generationSnapshot: 'PRIVATE_SNAPSHOT',
    generationConfig: 'PRIVATE_QUESTION_BANK',
    parentReportId: 'PRIVATE_PARENT_ID',
  }
  const v2 = { ...privateFields, version: 2, parentVersion: 1, source: 'AI_ADJUSTED', overallScore: 6, overallComment: '二版评语' }
  const v3 = { ...privateFields, version: 3, parentVersion: 1, source: 'MANUAL', overallScore: 8, overallComment: '三版评语' }
  for (const [adopted, other, source] of [[v2, v3, 'AI 调整'], [v3, v2, '人工修订']] as const) {
    const markdown = buildMarkdownPayload({
      title: '合成修订',
      models: [{ modelCode: 'A', latestVersion: 3, reports: [adopted] }],
    })
    assert.ok(markdown.includes(`> 采用版本：v${adopted.version} · 导出时最新版本：v3 · 来源：${source} · 基于版本：v1`))
    assert.ok(markdown.includes(`| A | ${adopted.overallScore} | - | - |`))
    assert.ok(markdown.includes(`**综合评分：${adopted.overallScore} / 10**`))
    assert.ok(markdown.includes(adopted.overallComment))
    assert.ok(!markdown.includes(other.overallComment))
    assert.doesNotMatch(markdown, /PRIVATE_/)
  }
})

test('missing provenance is unknown independently for each field', () => {
  const markdown = buildMarkdownPayload({
    title: '合成旧报告',
    models: [
      { modelCode: 'A', reports: [{ overallComment: '保留旧报告正文' }] },
      { modelCode: 'B', reports: [{ version: 7, source: 'AI_GENERATED' }] },
      { modelCode: 'C', latestVersion: 5, reports: [{ version: null, parentVersion: 2 }] },
      { modelCode: 'D', reports: [] },
    ],
  })
  assert.ok(markdown.includes('## A\n\n> 采用版本：未知 · 导出时最新版本：未知 · 来源：未知 · 基于版本：未知'))
  assert.ok(markdown.includes('保留旧报告正文'))
  assert.ok(markdown.includes('## B\n\n> 采用版本：v7 · 导出时最新版本：未知 · 来源：AI 生成 · 基于版本：未知'))
  assert.ok(markdown.includes('## C\n\n> 采用版本：未知 · 导出时最新版本：v5 · 来源：未知 · 基于版本：v2'))
  assert.ok(markdown.includes('## D\n\n*暂无评估报告*'))
})

test('invalid version numbers and unrecognized source text are never exported as provenance', () => {
  const markdown = buildMarkdownPayload({
    title: '合成异常记录',
    models: [{ modelCode: 'A', latestVersion: 2.5, reports: [{ version: -1, parentVersion: 0, source: 'PRIVATE_SOURCE' }] }],
  })
  assert.ok(markdown.includes('> 采用版本：未知 · 导出时最新版本：未知 · 来源：未知 · 基于版本：未知'))
  assert.doesNotMatch(markdown, /PRIVATE_SOURCE/)
})
