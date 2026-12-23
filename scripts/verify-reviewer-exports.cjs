// Offline check of the three public reviewer walkthrough cases. Only Node built-ins
// and the files supplied on the command line are used here.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const tasks = [
  ['stock-reorder', '库存补货复核'],
  ['temperature-alert', '冷链温度复核'],
  ['parcel-routing', '包裹重量分流'],
]
const codes = ['A', 'B']

function jsonLine(text, prefix) {
  const lines = text.split('\n').filter(line => line.startsWith(prefix))
  assert.equal(lines.length, 1, `须有一行「${prefix}」`)
  return JSON.parse(lines[0].slice(prefix.length))
}

function scoreQuality(rule, decisions) {
  const compare = {
    '<': (a, b) => a < b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
  }
  assert.ok(Object.hasOwn(compare, rule.operator), '未知的分类规则')
  assert.equal(rule.quality, 'max(1,hits)', '未知的质量算法')
  assert.ok(Array.isArray(rule.inputs) && rule.inputs.length === 10 && rule.inputs.every(Number.isFinite), '需要十个数值输入')
  assert.ok(Number.isFinite(rule.threshold) && typeof rule.yes === 'string' && typeof rule.no === 'string' && rule.yes !== rule.no, '缺少阈值或分类定义')
  assert.ok(Array.isArray(decisions) && decisions.length === rule.inputs.length && decisions.every(value => typeof value === 'string'), '判定序列没有完整覆盖输入')
  const rowIds = rule.inputs.map((_, index) => index + 1)
  const incorrect = rowIds.filter((id, index) => {
    const expected = compare[rule.operator](rule.inputs[index], rule.threshold) ? rule.yes : rule.no
    return decisions[index] !== expected
  })
  const hits = rowIds.length - incorrect.length
  return { hits, incorrect, score: Math.max(1, hits), points: rowIds.map(id => incorrect.includes(id) ? 0 : 1) }
}

function scoreEfficiency(rule, batches) {
  assert.equal(rule.efficiency, '11-batches', '未知的效率算法')
  assert.ok(Array.isArray(rule.inputs) && rule.inputs.length === 10, '缺少待处理的十个输入')
  assert.ok(Array.isArray(batches) && batches.length && batches.every(batch => Array.isArray(batch) && batch.length), '缺少非空批次')
  assert.deepEqual(batches.flat().sort((a, b) => a - b), rule.inputs.map((_, index) => index + 1), '各非空批次应恰好覆盖全部输入行一次')
  return { count: batches.length, score: 11 - batches.length }
}

function scoreOverall(rule, quality, efficiency) {
  assert.equal(rule.overall, 'round((quality+efficiency)/2)', '未知的综合算法或取整方式')
  assert.deepEqual(rule.caps, [], '额外封顶缺失或本工具无法解释')
  return Math.round((quality + efficiency) / 2)
}

function markdownReport(markdown, title, description, models) {
  const [intro, overview, ...sections] = markdown.split(/^## /m)
  assert.ok(intro.startsWith(`# ${title}\n\n${description}\n\n> 导出时间：`), '标题或题目说明不一致')
  assert.ok(overview?.startsWith('评分概览\n'), '缺少评分概览')
  assert.equal(sections.length, models.length, '详情的模型数量不符')
  const rows = overview.split('\n').filter(line => /^\| (?!模型 \||--- \|)/.test(line))
  assert.equal(rows.length, models.length, '概览的模型数量不符')
  const result = new Map()
  for (const { modelCode, displayName } of models) {
    const title = displayName || modelCode
    const matching = sections.filter(section => section.startsWith(title + '\n'))
    assert.equal(matching.length, 1, `缺少或重复模型 ${modelCode}`)
    const [head, ...modules] = matching[0].trimEnd().replace(/\n---$/, '').split(/^### /m)
    const provenance = head.match(/^> 采用版本：(.*?) · 导出时最新版本：(.*?) · 来源：(.*?) · 基于版本：(.*?)$/m)
    assert.ok(provenance, '缺少版本来源')
    const overall = head.match(/^\*\*综合评分：(\d+(?:\.\d+)?) \/ 10\*\*$/m)
    assert.ok(overall, '缺少综合评分')
    const fields = { overallScore: Number(overall[1]) }
    const labels = { '产物效果反馈': 'productFeedback', '综合评价': 'overallComment', '轨迹分析': 'trajectoryAnalysis', '验证说明': 'verificationSummary' }
    for (const module of modules) {
      const end = module.indexOf('\n')
      const label = module.slice(0, end)
      const body = module.slice(end + 1).trim()
      const scored = label.match(/^(交付效率|产物质量)（(\d+(?:\.\d+)?) \/ 10）$/)
      if (scored) {
        const key = scored[1] === '交付效率' ? 'efficiency' : 'quality'
        assert.ok(!Object.hasOwn(fields, key + 'Score'), '重复评分模块')
        fields[key + 'Score'] = Number(scored[2])
        fields[key + 'Comment'] = body
      } else {
        assert.ok(Object.hasOwn(labels, label) && !Object.hasOwn(fields, labels[label]), '未知或重复的报告模块')
        fields[labels[label]] = body
      }
    }
    assert.ok(rows.includes(`| ${modelCode} | ${fields.overallScore} | ${fields.efficiencyScore} | ${fields.qualityScore} |`), '概览与详细评分不一致')
    result.set(modelCode, { fields, provenance: provenance.slice(1) })
  }
  return result
}

function verify(directory) {
  const taskIds = new Set()
  const details = []
  for (const [slug, title] of tasks) {
    try {
      const read = file => readFileSync(join(directory, slug, file), 'utf8').replace(/\r\n/g, '\n')
      const { task, models } = JSON.parse(read('latest.json'))
      assert.equal(task.title, title, '任务不符')
      assert.ok(typeof task.id === 'string' && task.id && !taskIds.has(task.id), '任务 ID 缺失或重复')
      taskIds.add(task.id)
      assert.deepEqual(models.map(model => model.modelCode).sort(), codes, '每题应包含两个匿名模型 A、B')
      const rule = jsonLine(task.description, '核验规则：')
      const current = markdownReport(read('latest.md'), title, task.description, models)
      for (const model of models) {
        const code = model.modelCode
        const { fields, provenance } = current.get(code)
        const report = model.report
        assert.ok(report, `缺少 ${code} 号报告`)
        for (const key of ['productFeedback', 'efficiencyComment', 'qualityComment', 'overallComment', 'trajectoryAnalysis', 'verificationSummary']) {
          assert.equal(fields[key] ?? '', report[key] ?? '', `${code} 的 Markdown 与 JSON 的 ${key} 不一致`)
        }
        const answer = read(code + '.txt')
        const decisions = jsonLine(answer, '判定序列：')
        const batches = jsonLine(answer, '分批记录：')
        assert.deepEqual(jsonLine(fields.qualityComment, '判定序列：'), decisions, `${code} 质量评语与下载原答不符`)
        assert.deepEqual(jsonLine(fields.efficiencyComment, '分批记录：'), batches, `${code} 效率评语与下载原答不符`)
        const { score: qualityScore, hits, incorrect } = scoreQuality(rule, decisions)
        const { score: efficiencyScore } = scoreEfficiency(rule, batches)
        const scores = { qualityScore, efficiencyScore, overallScore: scoreOverall(rule, qualityScore, efficiencyScore) }
        for (const [key, score] of Object.entries(scores)) {
          assert.equal(report[key], score, `${code} 的 JSON ${key} 复算不符`)
          assert.equal(fields[key], score, `${code} 的 Markdown ${key} 复算不符`)
        }
        const revised = slug === 'temperature-alert' && code === 'B'
        assert.deepEqual(provenance, revised ? ['v2', 'v2', '人工修订', 'v1'] : ['v1', 'v1', '人工初评', '未知'])
        if (revised) {
          const previous = markdownReport(read('historical.md'), title, task.description, [model]).get(code)
          assert.deepEqual(previous.provenance, ['v1', 'v2', '人工初评', '未知'])
          const { qualityComment, ...unchanged } = fields
          const { qualityComment: formerComment, ...oldFields } = previous.fields
          assert.deepEqual(unchanged, oldFields, '历史版除质量评语外还有正文或评分变化')
          assert.notEqual(qualityComment, formerComment, '缺少预期的单字段修订')
          assert.deepEqual(jsonLine(formerComment, '判定序列：'), decisions, '历史评语的判定序列与交接原答不符')
          const citedRows = Array.from(qualityComment.matchAll(/第\s*(\d+)\s*行/g), match => Number(match[1]))
          assert.deepEqual(citedRows, incorrect, '修订评语列出的误判行与原答复算不符')
        }
        details.push(`${title} ${code} ${provenance[0]} | 命中 ${hits}/10 | 误判行 ${incorrect.join('、') || '无'} | 批次 ${batches.length} | 质量 ${scores.qualityScore}、效率 ${scores.efficiencyScore}、综合 ${scores.overallScore}`)
      }
    } catch (error) {
      throw new Error(`${slug} 核验失败：${error.message}`)
    }
  }
  console.log(details.join('\n'))
  console.log('三份任务、六份原答通过复算。冷链 B 的 v1 和 v2 仅质量评语不同，评分一致。')
  console.log('核验依据为导出题意和下载的合成原答。工件无法证明作者身份、真实运行耗时或独立验收结果。')
}

// Missing evidence is a finding in single-file mode, not a reason to fill in a
// score from the report's stored total. Calculate each supported component alone.
function inspectJson(file) {
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  const { task, models } = payload
  assert.ok(task && Array.isArray(models), '不是任务 JSON 导出')
  const rubricKeys = ['rubric', 'evaluationRubric', 'rubricSnapshot']
  const nativeRubricPresent = rubricKeys.some(key => task[key] != null || payload[key] != null)
  console.log(`单文件核验：${task.title}\n原生 rubric 维度、权重和封顶条件：${nativeRubricPresent ? '发现 rubric 字段，本工具未实现其规则解释' : '此文件无 rubric 字段'}，原生建议分不可复算。`)
  console.log('本题另附的人工核对规则以导出时任务说明为准。此文件无法证明评分时的说明相同或已冻结，也不能验证评语摘录与原始附件一致。')
  function attempt(action) {
    try { return { value: action() } } catch (error) { return { error: error.message.split('\n')[0] } }
  }
  const rule = attempt(() => jsonLine(task.description ?? '', '核验规则：'))
  for (const { modelCode, report } of models) {
    console.log(`\n${modelCode}`)
    if (!report) { console.log('没有报告，各项不可复算。'); continue }
    const present = keys => keys.filter(key => report[key] != null)
    const nativeItems = present(['dimensionScores', 'rubricScores', 'itemScores'])
    console.log('原生逐项评分：' + (nativeItems.length ? `存在 ${nativeItems.join('、')} 字段，尚未核实其适用规则` : '未导出'))
    const versions = present(['version', 'source', 'latestVersion', 'parentVersion', 'parentReportId'])
    console.log('版本：' + (versions.length ? `附有 ${versions.join('、')} 字段，单个快照不能独立证明历史关系` : '无版本、来源和父链字段，无法由 JSON 确认采用版、最新版本或父子关系。正式 Markdown 另列版本，单文件核验未读取它。'))
    const calculate = action => rule.error ? { error: rule.error } : attempt(() => action(rule.value))
    const quality = calculate(spec => scoreQuality(spec, jsonLine(report.qualityComment ?? '', '判定序列：')))
    const efficiency = calculate(spec => scoreEfficiency(spec, jsonLine(report.efficiencyComment ?? '', '分批记录：')))
    const overall = calculate(spec => {
      if (!quality.value || !efficiency.value) throw new Error('组成分项不可复算')
      return { score: scoreOverall(spec, quality.value.score, efficiency.value.score) }
    })
    if (quality.value) console.log(`按题意重算的逐行得分：${quality.value.points.join('、')}；命中 ${quality.value.hits}/10，质量最低 1 分。`)
    if (efficiency.value) console.log(`分批记录覆盖每行一次，${efficiency.value.count} 个非空批次，效率为 11 减批次数。`)
    if (overall.value) console.log('本题规则为两项建议分的算术平均值四舍五入，明确无额外封顶。')
    function comparison(label, result, stored) {
      const recorded = Number.isFinite(stored) ? stored : '未知'
      if (result.error) return `${label}：不可复算（${result.error}），报告记录 ${recorded}`
      const finding = recorded === '未知' ? '记录不足，无法比较' : recorded === result.value.score ? '一致' : '与规则结果不一致，差异原因无法反推'
      return `${label}：规则建议 ${result.value.score}，报告记录 ${recorded}（${finding}）`
    }
    console.log(comparison('质量', quality, report.qualityScore))
    console.log(comparison('效率', efficiency, report.efficiencyScore))
    console.log(comparison('综合', overall, report.overallScore))
  }
  console.log('\n显示分只用于比较。人工结论、是否覆盖建议及修改原因均不能单凭分数推断。')
}

try {
  const args = process.argv.slice(2)
  if (args.length === 2 && args[0] === '--json') inspectJson(args[1])
  else if (args.length === 1 && args[0] !== '--json') verify(args[0])
  else throw new Error('用法：node scripts/verify-reviewer-exports.cjs <导出目录> 或 --json <单个导出.json>')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
