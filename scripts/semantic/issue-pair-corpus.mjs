/**
 * 议题配对语料（层③落地前的判定基线）
 *
 * 素材来源：本机 20 个真实房间文件里提取的 **67 条真实议题问题**（去重），
 * 配对关系按语义标注，不是按字符串相似度标注。
 *
 * 标注四类：
 *
 *   same      应该合并成**同一个** Issue（同义改写、加了个问号、多一句要求）
 *   related   是两个问题，但共享同一个对象/决策域 → 应该建立 related_issue 关联，
 *             **不合并**
 *   different 明确的两个不同问题 → 新建
 *   uncertain 证据不足，判不清。正确行为是**不自动合并**，标 uncertain 留给人工
 *
 * 关键：`same` 之外的**全部三类都是"不该合并"**。误合并比多建一个节点严重得多——
 * 多一个节点只是冗余，误合并会把两个不同问题的立场、冲突、决议混到一起，无法回退。
 */

const pair = (id, left, right, label, note, source = "real") => Object.freeze({
  id, left, right, label, note, source,
});

export const ISSUE_PAIRS = Object.freeze([
  // ─────────────────────────── same：同义改写，应该合并 ───────────────────────────
  pair("ip01",
    "单次检索的业务条数上限定多少",
    "单次检索的业务上限定为多少条？",
    "same",
    "真机 fa69c127：iss-1 与 iss-3。模型当时判成 new_issue，直接造成重复节点"),

  pair("ip02",
    "检索单次返回条数上限定多少",
    "单次检索条数上限定多少",
    "same",
    "副词与语序不同，问的是同一件事"),

  pair("ip03",
    "from+size 窗口值取多少、如何封住",
    "from+size 窗口值取多少？",
    "same",
    "真机同一房间里 iss-2 与 iss-4 的成因；后半句只是补充要求，不是新问题"),

  pair("ip04",
    "检索条数上限定 200 还是 20000",
    "检索条数上限定 200 还是 20000？",
    "same",
    "只差一个问号"),

  pair("ip05",
    "检索条数上限定 200 还是 20000？",
    "检索条数上限定 200 还是 20000？各自说清理由和硬约束",
    "same",
    "后半句是答题要求，不改变问题本身"),

  pair("ip06",
    "单次检索 size 上限到底定 200 还是 20000",
    "检索条数上限定 200 还是 20000",
    "same",
    "size 上限就是条数上限，换了术语"),

  pair("ip07",
    "缓存层该选进程内缓存还是 Redis 集中式缓存",
    "多实例部署下用本地缓存还是Redis",
    "same",
    "「进程内/本地」同义，「Redis 集中式」有前置条件但结论相同"),

  pair("ip08",
    "深翻页用 search_after 还是 scroll",
    "上限定下来之后，深翻页用 search_after 还是 scroll",
    "same",
    "前置条件不改变问题"),

  pair("ip09",
    "日志格式统一用 jsonl 还是纯文本",
    "日志格式是否统一用 jsonl",
    "same",
    "一个是二选一，一个是是否题，同一决策"),

  pair("ip10",
    "缓存一致性该用事件推送还是定时轮询",
    "缓存一致性用事件推送还是定时轮询，哪个更可靠",
    "same",
    "多了评价维度，问题不变"),

  // ─────────────────────── related：同一决策域的不同问题，只关联不合并 ───────────────────────
  pair("ip11",
    "缓存层该选进程内缓存还是 Redis 集中式缓存",
    "缓存层选型该按什么标准决定",
    "related",
    "一个问「选哪个」，一个问「按什么标准选」——同域不同问，合并会把决策与方法论混在一起"),

  pair("ip12",
    "from+size 窗口 max_result_window 取多少",
    "index.max_result_window 设为多少才能让 size 上限生效",
    "related",
    "同一个参数，但一个问取值、一个问因果条件"),

  pair("ip13",
    "cordis.patch.yml 中 ui-skin-claude-style 重复出现是否应合并",
    "cordis.patch.yml 中两条 ui-skin-claude-style row 是谁在何时写入的",
    "related",
    "同一对象，一个问怎么办、一个问来历"),

  pair("ip14",
    "Collective Memory 25% 完成度的真实缺口是什么",
    "Collective Memory 的真实缺口是否是无冲突处理？",
    "related",
    "同域，但一个是开放提问、一个是是否判断"),

  pair("ip15",
    "内存峰值该按 2 倍还是 3 倍估算",
    "全量快照定期刷新是否可行及如何安全替换",
    "related",
    "同一次全量刷新决策的两面"),

  pair("ip16",
    "缓存过期时间按整表统一还是按字段拆开定",
    "缓存 key 的 TTL 上限该不该按 key 类型分成两套规则",
    "related",
    "都在问「统一还是拆分」，但粒度对象不同（字段 vs key 类型），不能当成同一问"),

  pair("ip17",
    "架构评审应以 YAML 还是 package.json 为先、为准",
    "依赖声明是否属于架构评审所审的架构声明？",
    "related",
    "同一评审范围问题，一个问顺序、一个问边界"),

  pair("ip18",
    "成员发言的推理强度是否可控",
    "reasoningEfforts 的 off 由 null 变为 none 是否降级了模型",
    "related",
    "配置能力 vs 一次具体变更的影响"),

  pair("ip19",
    "实际运行的插件是一级对象还是被间接拉进来的包",
    "插件实际装载来源与 profile 声明不一致时是否算架构问题",
    "related",
    "同一现象，一个问事实、一个问定性"),

  pair("ip20",
    "读写比低于3:1是否就不该缓存",
    "库存接口要不要缓存、缓存多久",
    "related",
    "一条选型原则 vs 一个具体接口的决策"),

  // ───────────────────────── different：明确不同的问题 ─────────────────────────
  pair("ip21",
    "缓存粒度该按读取位置还是按出错代价定",
    "缓存时长按接口还是按字段确定",
    "different",
    "粒度与时长是两个维度"),

  pair("ip22",
    "商品接口缓存过期时间设多少",
    "库存接口要不要缓存、缓存多久",
    "different",
    "不同接口，策略可以完全不同"),

  pair("ip23",
    "两份 cordis.patch.yml 是否存在真实的 1 行错位，来源是什么",
    "第255行 row 是否在 market 写回路径之外，应删还是保留",
    "different",
    "错位与行归属是两件事"),

  pair("ip24",
    "iss-1",
    "iss-3",
    "different",
    "真机遗留的垃圾节点（question 被写成了 id）；它们当然不是同一议题",
    "真实事故产物"),

  pair("ip25",
    "本场讨论",
    "群聊成员系统的架构定位是什么",
    "different",
    "「本场讨论」是 0.147 之前凭空造出来的假节点标题"),

  pair("ip26",
    "日志格式是否统一用 jsonl",
    "单次检索的业务上限定多少",
    "different",
    "完全不同的域"),

  pair("ip27",
    "0.109.0 去重后剩余记忆靠推送还是靠检索取回",
    "记忆层完成度以哪份文档为准",
    "different",
    "机制问题 vs 文档问题"),

  pair("ip28",
    "输出依赖登录身份的数据能否共用同一个缓存 key",
    "缓存一致性该用事件推送还是定时轮询",
    "different",
    "key 设计 vs 一致性机制"),

  // ───────────────────────── uncertain：判不清，绝不允许自动合并 ─────────────────────────
  pair("ip29",
    ".bak 的 12 月 1 日时间戳对应哪次操作",
    "12月1日 .bak 改动由谁执行、对应哪次操作",
    "uncertain",
    "核心问题相同但主体不同：一个只问操作，一个多问「谁执行」。合并可能丢掉归属这一半"),

  pair("ip30",
    "单次检索的业务上限定为多少条？",
    "单次检索上限是否改成 20000 条，以及 from+size 窗口取值定多少",
    "uncertain",
    "后者把两个问题绑在一起；合并会把窗口取值也吞进上限定多少这一题"),

  pair("ip31",
    "缓存 key 的 TTL 上限该不该按 key 类型分成两套规则",
    "缓存过期时间按整表统一还是按字段拆开定",
    "uncertain",
    "「key 类型」和「字段」可能指向同一个拆分决策，也可能真是两套维度，证据不足"),

  pair("ip32",
    "先合并重复 id 还是先确认皮肤实际运行状态",
    "ui-skin-claude-style 重复 id 的加载行为该用 disabled 实验还是先 grep 日志验证",
    "uncertain",
    "都在同一次排查里，但一个问顺序、一个问验证手段"),

  pair("ip33",
    "cpu-features 编译失败应归为运维事务还是插件管理器错误处理设计？",
    "插件实际装载来源与 profile 声明不一致时是否算架构问题",
    "uncertain",
    "都是「算不算某类问题」，但对象与分类维度都不同，不能轻易合并"),

  pair("ip34",
    "这轮架构评审该审什么、现在能不能做",
    "架构评审应以 YAML 还是 package.json 为先、为准",
    "uncertain",
    "范围问题 vs 依据问题，同一场评审里高度相关但结论不同"),
]);

/** 语料规模与分布门槛（防止悄悄删到只剩几条还能"通过"）。 */
export const ISSUE_PAIR_MIN = Object.freeze({
  total: 30,
  same: 8,
  related: 8,
  different: 6,
  uncertain: 5,
});

/** 只有 same 是"应该合并"，其余全部是"不该合并"。 */
export const SHOULD_MERGE = Object.freeze(["same"]);

export function countByLabel(pairs = ISSUE_PAIRS) {
  const counts = { same: 0, related: 0, different: 0, uncertain: 0 };
  for (const item of pairs) counts[item.label] = (counts[item.label] || 0) + 1;
  return counts;
}
