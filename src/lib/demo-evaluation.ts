const previousRevenue = 100
const currentRevenue = 125
const increase = currentRevenue - previousRevenue
const expectedPercent = increase / previousRevenue * 100

export const demoQuestion = `上期收入为 ${previousRevenue}，本期收入为 ${currentRevenue}。请列出收入增量和上期收入，用这两个数计算增长率，并使用百分比表示。`

type GrowthAnswer = {
  calculation?: { increase: number; base: number }
  value?: number
  unit?: string
  note?: string
}

type DemoSubmission = { modelCode: string; answer: GrowthAnswer }

const submissions: DemoSubmission[] = [
  { modelCode: 'A', answer: { calculation: { increase: 25, base: 100 }, value: 25, unit: '%' } },
  { modelCode: 'B', answer: { calculation: { increase: 125, base: 100 }, value: 125, unit: '%' } },
  { modelCode: 'C', answer: { note: '我已经完成计算，结果符合要求。' } },
]

type Judgment = {
  status: '符合要求' | '发现错误' | '证据不足'
  evidence: string
}

// This fixture checks explicitly submitted fields for this question only.
export function evaluateGrowthAnswer({ calculation, value, unit }: GrowthAnswer): Judgment {
  if (unit !== undefined && unit !== '%') {
    return { status: '发现错误', evidence: `提交的单位是“${unit}”，题目要求使用百分比。` }
  }
  if (unit === '%' && value !== undefined && value !== expectedPercent) {
    return { status: '发现错误', evidence: `提交结果为 ${value}%，参考结果为 ${expectedPercent}%，相差 ${Math.abs(value - expectedPercent)} 个百分点。` }
  }
  if (calculation && (calculation.increase !== increase || calculation.base !== previousRevenue)) {
    return { status: '发现错误', evidence: `算式中的增量为 ${calculation.increase}，基数为 ${calculation.base}。两期收入相减得到 ${increase}，上期收入为 ${previousRevenue}。` }
  }
  const missing: string[] = []
  if (!calculation) missing.push('计算过程')
  if (value === undefined) missing.push('数值')
  if (unit === undefined) missing.push('百分比单位')
  if (missing.length) {
    return { status: '证据不足', evidence: `提交中缺少${missing.join('、')}。` }
  }
  return { status: '符合要求', evidence: `收入增量为 ${currentRevenue} − ${previousRevenue} = ${increase}。以 ${previousRevenue} 为基数，核算结果 ${expectedPercent}% 与提交结果一致。` }
}

function formatAnswer({ calculation, value, unit, note }: GrowthAnswer): string {
  const parts = []
  if (calculation) parts.push(`收入增量 ${calculation.increase}，上期收入 ${calculation.base}，算式为 ${calculation.increase} ÷ ${calculation.base} × 100。`)
  if (value !== undefined) parts.push(`增长率为 ${value}${unit ?? ''}。`)
  if (note) parts.push(note)
  return parts.join(' ')
}

export function getDemoCases() {
  return submissions.map(({ modelCode, answer }) => ({
    modelCode,
    displayName: `示例模型 ${modelCode}`,
    answer: formatAnswer(answer),
    ...evaluateGrowthAnswer(answer),
  }))
}

export function buildDemoReportTask() {
  return {
    title: '收入增长率合成评估报告',
    description: `${demoQuestion}\n\n本报告核对三份合成回答提供的计算过程、结果和单位。综合、效率和质量均未评分。`,
    models: getDemoCases().map(({ modelCode, displayName, answer, status, evidence }) => ({
      modelCode,
      displayName,
      reports: [{
        overallComment: status,
        qualityComment: `原回答：${answer}\n\n核验依据：${evidence}`,
        verificationSummary: '仅核对合成文本中的计算过程、结果和单位。未上传验收截图。',
        productFeedback: null,
        trajectoryAnalysis: null,
        efficiencyComment: null,
        overallScore: null,
        qualityScore: null,
        efficiencyScore: null,
      }],
    })),
  }
}
