# 模型测试助手 (ModelEval Studio)

AI 驱动的多模型对比评估工具。上传任务要求和多个模型的产物，AI 自动生成测试思路、分析截图、深度对比、产出结构化评估报告。

## 免密钥演示

在仓库根目录用 Node.js 22.18 或更新的 22.x（也可用 24.x）运行下面的命令。它会逐项核对三份合成回答，并用工作台的 Markdown 导出器把报告写到终端。这个命令可以离线运行，无需安装项目依赖、创建 `.env` 或连接数据库。

```bash
node scripts/demo-report.cjs
```

题目给出上期收入 100、本期收入 125，要求列出算式并用百分比表示增长率。报告保留每份回答和核验依据。

| 回答 | 报告判定 | 核验依据 |
| --- | --- | --- |
| A | 符合要求 | 以收入增量 25 除以上期收入 100，得到 25%。 |
| B | 发现错误 | 提交值为 125%，比参考值高 100 个百分点。 |
| C | 证据不足 | 只声称已完成，缺少算式、数值和单位。 |

判定规则只适用于这道题的结构化回答。演示没有调用模型，报告中的评分栏用 `-` 表示未评分。要检验判定是否随输入变化，可以在[合成样例](src/lib/demo-evaluation.ts)中移除 A 的 `calculation` 字段，保留 `25%` 的结果后重跑命令，A 的判定会变为“证据不足”。

要在网页中展开证据、查看人工修订示例或下载报告，使用 pnpm 9.15.9 启动本地服务。

```bash
pnpm install --frozen-lockfile
pnpm dev --hostname 127.0.0.1
```

打开 [免登录演示](http://127.0.0.1:3000/demo)，点击「下载 Markdown 报告」。也可以在另一个终端进入仓库根目录，逐字节核对网页下载与命令行输出。内容相同时，`cmp` 静默退出且状态码为 0。

```bash
node scripts/demo-report.cjs > demo-report.md
curl -fsS http://127.0.0.1:3000/demo/report | cmp demo-report.md -
```

要以评审者身份从空工作台创建三道题、给两组匿名回答评分、修订并导出报告，请参阅[人工评审全流程验收手册](docs/reviewer-journey.md)。

用一条 Node 命令即可从公开样例复算 Coding 建议分并核对人工调整理由。[Coding 报告外审手册](docs/external-review.md)

AI 已生成首评时，评审者可在版本历史中独立录入 Coding 分项，留下人工调整理由并下载所选版的单文件。手册提供从回环模拟供应商生成 AI v1 到人工 v2、评语 v3 的浏览器复跑命令。[接手者复跑 AI 首评到人工外审](docs/external-review.md#复跑-ai-首评到人工外审)

要验证后台任务确实被领取、评分写入后能在页面查看，可按[后台评分验收手册](docs/worker-replay.md)启动一次性 PostgreSQL、真实 worker 和本机模拟供应商。

## 功能特性

### 六步向导式工作流
1. **任务设计 (DESIGN)** — AI 协助设计高质量评测任务（编码型 / Agent 型），支持自动生成起始代码仓库
2. **任务信息 (INFO)** — 填写任务名称、场景分类、需求类型、任务说明，上传相关附件
3. **测试思路 (IDEA)** — AI 基于任务信息和用户背景，自动生成测试思路和评估维度建议，支持对话调整
4. **看板识别 (SCREENSHOT)** — 上传执行过程截图和数据看板截图，AI 自动识别模型、提取过程和硬指标
5. **产物分析 (ARTIFACT)** — 上传文件或粘贴模型原答，保存后即可进入报告页下载原答、人工评分。当前账号已配置 AI 时，保存产物会自动提交后台预分析。
6. **评估报告 (REPORT)** — 生成第一人称视角的结构化报告（5 个模块：产物效果反馈 / 综合表现 / 交付效率 / 产物质量 / 执行轨迹分析），支持对话微调、一键复制、批量导出

### 评分模板（Rubric）
- 📐 **两套预设模板**：编码型（CODING：需求完成度 50% + 代码质量 30% + 交付效率 20% 含封顶规则）与 Agent 型（AGENT：指令遵循/规划/工具/推理/幻觉/结果 六维加权）
- 🔧 **自定义维度**：任务 Owner 可覆盖默认模板，调整维度名、权重、描述、扣分点
- 🧩 **AI Prompt 动态适配**：生成报告时会基于当前任务的 rubric 动态拼装指导文本

### 报告版本与人工修订
- 📜 **版本链**：每个模型独立记录报告版本号和来源，可在版本历史中核对。
- ✍️ **人工修订**：有编辑权限的成员可基于任一版本创建人工修订版（评分、评论、轨迹、说明均可修改）。
- 📷 **生成依据快照**：每个版本记录生成时的 AI 模型、token 用量、产物签名、过程文本哈希、耗时等元信息，便于审计复现
- 🔀 **修订关系**：parentReportId 形成修订链，版本历史面板可浏览/切换任意历史版本

人工修订只需提交改动的字段。只改质量评语时，新版从所选父版继承评分、其他评语、轨迹和证据。评分、产物效果反馈及三项评语均不接受显式清空。主动清空轨迹会使用“未提供轨迹截图。”占位。修订说明只属于本次修订，可留空。

**对照两版报告。** 在「版本历史」选中要交付的报告，点「核对版本差异」。默认基准版为该报告的实际父版。没有可用父版时默认选其他版本中最新的一版。可以改选同一模型的另一版，查看从基准版到所选版的三项分数增减、验收截图变化、Coding 建议分和调整理由。展开变化的段落可读到两版原文。切换基准版不会改变下载目标。

例如，v4 和 v5 都从 v3 修订而来，选中 v5 时默认对照 v3。改选 v4 后，面板会标明两版基于同一父版。报告中未保存的轨迹不会由当前模型的过程文本补齐。对比只检查已保存内容，评审者仍需核对原始产物。

**断线后找回回执。** 人工首评或修订时若连接中断，保留当前弹窗和输入，原样点击保存。若上次已写入，重试会返回同一版本。改动内容或关闭弹窗后再提交会生成新标识。首评已存在时，新提交会被拒绝，先复制需要保留的草稿，再从版本历史核对已有评分。关闭页面后不会保留本机草稿。

人工修订的 POST 接口接受可选请求头 `Idempotency-Key`，键长 1–128 个字符，可用字符为 `[A-Za-z0-9._-]`。同一用户对同一模型、同一父版使用同一键重试时，规范化后的改动相同就返回已保存的报告，改动不同则返回 HTTP 409。重试仍受现有权限和限流约束。旧客户端省略此头时，每次成功提交仍会创建一个版本。

人工首评通过模型的 `POST /report` 携带 `If-None-Match: *` 和可选的 `Idempotency-Key`。同一用户与模型下，原键和相同请求体可找回 v1，JSON 对象字段顺序不影响匹配。原键改稿返回 HTTP 409，已有报告时另起一次首评返回 HTTP 412。未使用该条件头的旧客户端仍按原接口保存。写入时若验收截图发生变化，首评与回执会一起回滚。全部模型都已有报告后，本次首评会在同一事务中将进行中的任务标记为已完成。

任务顶部的「导出 → Markdown 报告」汇总各模型的最新报告。要保留历史版，在该模型的「版本历史」中选择一版，点击「导出所选版本 Markdown」。该文件只含所选模型，概览分数和正文都取自所选版。

例如，两次修订都基于 v1，导出其中的 v2 时可以看到 `采用版本：v2 · 导出时最新版本：v3 · 来源：人工修订 · 基于版本：v1`。版本号只在同一模型内比较。缺少记录的字段显示“未知”，离线演示也遵循这一规则。版本标注仅包含版本号和来源类别。

早期数据库迁移为既有报告填入了默认版本 v1 和来源「AI 生成」。导出反映数据库保存的值，这些默认值无法证实迁移前的来源。

### 协作与共享
- 👥 **协作者机制**：任务 Owner 可邀请协作者，支持 `EDITOR`（可编辑/生成报告）和 `VIEWER`（只读）两种角色；协作者可自行退出
- 🔗 **公开只读链接**：生成 `sh_xxx` 形式的共享 token（可设置过期时间），任何人通过 `/share/[token]` 即可查看只读页面，无需登录；token 使用密码学安全的 `crypto.randomBytes` 生成
- 🛡️ **统一权限中间件**：所有 API 通过 `src/lib/task-access.ts` 统一鉴权（Owner → Admin 只读 → Collaborator → Public Share），避免散落的硬编码 userId 过滤
- 🚪 **只读公开页**：字段白名单裁剪，不返回 messages/API Key/generationSnapshot 等内部字段
- 📋 **Dashboard 视图**："我的任务"与"共享给我"分 Tab 展示

### 验证证据链
- 📸 **产物效果截图** — 支持手动上传验证截图，作为评估的可信证据来源
- 🏷️ **证据来源追溯** — 每条证据标注来源（tester_upload / screen_capture / backend_capture / sandbox_auto），当前只有测试者上传的验收截图（tester_upload）计入正式报告验证证据

### 其他特性
- 🔐 **邀请码注册** — 管理员生成邀请码，仅限受邀用户使用
- 🔑 **用户自带 API Key** — 每个人用自己的 AI Key，服务端使用 AES-256-GCM 加密后存储；调用模型时由服务端解密，因此不属于端到端加密
- 🎭 **背景画像** — 可设置个人背景（如程序员/HR/产品经理），AI 会以对应视角输出报告
- ⚖️ **两种接口兼容** — 支持 OpenAI 兼容接口 + Anthropic 兼容接口（DeepSeek / Groq / MiniMax / Ollama 等都能用）
- 📦 **一键导出** — 所有模型报告打包为 zip 下载
- ⚡ **后台异步分析** — 产物分析基于 workflow 异步执行，支持进度追踪，不阻塞页面操作
- 📊 **管理员后台** — 邀请码管理、用户列表、全量审计日志
- 🧪 **单元测试** — `pnpm test` 运行 node:test 驱动的纯函数测试（已覆盖 rubric 模板、版本快照、权限判断等核心模块）

## 技术栈

- **框架**: Next.js 16.5.3 (App Router) + React 19.3.1 + TypeScript
- **数据库**: PostgreSQL (推荐 Neon) + Prisma ORM
- **样式**: Tailwind CSS 4 + lucide-react
- **鉴权**: iron-session (cookie + 加密)
- **AI**: OpenAI SDK + 原生 fetch (Anthropic 兼容)
- **文件解析**: mammoth / exceljs / pdf-parse / jszip
- **异步工作流**: workflow (Next.js workflow 集成)
- **文件存储**: Vercel Blob（生产）/ 本地文件系统（开发）
- **部署**: Vercel + Neon + Vercel Blob

## 完整工作台快速开始

### 1. 环境变量

复制 `.env.example` 为 `.env.local` 并填写。首次本地安装请使用专用的空 PostgreSQL 数据库。确认两个连接串指向同一数据库和 schema，并在没有同名环境变量覆盖这些设置的终端里操作。

| 变量 | 必填 | 说明 |
|------|------|------|
| `DATABASE_URL` | ✅ | PostgreSQL pooled 连接串（Neon 推荐带 `?pgbouncer=true`） |
| `DIRECT_URL` | ✅ | PostgreSQL 直连串（Prisma 迁移用，Neon 必需） |
| `SESSION_SECRET` | ✅ | iron-session 密钥（≥32 字符随机串） |
| `ENCRYPTION_KEY` | ✅ | 用户 API Key 的 AES-256 密钥，推荐 64 位十六进制。可用 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` 生成 |
| `BLOB_READ_WRITE_TOKEN` | 可选 | Vercel Blob 令牌；未配置时使用本地 `.local-artifacts/` 存储 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | ✅ | 填写自选的初始管理员用户名和密码，供第 4 步使用 |

### 2. 安装依赖

以下命令使用 Node.js 22.18+ 的 22.x 和 pnpm 9.15.9。首次安装会生成 Prisma Client，缺少本平台的原生引擎时 Prisma 会尝试下载。离线安装所需的两份缓存见[发布预检](docs/report-rollout.md)。

```bash
pnpm install --frozen-lockfile
```

### 3. 初始化数据库

在仓库根目录执行以下命令。`--env-file` 加载第 1 步的文件，`FORCE_MIGRATE=1` 启用本地迁移。

```bash
pnpm db:generate
FORCE_MIGRATE=1 node --env-file=.env.local scripts/migrate-if-production.js
```

当前版本在空 schema 上建表并登记 13 份迁移。再次运行时，这 13 条记录保持原样。如果环境已注入两个连接串，可以直接用 `pnpm db:setup`。手动发布使用 `pnpm db:deploy-prod`。旧说明中的 `pnpm db:migrate:deploy` 在本版也转到同一入口。

发布入口使用仓库的 `prisma/schema.prisma`。PostgreSQL 的目标 schema 由连接串选择。传入自定义 Prisma 文件的 `--schema` 会在访问数据库前被拒绝。

第一份历史迁移假定 `User` 已存在。直接用 Prisma 重放迁移可能在创建外键时报 P3018，单用 `db:push` 建表则会留下缺少迁移历史的库。遇到这些情况，请先保留报错和原库。[误跑迁移后的恢复](docs/report-rollout.md#误跑迁移后的恢复)

升级已有实例时，先暂停写入并完成[旧写入者交接检查](docs/report-rollout.md#旧写入者交接检查)，验证备份可以还原，再应用 `20261119000000_add_report_revision_submission` 迁移并启动新版应用。迁移只新增三列的 `ReportRevisionSubmission` 表，分别存放用户、模型、父版和键的组合摘要，规范化改动的摘要，以及对应的报告 ID。旧报告无需回填。新旧实例并存时，旧实例仍会忽略 `Idempotency-Key`。首次提交或重试只要由旧实例处理，就可能多出一个版本。

### 4. 创建管理员

在本地 `.env.local` 中填写 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD`，然后在仓库根目录运行以下命令。两个值都必须由调用方提供。用户名最多 64 个字符，首尾不能有空白。密码最多 72 个 UTF-8 字节，不能全为空白。如果密码含首尾空格，请在文件中用引号包住值，登录时保留这些空格。

```bash
node --env-file=.env.local --import tsx scripts/init-admin.ts
```

首次成功会创建管理员。用同一用户名重跑时，若已有管理员，命令成功退出并保留原密码。若已有普通用户，命令失败，该用户保留原角色和密码。

如果调用环境已注入数据库连接和上述两项设置，可以运行 `pnpm --silent init:admin`。`--silent` 关闭 pnpm 对命令及其参数的回显，初始化脚本仍会显示结果。账号和密码仅通过环境变量传入。

### 5. 启动开发服务器

```bash
pnpm dev
```

打开 http://localhost:3000 ，用管理员账号登录。

要在本机重启时自动接管未完成的评分，可使用单实例启动入口。为这份测试数据库选择一个持久队列目录，重启时使用相同的数据库配置和目录。本机需有 Python 3 和支持 `flock` 的本地文件系统。

```sh
WORKFLOW_LOCAL_DATA_DIR="$PWD/../model-eval-local-queue" pnpm dev:recover
```

此入口只监听 `127.0.0.1`。两个 Workflow 回调路由都就绪后，它会扫描该目录内的活跃运行。[启动状态、所有权和复跑方法](docs/worker-replay.md#单实例本地启动)

扫描返回后，单个任务仍可能停在「后台分析中」。遇到回调断连或 HTTP 503 时，可按运行 ID 核对进度、判定是否需要重启，并检查原报告版本。[单个任务的诊断与恢复](docs/worker-replay.md#启动扫描后核对单个任务)

### 6. 运行测试

```bash
pnpm test
```

项目使用 Node 原生 `node:test` 运行器（`tsx` 直接跑 TS），无需 Jest/Vitest。新增测试放在 `src/lib/*.test.ts`。

#### PostgreSQL 服务端工具

要在真实数据库中验收管理员初始化或人工修订，先安装项目依赖，并指定本机 PostgreSQL 服务端工具目录（含 `initdb` 和 `pg_ctl`）。下面的命令适用于 macOS 和 Linux。脚本使用临时数据库和合成数据，退出时关闭并清理数据库。

```bash
PG_BIN="${PG_BIN:-$(pg_config --bindir)}"
node scripts/test-init-admin.cjs "$PG_BIN"
node --import tsx scripts/test-report-revisions.cjs "$PG_BIN"
node scripts/test-report-revision-migration.cjs "$PG_BIN"
node --import tsx scripts/test-external-review-route.cjs "$PG_BIN"
```

验收会触发一次并发版本号冲突以验证重试，也会检查持续冲突返回 409。Prisma 会记录这些预期错误，最终输出 `Passed` 并以状态码 0 退出表示通过。

迁移测试使用本地 Git 历史中的 `3c7628d` 建立旧表，写入合成的 v1、v2 后执行增量 SQL，核对两版完整记录及父子关系，并验证新表的唯一性和级联删除。

Apple Silicon Mac 如未安装 PostgreSQL，也可在临时目录取得此回归已验证的 18.6 二进制。

```bash
pg_tools=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$pg_tools" @embedded-postgres/darwin-arm64@18.6.0-beta.19
tar -xzf "$pg_tools/embedded-postgres-darwin-arm64-18.6.0-beta.19.tgz" -C "$pg_tools"
export PG_BIN="$pg_tools/package/native/bin"
"$PG_BIN/postgres" --version
```

#### 报告版本历史的浏览器验收

在干净克隆中，用 Node.js 22、pnpm 9.15.9 和上面的 PostgreSQL 服务端工具运行以下命令。首次安装浏览器需要联网。验收脚本在 localhost 启动生产构建，为合成账号创建临时数据库和独立浏览器会话。

```bash
pnpm install --frozen-lockfile
pnpm exec playwright-core install --no-shell chromium
export CHROMIUM_EXECUTABLE="${CHROMIUM_EXECUTABLE:-$(node -p "require('playwright-core').chromium.executablePath()")}"
pnpm build
PG_BIN="${PG_BIN:-$(pg_config --bindir)}"
node --import tsx scripts/test-report-revision-ui.cjs "$PG_BIN"
```

如果使用上面的 Apple Silicon 临时工具包，请把 `PG_BIN` 设为 `"$pg_tools/package/native/bin"`。如已有匹配的可信 Chrome for Testing 158.0.8127.18，可设置 `CHROMIUM_EXECUTABLE` 为其可执行文件的绝对路径，并跳过浏览器安装步骤。

验收脚本从 v1 只改质量评语，等数据库写入 v2 后中断浏览器响应。弹窗提示「保存结果未确认。可以保留当前内容，原样重试。」再次点击保存返回同一条 v2，数据库仍只有 v1、v2。

重新打开 v1 主动提交相同评语会得到 v3。基于 v3 提交另一条评语，等 v4 写入后再次中断响应，在弹窗内改稿并保存会得到 v5，原稿仍保存在 v4。脚本也核对取消、无效输入、双击保存和历史下载。选中 v1、最新版为 v2 时，下载的 Markdown 标明 `采用版本：v1 · 导出时最新版本：v2`，正文保留初版评语。

要保留合成任务页面截图，传入第二个参数指定输出目录，脚本会在其中新建本次运行的子目录。

```bash
node --import tsx scripts/test-report-revision-ui.cjs "$PG_BIN" /tmp/model-eval-ui-screenshots
```

### 7. 代码检查 & 构建

```bash
pnpm lint     # ESLint
pnpm build    # 普通本地构建默认跳过数据库迁移
```

### 8. 依赖与发布复验

在没有启用生产迁移的本地终端运行以下检查。依赖审计需要连接包仓库。其余测试使用合成数据，无需启用付费模型。

```sh
pnpm install --frozen-lockfile
pnpm audit --prod
pnpm audit
pnpm test:security
pnpm security:scan
pnpm exec eslint src --max-warnings=0
pnpm verify:release
```

仓库将 Workflow、ExcelJS 等依赖树中固定的旧版本通过 `pnpm.overrides` 切换到已验证的版本范围。升级上游时可逐项移除已不需要的覆盖，重新生成锁文件并执行上述审计。ExcelJS 由服务端 Node.js 加载，读取本地工作簿无需安装 S3 客户端。[本机复核演练](docs/external-review.md#复跑-ai-首评到人工外审)会通过本地开发服务器上传合成 XLSX，核对数据库中的解析值和表格预览。生产构建上传附件仍需要配置私有文件存储。

发布检查包含单元测试、类型检查和生产构建。文件解析测试在内存里生成 XLSX、DOCX 和 PPTX，用缺损的表格检查 ZIP 内其他产物能否继续读取。后台 SDK 升级还要按[中断恢复手册](docs/worker-replay.md)复查队列接管、重复投递和已保存评分。

## 部署到 Vercel

### 手动部署步骤

1. Fork 本仓库
2. 在 Vercel 中导入项目
3. 添加环境变量（见上表）
4. 将同一数据库和 schema 的 pooled 连接串填到 `DATABASE_URL`，直连串填到 `DIRECT_URL`。升级已有实例前，先完成[发布预检查](docs/report-rollout.md)。
5. 文件上传（可选）：在 Vercel 控制台开启 Blob 存储，平台会自动注入 `BLOB_READ_WRITE_TOKEN`
6. 将构建命令设为 `pnpm build`。当 `VERCEL_ENV=production` 时，该脚本在 Next.js 构建前运行仓库的数据库初始化或增量迁移流程。
7. 首次部署完成后，确认目标数据库，向进程注入数据库连接、`ADMIN_USERNAME` 和 `ADMIN_PASSWORD`，然后执行 `pnpm --silent init:admin`。首次创建与同名账号的处理见上文「创建管理员」。

## 配置 AI 接口

登录后进入「设置」页面，配置你的 AI API：

### OpenAI 兼容接口
- Base URL: 如 `https://api.openai.com/v1`、`https://api.deepseek.com/v1`
- API Key: 你的 API Key
- 模型名: 如 `gpt-4o`、`deepseek-chat`

### Anthropic 兼容接口
- Base URL: 如 `https://api.minimaxi.com/anthropic`
- API Key: 你的 API Key
- 模型名: 如 `abab6.5s`、`MiniMax-M3`

> ⚠️ 多模态截图解析功能仅支持 OpenAI 兼容格式的视觉模型。

## 项目结构

```
src/
├── app/
│   ├── api/                    # API 路由
│   │   ├── auth/               # 登录/注册/登出/me
│   │   ├── admin/              # 管理员（用户、邀请码、审计日志、统计）
│   │   ├── user/               # 用户设置（AI 配置、背景画像）
│   │   ├── rubrics/            # 评分模板列表
│   │   ├── share/[token]/      # 公开只读链接接口（无鉴权）
│   │   └── tasks/[id]/         # 任务相关
│   │       ├── rubric/         # 评分规则读写
│   │       ├── collaborators/  # 协作者管理
│   │       ├── shares/         # 共享链接管理
│   │       ├── models/         # 模型、产物、截图、消息、分析、报告
│   │       └── ...
│   ├── login/ register/        # 登录注册页
│   ├── dashboard/              # 任务列表（我的 / 共享给我）
│   ├── tasks/[id]/             # 任务详情（6 步向导）
│   ├── share/[token]/          # 公开只读审阅页
│   ├── settings/               # 用户设置
│   └── admin/                  # 管理后台
├── components/
│   ├── tasks/SharePanel.tsx    # 协作者 / 共享链接管理面板
│   └── ui/                     # 基础 UI 组件
└── lib/
    ├── prisma.ts               # Prisma 客户端单例
    ├── session.ts              # iron-session 管理
    ├── crypto.ts               # AES-256-GCM 加密（支持 64 位 hex key）
    ├── ai.ts / ai-stream.ts    # AI 调用与流式封装
    ├── ai-prompts.ts           # Prompt 模板（动态注入 rubric）
    ├── ai-endpoint.ts / ai-content.ts  # 端点配置与内容过滤
    ├── user-ai.ts              # 用户 AI 配置读取
    ├── file-parser.ts          # docx/xlsx/pdf/zip 等文件解析
    ├── artifact-storage.ts     # Vercel Blob / 本地存储适配
    ├── artifact-analysis-runtime.ts  # workflow 异步分析运行时
    ├── artifact-preview.ts     # 产物预览
    ├── design-output.ts        # 任务设计输出
    ├── model-artifact-analysis.ts    # 产物分析
    ├── report-generation.ts    # AI 报告生成
    ├── report-parser.ts        # 报告解析
    ├── report-versioning.ts    # 版本号、快照、人工修订（含并发重试）
    ├── rubric-templates.ts     # CODING/AGENT 预设模板、校验、序列化、指导 prompt
    ├── task-access.ts          # 统一权限中间件（Owner/Editor/Viewer/Public/Admin）
    ├── task-messages.ts        # 对话消息持久化
    ├── verification-evidence.ts # 验证证据签名/过滤
    ├── trajectory-screenshots.ts     # 轨迹截图处理
    ├── rate-limit.ts           # IP/用户名限流
    ├── api-error.ts            # 统一错误响应
    ├── audit.ts                # 审计日志
    ├── text-chunker.ts         # 文本分块与摘要
    └── utils.ts                # 通用工具
```

## 数据库模型

| 表 | 说明 |
|----|------|
| **User** | 用户（密码 bcrypt；API Key AES-256-GCM 加密存储；role: USER/ADMIN） |
| **InviteCode** | 邀请码（创建者 / 最大使用次数 / 过期时间 / 使用数） |
| **Task** | 测试任务（状态 DRAFT/IN_PROGRESS/COMPLETED/DELETED；含 category/taskType） |
| **TaskAttachment** | 任务附件 |
| **EvaluationRubric** | 任务自定义评分规则（1:1 关联任务；templateType/dimensionsJson/overallFormula） |
| **TaskModel** | 任务中的待测模型（硬指标/过程文本/验证证据/产物分析结果） |
| **ModelArtifact** | 模型产物文件（存储在 Vercel Blob 或本地） |
| **ModelReport** | 模型评估报告（含 version/source/parentReportId/editedById/editNote，`(taskModelId,version)` 唯一；generationSnapshot/generationConfig 为快照） |
| **TaskMessage** | 对话消息（user/assistant/system） |
| **TaskCollaborator** | 协作者（taskId+userId 唯一；role: VIEWER/EDITOR） |
| **TaskShare** | 公开共享链接（唯一 token；accessType=VIEW；expiresAt；createdById 级联） |
| **ArtifactAnalysisRun** | 产物分析运行记录（异步 workflow） |
| **ArtifactAnalysisEvent** | 产物分析事件轨迹 |
| **AuditLog** | 审计日志（按 userId/action/taskId/createdAt 索引） |
| **RateLimitBucket** | 登录注册限流桶 |

### 级联策略
- 删除 `Task`：级联删除 TaskAttachment/EvaluationRubric/TaskModel/TaskMessage/TaskShare/TaskCollaborator；TaskModel 再级联删除 ModelArtifact/ModelReport/ArtifactAnalysisRun/ArtifactAnalysisEvent
- 删除 `User`：级联删除其 Task/TaskCollaborator/创建的 TaskShare；ModelReport.editedById 与 AuditLog.userId 置为 NULL
- 删除 `ModelReport`（父版本）：子版本 `parentReportId` 置 NULL

## 安全说明

- 用户 API Key 使用 AES-256-GCM 加密存储；`ENCRYPTION_KEY` 推荐使用 `crypto.randomBytes(32).toString('hex')` 生成的 64 位十六进制字符串
- 管理员无法查看用户的 API Key 明文（仅 `hasApiKey` 标志）
- 密码使用 bcrypt 哈希存储
- Session 使用 iron-session 加密 Cookie
- 所有写 API 均经过 `requireAuth()` + `getTaskAccess()` + `requireAccess()` 三层鉴权
- 公开只读接口对返回字段严格白名单裁剪，不暴露内部快照、消息、协作者、密钥
- 共享 token 使用 192 bit CSPRNG 随机数（`crypto.randomBytes(24).toString('base64url')`），不可预测
- 全量审计日志，关键操作可追溯
- 登录/注册接口按 IP + 用户身份做限流

## 开发规范

- TypeScript 严格模式，提交前请运行 `npx tsc --noEmit`
- 新增纯函数逻辑请在 `src/lib/` 下添加同名 `.test.ts`（参考已有 `rubric-templates.test.ts` 风格）
- API 路由内禁止直接 `userId: session.userId` 过滤任务数据，统一使用 `getTaskAccess`
- 错误处理：前端 fetch 必须检查 `res.ok` + try/catch，失败时展示内联错误条（不要使用 `alert()`）
- 剪贴板操作需提供 `document.execCommand('copy')` 兜底，非 HTTPS 环境下降级

## License

MIT
