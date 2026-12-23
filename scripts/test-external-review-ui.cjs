// Run with a production build and trusted local Chromium. See the external-review guide.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { mkdirSync, mkdtempSync } = require('node:fs')
const { readFile } = require('node:fs/promises')
const { join, resolve } = require('node:path')
const { chromium } = require('playwright-core')
const { withReviewerApp } = require('./run-reviewer-journey.cjs')
const { createReviewAccounts, checkReviewAccess } = require('./check-external-review-access.cjs')

const originalPrompt = '整理一份交接清单，让接手人能够按名称查找条目并剔除重复项。'
const changedPrompt = '把交接清单改为按责任人分组，并标注缺少负责人信息的条目。'
const qualityComment = '样例清单仍含重复条目，交接说明不足以验证完整流程。'
const updatedComment = '复核后确认重复条目仍被保留，交接说明缺少运行步骤。'
const reason = '重复条目会影响交接结果，人工记录时额外扣分。'
const privateBackground = '此段合成来源说明仅供内部归档。'

async function download(page, click, path, omitted) {
  const [file] = await Promise.all([page.context().waitForEvent('download', { timeout: 15000 }), click.click()])
  assert.equal(await file.failure(), null)
  const text = await readFile(await file.path(), 'utf8')
  assert.ok(omitted.every(value => !text.includes(value)), '下载中存在不应公开的身份、凭证、内部说明或评语')
  if (path) await file.saveAs(path)
  return text
}

async function createTask(page, title, prompt) {
  const button = name => page.getByRole('button', { name })
  await button('新建任务').click()
  await page.getByPlaceholder(/输入新任务名称/).fill(title)
  await button('创建并进入').click()
  await button(/我已有题目/).waitFor()
  const close = button('关闭对话')
  if (await close.isVisible()) await close.click()
  await button(/我已有题目/).click()
  await page.getByPlaceholder(/把交给待测模型的完整/).fill(prompt)
  await page.getByPlaceholder(/这是一个真实的项目选题/).fill(privateBackground)
  await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PUT' && r.request().postDataJSON()?.backgroundUsed === privateBackground),
    page.getByRole('heading', { name: '填写任务信息' }).click(),
  ])
  await button(/代码开发评测/).waitFor()
  await button(/下一步：截图分析/).click()
  await button(/继续：上传产物/).click()
  await page.getByPlaceholder(/手动添加模型代号/).fill('A')
  await button('添加模型').click()
  await button(/下一步：生成报告/).click()
  await page.getByRole('heading', { name: '评估报告', exact: true }).waitFor()
}

async function saveInitial(page, structured) {
  await page.getByRole('button', { name: '人工录入首评' }).click()
  const dialog = page.getByRole('dialog', { name: '人工录入首评' })
  const input = label => dialog.getByLabel(label, { exact: true })
  if (structured) {
    await input('按 Coding 规则评分').check()
    for (const [label, value] of [['需求完成度', '3'], ['代码质量', '2'], ['轨迹质量', '2']]) {
      await input(label).fill(value)
    }
    for (const [label, value] of [['核心需求未完成', 'yes'], ['结果不可运行或无法验证且无修复指引', 'yes'], ['明显跑题', 'no']]) {
      await input(label).selectOption(value)
    }
  }
  await input('综合评分').fill('3')
  await input('交付效率').fill('6.5')
  await input('产物质量').fill('7.5')
  await input('交付效率评论').fill('提交后仍需要人工补充交接说明。')
  await input('产物质量评论').fill(qualityComment)
  await input('综合评价').fill('清单提供了起点，但尚未满足交接流程。')
  if (structured) await input('综合分调整理由').fill(reason)
  const save = dialog.getByRole('button', { name: '保存首评' })
  if (structured) {
    let committed
    let originalKey
    const path = '**/models/*/report'
    await page.route(path, async route => {
      originalKey = route.request().headers()['idempotency-key']
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 })
      committed = (await response.json()).report
      await response.dispose()
      await route.abort('connectionreset')
    }, { times: 1 })
    await save.click()
    await dialog.getByRole('alert').filter({ hasText: '原样重试' }).waitFor()
    assert.ok(originalKey && committed?.id)
    const [retry] = await Promise.all([page.waitForResponse(path), save.click()])
    assert.equal(retry.status(), 200)
    assert.equal(retry.request().headers()['idempotency-key'], originalKey)
    assert.deepEqual((await retry.json()).report, committed)
    console.log('PASS 首评落库后中断响应，同一弹窗原样重试返回原有 v1 和评分依据')
  } else {
    await save.click()
  }
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText(qualityComment, { exact: true }).waitFor()
}

async function visit(app, dir) {
  const { baseURL, browserPath, temp } = app
  assert.equal(new URL(baseURL).hostname, '127.0.0.1')
  const browser = await chromium.launch({ executablePath: browserPath || undefined,
    env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })
  try {
    const accounts = await createReviewAccounts(browser, app)
    const { page, username, password } = accounts.owner
    page.setDefaultTimeout(15000)
    const button = name => page.getByRole('button', { name })
    const privacy = [username, password, privateBackground]
    const reviewLink = page.getByRole('link', { name: '导出所选版本外审 JSON', exact: true })
    const exportReview = async name => {
      const text = await download(page, reviewLink,
        name ? join(dir, name) : null, [...privacy, qualityComment, updatedComment])
      const bundle = JSON.parse(text)
      assert.equal(bundle.format, 'model-eval-studio/external-review')
      assert.equal(bundle.version, 1)
      assert.ok(!/"(?:editedById|userId|taskId|taskModelId|passwordHash|verificationScreenshotUrls|generationConfig|storageKey)"\s*:/.test(text),
        '外审包带有内部字段')
      return bundle
    }
    await page.goto(baseURL)
    await page.getByRole('link', { name: '已有账号？登录' }).click()
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码', { exact: true }).fill(password).catch(() => { throw new Error('Synthetic owner password field was unavailable') })
    await button('登录').click()
    await page.waitForURL(baseURL + '/dashboard')
    const title = '合成外审 · 交接清单'
    await createTask(page, title, originalPrompt)
    await saveInitial(page, true)
    const history = button(/版本历史/)
    const row = version => button(new RegExp(`^v${version}\\b`))
    await history.click()
    await row(1).click()
    const original = await exportReview('initial-v1.json')
    assert.equal(original.report.parent, null)
    assert.equal(original.report.version, 1)
    assert.equal(original.report.latestVersion, 1)
    assert.equal(original.evidence.binding.parentVersion, null)
    assert.equal(original.evidence.task.prompt, originalPrompt)
    assert.equal(original.evidence.rule.id, 'CODING-5-3-2')
    assert.equal(original.evidence.calculation.rawTotal, 7)
    assert.equal(original.evidence.calculation.cappedTotal, 4)
    assert.equal(original.evidence.calculation.suggestedOverall, 4)
    assert.equal(original.report.overallScore, 3)
    assert.equal(original.evidence.decision.overrideReason, reason)
    console.log('PASS 初评选择两个封顶条件，三项合计 7，规则建议 4，人工记录 3 并保留调整理由')

    await button('人工修订').click()
    const dialog = page.getByRole('dialog', { name: '人工修订报告' })
    await dialog.getByLabel('产物质量评论', { exact: true }).fill(updatedComment)
    const [saved] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && /\/reports\/[^/]+$/.test(new URL(r.url()).pathname)),
      dialog.getByRole('button', { name: '保存为新版本' }).click(),
    ])
    assert.ok(saved.ok())
    assert.deepEqual(saved.request().postDataJSON(), { qualityComment: updatedComment })
    await page.getByText(updatedComment, { exact: true }).waitFor()
    await row(2).click()
    const beforeEdit = await exportReview()
    assert.equal(beforeEdit.report.parent.id, original.report.id)

    await button(/任务信息.*确认任务基本信息/).click()
    await page.getByPlaceholder(/把交给待测模型的完整/).fill(changedPrompt)
    await Promise.all([
      page.waitForResponse(r => r.request().method() === 'PUT' && r.request().postDataJSON()?.description === changedPrompt),
      page.getByRole('heading', { name: '填写任务信息' }).click(),
    ])
    const [changed] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/rubric')),
      button(/Agent 智能体评测/).click(),
    ])
    assert.ok(changed.ok())
    await page.getByText('评分规则已更新', { exact: true }).waitFor()
    await button(/评估报告.*生成最终评估报告/).click()
    await history.click()
    await row(1).click()
    await page.getByText(qualityComment, { exact: true }).waitFor()
    const historyHref = await reviewLink.getAttribute('href')
    const earlier = await exportReview('historical-v1.json')
    assert.deepEqual(earlier.evidence, original.evidence)
    assert.equal(earlier.report.id, original.report.id)
    assert.equal(earlier.report.latestVersion, 2)
    await row(2).click()
    await page.getByText(updatedComment, { exact: true }).waitFor()
    const latestHref = await reviewLink.getAttribute('href')
    const latest = await exportReview('current-v2.json')
    assert.deepEqual(latest.evidence, beforeEdit.evidence)
    assert.deepEqual(latest.report.parent, { id: original.report.id, version: 1 })
    assert.equal(latest.evidence.binding.parentVersion, 1)
    for (const field of ['task', 'rule', 'input', 'calculation', 'decision']) {
      assert.deepEqual(latest.evidence[field], original.evidence[field], field)
    }
    console.log('PASS 仅修订质量评语得到 v2；任务题面和模板切换后，历史 v1 与当前 v2 保留原题、规则、输入和人工覆盖')

    await checkReviewAccess(browser, baseURL, accounts, [{ href: historyHref, file: earlier }, { href: latestHref, file: latest }])

    await button('导出').click()
    const ordinary = JSON.parse(await download(page, button(/JSON 结构化数据/), join(dir, 'ordinary.json'), [username, password]))
    assert.equal(ordinary.task.description, changedPrompt)
    assert.equal(ordinary.models[0].report.qualityComment, updatedComment)
    assert.ok(!Object.hasOwn(ordinary, 'evidence'))
    await button('导出').click()
    const md = await download(page, button(/Markdown 报告/), join(dir, 'ordinary.md'), privacy)
    assert.ok(md.includes(changedPrompt) && md.includes(updatedComment) && md.includes('采用版本：v2'))
    console.log('PASS 原有任务 JSON 和 Markdown 保留最新题面与新版质量评语')

    await page.getByRole('link', { name: '返回工作台' }).click()
    await createTask(page, '合成手填 · 文档归档', '为交接文档增加目录，便于接手人查阅。')
    await saveInitial(page, false)
    await history.click()
    await row(1).click()
    const manual = await exportReview('manual-unavailable.json')
    assert.deepEqual(manual.evidence, { status: 'unavailable', reason: 'no-versioned-inputs' })
    console.log('PASS 普通手填报告可正常导出并明确缺少版本化评分输入')
  } finally { await browser.close() }
}

async function main() {
  const [pgBin, path] = process.argv.slice(2)
  if (!pgBin || !path || process.argv.length !== 4) throw new Error('Usage: node scripts/test-external-review-ui.cjs PG_BIN OUTPUT_DIR')
  mkdirSync(resolve(path), { recursive: true })
  const dir = mkdtempSync(join(resolve(path), 'run-'))
  await withReviewerApp(pgBin, app => visit(app, dir))
  for (const [name, status] of [['initial-v1.json', 0], ['historical-v1.json', 0], ['current-v2.json', 0], ['manual-unavailable.json', 2]]) {
    const result = spawnSync(process.execPath, [join(__dirname, 'verify-external-review.cjs'), join(dir, name)], {
      cwd: dir, env: { PATH: process.env.PATH }, encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.status, status, `独立核验 ${name}`)
    console.log(`PASS 数据库已关闭，独立核验 ${name} 返回 ${status}`)
    if (name === 'current-v2.json' || name === 'manual-unavailable.json') console.log(result.stdout.trimEnd())
  }
  console.log('外审验收输出目录', dir)
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
