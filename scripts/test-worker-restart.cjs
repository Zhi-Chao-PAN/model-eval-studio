// node scripts/test-worker-restart.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { PrismaClient } = require('@prisma/client')
const { request } = require('playwright-core')
const { withRecoveringLocalApp } = require('./with-local-workflow-app.cjs')
const { withReportDatabase } = require('./with-report-database.cjs')
const { withSyntheticProvider } = require('./synthetic-workflow-provider.cjs')

const reportFields = { id: true, version: true, source: true, overallScore: true, efficiencyScore: true, qualityScore: true }
const taskFields = { status: true, currentStep: true }
const stages = ['file', 'synthesis', 'report']

async function apiJson(response, expected = 200) {
  assert.equal(response.status(), expected, new URL(response.url()).pathname + ' returned ' + response.status())
  return response.json()
}

async function waitUntil(description, check, timeout = 90_000) {
  const until = performance.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await delay(150)
  } while (performance.now() < until)
  throw new Error('Timed out waiting for ' + description)
}

// Hold an existing row only in this disposable database, without touching the worker.
async function whileLocked(prisma, acquire, visit) {
  const locked = Promise.withResolvers()
  const release = Promise.withResolvers()
  const tx = prisma.$transaction(async db => {
    const [lock] = await acquire(db)
    locked.resolve(lock.pid)
    await release.promise
  }, { timeout: 60_000 })
  try {
    const pid = await Promise.race([locked.promise, tx])
    await visit(pid)
  } finally {
    release.resolve()
    await tx
  }
}

async function exercise({ prisma, api, lifecycle, observer, provider, userId, mode }) {
  const task = await prisma.task.create({ data: { userId, title: '合成恢复 ' + mode, currentStep: 'ARTIFACT', status: 'IN_PROGRESS' } })
  const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'A' } })
  const base = '/api/tasks/' + task.id + '/models/' + model.id
  const reports = () => prisma.modelReport.findMany({ where: { taskModelId: model.id }, select: reportFields })
  const providerStart = { ...provider.counts }
  for (const [name, textContent] of [['answer.txt', '合成周转箱：三箱共六件。'], ['check.txt', '合成周转箱：每箱两件。']]) {
    const { artifact } = await apiJson(await api.post(base + '/artifacts', { data: { name, textContent } }))
    assert.ok(artifact.id)
  }
  const gate = provider.holdNextReport()
  let run, atCrash, reportId, taskAtCrash, interruptedStep
  try {
    const submitted = await apiJson(await api.post(base + '/artifact-analysis', { data: {} }), 202)
    run = submitted.run
    // These are synthetic requests. No provider credentials or request bodies enter the log.
    await waitUntil('the report request at the loopback provider', () => provider.counts.report > providerStart.report)
    await gate.entered
    assert.equal((await reports()).length, 0)
    const interrupt = async () => {
      const state = await prisma.artifactAnalysisRun.findUniqueOrThrow({ where: { id: run.id },
        include: { events: { where: { phase: 'auto_report' }, select: { status: true } } } })
      assert.equal(state.status, 'RUNNING')
      assert.deepEqual(state.events, [{ status: 'STARTED' }], 'The real reporting step must still lack its terminal event')
      const sdkRun = await observer.runs.get(run.workflowRunId, { resolveData: 'none' })
      assert.equal(sdkRun.status, 'running')
      const steps = await observer.steps.list({ runId: run.workflowRunId, resolveData: 'none' })
      const active = steps.data.filter(step => step.status === 'running')
      assert.equal(active.length, 1, 'Expected a single active SDK step at the report gate')
      interruptedStep = active[0]
      taskAtCrash = await prisma.task.findUniqueOrThrow({ where: { id: task.id }, select: taskFields })
      atCrash = { ...provider.counts }
      await lifecycle.crash()
    }
    if (mode === 'after-commit') {
      const lockTask = db => db.$queryRaw`SELECT pg_backend_pid() AS pid FROM "Task" WHERE id = ${task.id} FOR NO KEY UPDATE`
      const killAfterCommit = async () => {
        const saved = await waitUntil('a report visible to another PostgreSQL connection', async () => (await reports())[0], 20_000)
        assert.equal(saved.source, 'AI_GENERATED')
        reportId = saved.id
        assert.deepEqual(await prisma.task.findUniqueOrThrow({ where: { id: task.id }, select: taskFields }),
          { status: 'COMPLETED', currentStep: 'REPORT' }, 'Report and task must commit together')
        await interrupt()
      }
      // Hold the final run event after commit. Block Task separately to verify
      // atomic visibility while the real worker is demonstrably waiting to write.
      const lockRun = db => db.$queryRaw`SELECT pg_backend_pid() AS pid FROM "ArtifactAnalysisRun" WHERE id = ${run.id} FOR NO KEY UPDATE`
      await whileLocked(prisma, lockRun, async () => {
        await whileLocked(prisma, lockTask, async pid => {
          gate.release()
          await waitUntil('the real worker waiting on our Task lock', async () => {
            const [row] = await prisma.$queryRaw`SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))
            ) AS blocked`
            return row.blocked
          }, 20_000)
          assert.equal((await reports()).length, 0, 'The report must not become visible before its Task update can commit')
        })
        await killAfterCommit()
      })
    } else {
      if (mode === 'manual-wins') {
        const manual = await apiJson(await api.post(base + '/report', { headers: { 'If-None-Match': '*' }, data: {
          overallScore: 5, overallComment: '人工核对合成周转箱。', efficiencyScore: 6, efficiencyComment: '一次提交。',
          qualityScore: 7, qualityComment: '三行均已核查。',
        } }))
        reportId = manual.report.id
      }
      await interrupt()
    }
  } finally { gate.release() }
  const persisted = await reports()
  assert.equal(persisted.length, mode === 'before-commit' ? 0 : 1)
  console.log(mode + ': fixture process exited; app and SDK were running, committed reports=' + persisted.length)
  const restartedAt = performance.now()
  const { httpReadyMs, scanReturnedMs } = await lifecycle.restart()
  // The replacement receives no requests from the test until the original SDK run ends.
  // Read only local SDK metadata; do not start a world, issue an HTTP probe or re-submit.
  await waitUntil('automatic recovery of the original SDK run', async () => {
    const { status } = await observer.runs.get(run.workflowRunId, { resolveData: 'none' })
    if (status === 'failed' || status === 'cancelled') throw new Error(mode + ': SDK reached ' + status)
    return status === 'completed'
  }, 30_000)
  const finishedAt = performance.now()
  const app = await prisma.artifactAnalysisRun.findUniqueOrThrow({
    where: { id: run.id }, include: { events: { where: { phase: 'auto_report' }, orderBy: { sequence: 'asc' } } },
  })
  const records = await reports()
  const finalTask = await prisma.task.findUniqueOrThrow({ where: { id: task.id }, select: taskFields })
  const delta = (before, after) => Object.fromEntries(stages.map(stage => [stage, after[stage] - before[stage]]))
  const callsBeforeCrash = delta(providerStart, atCrash)
  const callsAfterCrash = delta(atCrash, provider.counts)
  const replayedStep = await observer.steps.get(run.workflowRunId, interruptedStep.stepId, { resolveData: 'none' })
  assert.equal(replayedStep.status, 'completed')
  assert.equal(replayedStep.attempt, interruptedStep.attempt + 1, 'The new owner must retry the original unfinished SDK step')
  console.log(JSON.stringify({ mode, crash: { app: 'RUNNING', sdk: 'running', reports: persisted.length, task: taskAtCrash },
    recovery: 'automatic launcher startup', httpReadyMs, scanReturnedMs, recoveryMs: Math.round(finishedAt - restartedAt),
    stepAttempts: [interruptedStep.attempt, replayedStep.attempt],
    app: app.status, sdk: 'completed', task: finalTask,
    reports: records.map(({ id, ...summary }) => summary),
    reportEvents: app.events.map(event => ({ status: event.status, outcome: event.metadata?.outcome })),
    callsBeforeCrash, callsAfterCrash }))
  assert.deepEqual(callsBeforeCrash, { file: 2, synthesis: 1, report: 1 })
  assert.deepEqual(callsAfterCrash, { file: 0, synthesis: 0, report: mode === 'before-commit' ? 1 : 0 })
  assert.equal(app.status, 'COMPLETED')
  assert.equal(app.workflowRunId, run.workflowRunId)
  assert.equal(await prisma.artifactAnalysisRun.count({ where: { taskModelId: model.id } }), 1)
  assert.equal(records.length, 1)
  const [report] = records
  if (reportId) assert.equal(report.id, reportId, 'Committed report identity must survive restart')
  assert.equal(report.version, 1)
  assert.equal(report.source, mode === 'manual-wins' ? 'MANUAL' : 'AI_GENERATED')
  assert.deepEqual([report.overallScore, report.efficiencyScore, report.qualityScore], mode === 'manual-wins' ? [5, 6, 7] : [8, 7.5, 8.5])
  const latest = await apiJson(await api.get(base + '/report'))
  assert.equal(latest.report.id, report.id)
  if (mode !== 'manual-wins') assert.deepEqual(finalTask, { status: 'COMPLETED', currentStep: 'REPORT' })
  const last = app.events.at(-1)
  assert.equal(last?.status, 'COMPLETED')
  assert.equal(last.metadata?.outcome, mode === 'before-commit' ? 'created' : 'preserved_on_recovery')
  assert.equal(app.events.filter(event => event.status === 'COMPLETED').length, 1)
}

async function run({ temp, env, databaseURL }) {
  const prisma = new PrismaClient({ datasourceUrl: databaseURL })
  // This process is solely the acceptance client. Its SDK instance reads the
  // private fixture directory through public metadata APIs and is never started.
  process.env.WORKFLOW_TARGET_WORLD = 'local'
  process.env.WORKFLOW_LOCAL_DATA_DIR = join(temp, 'workflow-data')
  const { createWorld } = await import('workflow/runtime')
  const observer = createWorld()
  try {
    const auth = { username: 'synthetic-restart-reviewer', password: randomBytes(24).toString('hex') }
    const user = await prisma.user.create({ data: { username: auth.username, passwordHash: await require('bcryptjs').hash(auth.password, 4) } })
    const options = { temp, env: { ...env, ENCRYPTION_KEY: randomBytes(32).toString('hex') }, sessionSecret: randomBytes(32).toString('hex') }
    await withSyntheticProvider(provider => withRecoveringLocalApp(resolve(__dirname, '..'), options, async (origin, lifecycle) => {
      const api = await request.newContext({ baseURL: origin })
      try {
        await apiJson(await api.post('/api/auth/login', { data: auth }))
        await apiJson(await api.put('/api/user/ai-config', { data: {
          provider: 'OPENAI_COMPAT', baseUrl: provider.baseURL, modelName: provider.model, apiKey: provider.apiKey,
        } }))
        for (const mode of ['before-commit', 'manual-wins', 'after-commit']) {
          await exercise({ prisma, api, lifecycle, observer, provider, userId: user.id, mode })
        }
        assert.equal(provider.counts.unexpected, 0)
        console.log('PASS three interrupted runs, original SDK identities and report versions verified by API and PostgreSQL.')
      } finally { await api.dispose() }
    }))
  } finally { await observer.close(); await prisma.$disconnect() }
}

if (process.argv.length !== 3) throw new Error('Usage: node scripts/test-worker-restart.cjs PG_BIN')
withReportDatabase(process.argv[2], run).catch(error => { console.error(error.message); process.exitCode = 1 })
