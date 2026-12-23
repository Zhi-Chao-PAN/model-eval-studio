import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contentDisposition } from './download-filename'

test('a Chinese report title produces a valid HTTP header and preserves the downloadable name', () => {
  const name = "收入增长率📈 (A's*).md"
  const response = new Response('示例报告', {
    headers: { 'Content-Disposition': contentDisposition(name) },
  })
  const header = response.headers.get('Content-Disposition')!
  const [fallback, encoded] = header.split("; filename*=UTF-8''")
  assert.equal(fallback, 'attachment; filename="_ (A\'s*).md"')
  assert.match(encoded, /%28A%27s%2A%29\.md$/)
  assert.equal(decodeURIComponent(encoded), name)
})

test('submission Markdown stays inline with an ASCII fallback and a UTF-8 filename', () => {
  assert.equal(contentDisposition('样例-submission.md', 'inline'),
    'inline; filename="_-submission.md"; filename*=UTF-8\'\'%E6%A0%B7%E4%BE%8B-submission.md')
})
