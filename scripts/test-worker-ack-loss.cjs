// node scripts/test-worker-ack-loss.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { withReportDatabase } = require('./with-report-database.cjs')
const { withWorkflowDeliveryFixture, json, until, providerDelta } = require('./with-workflow-delivery-fixture.cjs')

const stepNames = ['beginArtifactAnalysis', 'inspectArtifacts', 'captureEvidence', 'buildEvidence',
  'reviewEvidence', 'reviewFiles', 'synthesizeFiles', 'persistAnalysis']
const withoutData = { resolveData: 'none' }
const reportFields = { id: true, parentReportId: true, version: true, source: true,
  overallScore: true, efficiencyScore: true, qualityScore: true, qualityComment: true }
const allCalls = { file: 2, synthesis: 1, report: 1 }

async function bounded(description, promise) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for ' + description)), 30_000)
      timer.unref()
    })])
  } finally { clearTimeout(timer) }
}

async function exercise(mode, { prisma, api, userId, observer, proxy, provider, lifecycle, warnings }) {
  const handoff = mode === 'flow-handoff'
  const task = await prisma.task.create({ data: { userId, title: '合成确认丢失 ' + mode, currentStep: 'ARTIFACT', status: 'IN_PROGRESS' } })
  const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'A' } })
  const base = '/api/tasks/' + task.id + '/models/' + model.id
  const reports = () => prisma.modelReport.findMany({ where: { taskModelId: model.id }, orderBy: { version: 'asc' }, select: reportFields })
  for (const name of ['answer.txt', 'check.txt']) {
    await json(await api.post(base + '/artifacts', { data: { name, textContent: '合成周转箱：三箱每箱两件。' } }))
  }

  const initialCalls = { ...provider.counts }
  const initialWarnings = warnings.transport
  const gate = handoff ? provider.holdNextFile() : provider.holdNextReport()
  let held
  try {
    const { run } = await json(await api.post(base + '/artifact-analysis', { data: {} }), 202)
    const runId = run.workflowRunId
    const appRun = () => prisma.artifactAnalysisRun.findUniqueOrThrow({ where: { id: run.id },
      select: { workflowRunId: true, status: true, events: { select: { phase: true, status: true, metadata: true } } } })
    const sdkRun = () => observer.runs.get(runId, withoutData)
    const steps = async () => (await observer.steps.list({ runId, ...withoutData })).data
    const events = () => proxy.events.filter(e => e.runId === runId)
    await bounded('synthetic provider gate', gate.entered)
    const activeSteps = (await steps()).filter(s => s.status === 'running')
    assert.equal(activeSteps.length, 1)
    const original = activeSteps[0]
    const name = step => step.stepName.split('//').at(-1)
    assert.equal(name(original), handoff ? 'reviewFiles' : 'persistAnalysis')
    assert.equal(original.attempt, 1)
    // Older flow replies cannot satisfy our selector. reviewFiles is held inside the
    // real adapter, so its continuation cannot exist until we release the provider.
    await until('previous flows to be acknowledged', () => events().filter(e => e.kind === 'flow').every(e => e.outcome === 'forwarded'))
    if (handoff) held = proxy.holdNextStep(runId)
    let savedAtCut, successorId, callsAtCut, stateAtCut
    const selector = handoff ? { runId, kind: 'flow' } : { runId, kind: 'step', stepId: original.stepId }
    const armedAt = performance.now()
    const lost = proxy.loseNextAck(selector, async event => {
      // The upstream response has ended. Read durable state from the independent
      // observer and PostgreSQL connection before the proxy drops the queue socket.
      const applied = await observer.steps.get(runId, original.stepId, withoutData)
      assert.equal(applied.status, 'completed')
      assert.equal(applied.attempt, 1)
      const business = await appRun()
      assert.equal(business.workflowRunId, runId)
      stateAtCut = { sdk: (await sdkRun()).status, business: business.status,
        appliedStep: name(applied), appliedStatus: applied.status, attempt: applied.attempt }
      savedAtCut = await reports()
      if (handoff) {
        const received = await bounded('the scheduled downstream step at the proxy', held.entered)
        assert.ok(event.receivedAt >= armedAt, 'Expected a fresh flow following reviewFiles')
        assert.ok(received.receivedAt >= event.receivedAt, 'The successor must follow the selected flow')
        successorId = received.stepId
        const pending = await observer.steps.get(runId, successorId, withoutData)
        assert.equal(name(pending), 'synthesizeFiles')
        assert.equal(pending.status, 'pending')
        assert.equal(pending.attempt, 0)
        stateAtCut.successor = { name: name(pending), status: pending.status, attempt: pending.attempt }
        assert.equal(stateAtCut.sdk, 'running')
        assert.equal(business.status, 'RUNNING')
        assert.equal(business.events.filter(e => e.phase === 'content_review' && e.status === 'COMPLETED').length, 1)
        assert.deepEqual(savedAtCut, [])
      } else {
        assert.ok(['running', 'completed'].includes(stateAtCut.sdk))
        assert.equal(business.status, 'COMPLETED')
        assert.equal(business.events.filter(e => e.phase === 'auto_report' && e.metadata?.outcome === 'created').length, 1)
        assert.equal(savedAtCut.length, 1)
        assert.equal(savedAtCut[0].version, 1)
      }
      callsAtCut = { ...provider.counts }
      assert.deepEqual(providerDelta(callsAtCut, initialCalls), handoff ? { file: 2, synthesis: 0, report: 0 } : allCalls)
    })
    gate.release()
    const dropped = await bounded('verified, withheld 200 acknowledgement', lost)
    assert.equal(dropped.status, 200)
    console.log('Validated Workflow acknowledgement encoding:', dropped.encoding)
    assert.equal(dropped.outcome, 'ack-lost')
    assert.ok(dropped.upstreamFinishedAt <= dropped.at)
    await until('the queue client to observe the lost response', () => warnings.transport > initialWarnings)
    let revisionHistory, restartAt
    if (handoff) {
      // Force takeover at the pending handoff. Holding this step is our timing
      // control, not a consequence of losing the flow reply.
      await lifecycle.crash()
      const closed = await bounded('the former owner to close its pending delivery', held.disconnected)
      assert.equal(closed.outcome, 'client-closed')
      assert.equal(closed.stepId, successorId)
      restartAt = performance.now()
      await lifecycle.restart()
    }
    await until('the original SDK run to finish', async () => (await sdkRun()).status === 'completed')
    const terminalAt = performance.now()
    await until('all selected-run callbacks to settle', () => events().every(e => e.outcome))
    const firstHistory = await reports()
    assert.equal(firstHistory.length, 1)
    const [v1] = firstHistory
    assert.deepEqual([v1.version, v1.source, v1.parentReportId, v1.overallScore, v1.efficiencyScore, v1.qualityScore],
      [1, 'AI_GENERATED', null, 8, 7.5, 8.5])
    if (!handoff) {
      assert.deepEqual(firstHistory, savedAtCut)
      // A deliberate reviewer revision makes the parent/child history observable.
      const qualityComment = '合成复核：只修订质量评语。'
      const { report: v2 } = await json(await api.post(base + '/reports/' + v1.id, { data: { qualityComment } }))
      revisionHistory = [v1, { ...v1, id: v2.id, version: 2, source: 'MANUAL', parentReportId: v1.id, qualityComment }]
      assert.deepEqual(await reports(), revisionHistory)
      await lifecycle.stop()
      restartAt = performance.now()
      await lifecycle.restart()
      // Observe through one local HTTP retry interval even though the scan found
      // this run already completed. Only read APIs and durable SDK state here.
      await delay(6500)
      assert.deepEqual(events().filter(e => e.receivedAt >= restartAt), [])
    }

    const finalSteps = await steps()
    assert.deepEqual(finalSteps.map(name).sort(), [...stepNames].sort())
    for (const step of finalSteps) {
      assert.equal(step.status, 'completed', name(step))
      assert.equal(step.attempt, 1, name(step))
    }
    const stepArrivals = events().filter(e => e.kind === 'step')
    for (const step of finalSteps) {
      const arrivals = stepArrivals.filter(e => e.stepId === step.stepId)
      if (step.stepId === successorId) {
        assert.deepEqual(arrivals.map(e => e.outcome), ['client-closed', 'forwarded'])
        assert.equal(new Set(arrivals.map(e => e.messageId)).size, 2)
        assert.equal(arrivals[1].status, 200)
      } else {
        assert.equal(arrivals.length, 1, name(step))
      }
    }
    const lostMessageDeliveries = events().filter(e => e.messageId === dropped.messageId).length
    assert.equal(lostMessageDeliveries, 1)
    assert.equal(events().filter(e => e.outcome === 'ack-lost').length, 1)
    assert.equal(warnings.transport - initialWarnings, 1)
    assert.equal(warnings.http, 0)
    const terminal = await appRun()
    assert.equal(terminal.workflowRunId, runId)
    assert.equal(terminal.status, 'COMPLETED')
    assert.equal((await sdkRun()).status, 'completed')
    for (const phase of ['content_review', 'synthesis', 'auto_report']) {
      assert.equal(terminal.events.filter(e => e.phase === phase && e.status === 'COMPLETED').length, 1, phase)
    }
    assert.equal(terminal.events.find(e => e.phase === 'auto_report' && e.status === 'COMPLETED').metadata.outcome, 'created')
    assert.equal(await prisma.artifactAnalysisRun.count({ where: { taskModelId: model.id } }), 1)
    const finalReports = await reports()
    assert.deepEqual(finalReports, revisionHistory ?? firstHistory)
    const { reports: visible } = await json(await api.get(base + '/reports'))
    assert.deepEqual(visible.map(r => r.id), finalReports.map(r => r.id).reverse())
    const afterCut = providerDelta(provider.counts, callsAtCut)
    assert.deepEqual(providerDelta(provider.counts, initialCalls), allCalls)
    const successor = finalSteps.find(s => s.stepId === successorId)
    console.log(JSON.stringify({ mode, upstreamAck: dropped.status, stateAtCut, sdkTransportWarnings: warnings.transport - initialWarnings,
      lostMessageDeliveries, successorDeliveries: handoff ? stepArrivals.filter(e => e.stepId === successorId).length : undefined,
      successorExecutions: successor?.attempt, durableSteps: finalSteps.length, stepAttempts: finalSteps.map(s => s.attempt),
      fromCutToObservedTerminalMs: Math.round(terminalAt - dropped.at),
      fromRestartToObservedTerminalMs: handoff ? Math.round(terminalAt - restartAt) : undefined,
      terminalScanObservationMs: handoff ? undefined : 6500, originalRunVerified: true,
      history: finalReports.map(r => ({ version: r.version, source: r.source, parentVersion: r.parentReportId ? 1 : null,
        scores: [r.overallScore, r.efficiencyScore, r.qualityScore] })),
      providerBeforeCut: providerDelta(callsAtCut, initialCalls), providerAfterCut: afterCut }))
  } finally {
    gate.release()
    held?.release()
  }
}

if (process.argv.length !== 3) throw new Error('Usage: node scripts/test-worker-ack-loss.cjs PG_BIN')
withReportDatabase(process.argv[2], database => withWorkflowDeliveryFixture(database, async fixture => {
  for (const mode of ['report-step', 'flow-handoff']) await exercise(mode, fixture)
  console.log('PASS both genuinely applied callbacks lost only their queue acknowledgement.')
})).catch(error => { console.error(error.message); process.exitCode = 1 })
