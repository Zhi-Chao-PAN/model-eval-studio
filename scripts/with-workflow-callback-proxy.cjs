const { once } = require('node:events')
const { createServer, request } = require('node:http')
const { join } = require('node:path')
const { gunzipSync, inflateSync, brotliDecompressSync } = require('node:zlib')

// A 2xx containing timeoutSeconds is a request for another delivery. Only
// withhold the pinned SDK's ordinary acknowledgement, after consuming its end.
async function verifyAck(reply) {
  if (reply.statusCode !== 200) throw new Error('Selected callback did not return HTTP 200')
  let size = 0
  const chunks = []
  for await (const chunk of reply) {
    size += chunk.length
    if (size > 4096) throw new Error('Unexpectedly large callback acknowledgement')
    chunks.push(chunk)
  }
  // node:http exposes the encoded response. Next may compress the small JSON
  // acknowledgement. Bound both wire and decoded size before validating it.
  const encoding = reply.headers['content-encoding'] || 'identity'
  const bytes = Buffer.concat(chunks)
  const options = { maxOutputLength: 4096 }
  let decoded
  switch (encoding) {
    case 'identity': decoded = bytes; break
    case 'gzip': decoded = gunzipSync(bytes, options); break
    case 'deflate': decoded = inflateSync(bytes, options); break
    case 'br': decoded = brotliDecompressSync(bytes, options); break
    default: throw new Error('Unknown Workflow acknowledgement encoding')
  }
  let ack
  try { ack = JSON.parse(decoded.toString()) } catch {}
  if (!reply.complete || ack?.ok !== true || Object.keys(ack).length !== 1) {
    throw new Error('Selected callback did not return the expected Workflow acknowledgement')
  }
  return encoding
}

// Only the SDK returns through this proxy. The launcher probes the original
// routes directly, and the app and synthetic provider keep their normal URLs.
async function withWorkflowCallbackProxy(visit) {
  const events = []
  let target, active, ackLoss, heldStep

  function clear() {
    active?.gate.resolve()
    active = undefined
  }

  async function receive(req, res) {
    const receivedAt = performance.now()
    const match = /^\/\.well-known\/workflow\/v1\/(flow|step)$/.exec(req.url)
    const messageId = req.headers['x-vqs-message-id']
    if (req.method !== 'POST' || !match || !target || !messageId) {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const message = JSON.parse(body.toString())
    const kind = match[1]
    const runId = message.runId ?? message.workflowRunId
    const stepId = message.stepId
    const attempt = Number(req.headers['x-vqs-message-attempt'])
    const event = { kind, runId, stepId, messageId, attempt, receivedAt }
    events.push(event)
    const record = (outcome, status) => {
      Object.assign(event, { outcome, status, at: performance.now() })
    }

    // Let a replacement owner receive its own delivery. An outstanding request
    // from the stopped owner must never be forwarded after its socket closes.
    const hold = heldStep
    if (hold && !hold.claimed && kind === 'step' && runId === hold.runId) {
      hold.claimed = true
      const disconnected = () => {
        record('client-closed')
        hold.disconnected.resolve(event)
        hold.resume.resolve()
      }
      res.once('close', disconnected)
      hold.entered.resolve(event)
      if (res.destroyed) disconnected()
      await hold.resume.promise
      res.off('close', disconnected)
      heldStep = undefined
      if (res.destroyed) return
    }

    const rule = active
    if (rule && runId === rule.runId && kind === rule.kind && (!rule.stepId || stepId === rule.stepId)) {
      // Even if the SDK starts fetch before world.start() returns, delay the
      // actual network fault until the launcher announces its completed scan.
      await rule.gate.promise
      if (rule === active && rule.count > 0) {
        rule.count--
        if (rule.fault === 'reset') {
          record('reset')
          req.socket.destroy()
        } else {
          record('503', 503)
          res.writeHead(503).end()
        }
        return
      }
    }

    // Forward the original bytes and genuine SDK headers to the real route.
    const upstream = request(target + req.url, { method: 'POST', headers: { ...req.headers, host: new URL(target).host } }, reply => {
      // Match on the return path so an already-running step can be selected.
      const loss = ackLoss
      if (loss && loss.runId === runId && loss.kind === kind &&
          (!loss.stepId || loss.stepId === stepId) && (!loss.messageId || loss.messageId === messageId)) {
        ackLoss = undefined
        async function withhold() {
          event.encoding = await verifyAck(reply)
          event.status = reply.statusCode
          event.upstreamFinishedAt = performance.now()
          await loss.verifyPersisted(event)
          if (res.headersSent || res.destroyed) throw new Error('Queue response was already sent or disconnected')
          record('ack-lost', reply.statusCode)
          res.destroy()
          return event
        }
        withhold().then(loss.result.resolve, error => {
          res.destroy()
          loss.result.reject(error)
        })
        return
      }
      res.writeHead(reply.statusCode, reply.headers)
      reply.on('error', () => res.destroy())
      reply.pipe(res)
      res.once('finish', () => record('forwarded', reply.statusCode))
    })
    upstream.once('error', () => res.destroy())
    res.once('close', () => upstream.destroy())
    upstream.end(body)
  }

  const server = createServer((req, res) => {
    receive(req, res).catch(() => res.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    return await visit({
      events,
      env: {
        TEST_WORKFLOW_CALLBACK_PROXY: 'http://127.0.0.1:' + server.address().port,
        NODE_OPTIONS: '--require ' + JSON.stringify(join(__dirname, 'workflow-callback-proxy-preload.cjs')),
      },
      forwardTo(origin) {
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Expected the fixture app loopback origin')
        target = origin
      },
      arm({ runId, kind, stepId, fault, count }) {
        if (active || !runId || !['flow', 'step'].includes(kind) || !['reset', '503'].includes(fault) ||
            !(count === Infinity || (Number.isSafeInteger(count) && count > 0))) throw new Error('Invalid callback fault rule')
        active = { runId, kind, stepId, fault, count, gate: Promise.withResolvers() }
      },
      afterScan() { active.gate.resolve() },
      loseNextAck({ runId, kind, stepId, messageId }, verifyPersisted) {
        if (ackLoss || !runId || !['flow', 'step'].includes(kind) || typeof verifyPersisted !== 'function') {
          throw new Error('Invalid acknowledgement fault rule')
        }
        const result = Promise.withResolvers()
        ackLoss = { runId, kind, stepId, messageId, verifyPersisted, result }
        return result.promise
      },
      holdNextStep(runId) {
        if (!runId || heldStep) throw new Error('Expected one selected run for the step gate')
        const hold = { runId, entered: Promise.withResolvers(), disconnected: Promise.withResolvers(), resume: Promise.withResolvers() }
        heldStep = hold
        return { entered: hold.entered.promise, disconnected: hold.disconnected.promise, release: hold.resume.resolve }
      },
      clear,
    })
  } finally {
    clear()
    heldStep?.resume.resolve()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
}

module.exports = { verifyAck, withWorkflowCallbackProxy }
