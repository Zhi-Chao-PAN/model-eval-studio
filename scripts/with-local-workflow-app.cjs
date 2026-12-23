const { fork, spawn } = require('node:child_process')
const { once } = require('node:events')
const { constants, cpSync, mkdirSync, mkdtempSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const { createInterface } = require('node:readline')

// Copy only the app and its dependencies so Next cannot load the checkout's .env files.
function stageLocalApp(root, temp) {
  const cwd = mkdtempSync(join(temp, 'app-'))
  for (const name of ['src', 'public', 'next.config.ts', 'package.json', 'pnpm-lock.yaml', 'postcss.config.mjs', 'tsconfig.json']) {
    cpSync(join(root, name), join(cwd, name), { recursive: true,
      filter: path => path !== join(root, 'src/app/.well-known/workflow'),
    })
  }
  mkdirSync(join(cwd, 'scripts'))
  for (const name of ['start-local-worker.py', 'start-local-worker.mjs']) {
    cpSync(join(root, 'scripts', name), join(cwd, 'scripts', name))
  }
  // Keep pnpm's relative symlinks within the project root for Turbopack.
  cpSync(join(root, 'node_modules'), join(cwd, 'node_modules'), {
    recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
  })
  return cwd
}

function appEnv({ temp, env, sessionSecret }) {
  return {
    ...env, NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1', SESSION_SECRET: sessionSecret,
    WORKFLOW_TARGET_WORLD: 'local', WORKFLOW_LOCAL_DATA_DIR: join(temp, 'workflow-data'),
  }
}

async function stopChild(child, exited, signal) {
  if (!child) return
  const delivered = child.kill(signal)
  const timer = setTimeout(() => child.kill('SIGKILL'), 4000).unref()
  try {
    const [, exitSignal] = await exited
    if (signal === 'SIGKILL' && (!delivered || exitSignal !== signal)) {
      throw new Error('The fixture did not observe the requested child crash')
    }
  } finally { clearTimeout(timer) }
}

// The ordinary, non-recovering fixture counts the real callback responses for the worker regression.
async function withLocalWorkflowApp(root, options, visit) {
  const cwd = stageLocalApp(root, options.temp)
  const child = fork(__filename, ['serve'], { cwd, env: appEnv(options), execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = once(child, 'exit')
  const callbacks = { flow: 0, step: 0, failed: 0 }
  child.on('message', message => {
    if (['flow', 'step'].includes(message.callback)) {
      if (message.status >= 200 && message.status < 300) callbacks[message.callback]++
      else callbacks.failed++
    }
  })
  try {
    const [ready] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(90_000) }),
      exited.then(() => { throw new Error('Local Workflow app exited before startup') }),
    ])
    if (!ready.port) throw new Error('Local Workflow app did not start')
    return await visit('http://127.0.0.1:' + ready.port, callbacks)
  } finally { await stopChild(child, exited, 'SIGTERM') }
}

// Exercise the operator's launcher as a black box. The Python entry point execs Node
// in the same PID, so the only process we kill is the owner we spawned.
async function withRecoveringLocalApp(root, options, visit) {
  const cwd = stageLocalApp(root, options.temp)
  const env = appEnv(options)
  let child, exited, origin
  async function start() {
    if (child) throw new Error('This fixture already has an owner')
    const startedAt = performance.now()
    child = spawn('python3', ['scripts/start-local-worker.py'], {
      cwd, env: { ...env, PORT: origin ? new URL(origin).port : '0' },
      stdio: ['ignore', 'pipe', options.onQueueWarning ? 'pipe' : 'ignore'],
    })
    exited = once(child, 'exit')
    if (options.onQueueWarning) {
      // Count only known SDK diagnostics; never retain a response body or raw stderr.
      createInterface({ input: child.stderr }).on('line', line => {
        if (line.includes('[local world] Queue operation failed:')) options.onQueueWarning('transport')
        if (line.includes('[world-local] Queue message failed (attempt ')) options.onQueueWarning('http')
      })
    }
    const lines = createInterface({ input: child.stdout })
    const ready = Promise.withResolvers()
    let httpReadyMs
    lines.on('line', line => {
      const match = /^\[local-worker\] HTTP ready (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)
      if (match) {
        if (origin && match[1] !== origin) return ready.reject(new Error('Restart changed the loopback origin'))
        origin = match[1]
        httpReadyMs = Math.round(performance.now() - startedAt)
      }
      if (line === '[local-worker] recovery scan complete') {
        if (httpReadyMs === undefined) return ready.reject(new Error('Recovery scan preceded HTTP readiness'))
        ready.resolve({ httpReadyMs, scanReturnedMs: Math.round(performance.now() - startedAt) })
      }
    })
    const timeout = setTimeout(() => ready.reject(new Error('Timed out waiting for local worker readiness and startup scan')), 90_000)
    try {
      return await Promise.race([ready.promise, exited.then(([code]) => { throw new Error('Local worker exited at startup: ' + code) })])
    } finally { clearTimeout(timeout) }
  }
  async function stop(signal) {
    try { await stopChild(child, exited, signal) } finally { child = undefined }
  }
  try {
    await start()
    return await visit(origin, { crash: () => stop('SIGKILL'), stop: () => stop('SIGTERM'), restart: start })
  } finally { await stop('SIGTERM') }
}

async function serve() {
  process.once('disconnect', () => process.exit(0))
  const hostname = '127.0.0.1'
  const server = createServer()
  server.listen(0, hostname)
  await once(server, 'listening')
  const { port } = server.address()
  process.env.WORKFLOW_LOCAL_BASE_URL = 'http://' + hostname + ':' + port
  const app = require(join(process.cwd(), 'node_modules/next'))({ dir: process.cwd(), dev: true, hostname, port })
  await app.prepare()
  const handle = app.getRequestHandler()
  server.on('request', (req, res) => {
    const callback = req.method === 'POST' && /^\/\.well-known\/workflow\/v1\/(flow|step)$/.exec(req.url)
    if (callback) res.once('finish', () => process.send({ callback: callback[1], status: res.statusCode }))
    handle(req, res)
  })
  server.on('upgrade', app.getUpgradeHandler())
  process.send({ port })
}

module.exports = { stageLocalApp, withLocalWorkflowApp, withRecoveringLocalApp }
if (require.main === module && process.argv[2] === 'serve') {
  serve().catch(() => process.send({ error: true }, () => process.exit(1)))
}
