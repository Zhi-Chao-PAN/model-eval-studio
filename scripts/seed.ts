import { randomBytes } from 'node:crypto'
import { runAdminInitialization } from './admin-bootstrap'

void runAdminInitialization('我是系统管理员，负责大模型评测工作。', async (prisma, adminId) => {
  if (await prisma.inviteCode.count() === 0) {
    await prisma.inviteCode.createMany({
      data: Array.from({ length: 3 }, () => ({
        code: randomBytes(4).toString('hex').toUpperCase(),
        maxUses: 10,
        createdById: adminId,
      })),
    })
  }
  console.log('管理员可在后台查看邀请码。')
})
