const { fork } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const { existsSync, mkdtempSync, symlinkSync } = require('node:fs')
const { createServer } = require('node:http')
const { join, resolve } = require('node:path')
const { withReportDatabase } = require('./with-report-database.cjs')

async function seedFixture(prisma) {
  const username = 'revision-fixture'
  const password = randomBytes(18).toString('base64url')
  const user = await prisma.user.create({
    data: { username, passwordHash: await require('bcryptjs').hash(password, 4) },
  })
  const task = await prisma.task.create({
    data: { title: '合成验收 · 收入增长率', userId: user.id, currentStep: 'REPORT', status: 'IN_PROGRESS' },
  })
  const model = await prisma.taskModel.create({
    data: { taskId: task.id, modelCode: 'A', displayName: '合成模型 A' },
  })
  const parentReport = await prisma.modelReport.create({
    data: {
      taskModelId: model.id, version: 1, source: 'AI_GENERATED',
      productFeedback: '合成回答列出了计算步骤。', trajectoryAnalysis: '合成轨迹：先计算增量，再计算百分比。',
      overallScore: 8, overallComment: '初版综合评语：结论可核验。',
      efficiencyScore: 7.5, efficiencyComment: '初版效率评语：步骤简短。',
      qualityScore: 8.5, qualityComment: '初版质量评语：计算过程完整。',
    },
  })
  return { username, password, taskId: task.id, modelId: model.id, modelCode: model.modelCode, parentReport }
}

async function withReportApp(buildDir, { temp, env, sessionSecret }, visit) {
  if (!existsSync(join(buildDir, '.next/BUILD_ID'))) throw new Error('Run pnpm build before starting the local app.')
  // Each process gets its own build and Prisma client, without loading any checkout .env files.
  const cwd = mkdtempSync(join(temp, 'app-'))
  for (const name of ['.next', 'public', 'node_modules']) symlinkSync(join(buildDir, name), join(cwd, name), 'dir')
  // Older release archives predate this fixture. Run the harness against their own build.
  const server = fork(__filename, ['serve'], {
    cwd, execArgv: [],
    env: { ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', SESSION_SECRET: sessionSecret },
  })
  const exited = once(server, 'exit')
  try {
    const [port] = await Promise.race([
      once(server, 'message', { signal: AbortSignal.timeout(30_000) }),
      exited.then(() => { throw new Error('The local Next server exited before becoming ready.') }),
    ])
    return await visit(`http://127.0.0.1:${port}`)
  } finally {
    server.kill('SIGTERM')
    const timeout = setTimeout(() => server.kill('SIGKILL'), 3000).unref()
    try { await exited } finally { clearTimeout(timeout) }
  }
}

async function withReportRevisionUI(pgBin, visit) {
  const root = resolve(__dirname, '..')
  return withReportDatabase(pgBin, async ({ temp, env, databaseURL }) => {
    const { PrismaClient } = require('@prisma/client')
    const prisma = new PrismaClient({ datasourceUrl: databaseURL })
    try {
      const fixture = await seedFixture(prisma)
      return await withReportApp(root, { temp, env, sessionSecret: randomBytes(32).toString('hex') },
        baseURL => visit({ ...fixture, baseURL, prisma }))
    } finally {
      await prisma.$disconnect()
    }
  })
}

// Let the OS choose the port atomically, and close if the fixture runner is interrupted.
async function serve() {
  process.once('disconnect', () => process.exit(0))
  const next = require(require.resolve('next', { paths: [process.cwd()] }))
  const app = next({ dev: false, dir: process.cwd(), hostname: '127.0.0.1' })
  await app.prepare()
  const server = createServer(app.getRequestHandler())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  process.send(server.address().port)
}

module.exports = { withReportRevisionUI, seedFixture, withReportApp }
if (require.main === module && process.argv[2] === 'serve') {
  serve().catch(error => { console.error(error); process.exit(1) })
}
