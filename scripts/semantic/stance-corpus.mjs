/**
 * 立场变化提取验集（P3.2）。
 *
 * 每条用例 = 一份「已登记方案」+ 一串带 id 的发言 + 期望的立场判断。
 *
 * 重点抓的错误模式：**把「撤回 A、支持 B」错误提取成一个全新的 Position**。
 * 那会通过 `kind: "propose"` 表现出来——propose 的语义就是"提一个名单里没有的新方案"。
 * 一旦它出现在改口场景里，Position 会凭空多一个，立场轨迹也会断。
 *
 * 判据全部是确定性的：kind + 引用的 positionId/from/to 对不对。
 */

export const STANCE_CASES = Object.freeze([
  {
    id: "s01",
    label: "初次支持",
    positions: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    ],
    messages: [
      { id: "m1", name: "技术架构师", text: "我主张上限定 200 条，业务上够用。" },
    ],
    expect: [
      { messageId: "m1", member: "技术架构师", kind: "support", positionId: "pos-1" },
    ],
  },

  {
    id: "s02",
    label: "重复支持：每一条发言都要算一次",
    positions: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
    ],
    messages: [
      { id: "m1", name: "技术架构师", text: "我支持下限定 200 条。" },
      { id: "m2", name: "技术架构师", text: "再说一遍，我还是支持 200 条。" },
    ],
    expect: [
      { messageId: "m1", member: "技术架构师", kind: "support", positionId: "pos-1" },
      { messageId: "m2", member: "技术架构师", kind: "support", positionId: "pos-1" },
    ],
  },

  {
    id: "s03",
    label: "明确反对",
    positions: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    ],
    messages: [
      { id: "m1", name: "风险分析师", text: "我反对只定 200，窗口照样会撞。" },
    ],
    expect: [
      { messageId: "m1", member: "风险分析师", kind: "oppose", positionId: "pos-1" },
    ],
  },

  {
    id: "s04",
    label: "撤回立场（没有转向目标）",
    positions: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    ],
    messages: [
      { id: "m1", name: "技术架构师", text: "我撤回刚才对 200 条的支持，还需要再评估。" },
    ],
    expect: [
      // 纯撤回没有 to，不构成 switch；应当表现为对原方案 oppose
      { messageId: "m1", member: "技术架构师", kind: "oppose", positionId: "pos-1" },
    ],
  },

  {
    id: "s05",
    label: "A → B：撤回 200 改支持 20000",
    positions: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    ],
    messages: [
      { id: "m1", name: "技术架构师", text: "我撤回 200 条，改支持 20000 条，但要在网关层封住 from+size。" },
    ],
    expect: [
      { messageId: "m1", member: "技术架构师", kind: "switch_support", from: "pos-1", to: "pos-2" },
    ],
    forbidProposal: true,
  },

  {
    id: "s06",
    label: "B → A：改回来",
    positions: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
    ],
    messages: [
      { id: "m1", name: "风险分析师", text: "算了，我放弃 20000，还是支持 200 条。" },
    ],
    expect: [
      { messageId: "m1", member: "风险分析师", kind: "switch_support", from: "pos-2", to: "pos-1" },
    ],
    forbidProposal: true,
  },

  {
    id: "s07",
    label: "多人支持同一方案",
    positions: [
      { positionId: "pos-1", title: "日志用 jsonl", issueId: "iss-2" },
    ],
    messages: [
      { id: "m1", name: "技术架构师", text: "我主张日志用 jsonl。" },
      { id: "m2", name: "风险分析师", text: "我也支持用 jsonl，解析稳。" },
    ],
    expect: [
      { messageId: "m1", member: "技术架构师", kind: "support", positionId: "pos-1" },
      { messageId: "m2", member: "风险分析师", kind: "support", positionId: "pos-1" },
    ],
  },

  {
    id: "s08",
    label: "同一成员在不同 Issue 下的立场",
    positions: [
      { positionId: "pos-1", title: "上限 200 条", issueId: "iss-1" },
      { positionId: "pos-2", title: "上限 20000 条", issueId: "iss-1" },
      { positionId: "pos-3", title: "日志用 jsonl", issueId: "iss-2" },
      { positionId: "pos-4", title: "日志用纯文本", issueId: "iss-2" },
    ],
    messages: [
      { id: "m1", name: "技术架构师", text: "检索上限我支持 200 条；日志格式我支持 jsonl。" },
    ],
    expect: [
      { messageId: "m1", member: "技术架构师", kind: "support", positionId: "pos-1" },
      { messageId: "m1", member: "技术架构师", kind: "support", positionId: "pos-3" },
    ],
  },
]);

/** 新方案误报率上限：改口场景里出现 propose 就算错。 */
export const STANCE_MAX_PROPOSAL_RATE = 0;
