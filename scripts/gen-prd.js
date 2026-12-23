const fs = require('fs');

const doc = `# Model Test Assistant - 产品需求文档

## 项目概述
一个面向大模型能力评测场景的 AI 辅助分析工具。用户上传测试任务信息和各模型产物后，AI 自动生成专业的对比评估报告。

## 目标用户
- 产品经理 / 测试人员：进行大模型能力评测
- 管理员：管理邀请码和用户

## 核心功能

### 1. 用户系统
- 邀请码注册：管理员生成邀请码，用户凭邀请码注册账号
- 用户名 + 密码登录
- 角色：ADMIN / USER
- 管理员后台：
  - 生成 / 禁用邀请码
  - 查看用户列表和活跃情况
  - 重置用户密码 / 背景

### 2. 用户背景设置
- 每个用户可以设置自己的背景资料（自由文本）
- 背景会作为系统提示的一部分，影响 AI 输出的视角和风格
- 每次任务可以选择性地临时调整背景

### 3. AI API 配置
- 支持两种 Provider：
  - OpenAI 兼容接口（base_url + api_key + model）
  - Anthropic 兼容接口（base_url + api_key + model）
- API Key 使用 AES-256-GCM 加密存储
- 提供验证按钮，测试 API 是否可用
- 用户可以随时切换模型

### 4. 任务工作流（5 步向导）

#### 步骤 1：任务信息
- 任务名称
- 场景分类
- 需求类别 / 需求名称
- 任务说明（多行文本）
- 背景资料（可临时调整）

#### 步骤 2：测试思路
- AI 基于任务信息生成测试思路
- 可与 AI 对话调整
- 输出结构化的测试思路建议

#### 步骤 3：截图分析
- 两个 Tab：执行过程截图 / 数据看板截图
- 支持多图上传（base64）
- AI 多模态分析，自动识别：
  - 待测模型数量和代号
  - 各模型状态、工具调用次数、耗时等硬指标
- 自动创建 / 更新模型记录
- 可与 AI 对话调整

#### 步骤 4：产物分析
- 按模型分栏展示
- 每个模型支持：
  - 粘贴文本产物
  - 上传文件（PDF / Word / Excel / PPT / 文本 / ZIP）
  - ZIP 自动解压并解析所有文本文件
- 文件自动解析提取文本内容
- 整体 AI 对比分析
- 可与 AI 对话调整

#### 步骤 5：评估报告
- 对每个模型生成结构化评估报告
- 报告包含四个维度：
  1. 产物效果反馈
  2. 综合表现评分（1-10，支持 0.5 分精度）+ 评论
  3. 交付效率评分 + 评论
  4. 产物质量评分 + 评论
- 支持 AI 调整报告（输入修改指令，AI 重写）
- 报告文本方便用户复制粘贴
- 可导出 ZIP 打包所有报告

### 5. 对话系统
- 每个步骤都有独立的 AI 对话侧栏
- 对话历史按步骤隔离
- AI 始终带着任务上下文和用户背景
- 消息持久化存储

### 6. 任务管理
- 任务列表（dashboard）
- 新建 / 删除任务
- 导出任务报告（ZIP）
- 任务状态：DRAFT / IN_PROGRESS / COMPLETED / DELETED

## 技术架构

### 前端
- Next.js 16 (App Router) + TypeScript
- React 19
- Tailwind CSS 4
- 浅色专业风格 UI

### 后端
- Next.js API Routes
- Prisma ORM + PostgreSQL（Neon）
- iron-session 会话管理
- bcryptjs 密码哈希
- AES-256-GCM 加密敏感数据

### AI 集成
- OpenAI SDK（OpenAI 兼容模式）
- 原生 fetch（Anthropic 兼容模式）
- 多模态：OpenAI 兼容模式的 image_url 格式
- 文件解析：mammoth / exceljs / pdf-parse / jszip

### 部署
- 平台：Vercel
- 数据库：Neon PostgreSQL
- 文件存储：当前只存解析后的文本到数据库

## 数据模型

### User
- id, username, passwordHash, role
- background, aiProvider, aiBaseUrl, aiApiKey(encrypted), aiModelName
- createdAt, lastActiveAt

### InviteCode
- id, code, expiresAt, maxUses, usedCount, active
- createdById, createdAt

### Task
- id, userId, title, category, requirementType, requirementName
- description, backgroundUsed
- status, currentStep, deletedAt, deletedBy
- createdAt, updatedAt

### TaskModel
- id, taskId, modelCode, displayName
- hardMetricsJson, processText, screenshotUrls
- createdAt

### ModelArtifact
- id, taskModelId, name, url, textContent
- mimeType, size, parsedText
- createdAt

### ModelReport
- id, taskModelId
- productFeedback
- overallScore, overallComment
- efficiencyScore, efficiencyComment
- qualityScore, qualityComment
- createdAt, updatedAt

### TaskMessage
- id, taskId, role, content, step, modelId
- createdAt

## 部署说明

### 环境变量
- SESSION_SECRET：会话加密密钥（32 字符以上）
- ENCRYPTION_KEY：API Key 加密密钥（32 字符）
- DATABASE_URL：PostgreSQL 连接串（Neon）
- DIRECT_URL：指向同一数据库和 schema 的 PostgreSQL 直连串
- ADMIN_USERNAME：初始管理员用户名
- ADMIN_PASSWORD：初始管理员密码

### Vercel 部署步骤
1. 连接 GitHub 仓库
2. 配置环境变量
3. 配置 Build Command 为 pnpm build。VERCEL_ENV=production 时由仓库脚本初始化空 schema 或应用增量迁移
4. 配置 Install Command: pnpm install
5. 添加 Neon Postgres 集成
6. 首次部署后，向进程注入目标数据库连接及非空的 \`ADMIN_USERNAME\`、\`ADMIN_PASSWORD\`，执行 \`pnpm --silent init:admin\`。同名管理员重跑成功并保留原密码。同名普通用户会使初始化失败，其角色和密码保持原值。手动迁移使用 \`pnpm db:deploy-prod\`。[发布预检与迁移恢复](report-rollout.md)

## 后续规划
- 接入 Vercel Blob 存储原始文件
- 支持更多文件格式解析
- 任务模板功能
- 历史趋势分析
- 多语言支持
`;

fs.writeFileSync('docs/PRD.md', doc);
console.log('PRD.md written, length:', doc.length);
