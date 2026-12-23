// node --import tsx scripts/test-external-review-route.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { withReportDatabase } = require('./with-report-database.cjs')

async function run(prisma) {
  // Substitute only the login identity; permissions, limits and queries use the disposable database.
  let viewer
  require.cache[require.resolve('../src/lib/session.ts')] = { exports: { requireAuth: async () => viewer } }
  const { GET } = require('../src/app/api/tasks/[id]/export/route.ts')
  const account = username => prisma.user.create({ data: { username, passwordHash: 'unused' } })
  const owner = await account('synthetic-owner')
  const task = await prisma.task.create({ data: { title: '合成题', description: '公开题面', userId: owner.id } })
  function exportFile(user, params, taskId = task.id) {
    viewer = user && { userId: user.id, role: user.role }
    const query = new URLSearchParams(params)
    return GET(new Request('http://localhost/export?' + query), { params: Promise.resolve({ id: taskId }) })
  }
  const format = 'external-review'
  assert.equal((await exportFile(owner, { format })).status, 400, 'External export requires an explicit model and report')
  const { createCodingReview, reviseCodingReview } = require('../src/lib/coding-review.ts')
  const { CODING_RUBRIC } = require('../src/lib/rubric-templates.ts')
  const marker = 'INTERNAL-FIXTURE-OMIT'
  const reader = await account('synthetic-reader')
  const outsider = await account('synthetic-outsider')
  await prisma.taskCollaborator.create({ data: { taskId: task.id, userId: reader.id, role: 'VIEWER' } })
  const otherTask = await prisma.task.create({ data: { title: marker, userId: outsider.id } })
  const model = taskId => prisma.taskModel.create({ data: { taskId, modelCode: 'A', displayName: marker, hardMetricsJson: JSON.stringify(marker) } })
  const a = await model(task.id)
  const b = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'B' } })
  const foreign = await model(otherTask.id)
  await prisma.taskAttachment.create({ data: { taskId: task.id, name: marker, url: marker, parsedText: marker } })
  await prisma.taskMessage.create({ data: { taskId: task.id, role: 'user', content: marker, step: 'REPORT' } })
  const createReport = (model, version, parentReportId = null, extra = {}) => prisma.modelReport.create({ data: {
    taskModelId: model.id, version, parentReportId, source: 'MANUAL', editedById: owner.id,
    overallScore: 7, qualityScore: 8.5, efficiencyScore: 7.5,
    overallComment: marker, qualityComment: marker, efficiencyComment: marker, trajectoryAnalysis: marker,
    productFeedback: marker, editNote: marker, verificationSummary: marker,
    verificationScreenshotUrls: JSON.stringify([marker]), generationSnapshot: JSON.stringify({ log: marker }), ...extra,
  } })
  const input = { expectedTitle: task.title, expectedPrompt: task.description,
    points: { requirementCompletion: 3, codeQuality: 3, trajectoryQuality: 2 },
    conditions: { coreIncomplete: true, unverifiableWithoutFix: false, offTopic: false }, overrideReason: '合成调整说明' }
  const binding = report => ({ reportId: report.id, reportVersion: report.version, parentReportId: report.parentReportId })
  const attachEvidence = (report, config) => prisma.modelReport.update({ where: { id: report.id }, data: {
    generationConfig: JSON.stringify({ ...JSON.parse(config), internalGenerationSettings: marker }),
  } })
  const root = await createReport(a, 1)
  const first = await attachEvidence(root, createCodingReview(input, task, CODING_RUBRIC, root.overallScore, binding(root)))
  const child = await createReport(a, 2, first.id)
  const second = await attachEvidence(child, reviseCodingReview(first.generationConfig,
    binding(first), binding(child), first.overallScore, child.overallScore))
  // The current task differs from the archived title and prompt at the time of scoring.
  await prisma.task.update({ where: { id: task.id }, data: { title: marker, description: marker } })
  const query = (model, report) => ({ format, modelId: model.id, reportId: report.id })
  async function external(user, model, report) {
    const response = await exportFile(user, query(model, report))
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^application\/json/)
    assert.match(response.headers.get('content-disposition'), new RegExp(`filename="external-review-v${report.version}\\.json"`))
    const text = await response.text()
    for (const privateValue of [marker, owner.id, owner.username, reader.id, reader.username, task.id, model.id]) {
      assert.ok(!text.includes(privateValue), 'External response contains an internal field')
    }
    return JSON.parse(text)
  }
  for (const [row, parent] of [[first, null], [second, { id: first.id, version: 1 }]]) {
    const file = await external(reader, a, row)
    assert.equal(file.format, 'model-eval-studio/external-review')
    assert.equal(file.version, 1)
    assert.deepEqual(file.report, { id: row.id, version: row.version, latestVersion: 2, parent, source: 'MANUAL',
      overallScore: 7, qualityScore: 8.5, efficiencyScore: 7.5 })
    assert.equal(file.evidence.status, 'available')
    assert.deepEqual(file.evidence.task, { title: task.title, prompt: task.description })
    assert.deepEqual(file.evidence.binding, { ...binding(row), parentVersion: parent?.version ?? null })
    assert.equal(file.evidence.calculation.suggestedOverall, 6)
    assert.deepEqual(file.evidence.decision, { recordedOverall: 7, overrideReason: input.overrideReason })
  }
  console.log('PASS authorized VIEWER can download historical and latest evidence with scoped IDs, saved prompt and recorded scores')

  const legacy = await createReport(b, 1, null, { generationConfig: JSON.stringify({ oldRubric: marker }) })
  const unavailable = reason => ({ status: 'unavailable', reason })
  assert.deepEqual((await external(owner, b, legacy)).evidence, unavailable('no-versioned-inputs'))
  const copied = await createReport(b, 2, legacy.id, { generationConfig: first.generationConfig })
  assert.deepEqual((await external(owner, b, copied)).evidence, unavailable('invalid-evidence'))
  const unknown = await createReport(b, 3, copied.id, { source: marker })
  const unknownFile = await external(owner, b, unknown)
  assert.equal(unknownFile.report.source, 'UNKNOWN')
  assert.deepEqual(unknownFile.evidence, unavailable('no-versioned-inputs'))
  const otherReport = await createReport(foreign, 1)
  // Both types of out-of-scope parent must stay hidden, even if a corrupt snapshot claims no parent.
  for (const [index, wrongParent] of [legacy, otherReport].entries()) {
    const broken = await createReport(a, 3 + index, wrongParent.id)
    const forged = JSON.parse(first.generationConfig)
    forged.codingReview.binding = { ...binding(broken), parentReportId: null, parentVersion: null }
    await attachEvidence(broken, JSON.stringify(forged))
    const file = await external(reader, a, broken)
    assert.equal(file.report.parent, null)
    assert.deepEqual(file.evidence, unavailable('invalid-evidence'))
    assert.ok(!JSON.stringify(file).includes(wrongParent.id))
  }
  const selected = query(a, first)
  assert.equal((await exportFile(null, selected)).status, 401)
  assert.equal((await exportFile(outsider, selected)).status, 404)
  assert.equal((await exportFile(reader, query(a, legacy))).status, 404)
  assert.equal((await exportFile(reader, query(foreign, otherReport))).status, 404)
  assert.equal((await exportFile(reader, selected, otherTask.id)).status, 404)
  for (const invalid of [{ format, reportId: first.id }, { format, modelId: a.id },
    { ...selected, modelId: 'bad' }, { ...selected, reportId: 'bad' }, { ...selected, scope: 'submission' },
    [['format', 'json'], ['format', format], ['modelId', a.id], ['reportId', first.id]],
    [...Object.entries(selected), ['reportId', second.id]]]) {
    assert.equal((await exportFile(owner, invalid)).status, 400)
  }
  await prisma.taskCollaborator.delete({ where: { taskId_userId: { taskId: task.id, userId: reader.id } } })
  assert.equal((await exportFile(reader, selected)).status, 404)
  console.log('PASS legacy and mismatched evidence, foreign IDs, conflicting selectors, absent login and revoked access')

  // Confirm that the explicit new format did not replace the existing broader downloads.
  const json = await (await exportFile(owner, { format: 'json' })).json()
  assert.equal(json.task.title, marker)
  assert.equal(json.models[0].report.qualityComment, marker)
  const markdown = await (await exportFile(owner, { ...selected, format: 'md' })).text()
  assert.ok(markdown.includes('采用版本：v1 · 导出时最新版本：v4') && markdown.includes(marker))
  assert.match(await (await exportFile(owner, { format: 'csv' })).text(), /综合评分/)
  assert.match(await (await exportFile(owner, { format: 'md', scope: 'submission' })).text(), /### 综合评价/)
  const archive = await exportFile(owner, {})
  const zip = await JSZip.loadAsync(await archive.arrayBuffer())
  assert.deepEqual(Object.keys(zip.files).sort(), ['A-评估报告.txt', 'B-评估报告.txt', 'README.txt'])
  assert.ok((await zip.file('A-评估报告.txt').async('text')).includes(marker))
  // Saturate the existing export bucket for a new reader, then switch from internal to external export.
  const limited = await account('synthetic-limited-reader')
  await prisma.taskCollaborator.create({ data: { taskId: task.id, userId: limited.id, role: 'VIEWER' } })
  for (let n = 0; n < 20; n++) assert.equal((await exportFile(limited, { format: 'json' })).status, 200)
  const throttled = await exportFile(limited, selected)
  assert.equal(throttled.status, 429)
  assert.ok(Number(throttled.headers.get('retry-after')) > 0)
  console.log('PASS existing JSON, Markdown, submission, CSV and ZIP remain readable; export formats share the rate limit')
}

async function main() {
  assert.equal(process.argv.length, 3, 'Usage: node --import tsx scripts/test-external-review-route.cjs PG_BIN')
  await withReportDatabase(process.argv[2], async ({ databaseURL }) => {
    process.env.DATABASE_URL = process.env.DIRECT_URL = databaseURL
    const { prisma } = require('../src/lib/prisma.ts')
    try { await run(prisma) } finally { await prisma.$disconnect() }
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
