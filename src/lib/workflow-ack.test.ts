import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { verifyAck } from '../../scripts/with-workflow-callback-proxy.cjs'

function reply(body: Buffer, encoding?: string, complete = true, statusCode = 200) {
  return Object.assign(Readable.from([body.subarray(0, 2), body.subarray(2)]), {
    statusCode, complete, headers: { 'content-encoding': encoding },
  })
}

test('the queue fixture verifies plain and compressed HTTP acknowledgements', async () => {
  const body = Buffer.from('{"ok":true}')
  assert.equal(await verifyAck(reply(body)), 'identity')
  assert.equal(await verifyAck(reply(gzipSync(body), 'gzip')), 'gzip')
  assert.equal(await verifyAck(reply(brotliCompressSync(body), 'br')), 'br')
  assert.equal(await verifyAck(reply(deflateSync(body), 'deflate')), 'deflate')
})

test('the fixture never drops an incomplete, delayed or invalid callback as a success', async () => {
  const ack = gzipSync('{"ok":true}')
  await assert.rejects(verifyAck(reply(ack, 'gzip', false)))
  await assert.rejects(verifyAck(reply(ack, 'gzip', true, 503)))
  await assert.rejects(verifyAck(reply(ack, 'unsupported')))
  await assert.rejects(verifyAck(reply(ack.subarray(0, 5), 'gzip')))
  await assert.rejects(verifyAck(reply(gzipSync('{"ok":true,"timeoutSeconds":1}'), 'gzip')))
  const oversized = Buffer.from('{"ok":true}' + ' '.repeat(4096))
  await assert.rejects(verifyAck(reply(oversized)))
  await assert.rejects(verifyAck(reply(gzipSync(oversized), 'gzip')))
})
