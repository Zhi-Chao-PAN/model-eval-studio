const { execFileSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { withReportApp } = require('./report-revision-ui-fixture.cjs')
const { withReportDatabase } = require('./with-report-database.cjs')

const root = resolve(__dirname, '..')

function installReviewerDatabase({ temp, env }) {
  // Prisma discovers .env files below cwd. Run the README commands in a clean directory.
  const setup = join(temp, 'setup')
  for (const path of ['package.json', 'scripts/migrate-if-production.js', 'scripts/init-admin.ts',
    'scripts/admin-bootstrap.ts', 'prisma/schema.prisma']) {
    mkdirSync(dirname(join(setup, path)), { recursive: true })
    copyFileSync(join(root, path), join(setup, path))
  }
  for (const path of ['node_modules', 'prisma/migrations']) {
    symlinkSync(join(root, path), join(setup, path), 'dir')
  }
  const username = 'reviewer-' + randomBytes(8).toString('hex')
  const password = randomBytes(24).toString('base64url')
  const { DATABASE_URL, DIRECT_URL, ...toolEnv } = env
  writeFileSync(join(setup, '.env.local'), [
    'DATABASE_URL=' + DATABASE_URL, 'DIRECT_URL=' + DIRECT_URL,
    'ADMIN_USERNAME=' + username, 'ADMIN_PASSWORD=' + password,
  ].join('\n'), { mode: 0o600 })
  function run(label, args, extraEnv = {}) {
    try {
      execFileSync(process.execPath, ['--env-file=.env.local', ...args], {
        cwd: setup, env: { ...toolEnv, ...extraEnv }, stdio: 'pipe', timeout: 180_000,
      })
    } catch (error) {
      throw new Error(`README ${label} failed (${error.code || error.status}). Check the generated Prisma client and local database setup.`)
    }
  }
  run('database migration', ['scripts/migrate-if-production.js'], { FORCE_MIGRATE: '1' })
  run('administrator initialization', ['--import', 'tsx', 'scripts/init-admin.ts'])
  console.log('PASS README database installation and administrator initialization on a new temporary database')
  return { username, password }
}

async function withReviewerApp(pgBin, visit) {
  if (!existsSync(join(root, '.next/BUILD_ID'))) throw new Error('Run pnpm build before starting the reviewer journey.')
  return withReportDatabase(pgBin, async ({ temp, env }) => {
    const { username, password } = installReviewerDatabase({ temp, env })
    return withReportApp(root, {
      temp, env: { ...env, ENCRYPTION_KEY: randomBytes(32).toString('hex') }, sessionSecret: randomBytes(32).toString('hex'),
    }, async baseURL => {
      try {
        return await visit({ baseURL, username, password, temp, browserPath: process.env.CHROMIUM_EXECUTABLE })
      } catch (error) {
        throw new Error(String(error.message).replaceAll(username, '[redacted]').replaceAll(password, '[redacted]'))
      }
    })
  }, null)
}

async function main() {
  const [pgBin, outputRoot] = process.argv.slice(2)
  if (!pgBin || !outputRoot || process.argv.length !== 4) throw new Error('Usage: node scripts/run-reviewer-journey.cjs PG_BIN OUTPUT_DIR')
  mkdirSync(resolve(outputRoot), { recursive: true })
  const outputDir = mkdtempSync(join(resolve(outputRoot), 'run-'))
  console.log('Reviewer exports: ' + outputDir)
  const { runReviewerJourney } = require('./test-reviewer-journey.cjs')
  await withReviewerApp(pgBin, app => runReviewerJourney({ ...app, outputDir }))
  // The independent checker receives only the saved files, after the database stops.
  execFileSync(process.execPath, [join(__dirname, 'verify-reviewer-exports.cjs'), outputDir], {
    cwd: root, env: { PATH: process.env.PATH }, stdio: 'inherit',
  })
}

module.exports = { installReviewerDatabase, withReviewerApp }
if (require.main === module) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
