/**
 * 检查目标 schema。全新安装需要先创建基础表（第一份历史迁移假定 User 表已存在）。
 * 已有 schema 交给 migrate deploy 核对历史并应用增量迁移。
 */
const path = require('node:path')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const timeout = Number(process.env.MIGRATE_TIMEOUT_MS) || 180_000

function runPrisma(args) {
  console.log('[migrate] prisma ' + args.join(' '))
  execFileSync(process.execPath, [require.resolve('prisma'), ...args], {
    cwd: root, stdio: 'inherit', timeout,
  })
}

async function migrate() {
  const args = process.argv.slice(2)
  if (args.length) {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
      console.log('pnpm db:deploy-prod [--help | -h]\n初始化空库或升级已有数据库，使用仓库中的 prisma/schema.prisma。')
      return
    }
    throw new Error('不支持迁移参数。请运行 pnpm db:deploy-prod，使用仓库中的 prisma/schema.prisma。')
  }
  if (process.env.VERCEL_ENV !== 'production' && process.env.FORCE_MIGRATE !== '1') {
    console.log('[migrate] 非生产环境，跳过迁移。')
    return
  }
  const directUrl = process.env.DIRECT_URL || process.env.DATABASE_URL
  if (!directUrl) throw new Error('已请求迁移，但缺少数据库连接设置。')

  const schema = new URL(directUrl).searchParams.get('schema') || 'public'
  const dir = path.join(root, 'prisma', 'migrations')
  const migrations = fs.readdirSync(dir).filter(name => fs.existsSync(path.join(dir, name, 'migration.sql'))).sort()
  const { PrismaClient } = require('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: directUrl })
  try {
    // Keep concurrent release jobs out of the gap between db push and the last resolve.
    // The CLI uses its own connections and its own lock for migrate deploy.
    await db.$transaction(async tx => {
      const [lock] = await tx.$queryRaw`
        SELECT pg_try_advisory_xact_lock(hashtext('model-eval-studio:bootstrap'), hashtext(${schema})) AS acquired
      `
      if (!lock.acquired) throw new Error('另一个进程正在检查或初始化此 schema，请稍后重试。')
      const [state] = await tx.$queryRaw`
        SELECT NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend d
          JOIN pg_catalog.pg_namespace n ON n.oid = d.refobjid
          WHERE d.refclassid = 'pg_catalog.pg_namespace'::regclass AND n.nspname = ${schema}
        ) AS empty
      `
      if (!state.empty) return

      console.log('[migrate] 目标 schema 为空，初始化基础表并登记迁移历史。')
      runPrisma(['db', 'push', '--skip-generate'])
      for (const name of migrations) runPrisma(['migrate', 'resolve', '--applied', name])
    }, { timeout: timeout * (migrations.length + 1) })
  } finally {
    await db.$disconnect()
  }
  runPrisma(['migrate', 'deploy'])
  console.log('[migrate] 数据库迁移完成。')
}

migrate().catch(error => {
  console.error('[migrate] 迁移失败：' + error.message)
  process.exitCode = 1
})
