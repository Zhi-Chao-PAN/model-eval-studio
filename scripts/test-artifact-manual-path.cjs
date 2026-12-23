// node --import tsx scripts/test-artifact-manual-path.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { resolve } = require('node:path')
const { text } = require('node:stream/consumers')
const { PrismaClient } = require('@prisma/client')
const { chromium } = require('playwright-core')
const { encrypt } = require('../src/lib/crypto.ts')
const { withReportApp } = require('./report-revision-ui-fixture.cjs')
const { withReportDatabase } = require('./with-report-database.cjs')

// Replace only the analysis-start HTTP response. The delayed error makes it
// possible to check that saving and displaying the original do not wait for AI.
async function withAnalysisStub(visit) {
  let attempts = 0
  let release
  const gate = new Promise(done => { release = done })
  const server = createServer(async (req, res) => {
    if (req.url !== '/artifact-analysis' || req.method !== 'POST') { res.writeHead(404).end(); return }
    const first = ++attempts === 1
    if (first) await gate
    res.writeHead(first ? 503 : 202, { 'content-type': 'application/json' })
    res.end(JSON.stringify(first ? { error: '合成分析服务暂不可用' } : { run: { status: 'QUEUED' } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await visit(`http://127.0.0.1:${server.address().port}/artifact-analysis`, release)
    assert.equal(attempts, 2, 'Expected one automatic and one explicitly requested analysis')
  } finally {
    release()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
}

async function checkBrowser(origin, fixture, stubURL, release, temp) {
  const { username, password, taskId, modelId, answer } = fixture
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] })
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
    const analysisPath = `/api/tasks/${taskId}/models/${modelId}/artifact-analysis`
    const artifactPath = `/api/tasks/${taskId}/models/${modelId}/artifacts`
    const manualPath = `/api/tasks/${taskId}/models/${modelId}/report`
    let forbiddenRequests = 0
    await ctx.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin || (req.method() === 'POST' &&
          ![analysisPath, artifactPath, manualPath, '/api/auth/login'].includes(url.pathname))) {
        forbiddenRequests++
        return route.abort()
      }
      if (url.pathname !== analysisPath || req.method() !== 'POST') return route.continue()
      // Forward just the synthetic body, never the browser's cookie or credentials.
      const res = await fetch(stubURL, { method: 'POST', body: req.postData(), redirect: 'error' })
      return route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
    })
    const page = await ctx.newPage()
    page.setDefaultTimeout(12000)
    const button = name => page.getByRole('button', { name })
    const taskURL = origin + '/tasks/' + taskId
    await page.goto(origin + '/login?next=' + encodeURIComponent('/tasks/' + taskId))
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await button('登录').click()
    await page.waitForURL(taskURL)
    const config = await ctx.request.get(origin + '/api/user/ai-config')
    assert.equal(config.status(), 200)
    assert.equal((await config.json()).config.hasApiKey, true)
    await button('粘贴文本').waitFor()
    const closeChat = button('关闭对话')
    if (await closeChat.isVisible()) await closeChat.click()
    await button('粘贴文本').click()
    const paste = page.getByRole('dialog')
    await paste.getByRole('textbox').fill(answer)
    const [saved] = await Promise.all([
      page.waitForResponse(res => res.url() === origin + artifactPath && res.request().method() === 'POST'),
      page.waitForRequest(req => req.url() === origin + analysisPath && req.method() === 'POST'),
      paste.getByRole('button', { name: '添加', exact: true }).click(),
    ])
    assert.ok(saved.ok(), 'Text must be persisted before analysis')
    await page.getByText('文本内容.txt', { exact: true }).waitFor()
    assert.equal((await saved.json()).hasAiConfig, true, 'Use the uploading editor’s configuration')
    console.log('PASS 已配置的编辑者保存原答后自动发起预分析；响应仍未返回时页面已显示文件')
    release()
    await page.getByRole('alert').filter({ hasText: '合成分析服务暂不可用' }).waitFor()
    await page.getByText(/产物已保存.*预分析失败/).waitFor()
    const retryControl = button(/^(开始产物分析|重新分析)$/)
    assert.ok(await retryControl.isEnabled())

    await button(/下一步：.*报告/).click()
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: '下载', exact: true }).click()])
    assert.equal(await text(await file.createReadStream()), answer, 'Downloaded original differs from the synthetic submission')
    await button('人工录入首评').click()
    const dialog = page.getByRole('dialog', { name: '人工录入首评' })
    for (const [label, value] of [
      ['综合评分', '8'], ['交付效率', '7'], ['产物质量', '9'], ['综合评价', '合成样例完成两项要求。'],
      ['交付效率评论', '一次给出两行原答。'], ['产物质量评论', '已逐行对照合成输入。'],
    ]) await dialog.getByLabel(label, { exact: true }).fill(value)
    const [report] = await Promise.all([
      page.waitForResponse(res => res.url() === origin + manualPath && res.request().method() === 'POST'),
      dialog.getByRole('button', { name: '保存首评', exact: true }).click(),
    ])
    assert.ok(report.ok(), 'Manual report save failed')
    await dialog.waitFor({ state: 'hidden' })
    console.log('PASS 回环替身返回 HTTP 503 后，直接下载原答并保存人工首评；中途未刷新或重试 AI')
    await button(/产物分析.*上传各模型产物/).click()
    const [retry] = await Promise.all([
      page.waitForResponse(res => res.url() === origin + analysisPath && res.request().method() === 'POST'),
      retryControl.click(),
    ])
    assert.equal(retry.status(), 202)
    await page.getByText(/已提交后台产物分析/).waitFor()
    console.log('PASS 返回产物步骤仍可显式启动分析；收到回环替身的 HTTP 202 提交回执')
    // The production handler must reject a file POST without a same-origin browser context.
    const missingOrigin = await ctx.request.post(origin + artifactPath, { maxRedirects: 0, multipart: {
      files: { name: 'review.txt', mimeType: 'text/plain', buffer: Buffer.from(answer) },
    } })
    assert.equal(missingOrigin.status(), 403)
    assert.match((await missingOrigin.json()).error, /CSRF/)
    console.log('PASS 生产服务拒绝缺少来源的附件上传')
    assert.equal(forbiddenRequests, 0, 'Unexpected origin or unrelated POST')
  } finally { release(); await browser.close() }
}

async function run({ temp, env, databaseURL }) {
  const prisma = new PrismaClient({ datasourceUrl: databaseURL })
  const username = 'synthetic-editor'
  const password = randomBytes(24).toString('hex')
  const answer = '第一行：合成输入为 2。\n第二行：加 3 后得到 5。'
  const encryptionKey = randomBytes(32).toString('hex')
  process.env.ENCRYPTION_KEY = encryptionKey
  try {
    const owner = await prisma.user.create({ data: { username: 'synthetic-owner', passwordHash: 'unused' } })
    const editor = await prisma.user.create({ data: {
      username, passwordHash: await require('bcryptjs').hash(password, 4),
      aiBaseUrl: 'https://fixture.invalid', aiApiKey: encrypt(randomBytes(24).toString('hex')), aiModelName: 'fixture',
    } })
    const task = await prisma.task.create({ data: { userId: owner.id, title: '合成产物故障恢复', currentStep: 'ARTIFACT',
      status: 'IN_PROGRESS', collaborators: { create: { userId: editor.id, role: 'EDITOR' } } } })
    const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'A' } })
    const fixture = { username, password, taskId: task.id, modelId: model.id, answer }
    const setup = { temp, env: { ...env, ENCRYPTION_KEY: encryptionKey }, sessionSecret: randomBytes(32).toString('hex') }
    try {
      await withAnalysisStub((url, release) => withReportApp(resolve(__dirname, '..'), setup,
        origin => checkBrowser(origin, fixture, url, release, temp)))
    } catch (error) {
      throw new Error(String(error.message).replaceAll(password, '[redacted]'))
    }
    const where = { taskModelId: model.id }
    const rows = await prisma.modelReport.findMany({ where, select: { version: true, source: true, overallScore: true,
      efficiencyScore: true, qualityScore: true, editedById: true } })
    assert.deepEqual(rows, [{ version: 1, source: 'MANUAL', overallScore: 8, efficiencyScore: 7, qualityScore: 9, editedById: editor.id }])
    assert.equal(await prisma.artifactAnalysisRun.count({ where }), 0)
    console.log('PASS 真实数据库核实 MANUAL v1、编辑者和三项分数；未启动模型工作流')
  } finally { await prisma.$disconnect() }
}

if (process.argv.length !== 3) throw new Error('Usage: node --import tsx scripts/test-artifact-manual-path.cjs PG_BIN')
withReportDatabase(process.argv[2], run).catch(error => { console.error(error); process.exitCode = 1 })
