import { buildDemoReportTask } from '@/lib/demo-evaluation'
import { contentDisposition } from '@/lib/download-filename'
import { buildMarkdownPayload } from '@/lib/markdown-export'

export function GET() {
  const task = buildDemoReportTask()
  return new Response(buildMarkdownPayload(task), {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': contentDisposition(`${task.title}.md`),
    },
  })
}
