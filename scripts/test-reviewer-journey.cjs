// Browser half of scripts/run-reviewer-journey.cjs. All writes go through visible controls.
const assert = require('node:assert/strict')
const { mkdir, readFile } = require('node:fs/promises')
const { join } = require('node:path')
const { chromium } = require('playwright-core')
const { cases } = require('./reviewer-journey-cases.cjs')

async function download(page, control, path) {
  const [file] = await Promise.all([page.context().waitForEvent('download', { timeout: 15000 }), control.click()])
  await file.saveAs(path)
  assert.equal(await file.failure(), null)
  return readFile(path, 'utf8')
}

async function createTask(page, task) {
  const button = name => page.getByRole('button', { name })
  await button('新建任务').click()
  await page.getByPlaceholder(/输入新任务名称/).fill(task.title)
  await button('创建并进入').click()
  await button(/我已有题目/).waitFor()
  const closeChat = button('关闭对话')
  if (await closeChat.isVisible()) await closeChat.click()
  await button(/我已有题目/).click()
  await page.getByPlaceholder(/把交给待测模型的完整/).fill(task.prompt)
  await page.getByPlaceholder(/这是一个真实的项目选题/).fill(task.background)
  // The information fields save on blur; finish that write before moving to another step.
  await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PUT' && r.request().postDataJSON()?.backgroundUsed === task.background),
    page.getByRole('heading', { name: '填写任务信息' }).click(),
  ])
  await button(/Agent 智能体评测/).click()
  await page.getByText('评分规则已更新', { exact: true }).waitFor()
  await button(/下一步：截图分析/).click()
  await button(/继续：上传产物/).click()
  await page.getByPlaceholder(/手动添加模型代号/).fill(task.models.map(model => model.code).join(','))
  await button('添加模型').click()
  const documentStart = await page.evaluate(() => performance.timeOrigin)
  const artifactIds = new Map()
  for (const model of task.models) {
    const panel = page.locator('.panel').filter({ has: page.getByText(model.code, { exact: true }) })
      .filter({ has: button('粘贴文本') })
    await panel.getByRole('button', { name: '粘贴文本' }).click()
    const paste = page.getByRole('dialog')
    await paste.getByPlaceholder(/将模型输出的文本内容/).fill(model.answer)
    const [uploaded] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/artifacts')),
      paste.getByRole('button', { name: '添加', exact: true }).click(),
    ])
    assert.equal(uploaded.status(), 200, '文本产物未保存')
    const { artifact, hasAiConfig } = await uploaded.json()
    assert.equal(hasAiConfig, false, '正式保存回执应表明当前合成账号未配置 AI')
    assert.ok(artifact.id)
    assert.equal(artifact.name, '文本内容.txt')
    artifactIds.set(model.code, artifact.id)
    await paste.waitFor({ state: 'hidden' })
    await page.getByText('文本原答已保存，可继续人工评审。', { exact: true }).waitFor()
    await page.getByText(/当前账号未配置 AI/).first().waitFor()
    await panel.getByText('1 个文件', { exact: true }).waitFor()
    await panel.getByText(artifact.name, { exact: true }).waitFor()
    assert.equal(await panel.getByRole('alert').count(), 0, '保存成功后卡片不应显示分析失败')
    console.log(`PASS ${task.slug}/${model.code} 文本已保存，当前卡片显示 1 个文件及文件名，可继续人工评审`)
  }
  await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PUT' && r.request().postDataJSON()?.currentStep === 'REPORT'),
    button(/下一步：生成报告/).click(),
  ])
  await page.getByRole('heading', { name: '评估报告', exact: true }).waitFor()
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart, '粘贴与打开报告期间不应重新加载页面')
  const closeReportChat = button('关闭对话')
  if (await closeReportChat.isVisible()) await closeReportChat.click()
  return artifactIds
}

async function initialReport(page, model, artifactId, dir, screenshotForm) {
  const button = name => page.getByRole('button', { name })
  await button(/综合/).filter({ has: page.getByText(model.code, { exact: true }) }).click()
  const link = page.getByRole('link', { name: '下载', exact: true })
  await link.waitFor()
  const href = await link.getAttribute('href')
  assert.ok(href?.endsWith('/artifacts/' + artifactId + '/download'), '下载链接应指向该模型刚保存的原答')
  const answer = await download(page, link, join(dir, model.code + '.txt'))
  assert.equal(answer, model.answer, '正式下载的匿名原答应与提交内容逐字一致')
  await button('人工录入首评').click()
  const dialog = page.getByRole('dialog', { name: '人工录入首评' })
  for (const [label, key] of [
    ['综合评分', 'overallScore'], ['交付效率', 'efficiencyScore'], ['产物质量', 'qualityScore'],
    ['综合评价', 'overallComment'], ['交付效率评论', 'efficiencyComment'], ['产物质量评论', 'qualityComment'],
  ]) {
    await dialog.getByLabel(label, { exact: true }).fill(String(model.initial[key]))
  }
  if (screenshotForm) await dialog.locator('fieldset').screenshot({ path: join(dir, 'initial-form.png') })
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/report')),
    dialog.getByRole('button', { name: '保存首评', exact: true }).click(),
  ])
  assert.ok(saved.ok(), '人工首评未保存')
  const { report } = await saved.json()
  assert.equal(report.version, 1)
  assert.equal(report.parentReportId, null)
  assert.equal(report.source, 'MANUAL')
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText(model.initial.qualityComment, { exact: true }).waitFor()
  console.log(`PASS ${model.code} 原答下载一致，人工首评 v1 已保存`)
}

async function reviseAndDownload(page, task, dir) {
  const { revision } = task
  const button = name => page.getByRole('button', { name })
  await button(/综合/).filter({ has: page.getByText(revision.code, { exact: true }) }).click()
  const history = button(/版本历史/)
  await history.click()
  const row = version => button(new RegExp(`^v${version}\\b`))
  await row(1).click()
  await button('人工修订').click()
  const dialog = page.getByRole('dialog', { name: '人工修订报告' })
  await dialog.getByLabel('产物质量评论', { exact: true }).fill(revision.qualityComment)
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && /\/reports\/[^/]+$/.test(new URL(r.url()).pathname)),
    dialog.getByRole('button', { name: '保存为新版本' }).click(),
  ])
  assert.deepEqual(saved.request().postDataJSON(), { qualityComment: revision.qualityComment })
  assert.ok(saved.ok())
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText(revision.qualityComment, { exact: true }).waitFor()
  await row(1).click()
  const parent = task.models.find(model => model.code === revision.code)
  await page.getByText(parent.initial.qualityComment, { exact: true }).waitFor()
  assert.ok((await history.innerText()).includes('当前查看：v1 · 最新：v2'))
  await history.locator('..').screenshot({ path: join(dir, 'selected-history.png') })
  await download(page, page.getByRole('link', { name: '导出所选版本 Markdown' }), join(dir, 'historical.md'))
  await button('回到最新版').click()
  await page.getByText(revision.qualityComment, { exact: true }).waitFor()
  console.log(`PASS ${task.slug}/${revision.code} 仅修订质量评语，选择并下载历史 v1，返回最新 v2`)
}

async function runReviewerJourney({ baseURL, username, password, browserPath, temp, outputDir }) {
  assert.equal(new URL(baseURL).hostname, '127.0.0.1')
  const browser = await chromium.launch({ executablePath: browserPath || undefined,
    env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
    let external = 0
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === baseURL) return route.continue()
      external++
      return route.abort()
    })
    const page = await context.newPage()
    let reportGenerationRequests = 0
    let analysisRequests = 0
    let badRequests = 0
    page.on('request', req => {
      if (req.method() !== 'POST') return
      const path = new URL(req.url()).pathname
      if (path.endsWith('/generate-report')) reportGenerationRequests++
      if (/\/(?:artifact-analysis|analyze-artifacts|analyze-screenshots)$/.test(path)) analysisRequests++
    })
    page.on('response', res => {
      if (res.status() === 400 && new URL(res.url()).origin === baseURL) badRequests++
    })
    page.setDefaultTimeout(15000)
    await page.goto(baseURL)
    await page.getByRole('link', { name: '已有账号？登录' }).click()
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForURL(baseURL + '/dashboard')
    console.log('PASS 从首页登录空白工作台')
    for (const task of cases) {
      const dir = join(outputDir, task.slug)
      await mkdir(dir, { recursive: true })
      console.log(`开始 ${task.slug}`)
      const artifactIds = await createTask(page, task)
      for (const model of task.models) {
        await initialReport(page, model, artifactIds.get(model.code), dir, task === cases[0] && model === task.models[0])
      }
      if (task.revision) await reviseAndDownload(page, task, dir)
      for (const [format, label] of [['md', /Markdown 报告/], ['json', /JSON 结构化数据/]]) {
        await page.getByRole('button', { name: '导出', exact: true }).click()
        await download(page, page.getByRole('button', { name: label }), join(dir, 'latest.' + format))
      }
      console.log(`PASS ${task.slug} 已下载最新 Markdown 与 JSON`)
      await page.getByRole('link', { name: '返回工作台' }).click()
      await page.waitForURL(baseURL + '/dashboard')
    }
    console.log(`请求计数：本地产物或截图分析 POST ${analysisRequests} 次，generate-report 请求 ${reportGenerationRequests} 次，HTTP 400 响应 ${badRequests} 次，浏览器非本机来源请求 ${external} 次`)
    assert.equal(badRequests, 0, '人工评阅期间不应出现 HTTP 400')
    assert.equal(analysisRequests, 0, '无 AI 配置的人工评阅期间不应向分析入口提交请求')
    assert.equal(reportGenerationRequests, 0, '人工评阅期间不应调用报告生成入口')
    assert.equal(external, 0, '浏览器尝试访问非 localhost 的来源')
  } finally { await browser.close() }
}

module.exports = { runReviewerJourney }
