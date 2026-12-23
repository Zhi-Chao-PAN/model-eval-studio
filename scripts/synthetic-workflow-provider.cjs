// Loopback-only OpenAI-compatible fixture for the real worker acceptance run.
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { text } = require('node:stream/consumers')

const fileReview = '逐项读到合成周转箱原答。'
const synthesis = '合成周转箱的逐项结果已汇总。'
const report = `【产物效果反馈】
未上传产物效果截图，暂无法填写产物效果反馈。

【模型交付效率是否符合预期？】
评分：7.5 / 10
评论：我核对了这次合成提交。

【模型的产物质量怎么样】
评分：8.5 / 10
评论：我依据合成周转箱清单复核了记录。

【模型的综合表现怎么样】
评分：8 / 10
评论：合成后台评分已解析。

【轨迹分析】
未提供轨迹截图。`

async function withSyntheticProvider(visit) {
  const model = 'synthetic-worker-model'
  const apiKey = randomBytes(24).toString('hex')
  const counts = { file: 0, synthesis: 0, report: 0, rateLimited: 0, unexpected: 0 }
  let gate
  let rateLimited = false
  function holdNext(phase) {
    if (gate) throw new Error('A provider gate is already pending')
    const entered = Promise.withResolvers()
    const wait = Promise.withResolvers()
    gate = { phase, enter: entered.resolve, wait: wait.promise, release: wait.resolve }
    return { entered: entered.promise, release: wait.resolve }
  }
  async function waitAt(phase) {
    if (gate?.phase !== phase) return
    const current = gate
    current.enter()
    await current.wait
    if (gate === current) gate = undefined
  }
  const usage = { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 }
  const server = createServer(async (req, res) => {
    function reject(message) {
      counts.unexpected++
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message } }))
    }
    try {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions' ||
          req.headers.authorization !== 'Bearer ' + apiKey) return reject('Unexpected synthetic request')
      const body = JSON.parse(await text(req))
      const prompt = body.messages?.findLast(message => message.role === 'user')?.content
      if (body.model !== model || typeof prompt !== 'string') return reject('Unexpected model or messages')
      if (body.stream) {
        if (!prompt.includes(synthesis)) return reject('Missing synthetic synthesis in report input')
        counts.report++
        await waitAt('report')
        if (rateLimited) {
          counts.rateLimited++
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '50' })
          res.end(JSON.stringify({ error: { message: 'Synthetic report quota reached', code: 'rate_limit_exceeded' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const chunk = { id: 'synthetic-stream', object: 'chat.completion.chunk', created: 1, model }
        for (const content of report.split(/(?=【模型的综合表现)/)) {
          res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { content }, finish_reason: null }] }) + '\n\n')
        }
        res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ ...chunk, choices: [], usage }) + '\n\n')
        res.end('data: [DONE]\n\n')
        return
      }
      let content
      if (prompt.includes('【当前文件】') && prompt.includes('合成周转箱')) {
        counts.file++
        await waitAt('file')
        content = fileReview
      } else if (prompt.includes('【各产物文件的详细分析】') && prompt.includes(fileReview)) {
        counts.synthesis++
        content = synthesis
      } else return reject('Missing synthetic file or file review in prompt')

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'synthetic-chat', object: 'chat.completion', model, created: 1, usage,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }))
    } catch {
      reject('Invalid synthetic HTTP request')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await visit({
      baseURL: `http://localhost:${server.address().port}/v1`, model, apiKey, counts,
      failReports(value) { rateLimited = value },
      holdNextFile: () => holdNext('file'),
      holdNextReport: () => holdNext('report'),
    })
  } finally {
    gate?.release()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
}

module.exports = { withSyntheticProvider }
