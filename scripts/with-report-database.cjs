const { execFileSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

const activeDatabases = new Set()

function interrupt(signal) {
  // A rehearsal may own multiple clusters. Stop every postmaster before exiting.
  for (const cleanUp of [...activeDatabases].reverse()) {
    try { cleanUp() } catch { console.error('Could not clean up a disposable PostgreSQL cluster.') }
  }
  process.exit(signal === 'SIGINT' ? 130 : 143)
}

// Reserved for synthetic acceptance fixtures. Every run gets a new socket and data directory.
async function withReportDatabase(pgBin, runCases, schemaContents = readFileSync(resolve(__dirname, '../prisma/schema.prisma'))) {
  const bin = resolve(pgBin)
  const temp = mkdtempSync('/tmp/model-eval-revisions-')
  // Keep the private socket path short even with a long external data volume path.
  const data = process.env.FIXTURE_PG_ROOT
    ? mkdtempSync(join(resolve(process.env.FIXTURE_PG_ROOT), 'pg-data-'))
    : join(temp, 'data')
  const url = new URL('postgresql://revision_fixture@localhost:5432/postgres')
  url.searchParams.set('host', temp)
  url.searchParams.set('connection_limit', '8')
  const env = {
    PATH: process.env.PATH, HOME: temp, TMPDIR: temp, LC_ALL: 'C', CHECKPOINT_DISABLE: '1',
    DATABASE_URL: url.href, DIRECT_URL: url.href,
  }
  function run(file, args) {
    execFileSync(file, args, { cwd: temp, env, stdio: ['ignore', 'pipe', 'inherit'] })
  }
  let started = false
  function cleanUp() {
    if (started) run(join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'])
    rmSync(data, { recursive: true, force: true })
    rmSync(temp, { recursive: true, force: true })
  }
  if (activeDatabases.size === 0) {
    process.once('SIGINT', interrupt)
    process.once('SIGTERM', interrupt)
  }
  activeDatabases.add(cleanUp)
  try {
    run(join(bin, 'initdb'), ['-D', data, '-U', 'revision_fixture', '-A', 'trust', '--no-locale', '-E', 'UTF8'])
    run(join(bin, 'pg_ctl'), ['-D', data, '-l', join(temp, 'server.log'), '-o', `-c listen_addresses='' -k ${temp} -p 5432`, '-w', 'start'])
    started = true
    if (schemaContents !== null) {
      const schema = join(temp, 'schema.prisma')
      writeFileSync(schema, schemaContents)
      run(process.execPath, [require.resolve('prisma'), 'db', 'push', '--schema', schema, '--skip-generate'])
    }
    return await runCases({ temp, env, databaseURL: url.href })
  } finally {
    activeDatabases.delete(cleanUp)
    if (activeDatabases.size === 0) {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
    }
    cleanUp()
  }
}

module.exports = { withReportDatabase }
