// node scripts/test-local-worker-owner.cjs /path/to/postgresql/bin
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { mkdir, readFile, symlink, writeFile } = require('node:fs/promises')
const { join, relative, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { withReportDatabase } = require('./with-report-database.cjs')
const { stageLocalApp } = require('./with-local-workflow-app.cjs')

function bounded(operation, ms, description) {
  let timer
  return Promise.race([
    operation,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for ' + description)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

// The command used by pnpm dev:recover execs Node in the same process.
// Collect only the launcher's status lines, never the Next app's output.
function launch(cwd, dataDir, env, packageCommand = false) {
  const entry = packageCommand ? ['pnpm', 'dev:recover'] : ['python3', 'scripts/start-local-worker.py']
  const child = spawn(entry[0], entry.slice(1), {
    cwd, env: { ...env, PORT: '0', WORKFLOW_LOCAL_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'], detached: packageCommand,
  })
  const lines = []
  let origin
  const scanned = Promise.withResolvers()
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      if (!line.startsWith('[local-worker] ')) return
      lines.push(line)
      const match = line.match(/^\[local-worker\] HTTP ready (http:\/\/127\.0\.0\.1:\d+)$/)
      if (match) origin = match[1]
      if (line === '[local-worker] recovery scan complete') scanned.resolve(origin)
    })
  }
  const exited = new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolveExit({ code, signal }))
  })
  return {
    child, lines, exited,
    async ready() {
      const readyOrigin = await bounded(Promise.race([scanned.promise, exited.then(() => { throw new Error('Owner exited before recovery completed') })]),
        90_000, 'owner startup')
      assert.ok(readyOrigin, 'HTTP readiness must be announced before scan completion')
      const response = await fetch(readyOrigin + '/login', { redirect: 'error', signal: AbortSignal.timeout(30_000) })
      assert.equal(response.status, 200)
      await response.body.cancel()
      return readyOrigin
    },
    async stop(signal) {
      if (child.exitCode !== null || child.signalCode !== null) return
      // pnpm has a server child; its isolated process group belongs to this fixture.
      if (packageCommand) process.kill(-child.pid, signal)
      else child.kill(signal)
      return bounded(exited, 15_000, 'stop of fixture-owned child')
    },
  }
}

function checkRejected(proc, result, category) {
  assert.equal(result.code, 1)
  assert.ok(proc.lines.some(line => category.test(line)), 'Missing startup failure category: ' + category)
  assert.ok(!proc.lines.includes('[local-worker] recovery scan complete'), 'Rejected process reported a completed scan')
}

async function run({ temp, env }) {
  const root = resolve(__dirname, '..')
  const first = stageLocalApp(root, temp)
  const second = stageLocalApp(root, temp)
  const queue = join(temp, 'queue')
  const alias = join(temp, 'alias')
  await mkdir(queue)
  await symlink(queue, alias, 'dir')
  const marker = join(queue, 'version.txt')
  // world.start() initializes this genuine SDK file before scanning any run.
  const oldVersion = '@workflow/world-local@0.0.1'
  await writeFile(marker, oldVersion)
  const localEnv = { ...env, SESSION_SECRET: randomBytes(32).toString('hex'), ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    NEXT_TELEMETRY_DISABLED: '1' }
  const processes = []
  function start(cwd, dir, packageCommand) {
    const p = launch(cwd, dir, localEnv, packageCommand)
    processes.push(p)
    return p
  }
  try {
    // The real flow callback is present. Force only the step callback to return
    // 404 in this temporary Next app to prove both paths must be ready.
    const configPath = join(second, 'next.config.ts')
    const config = await readFile(configPath)
    await writeFile(configPath, `import { withWorkflow } from 'workflow/next'
export default withWorkflow({
  async rewrites() {
    return { beforeFiles: [{ source: '/.well-known/workflow/v1/step', destination: '/unavailable-fixture-step' }], afterFiles: [], fallback: [] }
  },
})
`)
    try {
      const unready = start(second, alias)
      checkRejected(unready, await bounded(unready.exited, 90_000, 'callback readiness rejection'), /workflow callbacks are not ready/)
      assert.ok(!unready.lines.some(line => line.includes('HTTP ready')))
      assert.equal(await readFile(marker, 'utf8'), oldVersion, 'SDK startup scan ran before the callbacks were ready')
    } finally { await writeFile(configPath, config) }
    console.log('PASS unavailable step callback: visible nonzero startup failure, queue initialization marker untouched')

    const left = start(first, queue)
    const right = start(second, relative(second, alias))
    const [loser, status] = await bounded(Promise.race([
      left.exited.then(result => [left, result]), right.exited.then(result => [right, result]),
    ]), 30_000, 'competing process rejection')
    checkRejected(loser, status, /queue directory already owned/)
    assert.ok(!loser.lines.some(line => line.includes('HTTP ready')))
    const owner = loser === left ? right : left
    const otherProject = owner === left ? second : first
    await owner.ready()
    assert.notEqual(await readFile(marker, 'utf8'), oldVersion, 'Ready owner must initialize the SDK directory')

    const late = start(otherProject, alias, true)
    checkRejected(late, await bounded(late.exited, 15_000, 'late contender'), /queue directory already owned/)
    assert.ok(!late.lines.some(line => line.includes('HTTP ready')))
    console.log('PASS two independent projects and port allocations competed for one queue: one scanner; simultaneous and late pnpm dev:recover contenders refused')

    assert.equal((await owner.stop('SIGKILL')).signal, 'SIGKILL')
    const replacement = start(otherProject, alias)
    await replacement.ready()
    await replacement.stop('SIGTERM')
    console.log('PASS replacement in another project acquired the same directory after owner SIGKILL; no manual lock removal')

    const badQueue = join(temp, 'bad-queue')
    await mkdir(join(badQueue, 'version.txt'), { recursive: true })
    const bad = start(otherProject, badQueue)
    checkRejected(bad, await bounded(bad.exited, 90_000, 'SDK scan failure'), /recovery scan failed/i)
    assert.ok(bad.lines.some(line => line.includes('HTTP ready')), 'Queue failure must follow callback readiness')
    console.log('PASS unusable SDK version file: HTTP callbacks reached readiness, recovery failed visibly and process exited')
  } finally {
    await Promise.all(processes.map(p => p.stop('SIGKILL')))
  }
}

if (process.argv.length !== 3) throw new Error('Usage: node scripts/test-local-worker-owner.cjs PG_BIN')
withReportDatabase(process.argv[2], run).catch(error => { console.error(error.message); process.exitCode = 1 })
