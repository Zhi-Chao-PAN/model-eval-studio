// node scripts/test-artifact-analysis-submission.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { resolve } = require('node:path')
const { withReportDatabase } = require('./with-report-database.cjs')

async function runCases() {
  const { prisma } = require('../src/lib/prisma.ts')
  try {
    const [owner, editor, viewer] = await Promise.all(['owner', 'editor', 'viewer'].map(username =>
      prisma.user.create({ data: { username, passwordHash: 'unused' }, select: { id: true } })))
    const task = await prisma.task.create({ data: { title: '合成预分析', userId: owner.id,
      collaborators: { create: [{ userId: editor.id, role: 'EDITOR' }, { userId: viewer.id, role: 'VIEWER' }] } } })
    const model = await prisma.taskModel.create({ data: { taskId: task.id, modelCode: 'A' } })
    const params = { params: Promise.resolve({ id: task.id, modelId: model.id }) }
    let actor = owner
    require.cache[require.resolve('../src/lib/session.ts')] = { exports: {
      requireAuth: async () => ({ userId: actor.id, role: 'USER' }),
    } }

    const upload = require('../src/app/api/tasks/[id]/models/[modelId]/artifacts/route.ts').POST
    const text = '合成原答：分组后共有三个箱子。'
    const name = 'answer.txt'
    async function checkUpload(user, expected, multipart = false) {
      actor = user
      let body = JSON.stringify({ name, textContent: text })
      if (multipart) {
        body = new FormData()
        body.append('files', new File([text], name, { type: 'text/plain' }))
      }
      const request = new Request('http://localhost/artifacts', {
        method: 'POST', headers: multipart ? undefined : { 'Content-Type': 'application/json' }, body,
      })
      const response = await upload(request, params)
      const data = await response.json()
      assert.equal(response.status, 200, data.error)
      assert.deepEqual(Object.keys(data).sort(), [multipart ? 'artifacts' : 'artifact', 'hasAiConfig'])
      assert.equal(data.hasAiConfig, expected)
      if (multipart) assert.equal(data.artifacts.length, 1)
      const artifact = multipart ? data.artifacts[0] : data.artifact
      const stored = await prisma.modelArtifact.findUniqueOrThrow({ where: { id: artifact.id } })
      assert.equal(stored.taskModelId, model.id)
      assert.equal(stored.name, name)
      assert.equal(stored.parsedText, text)
      if (multipart) {
        const file = await require('../src/lib/artifact-storage.ts').readArtifactFile(stored.url)
        assert.equal(Buffer.from(file.body).toString('utf8'), text)
      } else assert.equal(stored.textContent, text)
    }
    const configured = { aiBaseUrl: 'https://fixture.invalid', aiModelName: 'fixture-model', aiApiKey: 'fixture-present' }
    const missing = { aiBaseUrl: null, aiModelName: null, aiApiKey: null }
    const configure = (user, fields) => prisma.user.update({ where: { id: user.id }, data: fields, select: { id: true } })
    await configure(owner, configured)
    await checkUpload(editor, false)
    await checkUpload(owner, true)
    await configure(owner, missing)
    for (const field of Object.keys(configured)) {
      for (const absent of [null, '']) {
        await configure(editor, { ...configured, [field]: absent })
        await checkUpload(editor, false)
      }
    }
    await configure(editor, configured)
    await checkUpload(owner, false, true)
    await checkUpload(editor, true, true)
    console.log('PASS text and multipart uploads persist their content and check the uploading account. Each missing or empty config field returns false.')
    // Exercise the status lookup failure *after* a real file and its DB row have been written.
    let failHint = true
    prisma.$use((query, next) => {
      if (failHint && query.model === 'User' && query.action === 'count') {
        failHint = false
        throw new Error('Synthetic availability lookup failure')
      }
      return next(query)
    })
    await checkUpload(editor, null, true)
    assert.equal(failHint, false)
    console.log('PASS an unavailable config hint returns null; the uploaded file and its database row remain readable.')

    // Keep the real unconfigured-user lookup. The synthetic configured editor and the
    // workflow handoff terminate in this process, before any DNS, provider or worker call.
    const userAiPath = require.resolve('../src/lib/user-ai.ts')
    const userAi = require(userAiPath)
    require.cache[userAiPath].exports = { ...userAi, getUserAiConfig: id =>
      id === editor.id ? { model: 'fixture-model' } : userAi.getUserAiConfig(id) }
    const starts = []
    const dispatchId = 'synthetic-workflow-run'
    require.cache[require.resolve('workflow/api')] = { exports: {
      start: async (_workflow, [input]) => { starts.push(input); return { runId: dispatchId } },
    } }
    const submit = require('../src/app/api/tasks/[id]/models/[modelId]/artifact-analysis/route.ts').POST
    async function checkSubmission(user, status) {
      actor = user
      const response = await submit(new Request('http://localhost/artifact-analysis', { method: 'POST' }), params)
      const data = await response.json()
      assert.equal(response.status, status, data.error)
      return data
    }
    await checkSubmission(viewer, 403)
    assert.equal((await checkSubmission(owner, 400)).error, '请先配置 AI API')
    assert.equal(await prisma.artifactAnalysisRun.count(), 0)
    assert.equal(starts.length, 0)
    const { run } = await checkSubmission(editor, 202)
    assert.deepEqual(starts, [{ runId: run.id, taskId: task.id, modelId: model.id, userId: editor.id }])
    const again = await checkSubmission(editor, 200)
    assert.equal(again.alreadyRunning, true)
    assert.equal(again.run.id, run.id)
    assert.equal(starts.length, 1)
    const runs = await prisma.artifactAnalysisRun.findMany({ include: { events: true } })
    assert.equal(runs.length, 1)
    const [queued] = runs
    assert.equal(queued.id, run.id)
    assert.equal(queued.workflowRunId, dispatchId)
    assert.equal(queued.status, 'QUEUED')
    assert.equal(queued.events.length, 1)
    assert.equal(queued.events[0].status, 'QUEUED')
    console.log('PASS viewer 403, unconfigured owner 400, configured editor 202. Repeat 200 alreadyRunning; PostgreSQL has one QUEUED run and one queue event. One local dispatch stub call.')
  } finally { await prisma.$disconnect() }
}

if (require.main === module) {
  const [pgBin] = process.argv.slice(2)
  if (!pgBin || process.argv.length !== 3) throw new Error('Usage: node scripts/test-artifact-analysis-submission.cjs PG_BIN')
  withReportDatabase(pgBin, async ({ temp, env }) => {
    execFileSync(process.execPath, ['--import', require.resolve('tsx'), '-e',
      'require(process.argv[1]).runCases().catch(error => { console.error(error); process.exitCode = 1 })', __filename], {
      cwd: temp, env: { ...env, NODE_ENV: 'test', TSX_TSCONFIG_PATH: resolve(__dirname, '../tsconfig.json') },
      stdio: 'inherit',
    })
  }).catch(error => { console.error(error); process.exitCode = 1 })
}

module.exports = { runCases }
