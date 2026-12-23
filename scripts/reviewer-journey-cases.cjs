// Public, synthetic inputs for the manual reviewer walkthrough.
// The external verifier does not import this file.
function candidate(code, decisions, batches, scores) {
  const decisionLine = '判定序列：' + JSON.stringify(decisions.split(' '))
  const batchLine = '分批记录：' + JSON.stringify(batches)
  const [qualityScore, efficiencyScore, overallScore] = scores
  return {
    code,
    answer: [decisionLine, batchLine].join('\n'),
    initial: {
      productFeedback: '未上传产物效果截图，暂无法填写产物效果反馈。',
      qualityScore,
      efficiencyScore,
      overallScore,
      qualityComment: decisionLine + '\n已按输入顺序逐项核对分类。',
      efficiencyComment: batchLine + '\n按提交记录中的批次数计分。',
      overallComment: '按本题质量与效率的算术平均值四舍五入。',
      trajectoryAnalysis: '未提供轨迹截图。',
    },
  }
}

const twoBatches = [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10]]
const threeBatches = [[1, 2, 3, 4], [5, 6, 7], [8, 9, 10]]
const fourBatches = [[1, 2], [3, 4, 5], [6, 7], [8, 9, 10]]

function scenario(slug, title, instruction, inputs, operator, threshold, yes, no, models) {
  const rule = {
    inputs, operator, threshold, yes, no,
    quality: 'max(1,hits)', efficiency: '11-batches', overall: 'round((quality+efficiency)/2)', caps: [],
  }
  return {
    slug, title, models,
    prompt: [
      instruction,
      '从第 1 行到第 10 行依次提交判定，并列出每个处理批次的行号。每行恰好处理一次。',
      '本题人工核对规则：每行分类正确得 1 分，错误得 0 分。质量为命中行数，最低 1 分。效率为 11 减去非空批次数。综合为两者的算术平均值四舍五入。本题没有额外封顶。',
      '核验规则：' + JSON.stringify(rule),
    ].join('\n'),
    background: '所有读数、回答和批次均为合成数据。批次用于练习核对记录，不表示真实模型执行时间。',
  }
}

const stock = scenario('stock-reorder', '库存补货复核', '库存低于 10 件须补货，其他维持。',
  [3, 8, 10, 11, 0, 15, 4, 9, 12, 7], '<', 10, '补货', '维持', [
    candidate('A', '补货 补货 维持 维持 补货 维持 补货 补货 维持 补货', twoBatches, [10, 9, 10]),
    candidate('B', '补货 补货 补货 维持 补货 维持 维持 补货 维持 维持', fourBatches, [7, 7, 7]),
  ])
const temperature = scenario('temperature-alert', '冷链温度复核', '温度达到或超过 8 度时告警，其他正常。',
  [2, 7, 8, 3, 9, 11, 1, 6, 12, 5], '>=', 8, '告警', '正常', [
    candidate('A', '正常 正常 告警 正常 告警 正常 正常 正常 告警 正常', twoBatches, [9, 9, 9]),
    candidate('B', '正常 正常 正常 正常 告警 告警 正常 告警 告警 正常', threeBatches, [8, 8, 8]),
  ])
temperature.revision = {
  code: 'B',
  qualityComment: temperature.models[1].initial.qualityComment.split('\n')[0]
    + '\n第 3 行为 8 度，达到告警线；第 8 行为 6 度，应为正常。这两项误判解释了质量扣分。',
}
const parcels = scenario('parcel-routing', '包裹重量分流', '包裹重量超过 2000 克走大件通道，其他走标准通道。',
  [500, 1300, 2000, 1700, 1999, 2001, 2500, 120, 2100, 800], '>', 2000, '大件', '标准', [
    candidate('A', '标准 标准 大件 标准 标准 大件 大件 标准 大件 标准', fourBatches, [9, 7, 8]),
    candidate('B', '标准 标准 标准 标准 标准 大件 大件 标准 大件 标准', twoBatches, [10, 9, 10]),
  ])

module.exports = { cases: [stock, temperature, parcels] }
