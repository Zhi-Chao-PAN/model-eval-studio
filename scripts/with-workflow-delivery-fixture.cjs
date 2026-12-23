const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { PrismaClient } = require('@prisma/client')
const { request } = require('playwright-core')
const { withRecoveringLocalApp } = require('./with-local-workflow-app.cjs')
const { withSyntheticProvider } = require('./synthetic-workflow-provider.cjs')
const { withWorkflowCallbackProxy } = require('./with-workflow-callback-proxy.cjs')

async function json(response, expected = 200) {
  assert.equal(response.status(), expected, new URL(response.url()).pathname)
  return response.json()
}

async function until(description, read, timeout = 60_000) {
  const limit = performance.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await delay(100)
  } while (performance.now() < limit)
  throw new Error('Timed out waiting for ' + description)
}

function providerDelta(counts, start) {
  return Object.fromEntries(['file', 'synthesis', 'report'].map(key => [key, counts[key] - start[key]]))
}

async function withWorkflowDeliveryFixture({ temp, env, databaseURL }, visit) {
  process.env.WORKFLOW_TARGET_WORLD = 'local'
  process.env.WORKFLOW_LOCAL_DATA_DIR = join(temp, 'workflow-data')
  const { createWorld } = await import('workflow/runtime')
  const observer = createWorld() // Read only. Only the application's startup command scans.
  const prisma = new PrismaClient({ datasourceUrl: databaseURL })
  try {
    const auth = { username: 'synthetic-delivery-reviewer', password: randomBytes(24).toString('hex') }
    const user = await prisma.user.create({ data: { username: auth.username, passwordHash: await require('bcryptjs').hash(auth.password, 4) } })
    await withWorkflowCallbackProxy(proxy => withSyntheticProvider(async provider => {
      const warnings = { transport: 0, http: 0 }
      const options = { temp, env: { ...env, ...proxy.env, ENCRYPTION_KEY: randomBytes(32).toString('hex') },
        sessionSecret: randomBytes(32).toString('hex'), onQueueWarning: kind => warnings[kind]++ }
      await withRecoveringLocalApp(resolve(__dirname, '..'), options, async (origin, lifecycle) => {
        proxy.forwardTo(origin)
        const api = await request.newContext({ baseURL: origin })
        try {
          await json(await api.post('/api/auth/login', { data: auth }))
          await json(await api.put('/api/user/ai-config', { data: {
            provider: 'OPENAI_COMPAT', baseUrl: provider.baseURL, modelName: provider.model, apiKey: provider.apiKey,
          } }))
          await visit({ prisma, api, userId: user.id, lifecycle, observer, provider, proxy, warnings })
          assert.equal(provider.counts.unexpected, 0)
        } finally { await api.dispose() }
      })
    }))
  } finally { await observer.close(); await prisma.$disconnect() }
}

module.exports = { withWorkflowDeliveryFixture, json, until, providerDelta }
