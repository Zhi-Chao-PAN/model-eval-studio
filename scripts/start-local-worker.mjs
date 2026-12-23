import { once } from 'node:events'
import { fstatSync, statSync } from 'node:fs'
import { createServer } from 'node:http'

// Internal half of the Python entry point. Keep its directory descriptor open
// for the lifetime of this process; direct invocation has no ownership.
function hasDirectoryDescriptor() {
  if (process.argv.length !== 3 || !/^\d+$/.test(process.argv[2])) return false
  try {
    const locked = fstatSync(Number(process.argv[2]), { bigint: true })
    const configured = statSync(process.env.WORKFLOW_LOCAL_DATA_DIR, { bigint: true })
    return locked.isDirectory() && locked.dev === configured.dev && locked.ino === configured.ino
  } catch {
    return false
  }
}
if (!hasDirectoryDescriptor()) {
  console.error('[local-worker] start with pnpm dev:recover')
  process.exit(1)
}

const callbackPaths = ['/.well-known/workflow/v1/flow', '/.well-known/workflow/v1/step']
let app, world, handle
let callbacksReady = false
let started = false
let stopping = false
const server = createServer((req, res) => {
  const callback = callbackPaths.includes(req.url)
  if (!handle || (!started && !(callback && (req.method === 'OPTIONS' || callbacksReady)))) {
    res.writeHead(503).end()
    return
  }
  handle(req, res)
})

async function stop(code) {
  if (stopping) return
  stopping = true
  const deadline = setTimeout(() => process.exit(code), 5000)
  deadline.unref()
  server.close()
  await Promise.allSettled([world?.close(), app?.close()])
  process.exit(code)
}
process.once('SIGINT', () => void stop(0))
process.once('SIGTERM', () => void stop(0))

let stage = 'invalid PORT'
try {
  const hostname = '127.0.0.1'
  const portOption = process.env.PORT || '3000'
  if (!/^\d+$/.test(portOption) || Number(portOption) > 65535) throw new Error()
  stage = 'cannot bind loopback HTTP port'
  server.listen(Number(portOption), hostname)
  await once(server, 'listening')
  const { port } = server.address()
  const origin = `http://${hostname}:${port}`
  process.env.WORKFLOW_LOCAL_BASE_URL = origin
  process.env.PORT = String(port)

  stage = 'cannot prepare Next development server'
  const { default: next } = await import('next')
  app = next({ dir: process.cwd(), dev: true, hostname, port })
  await app.prepare()
  handle = app.getRequestHandler()
  server.on('upgrade', app.getUpgradeHandler())

  // An OPTIONS request compiles each real route without delivering a job.
  // A listening port alone does not mean either callback can receive work.
  stage = 'workflow callbacks are not ready'
  for (const path of callbackPaths) {
    const response = await fetch(origin + path, {
      method: 'OPTIONS', redirect: 'error', signal: AbortSignal.timeout(60_000),
    })
    const allowed = (response.headers.get('allow') || '').split(',').map(method => method.trim())
    if (response.status !== 204 || !allowed.includes('POST')) throw new Error()
  }
  callbacksReady = true
  console.log('[local-worker] HTTP ready ' + origin)
  stage = 'recovery scan failed'
  const { getWorld } = await import('workflow/runtime')
  world = getWorld()
  await world.start()
  started = true
  console.log('[local-worker] recovery scan complete')
} catch {
  console.error('[local-worker] ' + stage)
  await stop(1)
}
