import type { PrismaClient } from '@prisma/client'
import bcrypt from 'bcryptjs'

type AfterAdminReady = (prisma: PrismaClient, adminId: string) => Promise<void>

export async function runAdminInitialization(background: string, afterReady?: AfterAdminReady) {
  if (process.argv.length > 2) {
    console.error('管理员初始化只接受环境变量，不接受命令行参数。')
    process.exitCode = 1
    return
  }
  const username = process.env.ADMIN_USERNAME
  const password = process.env.ADMIN_PASSWORD
  if (!username || username !== username.trim() || username.length > 64 ||
      !password?.trim() || Buffer.byteLength(password, 'utf8') > 72) {
    console.error('请通过环境变量设置有效的 ADMIN_USERNAME 和 ADMIN_PASSWORD。')
    process.exitCode = 1
    return
  }

  try {
    // Prisma debug traces include query arguments. Disable them before loading the client in this CLI.
    delete process.env.DEBUG
    const { PrismaClient } = await import('@prisma/client')
    const prisma = new PrismaClient({ log: [], errorFormat: 'minimal' })
    let created = false
    try {
      const lookup = { where: { username }, select: { id: true, role: true } }
      let user = await prisma.user.findUnique(lookup)
      if (!user) {
        const passwordHash = await bcrypt.hash(password, 10)
        const [inserted] = await prisma.user.createManyAndReturn({
          data: { username, passwordHash, role: 'ADMIN', background },
          select: lookup.select,
          skipDuplicates: true,
        })
        created = Boolean(inserted)
        // Another initializer or registration may have claimed this name after the lookup.
        user = inserted ?? await prisma.user.findUniqueOrThrow(lookup)
      }
      if (user.role !== 'ADMIN') {
        console.error('同名账号不是管理员，初始化已停止。')
        process.exitCode = 1
        return
      }
      await afterReady?.(prisma, user.id)
    } finally {
      await prisma.$disconnect()
    }
    console.log(created ? '管理员已创建。' : '管理员已存在。')
  } catch {
    // ORM errors may contain input values or details of the connection string.
    console.error('管理员初始化失败，请检查数据库连接和表结构。')
    process.exitCode = 1
  }
}
