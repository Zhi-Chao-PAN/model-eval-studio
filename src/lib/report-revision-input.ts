import { z } from 'zod'

function requiredText(label: string) {
  return z.string({ error: `${label}必须是文本` }).refine(text => text.trim().length > 0, `${label}不能为空`)
}

// The form sends only changed fields. Metadata such as the parent and editor comes from the route.
export const manualRevisionInput = z.object({
  productFeedback: requiredText('产物效果反馈'),
  overallComment: requiredText('综合评语'),
  efficiencyComment: requiredText('效率评语'),
  qualityComment: requiredText('质量评语'),
  overallScore: z.number({ error: '综合评分必须是有限数字' }),
  efficiencyScore: z.number({ error: '交付效率评分必须是有限数字' }),
  qualityScore: z.number({ error: '产物质量评分必须是有限数字' }),
  trajectoryAnalysis: z.string({ error: '轨迹分析必须是文本' }).nullable()
    .transform(text => text?.trim() ? text : '未提供轨迹截图。'),
  editNote: z.string({ error: '修订说明必须是文本' }).nullable()
    .transform(text => text?.trim().slice(0, 500) || undefined),
  overrideReason: z.string({ error: '综合分调整理由必须是文本' }).trim(),
}).partial()
