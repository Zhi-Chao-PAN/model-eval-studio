// Loaded only by the disposable worker fixture. Change the destination of the
// local SDK's two callback POSTs; keep its fetch, headers, body and dispatcher.
const proxy = process.env.TEST_WORKFLOW_CALLBACK_PROXY
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(proxy)) throw new Error('Expected a loopback fixture proxy')
const send = globalThis.fetch
globalThis.fetch = function (input, init) {
  const base = 'http://127.0.0.1:' + process.env.PORT
  if (typeof input === 'string' && init?.method === 'POST' && input.startsWith(base + '/.well-known/workflow/v1/')) {
    const path = input.slice(base.length)
    if (/^\/\.well-known\/workflow\/v1\/(flow|step)$/.test(path) && new Headers(init.headers).has('x-vqs-message-id')) {
      return send(proxy + path, init)
    }
  }
  return send(input, init)
}
