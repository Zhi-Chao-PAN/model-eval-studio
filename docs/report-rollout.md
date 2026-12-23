# 报告版本升级与恢复

## 发布前预检查

1. 记录当前应用提交、Prisma 迁移状态及待处理的工作流。为数据库创建备份并在独立环境验证还原。下列测试只使用合成数据，不能替代自己的恢复演练。
2. 核对 Node.js 22.18+、pnpm 9.15.9 与锁定的 Prisma 5.22。离线运行需要本平台的 pnpm 依赖缓存和 Prisma 引擎缓存。先在相同平台的测试环境安装并运行 `pnpm db:generate`。
3. 在包含公开基线 `3c7628d` 的完整克隆中，按 [README 的 PostgreSQL 准备步骤](../README.md#postgresql-服务端工具) 设置 `PG_BIN`。可以设置 `FIXTURE_PG_ROOT` 为有写权限的临时目录，用于存放一次性测试库和演练中的应用副本。测试创建私有 Unix socket，关闭数据库后清理测试目录。

```sh
node scripts/test-report-revision-migration.cjs "$PG_BIN"
node --import tsx scripts/test-report-revisions.cjs "$PG_BIN"
node --import tsx scripts/test-external-review-route.cjs "$PG_BIN"
```

第一条检查增量 SQL 是否保留已有两版报告、唯一约束及级联删除。第二条验证保存和重试行为。第三条用不同身份验证外审下载范围。空库安装与实际界面可按[人工评审流程](reviewer-journey.md)验收。

## 旧写入者交接检查

暂停新写入，等待已有请求和后台任务结束。核对每个应用副本和队列消费者是否停写，保留工作流目录，确认可以恢复后再继续。有任一实例状态不明时暂停升级。

确认 `DATABASE_URL` 和 `DIRECT_URL` 指向相同目标库与 schema。按 README 运行仓库迁移入口。新表 `ReportRevisionSubmission` 只保存请求和内容摘要、关联的报告 ID。核对所有 13 项迁移均已完成，再让新版独占写入。旧实例会忽略提交标识，混合写入可能产生重复修订。

如果部署检查失败，保持写入关闭并保留错误和迁移状态。回退应用后，先在还原副本上核对历史版、导出及请求重放行为。应用回退不会自动撤销数据变动。恢复旧备份前须评估备份之后的写入，避免丢失已保存的评审。

## 误跑迁移后的恢复

第一份迁移依赖已有的 User 表。对空库直接执行 Prisma 迁移可能在创建外键时报 P3018。只执行 db push 也会缺少完整迁移记录。

- 可以抛弃的全新测试实例可另建专用空库，保留失败原件，按 README 从仓库初始化入口重跑。
- 有数据的实例先停写、备份并验证还原。记录错误对应的迁移名，运行 `pnpm prisma migrate status`，在副本上逐项比对实际表结构、约束与历史记录。未经核实不要重置、删表或将未执行的迁移标记为已完成。
- 空库初始化会依次创建表并登记迁移。中途异常时也适用上述步骤。不能假设一个已建表但迁移登记未完成的 schema 等同于空库。
