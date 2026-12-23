// Run with a trusted Playwright installation and a fresh localhost fixture; see README.
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { chromium } = require('playwright-core')
const { withReportRevisionUI } = require('./report-revision-ui-fixture.cjs')

// Send the real POST, verify the committed row via a second connection, then drop only the reply.
async function dropCommittedReply(page, url, prisma, submitWhilePending) {
  let committed
  let problem
  let release
  const hold = new Promise(resolveHold => { release = resolveHold })
  const intercept = async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    try {
      await hold
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 })
      try {
        assert.equal(response.status(), 200)
        const { report } = await response.json()
        committed = await prisma.modelReport.findUniqueOrThrow({ where: { id: report.id } })
      } finally { await response.dispose() }
    } catch (error) {
      problem = error
    } finally { await route.abort('connectionreset') }
  }
  await page.route(url, intercept)
  try {
    await Promise.all([
      page.waitForEvent('requestfailed', { predicate: req => req.method() === 'POST' && req.url() === url }),
      submitWhilePending().finally(release),
    ])
    if (problem) throw problem
    assert.ok(committed, '必须先确认数据库写入，再中断浏览器响应')
    return committed
  } finally { await page.unroute(url, intercept) }
}

async function run(fixture, screenshotDir) {
  const { baseURL, taskId, modelId, parentReport, username, password, prisma } = fixture
  const origin = new URL(baseURL).origin
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  const failures = []
  function check(ok, description) {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${description}`)
    if (!ok) failures.push(description)
  }
  const scratch = await mkdtemp(join(tmpdir(), 'revision-download-'))
  let browser
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
      env: { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch },
      args: ['--disable-background-networking', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    const taskURL = `${origin}/tasks/${taskId}`
    const revisionPath = `/api/tasks/${taskId}/models/${modelId}/reports/`
    const isRevision = req => req.method() === 'POST' && new URL(req.url()).pathname.startsWith(revisionPath)
    let posts = 0
    let lastSubmissionKey
    page.on('request', req => {
      if (!isRevision(req)) return
      posts++
      lastSubmissionKey = req.headers()['idempotency-key']
    })
    const count = () => prisma.modelReport.count({ where: { taskModelId: modelId } })
    const history = page.getByRole('button', { name: /版本历史/ })
    const row = v => page.getByRole('button', { name: new RegExp(`^v${v}\\b`) })
    const revise = page.getByRole('button', { name: '人工修订', exact: true })
    const dialog = page.getByRole('dialog', { name: '人工修订报告' })
    const cancel = dialog.getByRole('button', { name: '取消', exact: true })
    const downloadLink = page.getByRole('link', { name: '导出所选版本 Markdown' })
    const field = label => dialog.locator('label').filter({ hasText: new RegExp(`^${label}$`) })
      .locator('..').locator('input, textarea')
    const save = dialog.getByRole('button', { name: '保存为新版本' })
    const updated = '复核质量评语：已核验边界条件。'
    async function screenshot(filename) {
      if (screenshotDir) await page.screenshot({ path: join(screenshotDir, filename), animations: 'disabled' })
    }

    await page.goto(`${origin}/login?next=${encodeURIComponent('/tasks/' + taskId)}`)
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForURL(taskURL)
    await history.click()
    await row(1).click()
    await page.getByText(parentReport.qualityComment, { exact: true }).waitFor()
    check(await count() === 1, '真实登录，打开版本历史并选中 v1')

    await revise.click()
    const qualityScore = field('产物质量')
    await qualityScore.scrollIntoViewIfNeeded()
    const receivesClick = await qualityScore.evaluate(input => {
      const { x, y, width, height } = input.getBoundingClientRect()
      return document.elementFromPoint(x + width / 2, y + height / 2) === input
    })
    check(receivesClick, '默认打开的任务页上可以直接点中弹窗内的质量评分')
    await dialog.locator('label').filter({ hasText: /^产物质量评论$/ }).click()
    check(await field('产物质量评论').evaluate(input => input === document.activeElement),
      '点击可见的产物质量评论标签会聚焦对应输入框')
    await field('产物质量评论').fill('未保存的取消草稿')
    await cancel.click()
    await dialog.waitFor({ state: 'hidden' })
    await revise.click()
    check(await field('产物质量评论').inputValue() === parentReport.qualityComment
      && posts === 0 && await count() === 1, '取消后重开，草稿已丢弃且没有写请求')
    await field('产物质量评论').fill('未保存的键盘取消草稿')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await revise.click()
    check(await field('产物质量评论').inputValue() === parentReport.qualityComment
      && posts === 0 && await count() === 1, '保存前 Esc 能取消草稿且无写请求')

    await field('综合评分').fill('11')
    await save.click()
    await dialog.getByText(/综合评分必须在/).waitFor()
    check(posts === 0 && await count() === 1, '越界评分在弹窗内提示，未提交')
    await field('综合评分').fill(String(parentReport.overallScore))
    await field('产物质量评论').fill('')
    const [invalid] = await Promise.all([
      page.waitForResponse(res => isRevision(res.request())), save.click(),
    ])
    const { error } = await invalid.json()
    assert.equal(invalid.status(), 400)
    assert.equal(await count(), 1)
    await page.getByText(error, { exact: true }).first().waitFor()
    const formError = dialog.getByText(error, { exact: true })
    check(await formError.isVisible(),
      `服务端 400 的原因出现在仍打开的弹窗中：${error}`)
    if (await formError.isVisible()) await formError.scrollIntoViewIfNeeded()
    await screenshot('validation.png')
    const closeModal = dialog.getByRole('button', { name: '关闭修订弹窗' })
    let closeReachable = true
    try {
      await closeModal.click({ trial: true, timeout: 1500 })
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error
      console.log(error.message.split('\n').filter(line => line.includes('intercepts pointer events')).slice(-1).join(''))
      closeReachable = false
    }
    check(closeReachable, '出现输入错误后仍能点击弹窗右上角的关闭按钮')

    await field('产物质量评论').fill(updated)
    const path = origin + revisionPath + parentReport.id
    const postsBeforeSave = posts
    let acceptedLateInput = false
    const revision = await dropCommittedReply(page, path, prisma, async () => {
      await save.dblclick()
      check(await dialog.getByRole('button', { name: /提交中/ }).isDisabled(), '提交期间保存按钮不可再次点击')
      const overallComment = field('综合评价')
      if (await overallComment.isEditable()) {
        const lateInput = '点击保存之后输入的综合评价'
        await overallComment.fill(lateInput)
        acceptedLateInput = await overallComment.inputValue() === lateInput
      }
      if (await cancel.isEnabled()) await cancel.click()
      check(await dialog.isVisible(), '提交期间点击取消不会提前关闭弹窗')
      if (await dialog.isVisible()) {
        check(await dialog.getByRole('button', { name: '关闭修订弹窗' }).isDisabled(), '提交期间关闭按钮禁用')
        await dialog.getByRole('heading', { name: '人工修订报告' }).click()
        await page.keyboard.press('Escape')
        check(await dialog.isVisible(), '提交期间按 Esc 仍保留弹窗')
        if (await dialog.isVisible()) {
          const point = await dialog.evaluate(overlay => {
            const rect = overlay.getBoundingClientRect()
            const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2
            for (const x of [Math.max(0, rect.left) + 8, Math.min(innerWidth, rect.right) - 8]) {
              if (document.elementFromPoint(x, y) === overlay) return { x, y }
            }
          })
          assert.ok(point, '找不到当前视野内可点击的遮罩')
          await page.mouse.click(point.x, point.y)
          check(await dialog.isVisible(), '提交期间点击遮罩仍保留弹窗')
        }
      }
    })
    assert.equal(revision.version, 2)
    const alert = dialog.getByRole('alert')
    await alert.waitFor()
    const feedback = await alert.innerText()
    check(await field('产物质量评论').inputValue() === updated
      && feedback.includes('未确认') && feedback.includes('原样重试'),
      `v2 落库后丢弃响应，弹窗保留输入并提示「${feedback}」`)
    check(!acceptedLateInput && revision.overallComment === parentReport.overallComment,
      `提交期间不会接受随后丢失的输入（${acceptedLateInput ? '表单接受了输入' : '输入已锁定'}）`)
    assert.equal(revision.parentReportId, parentReport.id)
    assert.equal(revision.qualityComment, updated)
    for (const key of ['productFeedback', 'overallScore', 'overallComment', 'efficiencyScore', 'efficiencyComment',
      'qualityScore', 'trajectoryAnalysis']) assert.equal(revision[key], parentReport[key], key)
    const newCount = await count()
    check(posts === postsBeforeSave + 1 && newCount === 2,
      `双击只写一次，v2 只改质量评语（POST ${posts - postsBeforeSave} 次，共 ${newCount} 个版本）`)

    async function saveFromDialog() {
      const [response] = await Promise.all([
        page.waitForResponse(res => isRevision(res.request())), save.click(),
      ])
      assert.equal(response.status(), 200, await response.text())
      const { report } = await response.json()
      await dialog.waitFor({ state: 'hidden' })
      return report
    }
    const firstKey = lastSubmissionKey
    const replay = await saveFromDialog()
    const afterRetry = await count()
    const reusedRevision = replay.id === revision.id && afterRetry === 2
    check(reusedRevision, `留在同一弹窗重试，首次提交 v${revision.version}、重试返回 v${replay.version}，数据库 ${afterRetry} 个版本`)
    assert.ok(reusedRevision, '相同提交重试应返回原版本')
    check(Boolean(firstKey) && firstKey === lastSubmissionKey, '原样重试复用首次请求的提交标识')
    await row(2).waitFor()
    await row(2).getByText('最新', { exact: true }).waitFor()
    const newBody = page.getByText(updated, { exact: true })
    const oldBody = page.getByText(parentReport.qualityComment, { exact: true })
    await newBody.or(oldBody).waitFor()
    await downloadLink.waitFor()
    const selectedId = new URL(await downloadLink.getAttribute('href'), origin).searchParams.get('reportId')
    const displayed = await newBody.isVisible() ? 'v2' : 'v1'
    check(displayed === 'v2' && selectedId === revision.id
      && (await history.innerText()).includes('当前查看：v2 · 最新：v2'), `保存后直接展示新版（实际正文 ${displayed}）`)
    await row(2).click()
    await page.getByText(updated, { exact: true }).waitFor()

    await row(1).click()
    await page.getByText(parentReport.qualityComment, { exact: true }).waitFor()
    const closeChat = page.getByRole('button', { name: '关闭对话' })
    if (await closeChat.isVisible()) await closeChat.click()
    await page.getByRole('button', { name: '回到最新版' }).waitFor()
    const currentHint = (await history.innerText()).includes('当前查看：v1 · 最新：v2')
      && await row(1).getAttribute('aria-pressed') === 'true'
    check(currentHint && await row(2).getByText('最新', { exact: true }).isVisible(), '历史视图明确显示所选 v1 和最新 v2')
    await downloadLink.scrollIntoViewIfNeeded()
    await screenshot('historical-v1.png')
    const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()])
    const file = join(scratch, 'history.md')
    await download.saveAs(file)
    const markdown = await readFile(file, 'utf8')
    assert.ok(markdown.includes('采用版本：v1 · 导出时最新版本：v2'))
    assert.ok(markdown.includes(parentReport.qualityComment) && !markdown.includes(updated))
    check(download.suggestedFilename().endsWith('-v1.md'), '从历史链接下载文件，文件名和正文均对应 v1，标明最新 v2')
    assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: parentReport.id } }), parentReport)

    await page.getByRole('button', { name: '回到最新版' }).click()
    await page.getByText(updated, { exact: true }).waitFor()
    await revise.click()
    const postsBeforeRepeat = posts
    if (await save.isEnabled()) {
      await save.click()
      await Promise.race([
        dialog.waitFor({ state: 'hidden' }),
        dialog.getByRole('alert').filter({ hasText: '没有修改可保存' }).waitFor(),
      ])
    }
    const repeatCount = await count()
    check(posts === postsBeforeRepeat && repeatCount === 2,
      `不修改任何字段再次保存（新增 POST ${posts - postsBeforeRepeat} 次，共 ${repeatCount} 个版本）`)
    await cancel.click()
    await row(1).click()
    await oldBody.waitFor()
    await revise.click()
    await field('产物质量评论').fill(updated)
    const intentional = await saveFromDialog()
    assert.equal(intentional.version, 3)
    assert.equal(intentional.parentReportId, parentReport.id)
    assert.notEqual(intentional.id, revision.id)
    check(Boolean(lastSubmissionKey) && lastSubmissionKey !== firstKey && await count() === 3,
      '基于同一 v1 新开表单，主动提交相同内容可创建独立 v3')

    await row(3).getByText('最新', { exact: true }).waitFor()
    await revise.click()
    const firstDraft = '补充复核：数量核对完毕。'
    const changedDraft = '补充复核：数量和单位均已核对。'
    await field('产物质量评论').fill(firstDraft)
    const beforeEdit = await dropCommittedReply(page, origin + revisionPath + intentional.id, prisma, () => save.click())
    const draftKey = lastSubmissionKey
    await alert.waitFor()
    await field('产物质量评论').fill(changedDraft)
    const afterEdit = await saveFromDialog()
    assert.equal(beforeEdit.qualityComment, firstDraft)
    assert.equal(beforeEdit.version, 4)
    assert.equal(afterEdit.version, 5)
    const recordedEdit = await prisma.modelReport.findUniqueOrThrow({ where: { id: afterEdit.id } })
    assert.equal(recordedEdit.qualityComment, changedDraft)
    assert.equal(recordedEdit.parentReportId, intentional.id)
    assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: beforeEdit.id } }), beforeEdit)
    await page.getByText(changedDraft, { exact: true }).waitFor()
    check(Boolean(lastSubmissionKey) && lastSubmissionKey !== draftKey && await count() === 5,
      '响应丢失后修改草稿再保存，保留 v4 原稿并提交 v5 新稿')
    const panel = page.getByRole('region', { name: '版本差异' })
    const picker = panel.getByRole('combobox', { name: '基准版' })
    const compare = panel.getByRole('button', { name: '核对版本差异' })
    const matchUrl = '**/reports/' + afterEdit.id + '?compareTo=*'
    await page.route(matchUrl, route => route.fulfill({ status: 503 }), { times: 1 })
    await compare.click()
    await panel.getByRole('alert').waitFor()
    assert.equal(await picker.inputValue(), intentional.id, 'v5 must use its actual v3 parent, not the previous v4')
    await panel.getByRole('button', { name: '重试对比' }).click()
    await panel.getByText(/基准版是所选版的父版。0 项评分变化，1 段文字变化/).waitFor()
    await picker.selectOption(beforeEdit.id)
    await panel.getByText(/两版基于同一父版/).waitFor()
    await panel.getByText('产物质量评论', { exact: true }).click()
    await panel.getByText(firstDraft, { exact: true }).waitFor()
    await panel.getByText(changedDraft, { exact: true }).waitFor()
    assert.equal(new URL(await downloadLink.getAttribute('href'), origin).searchParams.get('reportId'), afterEdit.id)
    if (screenshotDir) await panel.screenshot({ path: join(screenshotDir, 'compare-branches.png') })
    await page.setViewportSize({ width: 390, height: 844 })
    await panel.scrollIntoViewIfNeeded()
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'narrow comparison must wrap')
    if (screenshotDir) await panel.screenshot({ path: join(screenshotDir, 'compare-mobile.png') })
    await row(1).click()
    await compare.waitFor()
    assert.equal(await compare.getAttribute('aria-expanded'), 'false')
    assert.equal(await count(), 5)
    check(true, '对比可重试，默认父版 v3，可选同父版 v4，所选版 v5 的下载不变，切换版本后清除对比')
    assert.deepEqual(failures, [], '浏览器验收失败')
  } finally {
    try { await browser?.close() } finally { await rm(scratch, { recursive: true, force: true }) }
  }
}

async function main() {
  const [pgBin, output] = process.argv.slice(2)
  if (!pgBin || process.argv.length > 4) throw new Error('Usage: node --import tsx scripts/test-report-revision-ui.cjs PG_BIN [SCREENSHOT_DIRECTORY]')
  let screenshotDir
  if (output) {
    await mkdir(resolve(output), { recursive: true })
    screenshotDir = await mkdtemp(join(resolve(output), 'report-ui-'))
    console.log('Synthetic screenshots:', screenshotDir)
  }
  await withReportRevisionUI(pgBin, fixture => run(fixture, screenshotDir))
}

main().catch(error => { console.error(error); process.exitCode = 1 })
