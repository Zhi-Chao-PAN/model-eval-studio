// Node 22.18+ can load these TypeScript modules directly from a clean clone.
const { buildDemoReportTask } = require('../src/lib/demo-evaluation.ts')
const { buildMarkdownPayload } = require('../src/lib/markdown-export.ts')

process.stdout.write(buildMarkdownPayload(buildDemoReportTask()))
