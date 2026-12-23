// node scripts/test-worker-replay.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { PrismaClient } = require('@prisma/client')
const { chromium } = require('playwright-core')
const { withReportDatabase } = require('./with-report-database.cjs')
const { withLocalWorkflowApp } = require('./with-local-workflow-app.cjs')
const { withSyntheticProvider } = require('./synthetic-workflow-provider.cjs')

async function readResponse(response, expected = 200) {
  const path = new URL(response.url()).pathname
  assert.equal(response.status(), expected, path + ' returned HTTP ' + response.status())
  return response.json()
}

async function waitForProvider(gate) {
  let timer
  try {
    await Promise.race([gate.entered, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The worker did not reach the gated provider request')), 120_000)
    })])
  } finally { clearTimeout(timer) }
}

async function checkDisplayedScores(page, report) {
  for (const [title, score] of [['综合评价', report.overallScore], ['交付效率', report.efficiencyScore], ['产物质量', report.qualityScore]]) {
    const section = page.locator('.module-card').filter({ has: page.getByText(title, { exact: true }) })
    await section.getByText(String(score), { exact: true }).waitFor()
  }
}

async function waitForReportEvent(prisma, runId, callbacks, provider) {
  const deadline = Date.now() + 120_000
  let last
  while (Date.now() < deadline) {
    last = await prisma.artifactAnalysisRun.findUniqueOrThrow({
      where: { id: runId }, include: { events: { orderBy: { sequence: 'asc' } } },
    })
    assert.notEqual(last.status, 'FAILED', 'The workflow failed in phase ' + last.currentPhase)
    const terminal = last.events.find(event => event.phase === 'auto_report' && event.status !== 'STARTED')
    if (terminal && last.status === 'COMPLETED') {
      assert.ok(last.workflowRunId && last.startedAt)
      assert.ok(last.events.some(event => event.phase === 'queued' && event.status === 'QUEUED'))
      assert.ok(last.events.some(event => event.phase === 'prepare' && event.status === 'STARTED'))
      assert.ok(last.events.some(event => event.phase.startsWith('file:') && event.status === 'COMPLETED'))
      assert.ok(callbacks.flow > 0 && callbacks.step > 0, 'Official workflow and step callbacks must run')
      return terminal
    }
    await delay(250)
  }
  throw new Error('Missing report event, phase=' + last?.currentPhase + ', app status=' + last?.status +
    ', callbacks=' + JSON.stringify(callbacks) + ', provider calls=' + JSON.stringify(provider.counts))
}

async function exercise({ origin, callbacks, provider, prisma, task, models, auth, temp }) {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })
  try {
    const ctx = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' })
    let outside = 0
    await ctx.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue()
      outside++
      return route.abort()
    })
    const api = ctx.request
    await readResponse(await api.post('/api/auth/login', { data: auth }))
    await readResponse(await api.put('/api/user/ai-config', { data: {
      provider: 'OPENAI_COMPAT', baseUrl: provider.baseURL, modelName: provider.model, apiKey: provider.apiKey,
    } }))
    const base = model => '/api/tasks/' + task.id + '/models/' + model.id
    for (const model of models) {
      for (const [name, textContent] of [['answer.txt', '合成周转箱：三箱每箱两件，一共六件。'],
        ['check.txt', '合成周转箱：核对三行，每行两件。']]) {
        const saved = await readResponse(await api.post(base(model) + '/artifacts', { data: { name, textContent } }))
        assert.ok(saved.artifact.id && saved.hasAiConfig)
      }
    }
    async function submit(model) {
      const data = await readResponse(await api.post(base(model) + '/artifact-analysis', { data: {} }), 202)
      assert.ok(data.run.workflowRunId)
      return data.run.id
    }
    const [automatic, reviewed] = models
    const reports = model => prisma.modelReport.findMany({
      where: { taskModelId: model.id }, orderBy: { version: 'asc' },
      select: { version: true, source: true, overallScore: true, efficiencyScore: true, qualityScore: true, overallComment: true },
    })
    provider.failReports(true)
    const fileGate = provider.holdNextFile()
    let firstRun
    try {
      firstRun = await submit(automatic)
      await waitForProvider(fileGate)
      const duplicate = await readResponse(await api.post(base(automatic) + '/artifact-analysis', { data: {} }))
      assert.equal(duplicate.alreadyRunning, true)
      assert.equal(duplicate.run.id, firstRun)
      assert.equal(duplicate.run.status, 'RUNNING')
    } finally { fileGate.release() }
    const failed = await waitForReportEvent(prisma, firstRun, callbacks, provider)
    assert.equal(failed.status, 'FAILED')
    assert.ok(provider.counts.rateLimited > 0)
    assert.equal((await reports(automatic)).length, 0)
    console.log('PASS A: repeat during RUNNING returned the same run; report provider returned HTTP 429, auto-report failed, zero report rows')

    provider.failReports(false)
    const scoreGate = provider.holdNextReport()
    const page = await ctx.newPage()
    let taskDetailReads = 0
    page.on('response', response => {
      if (new URL(response.url()).pathname === '/api/tasks/' + task.id && response.request().method() === 'GET') taskDetailReads++
    })
    let secondRun, documentStart
    try {
      secondRun = await submit(automatic)
      await waitForProvider(scoreGate)
      await page.goto('/tasks/' + task.id)
      await page.getByRole('button', { name: /综合/ }).filter({ has: page.getByText('A', { exact: true }) }).click()
      await page.getByRole('button', { name: '人工录入首评', exact: true }).waitFor()
      assert.ok(taskDetailReads > 0 && (await reports(automatic)).length === 0)
      const scoring = await readResponse(await api.post(base(automatic) + '/artifact-analysis', { data: {} }))
      assert.equal(scoring.alreadyRunning, true)
      assert.equal(scoring.run.id, secondRun)
      assert.equal(scoring.run.status, 'RUNNING')
      documentStart = await page.evaluate(() => performance.timeOrigin)
      console.log('A: Chromium opened the report page before the provider answered; the page and PostgreSQL both have no report.')
    } finally { scoreGate.release() }
    assert.notEqual(firstRun, secondRun)
    const created = await waitForReportEvent(prisma, secondRun, callbacks, provider)
    assert.equal(created.status, 'COMPLETED')
    assert.equal(created.metadata.outcome, 'created')
    const [result, ...unexpected] = await reports(automatic)
    assert.equal(unexpected.length, 0)
    assert.equal(result.source, 'AI_GENERATED')
    assert.deepEqual([result.version, result.overallScore, result.efficiencyScore, result.qualityScore], [1, 8, 7.5, 8.5])
    assert.match(result.overallComment, /合成后台评分已解析/)
    const detail = await readResponse(await api.get(base(automatic) + '/report'))
    assert.equal(detail.report.version, 1)
    assert.equal(detail.report.overallScore, 8)
    try {
      await page.getByText(result.overallComment, { exact: true }).first().waitFor({ timeout: 12_000 })
    } catch {
      throw new Error('A: PostgreSQL and HTTP show AI_GENERATED v1 overall=8 but the open report page did not show it within 12 seconds; task detail reads=' + taskDetailReads)
    }
    assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart)
    await checkDisplayedScores(page, result)
    console.log('PASS A: explicit retry produced one AI_GENERATED v1; parsed scores 8/7.5/8.5 and provider comment reached PostgreSQL and the already open report page')

    // The request crosses the real adapter before the competing editor writes its first report.
    const gate = provider.holdNextReport()
    let thirdRun
    try {
      thirdRun = await submit(reviewed)
      await waitForProvider(gate)
      await readResponse(await api.post(base(reviewed) + '/report', {
        headers: { 'If-None-Match': '*' },
        data: { overallScore: 5, overallComment: '人工核对周转箱后保留此分。', efficiencyScore: 6,
          efficiencyComment: '一批提交六件。', qualityScore: 7, qualityComment: '总数正确。' },
      }))
    } finally { gate.release() }
    const terminal = await waitForReportEvent(prisma, thirdRun, callbacks, provider)
    const retained = await reports(reviewed)
    console.log('B after the gated auto-report:', retained.map(r => r.source + ' v' + r.version + ' overall=' + r.overallScore).join(', '),
      '; auto_report event=' + terminal.status)
    assert.deepEqual(retained, [{ version: 1, source: 'MANUAL', overallScore: 5, efficiencyScore: 6, qualityScore: 7,
      overallComment: '人工核对周转箱后保留此分。' }], 'The delayed automatic first evaluation must leave the manual score current')
    assert.equal(terminal.status, 'COMPLETED')
    assert.equal(terminal.metadata.outcome, 'skipped_existing_report')
    const latest = await readResponse(await api.get(base(reviewed) + '/report'))
    assert.equal(latest.report.source, 'MANUAL')
    await page.reload()
    await page.getByRole('button', { name: /综合/ }).filter({ has: page.getByText('B', { exact: true }) }).click()
    await page.getByText(retained[0].overallComment, { exact: true }).first().waitFor()
    await checkDisplayedScores(page, retained[0])
    assert.equal(await prisma.artifactAnalysisRun.count({ where: { taskModelId: { in: models.map(m => m.id) } } }), 3)
    assert.equal(outside, 0)
    assert.equal(callbacks.failed, 0)
    assert.equal(provider.counts.file, 6)
    assert.equal(provider.counts.synthesis, 3)
    assert.equal(provider.counts.report - provider.counts.rateLimited, 2)
    assert.equal(provider.counts.unexpected, 0)
    console.log('PASS B: skipped_existing_report; manual v1 and all three scores remain current in PostgreSQL, HTTP and Chromium')
    console.log('Actual local queue callbacks:', JSON.stringify(callbacks), 'synthetic provider:', JSON.stringify(provider.counts))
  } finally { await browser.close() }
}

async function run({ temp, env, databaseURL }) {
  const prisma = new PrismaClient({ datasourceUrl: databaseURL })
  try {
    const auth = { username: 'synthetic-worker-reviewer', password: randomBytes(24).toString('hex') }
    const user = await prisma.user.create({ data: { username: auth.username,
      passwordHash: await require('bcryptjs').hash(auth.password, 4) } })
    const task = await prisma.task.create({ data: { userId: user.id, title: '合成周转箱复核',
      description: '填写三箱各两件的总数。', currentStep: 'REPORT', status: 'IN_PROGRESS' } })
    const models = []
    for (const modelCode of ['A', 'B']) models.push(await prisma.taskModel.create({ data: { taskId: task.id, modelCode } }))
    const options = { temp, env: { ...env, ENCRYPTION_KEY: randomBytes(32).toString('hex') }, sessionSecret: randomBytes(32).toString('hex') }
    await withSyntheticProvider(provider => withLocalWorkflowApp(resolve(__dirname, '..'), options,
      (origin, callbacks) => exercise({ origin, callbacks, provider, prisma, task, models, auth, temp })))
  } finally { await prisma.$disconnect() }
}

if (process.argv.length !== 3) throw new Error('Usage: node scripts/test-worker-replay.cjs PG_BIN')
withReportDatabase(process.argv[2], run).catch(error => { console.error(error.message); process.exitCode = 1 })
