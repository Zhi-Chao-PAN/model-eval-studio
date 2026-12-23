// Real Chromium, the local workflow worker, and a synthetic OpenAI-compatible provider.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { withReportDatabase } = require('./with-report-database.cjs')
const { installReviewerDatabase } = require('./run-reviewer-journey.cjs')
const { withLocalWorkflowApp } = require('./with-local-workflow-app.cjs')
const { withSyntheticProvider } = require('./synthetic-workflow-provider.cjs')

const title = '合成复核 · 周转箱清单'
const aiPrompt = '按箱列出合成周转箱中的物品。'
const firstReviewPrompt = '汇总合成周转箱的物品总数，并检查重复箱号。'
const reviewedPrompt = '复核合成周转箱清单，去除重复箱号，并提供可验证的汇总步骤。'
const laterPrompt = '下一轮改为按货架分组。'
const reason = '重复箱号影响交接，人工核验后再扣一分。'
const updatedComment = '复核登记后补充质量评语。'
const points = { requirementCompletion: 3, codeQuality: 2, trajectoryQuality: 2 }
const conditions = { coreIncomplete: true, unverifiableWithoutFix: true, offTopic: false }

async function expectStatus(response, status = 200) {
  assert.equal(response.status(), status, new URL(response.url()).pathname + ' returned HTTP ' + response.status())
  return response.json()
}

async function editTask(page, description, rubric) {
  const button = name => page.getByRole('button', { name, exact: typeof name === 'string' })
  await button(/任务信息.*确认任务基本信息/).click()
  await page.getByPlaceholder(/把交给待测模型的完整/).fill(description)
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PUT' && r.request().postDataJSON()?.description === description),
    page.getByRole('heading', { name: '填写任务信息' }).click(),
  ])
  assert.ok(saved.ok())
  if (rubric) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/rubric')),
      button(rubric === 'CODING' ? /代码开发评测/ : /Agent 智能体评测/).click(),
    ])
    assert.equal((await expectStatus(response)).rubric.templateType, rubric)
  }
}

async function visit({ origin, callbacks, auth, provider, prisma, temp, baseline, dir }) {
  const { chromium } = require('playwright-core')
  const executablePath = process.env.CHROMIUM_EXECUTABLE || undefined
  // Full Chrome in headless mode delivers animation frames on headless macOS.
  // Keep supporting explicit executables and existing shell-only installations.
  const browser = await chromium.launch({ executablePath,
    channel: !executablePath && existsSync(chromium.executablePath()) ? 'chromium' : undefined,
    env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  }).catch(error => {
    if (!/executable (?:doesn't exist|does not exist)|ENOENT/i.test(error.message)) throw error
    throw new Error(process.env.CHROMIUM_EXECUTABLE
      ? 'Chromium: check that CHROMIUM_EXECUTABLE points to the browser executable.'
      : 'Chromium is missing. Run pnpm exec playwright-core install --no-shell chromium or set CHROMIUM_EXECUTABLE.')
  })
  try {
    const ctx = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
    await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    const api = ctx.request
    const page = await ctx.newPage()
    const rendersFrames = await page.evaluate(() => new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 5000)
      requestAnimationFrame(() => { clearTimeout(timer); resolve(true) })
    }))
    if (!rendersFrames) throw new Error('Chromium opened but delivered no animation frame in 5s. Run pnpm exec playwright-core install --no-shell chromium and unset CHROMIUM_EXECUTABLE, or point it to full Chrome.')
    page.setDefaultTimeout(30000)
    const button = name => page.getByRole('button', { name, exact: typeof name === 'string' })
    await page.goto('/')
    await page.getByRole('link', { name: '已有账号？登录' }).click()
    await page.getByLabel('用户名').fill(auth.username)
    await page.getByLabel('密码', { exact: true }).fill(auth.password)
    await button('登录').click()
    await page.waitForURL(origin + '/dashboard')
    await expectStatus(await api.put('/api/user/ai-config', { data: {
      provider: 'OPENAI_COMPAT', baseUrl: provider.baseURL, modelName: provider.model, apiKey: provider.apiKey,
    } }))
    const { task } = await expectStatus(await api.post('/api/tasks', { data: { title, description: aiPrompt, requirementType: 'AGENT' } }))
    const taskURL = '/tasks/' + task.id
    const taskApi = '/api' + taskURL
    await expectStatus(await api.put(taskApi, { data: { currentStep: 'ARTIFACT', status: 'IN_PROGRESS' } }))
    const { models } = await expectStatus(await api.post(taskApi + '/models', { data: { modelCodes: ['A'] } }))
    assert.deepEqual(models.map(model => model.modelCode), ['A'])
    const base = taskApi + '/models/' + models[0].id
    const { rubric } = await expectStatus(await api.get(taskApi + '/rubric'))
    assert.equal(rubric.templateType, 'AGENT')
    await expectStatus(await api.post(base + '/artifacts', { data: { name: 'inventory.txt', textContent: '合成周转箱：三箱各两件。' } }))
    console.log('PASS fresh browser login and authenticated task, model and synthetic input creation on the installed database.')
    const row = n => button(new RegExp('^v' + n + '\\b'))
    const dialog = page.getByRole('dialog', { name: '人工修订报告' })
    const exportVersion = async fileName => {
      const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: '导出所选版本外审 JSON' }).click()])
      await file.saveAs(join(dir, fileName))
      const text = readFileSync(join(dir, fileName), 'utf8')
      for (const sentinel of [...Object.values(auth), provider.apiKey, '合成周转箱：三箱各两件。', updatedComment]) {
        assert.ok(!text.includes(sentinel), 'Unexpected private fixture value in external review')
      }
      assert.ok(!/"(?:userId|editedById|taskModelId|passwordHash|generationConfig|storageKey)"\s*:/.test(text))
      return JSON.parse(text)
    }
    await page.goto(taskURL)
    await button('粘贴文本').waitFor()
    const chat = button('关闭对话')
    if (await chat.isVisible()) await chat.click()
    await button('粘贴文本').click()
    const paste = page.getByRole('dialog', { name: '粘贴产物文本' })
    await paste.getByPlaceholder(/将模型输出/).fill('合成周转箱：三箱两件共六件，重复箱号未检查。')
    const [submission] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/artifact-analysis') && r.request().method() === 'POST'),
      paste.getByRole('button', { name: '添加', exact: true }).click(),
    ])
    const { run } = await expectStatus(submission, 202)
    assert.ok(run.workflowRunId)
    await button(/评估报告.*生成最终评估报告/).click()
    await page.getByText('我依据合成周转箱清单复核了记录。', { exact: true }).first().waitFor({ timeout: 90000 })
    assert.ok(callbacks.flow > 0 && callbacks.step > 0 && callbacks.failed === 0)
    assert.deepEqual([provider.counts.file, provider.counts.synthesis, provider.counts.report, provider.counts.unexpected], [2, 1, 1, 0])
    const openHistory = async () => {
      await button(/版本历史/).click()
      await row(1).click()
    }
    await openHistory()
    const v1 = await exportVersion('initial-v1.json')
    const parentRow = () => prisma.modelReport.findUniqueOrThrow({ where: { id: v1.report.id } })
    const before = await parentRow()
    assert.deepEqual(v1.evidence, { status: 'unavailable', reason: 'no-versioned-inputs' })
    assert.deepEqual([v1.report.source, v1.report.version, v1.report.overallScore], ['AI_GENERATED', 1, 8])
    console.log('PASS browser paste started the real local worker. Provider requests 2 file, 1 synthesis, 1 report. AI v1 scored 8 and has no versioned Coding inputs.')
    await editTask(page, firstReviewPrompt, 'CODING')
    await button(/评估报告.*生成最终评估报告/).click()
    await openHistory()
    await button('人工修订').click()
    if (baseline) {
      assert.equal(await dialog.getByRole('checkbox').count(), 0)
      const response = await api.post(base + '/reports/' + v1.report.id, { data: {
        overallScore: 3, codingReview: { points, conditions, expectedTitle: title, expectedPrompt: firstReviewPrompt, overrideReason: reason },
      } })
      const failure = await expectStatus(response, 400)
      assert.match(failure.error, /修订沿用所选父版的评分依据/)
      const { reports } = await expectStatus(await api.get(base + '/reports'))
      assert.deepEqual(reports.map(r => r.id), [v1.report.id])
      console.log('BASELINE revision dialog offers no Coding inputs. Valid fresh input on AI v1 returned 400: ' + failure.error + ' History still contains only the original v1.')
      return
    }
    await candidate({ page, ctx, button, row, dialog, taskURL, base, v1, exportVersion, openHistory })
    assert.ok(isDeepStrictEqual(await parentRow(), before), 'The entire original AI v1 database row must remain unchanged')
    console.log('PASS all stored AI v1 columns remained unchanged across both revisions and downloads.')
    // The local worker app stores uploads in its disposable working directory.
    // A parser failure can still return HTTP 200, so inspect the persisted preview.
    const workbook = new (require('exceljs').Workbook)()
    workbook.addWorksheet('合成复核').addRow(['A', 7.5])
    const multipart = {
      files: { name: 'review.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: await workbook.xlsx.writeBuffer() },
    }
    const { artifacts } = await expectStatus(await api.post(base + '/artifacts', { maxRedirects: 0, multipart }))
    assert.equal(artifacts.length, 1)
    const stored = await prisma.modelArtifact.findUniqueOrThrow({ where: { id: artifacts[0].id } })
    assert.equal(stored.parsedText, '## Sheet: 合成复核\n\nA | 7.5')
    assert.equal(JSON.parse(stored.previewJson).renderMode, 'structured-table')
    console.log('PASS local Next server parsed a multipart XLSX upload and persisted a structured preview.')
  } catch (error) {
    throw new Error(error.message.replaceAll(auth.username, '[redacted]').replaceAll(auth.password, '[redacted]'))
  } finally { await browser.close() }
}

async function candidate({ page, ctx, button, row, dialog, taskURL, base, v1, exportVersion, openHistory }) {
  const input = label => dialog.getByLabel(label, { exact: true })
  const enterReview = async prompt => {
    const optIn = input('按 Coding 规则独立复核')
    await optIn.waitFor()
    assert.equal(await optIn.isChecked(), false)
    await optIn.check()
    await dialog.getByText(prompt, { exact: true }).waitFor()
    const displayed = await dialog.innerText()
    assert.ok(displayed.includes(title) && displayed.includes('5+3+2') && /规则版本\s*1|CODING-5-3-2\s*(?:v|· 版本)\s*1/i.test(displayed), 'Review must show its task and Coding rule version before saving')
    for (const [label, value] of [['需求完成度', 3], ['代码质量', 2], ['轨迹质量', 2]]) {
      assert.equal(await input(label).inputValue(), '')
      await input(label).fill(String(value))
    }
    for (const [label, value] of [['核心需求未完成', 'yes'], ['结果不可运行或无法验证且无修复指引', 'yes'], ['明显跑题', 'no']]) {
      assert.equal(await input(label).inputValue(), '')
      await input(label).selectOption(value)
    }
    await input('综合评分').fill('3')
    await input('综合分调整理由').fill(reason)
  }
  async function save(parent, status = 200) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === base + '/reports/' + parent),
      dialog.getByRole('button', { name: '保存为新版本' }).click(),
    ])
    const data = await expectStatus(response, status)
    return { request: response.request().postDataJSON(), data }
  }

  await enterReview(firstReviewPrompt)
  // Another editor updates the working task while the reviewer holds the original draft.
  await expectStatus(await ctx.request.put('/api' + taskURL, { data: { description: reviewedPrompt } }))
  const stale = await save(v1.report.id, 409)
  assert.ok(stale.data.error)
  assert.equal(await dialog.isVisible(), true)
  assert.equal(await input('综合分调整理由').inputValue(), reason)
  assert.deepEqual((await expectStatus(await ctx.request.get(base + '/reports'))).reports.map(r => r.id), [v1.report.id])
  await dialog.getByRole('button', { name: '取消' }).click()
  await button('人工修订').click()
  await enterReview(reviewedPrompt)
  const fresh = await save(v1.report.id)
  assert.deepEqual(fresh.request.codingReview.points, points)
  assert.equal(fresh.request.codingReview.expectedPrompt, reviewedPrompt)
  await dialog.waitFor({ state: 'hidden' })
  await row(2).click()
  const v2 = await exportVersion('child-v2.json')
  assert.equal(v2.report.id, fresh.data.report.id)
  assert.deepEqual(v2.report.parent, { id: v1.report.id, version: 1 })
  assert.deepEqual([v2.report.version, v2.report.source, v2.report.overallScore], [2, 'MANUAL', 3])
  assert.deepEqual(v2.evidence.task, { title, prompt: reviewedPrompt })
  assert.deepEqual([v2.evidence.rule.id, v2.evidence.rule.version], ['CODING-5-3-2', 1])
  assert.deepEqual(v2.evidence.input, { points, conditions })
  assert.deepEqual(v2.evidence.calculation, { rawTotal: 7, triggeredCaps: ['coreIncomplete', 'unverifiableWithoutFix'],
    cappedTotal: 4, roundingApplied: false, suggestedOverall: 4 })
  assert.deepEqual(v2.evidence.decision, { recordedOverall: 3, overrideReason: reason })
  assert.deepEqual(v2.evidence.binding, { reportId: v2.report.id, reportVersion: 2, parentReportId: v1.report.id, parentVersion: 1 })
  console.log('PASS stale review rejected 409, draft preserved, no new row. Reopened UI used the new prompt and full Coding rule v1; raw 7, caps 6 and 4, suggested 4, recorded 3 with reason.')

  await editTask(page, laterPrompt, 'AGENT')
  await button(/评估报告.*生成最终评估报告/).click()
  await openHistory()
  await row(2).click()
  await button('人工修订').click()
  await input('产物质量评论').fill(updatedComment)
  const comment = await save(v2.report.id)
  assert.deepEqual(comment.request, { qualityComment: updatedComment })
  await dialog.waitFor({ state: 'hidden' })
  await row(3).click()
  const v3 = await exportVersion('comment-v3.json')
  assert.deepEqual(v3.report.parent, { id: v2.report.id, version: 2 })
  assert.deepEqual(v3.evidence.binding, { reportId: v3.report.id, reportVersion: 3, parentReportId: v2.report.id, parentVersion: 2 })
  for (const field of ['task', 'rule', 'input', 'calculation', 'decision']) assert.deepEqual(v3.evidence[field], v2.evidence[field])
  await row(2).click()
  const historicalV2 = await exportVersion('historical-v2.json')
  assert.deepEqual(historicalV2, { ...v2, report: { ...v2.report, latestVersion: 3 } })
  await row(1).click()
  const historicalV1 = await exportVersion('historical-v1.json')
  assert.deepEqual(historicalV1, { ...v1, report: { ...v1.report, latestVersion: 3 } })
  console.log('PASS after a third prompt and switch back to Agent, a comment-only v3 inherited v2 evidence. Historical v1 and v2 changed only latestVersion (now 3).')

  await button('导出').click()
  const [ordinary] = await Promise.all([page.waitForEvent('download'), button(/JSON 结构化数据/).click()])
  const text = readFileSync(await ordinary.path(), 'utf8')
  const data = JSON.parse(text)
  assert.equal(data.task.description, laterPrompt)
  assert.equal(data.models[0].report.qualityComment, updatedComment)
  assert.ok(!text.includes(reason) && !text.includes('"codingReview"') && !Object.hasOwn(data, 'evidence'))
  console.log('PASS ordinary task JSON contains the current task and report text. Structured external-review details require the selected-version download.')
}

async function main() {
  const args = process.argv.slice(2)
  const baseline = args.at(-1) === '--baseline'
  if (baseline) args.pop()
  const output = args.pop()
  const explicitBin = args.pop()
  if (!output || output.startsWith('--') || args.length) {
    throw new Error('Usage: node scripts/test-ai-human-review-ui.cjs [PG_BIN] OUTPUT_DIR [--baseline]')
  }
  const pgBin = explicitBin || process.env.PG_BIN || spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' }).stdout?.trim()
  if (!pgBin) throw new Error('PostgreSQL: pg_config did not return a server directory. Set PG_BIN to the directory containing initdb, pg_ctl and postgres.')
  for (const tool of ['initdb', 'pg_ctl', 'postgres']) {
    try { accessSync(join(pgBin, tool), constants.X_OK) } catch {
      throw new Error('PostgreSQL: cannot execute ' + tool + '. Set PG_BIN to the directory containing initdb, pg_ctl and postgres.')
    }
  }
  try {
    require.resolve('@prisma/client')
    require.resolve('prisma')
    require.resolve('playwright-core')
  } catch {
    throw new Error('Project dependencies are missing. Run pnpm install --frozen-lockfile in the repository root.')
  }
  const { PrismaClient } = require('@prisma/client')
  mkdirSync(resolve(output), { recursive: true })
  const dir = mkdtempSync(join(resolve(output), 'run-'))
  const root = resolve(__dirname, '..')
  await withReportDatabase(pgBin, async ({ databaseURL, temp, env }) => {
    const auth = installReviewerDatabase({ temp, env })
    const prisma = new PrismaClient({ datasourceUrl: databaseURL })
    try {
      const migrationDir = join(root, 'prisma', 'migrations')
      const expected = readdirSync(migrationDir).filter(name => existsSync(join(migrationDir, name, 'migration.sql'))).sort()
      const rows = await prisma.$queryRaw`SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY migration_name`
      assert.deepEqual(rows.map(row => row.migration_name), expected)
      assert.ok(rows.every(row => row.finished_at && row.rolled_back_at === null))
      console.log(`PASS all ${rows.length} repository migrations are recorded in the database used by the browser and worker.`)
      const options = { temp, env: { ...env, ENCRYPTION_KEY: randomBytes(32).toString('hex') }, sessionSecret: randomBytes(32).toString('hex') }
      await withSyntheticProvider(provider => withLocalWorkflowApp(root, options,
        (origin, callbacks) => visit({ origin, callbacks, auth, provider, prisma, temp, baseline, dir })))
    } finally { await prisma.$disconnect() }
  }, null)
  copyFileSync(join(__dirname, 'verify-external-review.cjs'), join(dir, 'verify-external-review.cjs'))
  const files = baseline ? ['initial-v1.json'] : ['initial-v1.json', 'historical-v1.json', 'child-v2.json', 'historical-v2.json', 'comment-v3.json']
  const verifier = readFileSync(join(dir, 'verify-external-review.cjs'), 'utf8')
  for (const name of files) {
    // Stdin carries only the standalone verifier. Node permits it to read exactly this download.
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + name, '-', name],
      { cwd: dir, env: {}, input: verifier, encoding: 'utf8' })
    assert.ifError(result.error)
    const expected = name.endsWith('v1.json') ? 2 : 0
    assert.equal(result.status, expected, name + ' ' + result.stderr)
    console.log('PASS offline single-file verifier ' + name + ' exit ' + result.status)
  }
  console.log('Synthetic external review files:', dir)
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
