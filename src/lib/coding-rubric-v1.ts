import type { RubricData, RubricDimension } from './rubric-templates'

// Published scoring contract. A change to these criteria requires a new rule version.
const CODING_DIMENSIONS: RubricDimension[] = [
  {
    key: 'requirementCompletion',
    label: '需求完成度',
    weight: 5,
    description: '决定「能不能用」——核心需求是否满足、主流程是否顺畅、边界场景是否覆盖',
    scoreRange: [0, 5],
    scoreGuide: {
      '5': '核心需求全部满足；主流程顺畅；边界/异常场景也基本覆盖；交付可直接用',
      '4': '核心需求满足；有少量非关键缺口或小 Bug，但不影响主流程',
      '3': '主流程勉强跑通；缺关键细节/验收点；需要手动补救才能用',
      '2': '只完成一部分；核心验收点没过或经常出错',
      '1': '接近跑偏；和需求匹配度很低',
      '0': '未交付有效结果/不可运行/完全不相关',
    },
  },
  {
    key: 'codeQuality',
    label: '代码质量',
    weight: 3,
    description: '决定「敢不敢合、好不好维护」——结构清晰、改动克制、命名合理、无安全/性能坑',
    scoreRange: [0, 3],
    scoreGuide: {
      '3': '结构清晰；改动克制；命名/边界处理合理；无明显安全/性能坑；有必要的测试或自检手段',
      '2': '整体可维护；有些瑕疵（重复、轻微坏味道、类型/异常处理一般），但风险可控',
      '1': '能用但明显脆弱（硬编码、耦合重、缺关键校验、潜在回归点多）',
      '0': '明显不安全/高风险/不可维护',
    },
  },
  {
    key: 'trajectoryQuality',
    label: '轨迹质量',
    weight: 2,
    description: '决定「过程是否可信、可复用、可协作」——步骤可复现、解释取舍、工具有效、有验证闭环',
    scoreRange: [0, 2],
    scoreGuide: {
      '2': '步骤可复现；会先澄清关键不确定点；解释取舍；工具/命令使用克制且安全；有验证闭环',
      '1': '过程基本顺；但有跳步、解释不足、偶尔走弯路或验证不充分',
      '0': '过程混乱或不可信（编造结果、未验证却宣称完成、反复无效尝试、忽略关键风险/约束）',
    },
  },
]

const CODING_FORMULA =
  '综合评分 = 需求完成度 + 代码质量 + 轨迹质量（满分 10 分）。' +
  '封顶规则：核心需求未完成不超过 6 分，结果不可运行/无法验证且无修复指引不超过 4 分，明显跑题不超过 2 分。'

export const CODING_RUBRIC_V1: RubricData = {
  templateType: 'CODING',
  dimensions: CODING_DIMENSIONS,
  overallFormula: CODING_FORMULA,
}
