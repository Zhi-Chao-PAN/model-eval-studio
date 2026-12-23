// Regular role transitions against the same production HTTP URLs downloaded by the owner.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')

async function change(page, path, body, method = 'POST') {
  const result = await page.evaluate(async ({ path, body, method }) => {
    const response = await fetch(path, { method, mode: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, data: await response.json() }
  }, { path, body, method })
  assert.equal(result.status, 200, 'Fixture account or collaboration request failed')
  return result.data
}

async function openPage(browser, baseURL) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' })
  await page.goto(baseURL + '/login')
  return page
}

async function createReviewAccounts(browser, { baseURL, username, password }) {
  const admin = await openPage(browser, baseURL)
  const login = await change(admin, '/api/auth/login', { username, password })
  assert.equal(login.user.role, 'ADMIN')
  const { invites } = await change(admin, '/api/admin/invites', { maxUses: 4 })
  const accounts = { admin }
  for (const role of ['owner', 'editor', 'viewer', 'outsider']) {
    const page = await openPage(browser, baseURL)
    const credentials = { username: 'synthetic-' + role, password: randomBytes(24).toString('base64url') }
    const { user } = await change(page, '/api/auth/register', { ...credentials, inviteCode: invites[0].code })
    assert.equal(user.role, 'USER')
    accounts[role] = { page, id: user.id, ...credentials }
  }
  // The existing UI journey starts at the public landing page and signs in explicitly.
  await change(accounts.owner.page, '/api/auth/logout')
  return accounts
}

async function checkDownload(page, who, { href, file }, status) {
  // Use the browser's ordinary HTTP cache and cookie jar, including after revoke and logout.
  const result = await page.evaluate(async href => {
    const r = await fetch(href, { mode: 'same-origin' })
    return { status: r.status, body: await r.json(), type: r.headers.get('Content-Type'),
      disposition: r.headers.get('Content-Disposition'), cacheControl: r.headers.get('Cache-Control'), vary: r.headers.get('Vary') }
  }, href)
  const { cacheControl, vary } = result
  console.log('DOWNLOAD', JSON.stringify({ who, version: file.report.version, status: result.status, cacheControl, vary }))
  assert.equal(result.status, status)
  assert.match(result.type, /^application\/json\b/i)
  if (status === 200) {
    assert.match(result.disposition, new RegExp('filename="external-review-v' + file.report.version + '\\.json"'))
    assert.ok(isDeepStrictEqual(result.body, file), 'Role download differs from the selected owner download')
  } else {
    assert.equal(result.disposition, null)
    assert.ok(isDeepStrictEqual(result.body, { error: status === 401 ? '未登录' : '任务不存在' }),
      'Denied response must contain only the expected error')
  }
  return { who, status, cacheControl }
}

async function checkReviewAccess(browser, baseURL, accounts, downloads) {
  const { owner, admin, viewer, editor, outsider } = accounts
  const task = new URL(downloads[0].href, baseURL).pathname.replace(/\/export$/, '')
  const policies = []
  async function checkBoth(page, label, status) {
    for (const download of downloads) policies.push(await checkDownload(page, label, download, status))
  }
  await checkBoth(owner.page, 'owner', 200)
  await checkBoth(admin, 'read-only admin', 200)
  await checkBoth(outsider.page, 'unrelated account', 404)
  await checkBoth(viewer.page, 'before grant', 404)
  for (const [role, account] of [['EDITOR', editor], ['VIEWER', viewer]]) {
    const { collaborator } = await change(owner.page, task + '/collaborators', { username: account.username, role })
    assert.equal(collaborator.role, role)
    await checkBoth(account.page, role, 200)
  }
  await change(owner.page, task + '/collaborators/' + viewer.id, undefined, 'DELETE')
  await checkBoth(viewer.page, 'after revoke', 404)
  await change(editor.page, '/api/auth/logout')
  await checkBoth(editor.page, 'after logout', 401)
  const { share } = await change(owner.page, task + '/shares', { accessType: 'VIEW' })
  const guest = await openPage(browser, baseURL)
  try {
    await guest.goto(baseURL + '/share/' + share.token)
    await guest.getByRole('heading', { name: downloads[0].file.evidence.task.title, exact: true }).waitFor()
  } catch { throw new Error('The anonymous read-only share did not display the synthetic task') }
  await checkBoth(guest, 'public share visitor', 401)
  // Check after all transitions so a missing policy still leaves every role observable.
  for (const { who, status, cacheControl } of policies) {
    const directives = (cacheControl || '').toLowerCase().split(',').map(item => item.trim())
    assert.ok(directives.includes('private') && directives.includes('no-store'),
      who + ' returned HTTP ' + status + ' without private, no-store')
  }
}

module.exports = { createReviewAccounts, checkReviewAccess }
