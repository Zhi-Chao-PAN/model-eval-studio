// Use a clone containing the recorded pre-migration commit and pass a local PostgreSQL bin directory.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { join, resolve } = require('node:path')
const { PrismaClient } = require('@prisma/client')
const { withReportDatabase } = require('./with-report-database.cjs')

const root = resolve(__dirname, '..')
const before = '3c7628ddebe42c918febe4b81fd35ca48cbd2950'
const migration = join(root, 'prisma/migrations/20261119000000_add_report_revision_submission/migration.sql')

async function main() {
  const [pgBin] = process.argv.slice(2)
  if (!pgBin || process.argv.length !== 3) throw new Error('Usage: node scripts/test-report-revision-migration.cjs PG_BIN')
  const oldSchema = execFileSync('git', ['show', before + ':prisma/schema.prisma'], { cwd: root })
  await withReportDatabase(pgBin, async ({ databaseURL, env, temp }) => {
    const db = new PrismaClient({ datasourceUrl: databaseURL })
    try {
      const [table] = await db.$queryRaw`SELECT to_regclass('"ReportRevisionSubmission"')::text AS name`
      assert.equal(table.name, null)
      const user = await db.user.create({ data: { username: 'migration-fixture', passwordHash: 'unused' } })
      const task = await db.task.create({ data: { title: '合成迁移验收', userId: user.id } })
      const model = await db.taskModel.create({ data: { taskId: task.id, modelCode: 'A' } })
      const fields = {
        taskModelId: model.id, productFeedback: '合成产物反馈', overallScore: 8, overallComment: '合成综合评价',
        efficiencyScore: 7.5, efficiencyComment: '合成效率评价', qualityScore: 8.5, qualityComment: '合成质量评价',
      }
      const parent = await db.modelReport.create({ data: fields })
      const existing = await db.modelReport.create({ data: {
        ...fields, version: 2, parentReportId: parent.id, source: 'MANUAL', editedById: user.id, editNote: '旧修订',
      } })
      execFileSync(process.execPath, [require.resolve('prisma'), 'db', 'execute',
        '--schema', join(temp, 'schema.prisma'), '--file', migration], { cwd: temp, env })
      assert.deepEqual(await db.modelReport.findMany({ orderBy: { version: 'asc' } }), [parent, existing])
      const submissions = db.reportRevisionSubmission
      assert.equal(await submissions.count(), 0)

      const child = await db.modelReport.create({ data: { ...fields, version: 3, parentReportId: existing.id } })
      const data = { id: 'synthetic-key-a', payloadHash: 'synthetic-digest', reportId: child.id }
      await submissions.create({ data })
      await assert.rejects(submissions.create({ data: { ...data, reportId: parent.id } }), { code: 'P2002' })
      await assert.rejects(submissions.create({ data: { ...data, id: 'synthetic-key-b' } }), { code: 'P2002' })
      await assert.rejects(submissions.create({ data: { ...data, id: 'synthetic-key-b', reportId: 'missing' } }), { code: 'P2003' })
      await db.modelReport.delete({ where: { id: child.id } })
      assert.equal(await submissions.count(), 0)
      assert.deepEqual(await db.modelReport.findMany({ orderBy: { version: 'asc' } }), [parent, existing])
      console.log('Passed: incremental SQL preserves both legacy versions, enforces the submission keys and removes the submission with its report.')
    } finally {
      await db.$disconnect()
    }
  }, oldSchema)
}

main().catch(error => { console.error(error); process.exitCode = 1 })
