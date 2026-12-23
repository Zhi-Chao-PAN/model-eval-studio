// node scripts/test-init-admin.cjs /path/to/postgresql/bin
const { spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { copyFileSync, mkdirSync, readFileSync, realpathSync, symlinkSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const bcrypt = require('bcryptjs')
// The fixture's own Prisma queries also contain private synthetic values.
delete process.env.DEBUG
const { PrismaClient } = require('@prisma/client')
const { withReportDatabase } = require('./with-report-database.cjs')

const output = {
  created: '管理员已创建。',
  existing: '管理员已存在。',
  invalid: '请通过环境变量设置有效的 ADMIN_USERNAME 和 ADMIN_PASSWORD。',
  args: '管理员初始化只接受环境变量，不接受命令行参数。',
  collision: '同名账号不是管理员，初始化已停止。',
  database: '管理员初始化失败，请检查数据库连接和表结构。',
  invites: '管理员可在后台查看邀请码。',
}

// Assertion failures must never print a child process's output, its arguments, URLs or database rows.
class CheckFailure extends Error {}
function check(ok, description) {
  if (!ok) throw new CheckFailure(description)
}

async function test({ temp, env, databaseURL }) {
  const root = resolve(__dirname, '..')
  mkdirSync(join(temp, 'scripts'))
  for (const file of ['package.json', 'scripts/init-admin.ts', 'scripts/admin-bootstrap.ts', 'scripts/seed.ts']) {
    copyFileSync(join(root, file), join(temp, file))
  }
  symlinkSync(join(root, 'node_modules'), join(temp, 'node_modules'), 'dir')
  const pkg = JSON.parse(readFileSync(join(temp, 'package.json'), 'utf8'))
  const banner = new Set([
    `> ${pkg.name}@${pkg.version} init:admin ${realpathSync(temp)}`,
    '> ' + pkg.scripts['init:admin'],
  ])
  const secrets = []
  function secret() {
    const token = randomBytes(16).toString('hex')
    secrets.push(token)
    return token
  }
  const url = new URL(databaseURL)
  url.password = secret()
  url.searchParams.set('application_name', secret())
  const db = new PrismaClient({ datasourceUrl: databaseURL })

  function run(label, entry, vars, expected, ...args) {
    const packaged = entry === 'pnpm' || entry === 'quiet-pnpm'
    const prefix = packaged ? (entry === 'pnpm' ? ['init:admin'] : ['--silent', 'init:admin'])
      : ['--import', 'tsx', entry === 'seed' ? 'scripts/seed.ts' : 'scripts/init-admin.ts']
    const res = spawnSync(packaged ? 'pnpm' : process.execPath, [...prefix, ...args], {
      cwd: temp, env: { ...env, DATABASE_URL: url.href, DIRECT_URL: url.href, COREPACK_ENABLE_NETWORK: '0', ...vars },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
    })
    const success = expected === output.created || expected === output.existing
    check(!res.error && res.signal === null, label + ': command did not finish')
    const combined = res.stdout + res.stderr
    check(!secrets.some(token => combined.includes(token)) && !/postgres(?:ql)?:\/\//i.test(combined), label + ': private output detected')
    check(res.status === (success ? 0 : 1), label + ': incorrect exit code')
    const lines = stream => stream.split(/\r?\n/).filter(Boolean)
    const stdout = lines(res.stdout).filter(line => entry !== 'pnpm' || !banner.has(line))
    const messages = success ? [expected] : []
    if (entry === 'seed' && success) messages.push(output.invites)
    check(isDeepStrictEqual(stdout.sort(), messages.sort()) &&
      isDeepStrictEqual(lines(res.stderr), success ? [] : [expected]), label + ': unexpected output')
  }

  const vars = () => ({ ADMIN_USERNAME: secret(), ADMIN_PASSWORD: ' ' + secret() + ' ' })
  const users = () => db.user.findMany({ orderBy: { id: 'asc' } })
  const limitPassword = ' ' + secret() + '界'.repeat(12) + 'ab '
  check(Buffer.byteLength(limitPassword) === 72, 'invalid bcrypt boundary fixture')
  try {
    for (const entry of ['node', 'pnpm']) {
      const credentials = vars()
      if (entry === 'pnpm') credentials.ADMIN_PASSWORD = limitPassword
      if (entry === 'node') credentials.DEBUG = 'prisma:*'
      run(entry + ' create', entry, credentials, output.created)
      const created = await db.user.findUnique({ where: { username: credentials.ADMIN_USERNAME } })
      check(created?.role === 'ADMIN' && /^\$2[aby]\$/.test(created.passwordHash) &&
        await bcrypt.compare(credentials.ADMIN_PASSWORD, created.passwordHash) &&
        !await bcrypt.compare(credentials.ADMIN_PASSWORD.trim(), created.passwordHash), entry + ': incorrect role or password hash')
      const original = await users()
      run(entry + ' repeat', entry, { ...credentials, ADMIN_PASSWORD: secret() }, output.existing)
      check(isDeepStrictEqual(await users(), original), entry + ': existing account changed')
    }
    check(await db.user.count() === 2, 'unexpected number of created accounts')

    const regular = vars()
    await db.user.create({ data: {
      username: regular.ADMIN_USERNAME, role: 'USER', passwordHash: await bcrypt.hash(secret(), 4), background: secret(),
    } })
    const original = await users()
    run('ordinary account', 'quiet-pnpm', regular, output.collision)
    check(isDeepStrictEqual(await users(), original), 'ordinary account changed')

    run('missing settings', 'quiet-pnpm', {}, output.invalid)
    check(isDeepStrictEqual(await users(), original), 'missing settings changed database rows')
    for (const field of ['ADMIN_USERNAME', 'ADMIN_PASSWORD']) {
      for (const value of [undefined, '', ' \t ']) {
        run('missing or blank setting', 'node', { ...vars(), [field]: value }, output.invalid)
        check(isDeepStrictEqual(await users(), original), 'invalid setting changed database rows')
      }
    }
    for (const entry of ['node', 'quiet-pnpm']) {
      run('command-line input', entry, vars(), output.args, '--password', secret())
      check(isDeepStrictEqual(await users(), original), 'command-line input changed database rows')
    }
    run('bcrypt byte limit', 'node', { ...vars(), ADMIN_PASSWORD: limitPassword + 'x' }, output.invalid)
    check(isDeepStrictEqual(await users(), original), 'overlong password changed database rows')
    const missing = new URL(url)
    missing.searchParams.set('schema', 'missing_fixture_schema')
    for (const database of ['invalid-' + url.href, missing.href]) {
      run('database failure', 'quiet-pnpm', { ...vars(), DEBUG: 'prisma:*', DATABASE_URL: database, DIRECT_URL: database }, output.database)
      check(isDeepStrictEqual(await users(), original), 'database error changed rows')
    }
    console.log('Passed: direct and pnpm admin creation, bcrypt byte limit, unchanged existing accounts, rejected inputs and private output with Prisma debugging enabled.')

    const invites = () => db.inviteCode.findMany({ orderBy: { id: 'asc' } })
    run('seed ordinary account', 'seed', regular, output.collision)
    check(isDeepStrictEqual(await users(), original) && !(await invites()).length, 'seed changed data for an ordinary account')
    const seed = vars()
    run('seed create', 'seed', seed, output.created)
    const admin = await db.user.findUnique({ where: { username: seed.ADMIN_USERNAME } })
    const issued = await invites()
    check(admin?.role === 'ADMIN' && await bcrypt.compare(seed.ADMIN_PASSWORD, admin.passwordHash), 'seed created an invalid administrator')
    const validInvites = issued.every(invite =>
      invite.createdById === admin.id && invite.active && invite.maxUses === 10 && invite.usedCount === 0)
    check(issued.length === 3 && new Set(issued.map(invite => invite.code)).size === 3 && validInvites, 'seed issued invalid invites')
    secrets.push(...issued.map(invite => invite.code))
    const seededUsers = await users()
    run('seed repeat', 'seed', { ...seed, ADMIN_PASSWORD: secret() }, output.existing)
    check(isDeepStrictEqual(await invites(), issued) && isDeepStrictEqual(await users(), seededUsers), 'seed repeat changed existing rows')
    await db.$executeRaw`ALTER TABLE "InviteCode" RENAME TO "HiddenFixtureInvites"`
    try {
      run('seed invite-table failure', 'seed', seed, output.database)
    } finally {
      await db.$executeRaw`ALTER TABLE "HiddenFixtureInvites" RENAME TO "InviteCode"`
    }
    check(isDeepStrictEqual(await invites(), issued) && isDeepStrictEqual(await users(), seededUsers), 'failed seed changed existing rows')
    console.log('Passed: seed issued three private invites, preserved all existing fields on repeat and sanitized its database failure.')
  } finally {
    await db.$disconnect()
  }
}

async function main() {
  check(process.argv.length === 3, 'Usage: node scripts/test-init-admin.cjs PG_BIN')
  await withReportDatabase(process.argv[2], test)
}
main().catch(error => {
  console.error(error instanceof CheckFailure ? error.message : 'Admin fixture failed. Check the local PostgreSQL tools and project dependencies.')
  process.exitCode = 1
})
