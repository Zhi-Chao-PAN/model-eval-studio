// Run from the repository root: node --import tsx scripts/test-report-revisions.cjs /path/to/postgresql/bin
// Requires initdb and pg_ctl. This fixture starts its own socket-only PostgreSQL cluster.
const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { randomUUID } = require('node:crypto')
const { withReportDatabase } = require('./with-report-database.cjs')

const session = new AsyncLocalStorage()
const rootFields = {
  productFeedback: '原始产物反馈', overallScore: 8, overallComment: '原始综合评语',
  efficiencyScore: 7.5, efficiencyComment: '原始效率评语',
  qualityScore: 8.5, qualityComment: '原始质量评语', trajectoryAnalysis: '原始轨迹',
  verificationSummary: '合成证据说明', verificationScreenshotUrls: '["synthetic-screenshot"]',
  generationSnapshot: '{"fixture":"snapshot"}', generationConfig: '{"fixture":"config"}',
}

function assertFields(row, fields) {
  for (const [field, expected] of Object.entries(fields)) {
    assert.equal(row[field], expected, field)
  }
}

async function runCases(prisma) {
  // Supply only the login identity. The real handlers check permissions and query PostgreSQL.
  const sessionPath = require.resolve('../src/lib/session.ts')
  require.cache[sessionPath] = { exports: { requireAuth: async () => session.getStore() } }
  const { POST } = require('../src/app/api/tasks/[id]/models/[modelId]/reports/[reportId]/route.ts')
  const { GET } = require('../src/app/api/tasks/[id]/export/route.ts')
  const { DB_TEXT_LIMITS } = require('../src/lib/utils.ts')
  const [owner, editor, viewer, outsider] = await Promise.all(
    ['owner', 'editor', 'viewer', 'outsider'].map(username =>
      prisma.user.create({ data: { username, passwordHash: 'unused' }, select: { id: true } })),
  )
  const task = await prisma.task.create({ data: { title: '合成修订验收', userId: owner.id } })
  await prisma.taskCollaborator.createMany({ data: [
    { taskId: task.id, userId: editor.id, role: 'EDITOR' },
    { taskId: task.id, userId: viewer.id, role: 'VIEWER' },
  ] })
  const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'A' } })
  const other = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'B' } })
  const root = await prisma.modelReport.create({ data: { taskModelId: model.id, ...rootFields, editNote: '父版备注' } })
  const read = id => prisma.modelReport.findUniqueOrThrow({ where: { id } })
  const count = () => prisma.modelReport.count({ where: { taskModelId: model.id } })

  function requestRevision(user, parent, patch, modelId = parent.taskModelId, key) {
    const params = { id: task.id, modelId, reportId: parent.id }
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (key !== undefined) headers.set('Idempotency-Key', key)
    const request = new Request('http://fixture.invalid/revision', {
      method: 'POST', headers,
      body: typeof patch === 'string' ? patch : JSON.stringify(patch),
    })
    return session.run(user && { userId: user.id, role: 'USER' },
      () => POST(request, { params: Promise.resolve(params) }))
  }

  async function post(user, parent, patch, status = 200, modelId = parent.taskModelId) {
    const response = await requestRevision(user, parent, patch, modelId)
    const result = await response.json()
    assert.equal(response.status, status, result.error || JSON.stringify(patch))
    if (status === 200) return read(result.report.id)
  }

  const partial = await post(editor, root, { qualityComment: '只改质量评语' })
  assertFields(partial, { ...rootFields, qualityComment: '只改质量评语', version: 2, editNote: null,
    parentReportId: root.id, editedById: editor.id, source: 'MANUAL' })
  const fullPatch = {
    productFeedback: '更新反馈', overallScore: 6, overallComment: '更新综合评语',
    efficiencyScore: 6.5, efficiencyComment: '更新效率评语', qualityScore: 7,
    qualityComment: '更新质量评语', trajectoryAnalysis: '更新轨迹', editNote: '复核说明',
  }
  const full = await post(owner, partial, fullPatch)
  assertFields(full, { ...rootFields, ...fullPatch, parentReportId: partial.id, version: 3 })
  for (const empty of [null, '   ']) {
    const cleared = await post(editor, full, { trajectoryAnalysis: empty, editNote: empty })
    assertFields(cleared, { ...rootFields, ...fullPatch, trajectoryAnalysis: '未提供轨迹截图。', editNote: null })
  }

  const before = await count()
  for (const patch of [
    { overallScore: null }, { qualityScore: '' }, { efficiencyScore: '8' }, { overallScore: 8.5 },
    { efficiencyScore: 4.25 }, { qualityScore: 11 }, '{"qualityScore":1e999}',
    { productFeedback: null }, { overallComment: '' }, { efficiencyComment: '   ' },
    { qualityComment: 5 }, { trajectoryAnalysis: [] },
  ]) await post(editor, root, patch, 400)
  await post(viewer, root, { overallScore: 5 }, 403)
  await post(outsider, root, { overallScore: 5 }, 404)
  await post(null, root, { overallScore: 5 }, 401)
  await post(owner, root, { overallScore: 5 }, 404, other.id)
  assert.equal(await count(), before)

  // Synchronize the two real inserts *after* version allocation. PostgreSQL must
  // reject one duplicate, and the normal retry must preserve its chosen parent.
  let release
  const gate = new Promise(resolveGate => { release = resolveGate })
  let arrivals = 0
  let conflicts = 0
  prisma.$use(async (params, next) => {
    if (params.model !== 'ModelReport' || params.action !== 'create' || params.args.data.taskModelId !== model.id
      || params.args.data.version !== before + 1) return next(params)
    if (++arrivals === 2) release()
    await gate
    try { return await next(params) } catch (error) {
      if (error.code === 'P2002') conflicts++
      throw error
    }
  })
  const timeout = setTimeout(release, 2500)
  try {
    const [first, second] = await Promise.all([
      post(editor, root, { qualityComment: '并发质量' }),
      post(owner, root, { overallComment: '并发综合' }),
    ])
    assert.equal(conflicts, 1)
    assert.deepEqual([first.version, second.version].sort((a, b) => a - b), [before + 1, before + 2])
    assertFields(first, { ...rootFields, qualityComment: '并发质量', parentReportId: root.id })
    assertFields(second, { ...rootFields, overallComment: '并发综合', parentReportId: root.id })
  } finally { clearTimeout(timeout) }
  assert.deepEqual(await read(root.id), root)
  assert.deepEqual(await read(partial.id), partial)

  const url = new URL(`http://fixture.invalid/export?format=md&modelId=${model.id}&reportId=${partial.id}`)
  const exported = await session.run({ userId: viewer.id, role: 'USER' },
    () => GET(new Request(url), { params: Promise.resolve({ id: task.id }) }))
  assert.equal(exported.status, 200)
  const markdown = await exported.text()
  assert.ok(markdown.includes(`采用版本：v2 · 导出时最新版本：v${before + 2} · 来源：人工修订 · 基于版本：v1`))
  assert.ok(markdown.includes('| A | 8 | 7.5 | 8.5 |'))
  assert.ok(markdown.includes('只改质量评语'))
  assert.doesNotMatch(markdown, /更新质量评语|并发质量/)

  // Keep a real unique-key collision active until the retry budget is exhausted.
  let rejectedInserts = 0
  prisma.$use((params, next) => {
    if (params.model === 'ModelReport' && params.action === 'create'
      && params.args.data.qualityComment === '合成持续冲突') {
      params.args.data.version = root.version
      rejectedInserts++
    }
    return next(params)
  })
  const countBeforeConflict = await count()
  await post(owner, root, { qualityComment: '合成持续冲突' }, 409)
  assert.equal(rejectedInserts, 3)
  assert.equal(await count(), countBeforeConflict)
  assert.deepEqual(await read(root.id), root)

  const detail = require('../src/app/api/tasks/[id]/models/[modelId]/reports/[reportId]/route.ts').GET
  function compare(actor, target, against) {
    return session.run(actor && { userId: actor.id, role: 'USER' },
      () => detail(new Request('http://localhost/report?compareTo=' + against),
        { params: Promise.resolve({ id: task.id, modelId: model.id, reportId: target }) }))
  }
  const compared = await compare(viewer, full.id, partial.id)
  assert.equal(compared.status, 200)
  assert.equal(compared.headers.get('cache-control'), 'private, no-store')
  const comparison = await compared.json()
  assert.deepEqual(comparison.scores.map(item => item.delta), [-2, -1.5, -1])
  assert.equal(comparison.base.id, partial.id)
  assert.equal(comparison.selected.id, full.id)
  assert.doesNotMatch(JSON.stringify(comparison), /generationConfig|screenshotUrls|synthetic-screenshot|editedById|fixture|父版备注/)
  assert.equal((await compare(viewer, full.id, full.id)).status, 400)
  assert.equal((await compare(viewer, full.id, partial.id + '&compareTo=' + root.id)).status, 400)
  assert.equal((await compare(viewer, full.id, 'bad')).status, 400)
  assert.equal((await compare(null, full.id, partial.id)).status, 401)
  assert.equal((await compare(outsider, full.id, partial.id)).status, 404)
  const oldFields = { ...rootFields, trajectoryAnalysis: null, overallComment: '旧'.repeat(DB_TEXT_LIMITS.COMMENT + 1) }
  const legacy = await prisma.modelReport.create({ data: { taskModelId: other.id, ...oldFields } })
  // PostgreSQL permits non-finite floats in historical data, even though the
  // current Prisma write validator rejects NaN on create().
  assert.equal((await compare(viewer, full.id, legacy.id)).status, 404)
  assert.equal((await compare(viewer, legacy.id, partial.id)).status, 404)
  console.log('Passed: version comparison is viewer-scoped, private, directional and isolated to a single model.')
  await prisma.$executeRaw`UPDATE "ModelReport" SET "qualityScore" = 'NaN'::double precision WHERE id = ${legacy.id}`
  await post(editor, legacy, { qualityComment: '尝试继承无效评分' }, 400, other.id)
  const repaired = await post(editor, legacy, { qualityScore: 9, efficiencyComment: '新'.repeat(DB_TEXT_LIMITS.COMMENT + 1) }, 200, other.id)
  assertFields(repaired, { ...oldFields, qualityScore: 9, efficiencyComment: '新'.repeat(DB_TEXT_LIMITS.COMMENT - 3) + '...', version: 2 })
  const [unchanged] = await prisma.$queryRaw`SELECT "qualityScore"::text AS score FROM "ModelReport" WHERE id = ${legacy.id}`
  assert.equal(unchanged.score, 'NaN')
  console.log('Passed: inheritance, full revision, explicit clears, invalid input, immutable parents, P2002 retry, historical export, permissions and legacy scores.')

  await testRevisionRetries(prisma, task, owner, editor, requestRevision)
  await testManualFirstReport(prisma, task, owner, editor, viewer)
  await testFirstReportRecovery(prisma)
  await testCodingReviewStorage(prisma)
  await testHumanReviewAfterAI(prisma, task, requestRevision)
}

// Exercise a real overlapping edit. Releasing it before PostgreSQL has blocked the
// save could make a stale, unlocked read appear to pass.
async function submitDuringEdit(prisma, update, submit) {
  const writerReady = Promise.withResolvers()
  const commitEdit = Promise.withResolvers()
  const edit = prisma.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`
    await update(tx)
    writerReady.resolve(pid)
    await commitEdit.promise
  }, { timeout: 10000 })
  const pid = await Promise.race([writerReady.promise, edit])
  const saving = submit()
  try {
    let blocked = false
    const deadline = Date.now() + 4000
    while (!blocked && Date.now() < deadline) {
      const [state] = await prisma.$queryRaw`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE ${pid}::integer = ANY(pg_blocking_pids(pid))
      ) AS blocked`
      blocked = state.blocked
      if (!blocked) await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(blocked, 'a structured save must wait for an in-progress edit to its scoring basis')
  } finally { commitEdit.resolve(); await edit }
  return saving
}

async function testCodingReviewStorage(prisma) {
  const initial = require('../src/app/api/tasks/[id]/models/[modelId]/report/route.ts').POST
  const revisions = require('../src/app/api/tasks/[id]/models/[modelId]/reports/[reportId]/route.ts')
  const list = require('../src/app/api/tasks/[id]/models/[modelId]/reports/route.ts').GET
  const { CODING_RUBRIC } = require('../src/lib/rubric-templates.ts')
  const { buildExternalReview } = require('../src/lib/coding-review.ts')
  const { createReportRevision } = require('../src/lib/report-versioning.ts')
  const owner = await prisma.user.create({ data: { username: 'coding-fixture-owner', passwordHash: 'unused' } })
  const task = await prisma.task.create({ data: {
    userId: owner.id, title: '合成分拣流程', description: '按箱子颜色分组，并验收空箱。',
    category: 'CODING', backgroundUsed: 'PRIVATE_BACKGROUND_MARKER',
    attachments: { create: { name: 'PRIVATE_ATTACHMENT_MARKER', url: 'PRIVATE_URL_MARKER' } },
  } })
  const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'A', processText: 'PRIVATE_PROCESS_MARKER' } })
  const other = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'B' } })
  const basis = {
    points: { requirementCompletion: 4, codeQuality: 2, trajectoryQuality: 2 },
    conditions: { coreIncomplete: true, unverifiableWithoutFix: false, offTopic: false },
    expectedTitle: task.title, expectedPrompt: task.description, overrideReason: '样例中的空箱路径还需人工复核。',
  }
  const scores = { overallScore: 5, overallComment: '核对空箱和分组。', efficiencyScore: 7,
    efficiencyComment: '一次给出分组。', qualityScore: 6, qualityComment: '缺少空箱用例。' }
  function call(handler, params, method, body, headers) {
    return session.run({ userId: owner.id, role: 'USER' }, () => handler(new Request('http://localhost/report', {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }), { params: Promise.resolve({ id: task.id, ...params }) }))
  }
  const first = (modelId, review, only = true) => call(initial, { modelId }, 'POST',
    { ...scores, codingReview: review }, only ? { 'If-None-Match': '*' } : {})
  const change = (report, body, key) => call(revisions.POST, { modelId: report.taskModelId, reportId: report.id },
    'POST', body, key ? { 'Idempotency-Key': key } : {})
  function assertOrdinaryReport(payload, stored, method) {
    const config = payload.generationConfig
    assert.ok(config === null || (method === 'POST' ? typeof config === 'string' : typeof config === 'object'))
    const actual = typeof config === 'string' ? JSON.parse(config) : config
    const expected = JSON.parse(stored.generationConfig || '{}')
    delete expected.codingReview
    assert.deepEqual(actual ?? {}, expected, 'preserve previous config fields and their response types')
    const body = JSON.stringify(payload)
    assert.ok(!body.includes(task.description), 'ordinary reports must omit the frozen prompt')
    assert.doesNotMatch(body, /"codingReview"|requirementCompletion|coreIncomplete/)
  }
  async function saved(response) {
    const data = await response.json()
    assert.equal(response.status, 200, data.error)
    const stored = await prisma.modelReport.findUniqueOrThrow({ where: { id: data.report.id } })
    assertOrdinaryReport(data.report, stored, 'POST')
    return stored
  }
  async function summary(report) {
    const response = await call(revisions.GET, { modelId: report.taskModelId, reportId: report.id }, 'GET')
    assert.equal(response.status, 200)
    const payload = (await response.json()).report
    assertOrdinaryReport(payload, report, 'GET')
    return payload.codingReviewSummary ?? null
  }

  assert.equal((await first(model.id, basis, false)).status, 400)
  for (const invalid of [
    { points: { ...basis.points, codeQuality: 4 } }, { points: { ...basis.points, codeQuality: '2' } },
    { conditions: { ...basis.conditions, offTopic: 'false' } }, { overrideReason: '  ' },
    { unexpected: 'extra' }, { points: { ...basis.points, extra: 0 } },
  ]) assert.equal((await first(model.id, { ...basis, ...invalid })).status, 400, JSON.stringify(invalid))
  const staleRequest = await submitDuringEdit(prisma,
    tx => tx.task.update({ where: { id: task.id }, data: { title: '编辑后的标题', description: '编辑后的题面' } }),
    () => first(model.id, basis))
  assert.equal(staleRequest.status, 409)
  assert.equal((await first(model.id, { ...basis, expectedTitle: '编辑后的标题' })).status, 409)
  await prisma.task.update({ where: { id: task.id }, data: { title: task.title, description: task.description } })
  assert.equal(await prisma.modelReport.count({ where: { taskModelId: model.id } }), 0)

  const created = await first(model.id, basis)
  const firstSummary = (await created.clone().json()).report.codingReviewSummary
  const root = await saved(created)
  assertFields(root, { source: 'MANUAL', parentReportId: null, version: 1, overallScore: 5 })
  const evidence = JSON.parse(root.generationConfig).codingReview
  assert.deepEqual(evidence.binding, { reportId: root.id, reportVersion: 1, parentReportId: null, parentVersion: null })
  assert.deepEqual(evidence.task, { title: task.title, prompt: task.description })
  assert.deepEqual(evidence.input, { points: basis.points, conditions: basis.conditions })
  assert.deepEqual(evidence.rule.rubric, CODING_RUBRIC)
  assert.ok(!root.generationConfig.includes(owner.id))
  assert.doesNotMatch(root.generationConfig, /coding-fixture-owner|PRIVATE_.*?_MARKER/)
  assert.equal((await summary(root)).suggestedOverall, 6, '4+2+2 is capped at 6')
  assert.equal((await summary(root)).overrideReason, basis.overrideReason)
  assert.deepEqual(firstSummary, await summary(root))
  assert.equal((await first(model.id, basis)).status, 412)

  await prisma.task.update({ where: { id: task.id }, data: { category: 'AGENT' } })
  assert.equal((await first(other.id, basis)).status, 409)
  const rubric = await prisma.evaluationRubric.create({ data: { taskId: task.id, templateType: 'CODING',
    dimensionsJson: JSON.stringify(CODING_RUBRIC.dimensions), overallFormula: CODING_RUBRIC.overallFormula } })
  const stored = await saved(await first(other.id, basis))
  assert.equal((await summary(stored)).suggestedOverall, 6)
  // A stored report may contain older config keys beside the private snapshot. Check
  // both GET and the ordinary POST response when the same receipt is replayed.
  const mixedPatch = { qualityComment: '按箱号复核分组。' }
  const mixedKey = randomUUID()
  const prior = await saved(await change(stored, mixedPatch, mixedKey))
  const mixed = await prisma.modelReport.update({ where: { id: prior.id },
    data: { generationConfig: JSON.stringify({ ...JSON.parse(prior.generationConfig), taskType: 'CODING' }) } })
  assert.equal((await summary(mixed)).suggestedOverall, 6)
  assert.equal((await saved(await change(stored, mixedPatch, mixedKey))).id, mixed.id)
  const branch = await saved(await change(stored, { overallComment: '独立依据首版复核。' }))
  assertFields(branch, { version: 3, parentReportId: stored.id })
  const wrongParent = JSON.parse(branch.generationConfig)
  assert.equal(wrongParent.codingReview.binding.parentVersion, 1)
  wrongParent.codingReview.binding.parentVersion = 2
  const damaged = await prisma.modelReport.update({ where: { id: branch.id },
    data: { generationConfig: JSON.stringify(wrongParent) } })
  assert.equal(await summary(damaged), null)
  assert.equal((await change(damaged, { qualityComment: '复核父版绑定。' })).status, 409)
  assert.equal(await prisma.modelReport.count({ where: { taskModelId: other.id } }), 3)
  const external = buildExternalReview({ ...damaged, latestVersion: damaged.version,
    parent: { id: stored.id, version: stored.version } }, damaged.generationConfig)
  assert.deepEqual(external.evidence, { status: 'unavailable', reason: 'invalid-evidence' })
  assert.equal((await summary(stored)).suggestedOverall, 6)
  assert.equal((await summary(mixed)).suggestedOverall, 6)
  const modified = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'C' } })
  await prisma.evaluationRubric.update({ where: { id: rubric.id }, data: { overallFormula: '合成管理员自定义算法' } })
  assert.equal((await first(modified.id, basis)).status, 409)
  assert.equal(await prisma.modelReport.count({ where: { taskModelId: modified.id } }), 0)
  await prisma.task.update({ where: { id: task.id }, data: { description: '保存后变更当前题面。' } })
  const plainResponse = await first(modified.id, undefined)
  assert.ok(!Object.hasOwn((await plainResponse.clone().json()).report, 'codingReviewSummary'))
  const manualFirst = await saved(plainResponse)
  const manual = await prisma.modelReport.update({ where: { id: manualFirst.id },
    data: { generationConfig: JSON.stringify({ taskType: 'CODING' }) } })
  assert.equal(await summary(manual), null)
  assert.equal((await change(manual, { overallScore: 4, overrideReason: '早期报告原本没有结构化依据。' })).status, 400)
  const manualChild = await saved(await change(manual, { overallScore: 4 }))
  assert.equal(await summary(manualChild), null)
  const misbound = await prisma.modelReport.create({ data: { ...rootFields, taskModelId: modified.id,
    source: 'MANUAL', version: 3, overallScore: root.overallScore,
    generationConfig: JSON.stringify({ taskType: 'CODING', codingReview: evidence }) } })
  assert.equal(await summary(misbound), null)
  assert.equal((await change(misbound, { overallComment: '复核已有记录。' })).status, 409)
  await prisma.modelReport.update({ where: { id: misbound.id }, data: { generationConfig: '{' } })
  const broken = await call(revisions.GET, { modelId: modified.id, reportId: misbound.id }, 'GET')
  assert.equal(broken.status, 200)
  assert.equal((await broken.json()).report.generationConfig, null)

  const inherited = await saved(await change(root, { overallScore: 5, qualityComment: '只改空箱评语。' }))
  assert.equal((await summary(inherited)).overrideReason, basis.overrideReason)
  assert.deepEqual(JSON.parse(inherited.generationConfig).codingReview, {
    ...evidence, binding: { reportId: inherited.id, reportVersion: 2, parentReportId: root.id, parentVersion: 1 },
  })
  assert.equal((await change(inherited, { overallScore: 4, editNote: '普通修订说明不能代替改分理由。' })).status, 400)
  assert.equal((await change(inherited, { codingReview: basis })).status, 400)
  const patch = { overallScore: 4, overrideReason: '补充测试发现两条空箱记录都不能完成分组。' }
  const key = randomUUID()
  const lowered = await saved(await change(inherited, patch, key))
  assert.equal((await summary(lowered)).overrideReason, patch.overrideReason)
  assert.equal((await saved(await change(inherited, patch, key))).id, lowered.id)
  assert.equal((await change(inherited, { ...patch, overrideReason: '同一次提交更换了判断理由。' }, key)).status, 409)
  const restored = await saved(await change(lowered, { overallScore: 6 }))
  assert.equal((await summary(restored)).overrideReason ?? null, null)
  assert.equal((await summary(restored)).suggestedOverall, 6)
  const view = buildExternalReview({ ...restored, latestVersion: restored.version,
    parent: { id: lowered.id, version: lowered.version } }, restored.generationConfig)
  assert.equal(view.evidence.status, 'available')
  assert.equal(view.evidence.task.prompt, task.description)
  const listed = await call(list, { modelId: model.id }, 'GET')
  assert.equal(listed.status, 200)
  const { reports } = await listed.json()
  assert.deepEqual(reports.map(report => report.version), [4, 3, 2, 1])
  for (const report of reports) assert.ok(!Object.hasOwn(report, 'generationConfig'))
  assert.ok(!JSON.stringify(reports).includes(task.description))
  const aiChild = await createReportRevision({ source: 'AI_ADJUSTED', taskModelId: model.id, parentReportId: root.id })
  assert.equal(await summary(aiChild), null)
  assert.ok(!aiChild.generationConfig || !JSON.parse(aiChild.generationConfig).codingReview)
  const aiGrandchild = await saved(await change(aiChild, { qualityComment: '只改评语不能补录来源。' }))
  assert.equal(await summary(aiGrandchild), null)
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: root.id } }), root)
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: lowered.id } }), lowered)
  console.log('Passed: frozen CODING reviews follow the saved prompt and active rules; overrides, retries, history, AI and legacy versions checked.')
  console.log('Passed: normal writes, replay, detail and list omit the frozen prompt; legacy config survives and the external review reads the stored prompt.')
}

async function testHumanReviewAfterAI(prisma, oldTask, requestRevision) {
  const { CODING_RUBRIC } = require('../src/lib/rubric-templates.ts')
  const editor = await prisma.user.create({ data: { username: 'human-rescore-editor', passwordHash: 'unused' } })
  const collaborator = await prisma.taskCollaborator.create({ data: { taskId: oldTask.id, userId: editor.id, role: 'EDITOR' } })
  const model = await prisma.taskModel.create({ data: { taskId: oldTask.id, modelCode: 'AI-review' } })
  const ai = await prisma.modelReport.create({ data: { taskModelId: model.id, ...rootFields, source: 'AI_GENERATED',
    generationSnapshot: JSON.stringify({ taskTitle: oldTask.title, taskDescription: '合成 AI 首评时的说明' }) } })
  const task = await prisma.task.update({ where: { id: oldTask.id }, data: {
    title: '人工复核本次题面', description: '复核时按新说明检查箱内的件数。', category: 'CODING' } })
  const rubric = await prisma.evaluationRubric.create({ data: { taskId: task.id, templateType: 'CODING',
    dimensionsJson: JSON.stringify(CODING_RUBRIC.dimensions), overallFormula: CODING_RUBRIC.overallFormula } })
  const codingReview = {
    expectedTitle: task.title, expectedPrompt: task.description,
    points: { requirementCompletion: 4, codeQuality: 3, trajectoryQuality: 2 },
    conditions: { coreIncomplete: true, unverifiableWithoutFix: false, offTopic: false },
    overrideReason: '本次合成复核另扣一分。',
  }
  const payload = { overallScore: 5, codingReview }
  const key = randomUUID()
  const send = (body, submissionKey) => requestRevision(editor, ai, body, model.id, submissionKey)
  async function receipt(response) {
    assert.equal(response.status, 200, 'explicit current Coding inputs must be accepted on an AI first report')
    const { report } = await response.json()
    assert.deepEqual(report.codingReviewSummary, { suggestedOverall: 6, overrideReason: codingReview.overrideReason })
    assert.ok(!JSON.stringify(report).includes(task.description))
    assert.doesNotMatch(JSON.stringify(report), /requirementCompletion|coreIncomplete/)
    return report.id
  }
  const reorder = object => Object.fromEntries(Object.entries(object).reverse())
  const equivalent = { codingReview: reorder({ ...codingReview, points: reorder(codingReview.points),
    conditions: reorder(codingReview.conditions) }), overallScore: 5 }
  const [id, duplicate] = await Promise.all([send(payload, key).then(receipt), send(equivalent, key).then(receipt)])
  assert.equal(duplicate, id)
  const v2 = await prisma.modelReport.findUniqueOrThrow({ where: { id } })
  assertFields(v2, { version: 2, source: 'MANUAL', parentReportId: ai.id, generationSnapshot: null })
  const evidence = JSON.parse(v2.generationConfig).codingReview
  assert.deepEqual(evidence.binding, { reportId: id, reportVersion: 2, parentReportId: ai.id, parentVersion: 1 })
  assert.deepEqual(evidence.task, { title: task.title, prompt: task.description })
  assert.deepEqual(evidence.rule.rubric, CODING_RUBRIC)
  assert.deepEqual(evidence.input, { points: codingReview.points, conditions: codingReview.conditions })

  for (const changed of [
    { points: { ...codingReview.points, codeQuality: 2 } }, // still capped at six
    { conditions: { ...codingReview.conditions, unverifiableWithoutFix: true } },
    { overrideReason: '相同落分，但调整理由与已保存的提交不同。' },
  ]) assert.equal((await send({ ...payload, codingReview: { ...codingReview, ...changed } }, key)).status, 409)
  for (const [changed, expected] of [
    [{ expectedTitle: oldTask.title }, 409], [{ expectedPrompt: '旧题面' }, 409],
    [{ overrideReason: '' }, 400], [{ calculation: { suggestedOverall: 5 } }, 400],
  ]) assert.equal((await send({ ...payload, codingReview: { ...codingReview, ...changed } }, randomUUID())).status, expected)
  assert.equal((await send({ ...payload, overrideReason: '歧义的两份调整理由' }, randomUUID())).status, 400)

  const stale = await submitDuringEdit(prisma,
    tx => tx.evaluationRubric.update({ where: { id: rubric.id }, data: { overallFormula: '复核提交时已换成自定义算法' } }),
    () => send(payload, randomUUID()))
  assert.equal(stale.status, 409)
  await prisma.task.update({ where: { id: task.id }, data: { description: '提交成功后编辑的内容' } })
  assert.equal(await receipt(await send(equivalent, key)), id, 'a lost-response retry returns the previously frozen child')
  await prisma.taskCollaborator.update({ where: { id: collaborator.id }, data: { role: 'VIEWER' } })
  assert.equal((await send(payload, key)).status, 403)
  assert.equal((await send(payload, randomUUID())).status, 403)
  const where = { taskModelId: model.id }
  assert.equal(await prisma.modelReport.count({ where }), 2)
  assert.equal(await prisma.reportRevisionSubmission.count({ where: { report: where } }), 1)
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: ai.id } }), ai)
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id } }), v2)
  console.log('Passed: authorized independent Coding review of AI v1, concurrent and stale retries, nested input conflicts, locked current basis, immutable records and ordinary response privacy.')
}

async function testFirstReportRecovery(prisma) {
  const { POST } = require('../src/app/api/tasks/[id]/models/[modelId]/report/route.ts')
  const [owner, editor] = await Promise.all(['first-owner', 'first-editor'].map(username =>
    prisma.user.create({ data: { username, passwordHash: 'unused' } })))
  const task = await prisma.task.create({ data: {
    title: '首评回执测试', userId: owner.id, category: 'CODING', description: '补充合成工单。',
    status: 'IN_PROGRESS', currentStep: 'ARTIFACT',
  } })
  const member = await prisma.taskCollaborator.create({ data: { taskId: task.id, userId: editor.id, role: 'EDITOR' } })
  const [a, b] = await Promise.all(['First-A', 'First-B'].map(modelCode =>
    prisma.taskModel.create({ data: { taskId: task.id, modelCode } })))
  const key = randomUUID()
  const payload = { overallScore: 8, qualityScore: 7.5, efficiencyScore: 8.5, qualityComment: '合成质量',
    overallComment: '合成评语', efficiencyComment: '合成效率' }
  const structured = { ...payload, codingReview: {
    expectedTitle: task.title, expectedPrompt: task.description,
    points: { requirementCompletion: 4, codeQuality: 2, trajectoryQuality: 2 },
    conditions: { coreIncomplete: false, unverifiableWithoutFix: false, offTopic: false },
  } }
  function send(model, body, actor = editor, token = key) {
    const headers = { 'Content-Type': 'application/json', 'If-None-Match': '*', 'Idempotency-Key': token }
    const request = new Request('http://localhost/report', { method: 'POST', headers, body: JSON.stringify(body) })
    return session.run({ userId: actor.id, role: 'USER' },
      () => POST(request, { params: Promise.resolve({ id: task.id, modelId: model.id }) }))
  }
  const readTask = () => prisma.task.findUniqueOrThrow({ where: { id: task.id } })
  async function readReport(response) {
    const body = await response.json()
    assert.equal(response.status, 200, body.error)
    assert.equal(body.report.generationConfig, null)
    return body.report
  }
  const saved = await readReport(await send(a, structured))
  const retry = await readReport(await send(a, { codingReview: structured.codingReview, ...payload }))
  assert.deepEqual(retry, saved)
  assert.equal(retry.codingReviewSummary.suggestedOverall, 8)
  assertFields(await readTask(), { currentStep: 'REPORT', status: 'IN_PROGRESS' })
  assert.equal((await send(a, { ...structured, overallScore: 7 })).status, 409)
  assert.equal((await send(a, structured, owner)).status, 412)
  assert.equal((await send(a, structured, editor, randomUUID())).status, 412)
  assert.equal((await send(b, payload, editor, 'invalid key')).status, 400)
  await prisma.task.update({ where: { id: task.id }, data: { description: '新版题面。' } })
  assert.deepEqual(await readReport(await send(a, structured)), saved)
  assert.equal((await send(b, structured)).status, 409)
  assert.equal(await prisma.modelReport.count({ where: { taskModelId: b.id } }), 0)
  assert.equal((await readTask()).status, 'IN_PROGRESS')

  // An edit between the initial read and the insert must roll back the report and its receipt.
  const image = { id: 'replacement', name: 'synthetic', source: 'tester_upload', dataUrl: 'data:image/png;base64,AA==' }
  let changeEvidence = true
  prisma.$use(async (query, next) => {
    if (changeEvidence && query.model === 'ModelReport' && query.action === 'create' && query.args.data.taskModelId === b.id) {
      changeEvidence = false
      await prisma.taskModel.update({ where: { id: b.id }, data: { verificationScreenshotUrls: JSON.stringify([image]) } })
    }
    return next(query)
  })
  assert.equal((await send(b, payload)).status, 409)
  assert.equal(await prisma.modelReport.count({ where: { taskModelId: b.id } }), 0)
  await prisma.taskModel.update({ where: { id: b.id }, data: { verificationScreenshotUrls: null } })
  const both = await Promise.all([send(b, payload), send(b, payload)])
  const [first, second] = await Promise.all(both.map(readReport))
  assert.deepEqual(first, second)
  assert.notEqual(first.id, saved.id)
  assertFields(await readTask(), { currentStep: 'REPORT', status: 'COMPLETED' })
  const where = { taskModelId: { in: [a.id, b.id] } }
  assert.equal(await prisma.modelReport.count({ where }), 2)
  assert.equal(await prisma.reportRevisionSubmission.count({ where: { report: where } }), 2)
  // A plain reviewer holds v1 while a structured reviewer tries to insert it.
  // Neither transaction may acquire the task lock in the opposite order.
  const third = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'First-C' } })
  const ready = Promise.withResolvers()
  const inserted = Promise.withResolvers()
  prisma.$use(async (query, next) => {
    if (query.model !== 'ModelReport' || query.action !== 'create' || query.args.data.taskModelId !== third.id) {
      return next(query)
    }
    if (query.args.data.editedById === editor.id) {
      ready.resolve()
      await inserted.promise
      return next(query)
    }
    await ready.promise
    try { return await next(query) } finally { inserted.resolve() }
  })
  const timeout = setTimeout(() => { ready.resolve(); inserted.resolve() }, 3500)
  try {
    const racing = await Promise.all([send(third, payload, owner), send(third, {
      ...structured, codingReview: { ...structured.codingReview, expectedPrompt: '新版题面。' },
    })])
    assert.deepEqual(racing.map(r => r.status), [200, 412])
    assert.equal(await prisma.modelReport.count({ where: { taskModelId: third.id } }), 1)
  } finally { clearTimeout(timeout) }
  await prisma.taskCollaborator.delete({ where: { id: member.id } })
  assert.equal((await send(a, structured)).status, 404)
  console.log('Passed: conditional first reviews have replayable receipts, per-model isolation, permission checks and atomic progress.')
}

async function testManualFirstReport(prisma, task, owner, editor, viewer) {
  const { POST } = require('../src/app/api/tasks/[id]/models/[modelId]/report/route.ts')
  const { MISSING_PRODUCT_FEEDBACK } = require('../src/app/api/tasks/[id]/export/route.ts')
  const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'Initial' } })
  const where = { taskModelId: model.id }
  const patch = { overallScore: 8, overallComment: '库存合计正确', qualityScore: 7.5, qualityComment: '缺少单位',
    efficiencyScore: 8.5, efficiencyComment: '一次给出计算步骤' }
  function send(user, body = patch, initialOnly = true, modelId = model.id) {
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (initialOnly) headers.set('If-None-Match', '*')
    const request = new Request('http://localhost/report', { method: 'POST', headers, body: JSON.stringify(body) })
    return session.run(user && { userId: user.id, role: 'USER' },
      () => POST(request, { params: Promise.resolve({ id: task.id, modelId }) }))
  }
  assert.equal((await send(null)).status, 401)
  assert.equal((await send(viewer)).status, 403)
  for (const bad of [{ overallComment: '   ' }, { qualityComment: 8 }, { efficiencyComment: null }, { qualityScore: 7.2 },
    { productFeedback: '仅据原答文本推测截图效果' }]) {
    assert.equal((await send(editor, { ...patch, ...bad })).status, 400, JSON.stringify(bad))
  }
  assert.equal(await prisma.modelReport.count({ where }), 0)

  // Both writers observe an empty model before PostgreSQL arbitrates their v1 inserts.
  let release
  const gate = new Promise(resolveGate => { release = resolveGate })
  let inserts = 0
  prisma.$use(async (params, next) => {
    if (params.model === 'ModelReport' && params.action === 'create' && params.args.data.taskModelId === model.id
      && params.args.data.version === 1) {
      if (++inserts === 2) release()
      await gate
    }
    return next(params)
  })
  const timeout = setTimeout(release, 2500)
  try {
    const concurrent = await Promise.all([send(owner), send(editor)])
    assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 412])
    assert.equal(inserts, 2)
    const rejected = await concurrent.find(r => r.status === 412).json()
    const repeated = await send(owner)
    assert.equal(repeated.status, 412)
    assert.deepEqual(await repeated.json(), rejected)
  } finally { clearTimeout(timeout) }
  const first = await prisma.modelReport.findFirstOrThrow({ where })
  assertFields(first, { ...patch, version: 1, source: 'MANUAL', parentReportId: null,
    verificationScreenshotUrls: null, verificationSummary: null, productFeedback: MISSING_PRODUCT_FEEDBACK })
  assert.equal(await prisma.modelReport.count({ where }), 1)
  assert.equal((await send(editor, { ...patch, productFeedback: '旧客户端反馈' }, false)).status, 200)
  const legacy = await prisma.modelReport.findFirstOrThrow({ where: { ...where, version: 2 } })
  assert.equal(legacy.productFeedback, '旧客户端反馈')
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: first.id } }), first)
  await prisma.modelReport.delete({ where: { id: first.id } })
  assert.equal((await send(owner)).status, 412, 'an existing version other than v1 also blocks initial creation')

  const shot = { id: 'local', name: '合成像素.png', source: 'tester_upload',
    dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwa5wJAAJxAWEv9lU+AAAAAElFTkSuQmCC' }
  const auto = { ...shot, id: 'preview', source: 'sandbox_auto' }
  const screened = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'Evidence',
    verificationScreenshotUrls: JSON.stringify([shot, auto]) } })
  assert.equal((await send(editor, patch, true, screened.id)).status, 400, 'a screenshot needs a reviewer observation')
  const response = await send(editor, { ...patch, productFeedback: '截图显示合成库存表',
    verificationScreenshotUrls: JSON.stringify([auto]), verificationSummary: '客户端自填说明' }, true, screened.id)
  assert.equal(response.status, 200)
  const snap = await prisma.modelReport.findFirstOrThrow({ where: { taskModelId: screened.id } })
  assert.deepEqual(JSON.parse(snap.verificationScreenshotUrls).images, [shot])
  assert.equal(snap.productFeedback, '截图显示合成库存表')
  assert.equal(snap.verificationSummary, null)
  await prisma.taskModel.update({ where: { id: screened.id }, data: { verificationScreenshotUrls: null } })
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: snap.id } }), snap)
  const { rateLimitBucketId } = require('../src/lib/rate-limit.ts')
  await prisma.rateLimitBucket.update({ where: { id: rateLimitBucketId('report-create', owner.id) }, data: { count: 30 } })
  const limited = await send(owner)
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('Retry-After')) > 0)
  assert.deepEqual(await prisma.modelReport.findMany({ where }), [legacy])
  console.log('Passed: conditional manual first report writes one v1, snapshots tester evidence, validates feedback and preserves legacy requests.')
}

async function testRevisionRetries(prisma, task, owner, editor, requestRevision) {
  const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'Retry' } })
  const root = await prisma.modelReport.create({ data: { taskModelId: model.id, ...rootFields } })
  const where = { taskModelId: model.id }
  const count = () => prisma.modelReport.count({ where })
  const patch = { qualityComment: '复核质量', overallScore: 7, editNote: '复核说明' }
  const send = (key, body = patch, user = owner, parent = root) =>
    requestRevision(user, parent, body, parent.taskModelId, key)
  async function saved(response) {
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result.report
  }

  const key = randomUUID()
  await send(key, patch, editor) // Drop the response. Recover the first commit independently from the database.
  const first = await prisma.modelReport.findFirstOrThrow({ where: { ...where, parentReportId: root.id } })
  const replay = await saved(await send(key, patch, editor))
  assert.equal(replay.id, first.id, `first commit v${first.version}, retry returned v${replay.version}, ${await count()} rows including the parent`)
  assertFields(replay, { version: 2, editedById: editor.id, ...patch })
  assert.equal((await send(key, { overallScore: 8 }, editor)).status, 409)
  assert.equal(await count(), 2)
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: first.id } }), first)

  // Replay still requires current write permission, even for the original editor.
  await prisma.taskCollaborator.update({ where: { taskId_userId: { taskId: task.id, userId: editor.id } }, data: { role: 'VIEWER' } })
  assert.equal((await send(key, patch, editor)).status, 403)
  assert.equal(await count(), 2)

  const independent = await saved(await send(key))
  assertFields(independent, { version: 3, editedById: owner.id, parentReportId: root.id })
  const nextParent = await saved(await send(key, patch, owner, first))
  assertFields(nextParent, { version: 4, parentReportId: first.id })

  const concurrentKey = randomUUID()
  const same = await Promise.all([send(concurrentKey).then(saved), send(concurrentKey).then(saved)])
  assert.equal(same[0].id, same[1].id)
  assert.equal(await count(), 5)
  const competingKey = randomUUID()
  const competing = await Promise.all([send(competingKey), send(competingKey, { qualityComment: '另一项修改' })])
  assert.deepEqual(competing.map(response => response.status).sort(), [200, 409])
  assert.equal(await count(), 6)
  const separate = await Promise.all([send('New.Intent_1').then(saved), send('new.Intent_1').then(saved)])
  assert.notEqual(separate[0].id, separate[1].id)
  assert.equal(await count(), 8)

  const noKey = [await saved(await send()), await saved(await send())]
  assert.notEqual(noKey[0].id, noKey[1].id)
  assert.equal((await send('invalid key')).status, 400)
  await prisma.taskCollaborator.update({ where: { taskId_userId: { taskId: task.id, userId: editor.id } }, data: { role: 'EDITOR' } })
  // An older receipt still refers to the same v2. The validator trims editNote.
  const normalized = { editNote: '  复核说明  ', overallScore: 7, qualityComment: '复核质量' }
  assert.equal((await saved(await send(key, normalized, editor))).id, first.id)
  assert.equal(await count(), 10)
  assert.equal(await prisma.reportRevisionSubmission.count({ where: { report: where } }), 7)
  assert.deepEqual(await prisma.modelReport.findUniqueOrThrow({ where: { id: root.id } }), root)
  console.log('Passed: lost response and parallel retries reuse the committed revision; conflicting payloads, separate intentions, permission changes and legacy requests checked.')
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Usage: node --import tsx scripts/test-report-revisions.cjs /path/to/postgresql/bin')
  await withReportDatabase(process.argv[2], async ({ databaseURL }) => {
    process.env.DATABASE_URL = process.env.DIRECT_URL = databaseURL
    const prisma = require('../src/lib/prisma.ts').prisma
    try { await runCases(prisma) } finally { await prisma.$disconnect() }
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
