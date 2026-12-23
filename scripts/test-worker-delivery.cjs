// node scripts/test-worker-delivery.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { withReportDatabase } = require('./with-report-database.cjs')
const { withWorkflowDeliveryFixture, json, until, providerDelta } = require('./with-workflow-delivery-fixture.cjs')

// Longer than the pinned local SDK's measured five-second backoff for HTTP errors.
const observationMs = 6500
const scores = { id: true, version: true, source: true, overallScore: true, efficiencyScore: true, qualityScore: true }
const withoutData = { resolveData: 'none' }

async function exercise(mode, { prisma, api, userId, lifecycle, observer, provider, proxy, warnings }) {
  const manual = mode === 'sustained-step-reset'
  const serviceError = mode === 'step-503'
  const kind = mode === 'one-flow-reset' ? 'flow' : 'step'
  const startCalls = { ...provider.counts }
  const task = await prisma.task.create({ data: { userId, title: '合成回调恢复 ' + mode, currentStep: 'ARTIFACT', status: 'IN_PROGRESS' } })
  const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'A' } })
  const base = '/api/tasks/' + task.id + '/models/' + model.id
  const reports = () => prisma.modelReport.findMany({ where: { taskModelId: model.id }, select: scores })
  for (const name of ['answer.txt', 'check.txt']) {
    const { artifact } = await json(await api.post(base + '/artifacts', { data: { name, textContent: '合成周转箱：三箱每箱两件。' } }))
    assert.ok(artifact.id)
  }
  let run, originalStep, savedReport
  const gate = provider.holdNextReport()
  try {
    const submitted = await json(await api.post(base + '/artifact-analysis', { data: {} }), 202)
    run = submitted.run
    await until('the real worker at the synthetic provider', () => provider.counts.report > startCalls.report)
    await gate.entered
    const steps = await observer.steps.list({ runId: run.workflowRunId, ...withoutData })
    const running = steps.data.filter(step => step.status === 'running')
    assert.equal(running.length, 1)
    originalStep = running[0]
    if (manual) {
      const response = await json(await api.post(base + '/report', { headers: { 'If-None-Match': '*' }, data: {
        overallScore: 5, overallComment: '人工核对合成周转箱。', efficiencyScore: 6, efficiencyComment: '一批提交。',
        qualityScore: 7, qualityComment: '三行已核查。',
      } }))
      savedReport = response.report.id
    }
    await lifecycle.crash()
  } finally { gate.release() }

  const atCrash = { ...provider.counts }
  const callsBeforeCrash = providerDelta(atCrash, startCalls)
  assert.deepEqual(callsBeforeCrash, { file: 2, synthesis: 1, report: 1 })
  const runId = run.workflowRunId
  const sdkRun = () => observer.runs.get(runId, withoutData)
  const sdkStep = () => observer.steps.get(runId, originalStep.stepId, withoutData)
  const getRun = async () => (await json(await api.get(base + '/artifact-analysis'))).run
  async function checkPending() {
    const app = await getRun()
    assert.equal(app.id, run.id)
    assert.equal(app.workflowRunId, runId)
    assert.equal(app.status, 'RUNNING')
    assert.ok(!app.events.some(event => event.phase === 'auto_report' && event.status === 'COMPLETED'))
    assert.equal((await sdkRun()).status, 'running')
    const step = await sdkStep()
    assert.equal(step.status, 'running')
    assert.equal(step.attempt, originalStep.attempt)
    const records = await reports()
    assert.deepEqual(records.map(row => row.id), savedReport ? [savedReport] : [])
    assert.deepEqual(providerDelta(provider.counts, atCrash), { file: 0, synthesis: 0, report: 0 })
  }

  // Each restarted process first runs the regular launcher. If its SDK has already
  // reached the proxy, the selected POST waits there until the scan has returned.
  const fault = serviceError ? '503' : 'reset'
  const faultEvents = () => proxy.events.filter(e => e.runId === runId && e.kind === kind && e.outcome === fault)
  const warning = serviceError ? 'http' : 'transport'
  const initialWarnings = warnings[warning]
  const scans = []
  const startedAt = performance.now()
  async function faultedStartup(count) {
    const previous = faultEvents().length
    proxy.arm({ runId, kind, ...(kind === 'step' && { stepId: originalStep.stepId }), fault, count })
    const { scanReturnedMs } = await lifecycle.restart()
    const scanObservedAt = performance.now()
    proxy.afterScan()
    const event = await until('a selected callback after startup scan', () => faultEvents()[previous])
    assert.ok(event.at >= scanObservedAt)
    if (kind === 'step') assert.equal(event.stepId, originalStep.stepId)
    scans.push({ scanReturnedMs, firstFaultAfterScanMs: Math.round(event.at - scanObservedAt) })
    await until('the real SDK ' + warning + ' warning', () => warnings[warning] > initialWarnings + previous)
  }

  await faultedStartup(manual ? Infinity : serviceError ? 2 : 1)
  // Probe the real authorized status endpoint. GET does not submit or restart work.
  await checkPending()
  let restoredAt, observationAfterHealingMs, finalRestartAt, retryIntervalsMs
  if (serviceError) {
    await until('a second HTTP 503 on the same callback', () => faultEvents().length === 2)
    const [first, second] = faultEvents()
    assert.equal(first.messageId, second.messageId)
    assert.deepEqual([first.attempt, second.attempt], [1, 2])
    assert.ok(second.at - first.at >= 4800)
    restoredAt = second.at // fault count exhausted; next POST forwards normally
    await checkPending()
  } else {
    if (manual) {
      // The same step is still unreachable when the operator restarts during the outage.
      await lifecycle.stop()
      proxy.clear()
      await faultedStartup(Infinity)
      await checkPending()
    }
    proxy.clear() // repair the transport, leave the application process alive
    restoredAt = performance.now()
    await delay(observationMs)
    observationAfterHealingMs = Math.round(performance.now() - restoredAt)
    assert.equal(faultEvents().length, manual ? 2 : 1)
    const deliveriesAfterHealing = proxy.events.filter(e => e.runId === runId && e.receivedAt >= restoredAt)
    assert.deepEqual(deliveriesAfterHealing, [], 'Repair alone unexpectedly triggered another delivery')
    await checkPending()
    await lifecycle.stop()
    finalRestartAt = performance.now()
    scans.push(await lifecycle.restart())
  }
  await until('the original SDK run to complete', async () => {
    const { status } = await sdkRun()
    assert.ok(status === 'running' || status === 'completed')
    return status === 'completed'
  })
  const completedAt = performance.now()
  if (serviceError) {
    const [first, second] = faultEvents()
    const success = await until('HTTP success on the third delivery of the same message',
      () => proxy.events.find(e => e.messageId === first.messageId && e.outcome === 'forwarded' && e.attempt === 3))
    assert.ok(success.status >= 200 && success.status < 300)
    retryIntervalsMs = [second.receivedAt - first.at, success.receivedAt - second.at].map(Math.round)
    assert.ok(retryIntervalsMs[1] >= 4800)
  }
  const faultAttempts = faultEvents().map(e => e.attempt)
  proxy.clear()
  const terminal = await getRun()
  assert.equal(terminal.id, run.id)
  assert.equal(terminal.workflowRunId, runId)
  assert.equal(terminal.status, 'COMPLETED')
  const ended = terminal.events.filter(e => e.phase === 'auto_report' && e.status === 'COMPLETED')
  assert.equal(ended.length, 1)
  assert.equal(ended[0].metadata.outcome, manual ? 'preserved_on_recovery' : 'created')
  assert.equal(await prisma.artifactAnalysisRun.count({ where: { taskModelId: model.id } }), 1)
  const step = await sdkStep()
  assert.equal(step.status, 'completed')
  assert.equal(step.attempt, originalStep.attempt + 1)
  const records = await reports()
  assert.equal(records.length, 1)
  const [r] = records
  const report = [r.version, r.source, r.overallScore, r.efficiencyScore, r.qualityScore]
  assert.deepEqual(report, manual ? [1, 'MANUAL', 5, 6, 7] : [1, 'AI_GENERATED', 8, 7.5, 8.5])
  if (manual) assert.equal(r.id, savedReport)
  assert.equal((await json(await api.get(base + '/report'))).report.id, r.id)
  const callsAfterCrash = providerDelta(provider.counts, atCrash)
  assert.deepEqual(callsAfterCrash, { file: 0, synthesis: 0, report: manual ? 0 : 1 })
  console.log(JSON.stringify({ mode, scans, faultAttempts, retryIntervalsMs, SDKWarnings: warnings[warning] - initialWarnings,
    finalRestartToTerminalMs: finalRestartAt === undefined ? undefined : Math.round(completedAt - finalRestartAt),
    observationAfterHealingMs, totalRecoveryMs: Math.round(completedAt - startedAt), afterHealingMs: Math.round(completedAt - restoredAt),
    pending: 'application RUNNING; SDK run and step running', terminal: 'application and SDK completed',
    stepAttempts: [originalStep.attempt, step.attempt], report, callsBeforeCrash, callsAfterCrash }))
}

async function run(database) {
  await withWorkflowDeliveryFixture(database, async fixture => {
    for (const mode of ['one-flow-reset', 'sustained-step-reset', 'step-503']) {
      await exercise(mode, fixture)
    }
    console.log('PASS genuine local callback delivery, original run and report checked for all three outages.')
  })
}

if (process.argv.length !== 3) throw new Error('Usage: node scripts/test-worker-delivery.cjs PG_BIN')
withReportDatabase(process.argv[2], run).catch(error => { console.error(error.message); process.exitCode = 1 })
