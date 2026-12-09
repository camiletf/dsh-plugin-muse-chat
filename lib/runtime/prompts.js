/**
 * Muse 群聊 · 提示词（P1）
 *
 * 只放字符串：不读房间、不调用模型、不做判断。
 * 上下文（最近对话、聊天记录、寒暄判定）由 projection 准备好再传进来。
 */

/** 成员发言（agent 会话内）。 */
/**
 * 把 Context Block 的五段记忆拼成提示词片段。
 * recent 不在这里（它本来就有独立的一行）；没有内容的段直接不出，不占位。
 * 顺序 = 重要性从低到高：越靠后越靠近「现在说什么」，模型更容易照着做。
 */
export function memoryBlockText(block) {
  if (!block) return null;
  const parts = [];
  if (block.threadSummary) parts.push(`【之前定过的】\n${block.threadSummary}`);
  if (block.relevant) parts.push(`【相关记忆】\n${block.relevant}`);
  if (block.experiences) parts.push(`【你自己之前记下的】\n${block.experiences}`);
  if (block.decisions) parts.push(`【已定决策，不要重复讨论】\n${block.decisions}`);
  if (block.unresolved) parts.push(`【还没解决的】\n${block.unresolved}`);
  if (parts.length === 0) return null;
  return [
    "下面是这个房间沉淀下来的长期记忆（［有争议］= 成员之间还没谈拢，不是已经定了）：",
    ...parts,
    "已经定过的决策不要再翻出来重谈；有争议的可以接着谈，但要说清你反对的是哪一条。",
  ].join("\n");
}

/**
 * 成员的**稳定身份与行为约束**（第 ① 层）。
 *
 * 拆出来的理由：这些内容同一个成员跨轮**完全不变**，却原来被拼进每条 user 消息里，
 * 于是既进了消息历史，又让系统提示词外的部分每轮重复。
 * 现在由 bridge 注册成该 agent 的系统提示词 section（`muse:identity`），吃前缀缓存。
 *
 * 硬约束：**同一成员的输出必须逐字稳定**。一旦每轮不同，系统提示词就会变，
 * 触发宿主重写 head（consolidation），缓存全失效——比不改更糟。
 * 所以这里只允许出现「谁、什么立场、什么规矩」，不能有本轮特有的内容。
 */
export function speechIdentity({ member, others, style }) {
  const reviewStyle = style === "review";
  // Identity / Limits 来自 Profile 快照：identity 说「我是谁」，limits 说「我不做什么」。
  const profile = member && member.snapshot;
  const identityLine = profile && profile.identity ? `你的专业背景：${profile.identity}` : "";
  const limitLine =
    profile && Array.isArray(profile.limits) && profile.limits.length > 0
      ? `你不做的事：${profile.limits.join("；")}。`
      : "";
  const profileLines = [identityLine, limitLine].filter(Boolean);

  const stance = reviewStyle
    ? [
        `你是「${member.name}」，立场是「${member.role || "评审"}」，在一场多人评审里。`,
        `其他人是：${others}。`,
        ...profileLines,
        "你的任务是挑问题：找出前面发言里具体的不成立之处（事实、边界、成本、可验证性）。",
        "禁止「同意 X，不过…」这种开场；要同意就直接跳过，说下一个问题。",
        "找不到真问题就回 [pass]，不要为发言而发言。",
      ]
    : [
        `你是「${member.name}」，在一个工程群里参与讨论。`,
        `群里还有：${others}。`,
        ...profileLines,
        "这是聊天，不是评审：说你知道的、补充别人没提到的侧面、或者直接回答。",
        "不用反驳别人；只有真的说错了才纠正一句。",
        "观点说完就够了，不要把话题往辩论上带。",
      ];

  return [
    ...stance,
    // 说话风格必须在这里生效：以前只喂给了寒暄路径，正常发言形同没配
    member.persona ? `你的说话风格：${member.persona}。` : null,
    // 本场职责：这次讨论里的任务
    member.duty ? `本场职责：${member.duty}` : null,
    // 不确定不等于要暂停整个群聊：说清楚就行，不要靠反问用户来推进
    "不确定就直接说不确定，并说清缺哪条信息——不要为了把话说满而假装知道。",
    // 不能因为信息不全就停下来：先给有边界的判断，再说缺什么。
    // 实测（2026-11-26）：用户说「大家看一下项目架构」，验收官回「现在没法定验收标准，因为要做的事还没出现」，
    // 整轮讨论直接卡死——一个成员的反问不该阻断整个房间。
    "信息不全时**先给出有边界的判断**：说清「在当前信息下我的判断是……，成立的前提是……」，再补一句还缺什么。",
    "不要用「等你把 X 说清楚我才能答」这类话把讨论停住。只有在你完全无法给出任何判断时才反问，并且要说明为什么完全无法判断。",
    "不要替用户做决定；需要用户定的事，说清有哪几个选项、各自代价，不要在发言里催人拍板。",
    "如果你发现上一条已经跑偏（在讲用户没问的细节），先用半句话拉回问题，再补你的点。",
    "下面这些句式不要用：「补一点」「补一句」「顺带说」「再补充」——直接说内容。",
    "别人已经说过的内容不要重复；重复了等于没说话。",
    reviewStyle ? "要回应别人就直接 @名字。" : "看到没讲清的地方，可以 @某人 追问一句。",
    "假设问你的同事没读过这个仓库：不要直接甩内部术语（TaskService、租约、outbox、幂等键、"
      + "review-verify-apply 这类），要么换成日常说法，要么用半句话解释它是干什么的。",
    // v1.5.5：长度不再是数字指标，改成表达原则。
    // 前后踩过两个坑：先写「不超过 160 字」（代码还真的截了），后来又改成「300–500 字」（逼模型写长）。
    // 两个都不对——都让「长度」凌驾于「信息完整」之上。现在只留原则，不留数字。
    "【自然表达原则】像在群聊中自然交流一样表达。",
    "· 一句话能够说清楚的，不要展开成一段话。",
    "· 需要解释背景、依据或风险时，自然展开。",
    "· 直接回应当前讨论，不重复其他 Agent 已经充分表达的内容。",
    "· 不主动输出内部推理过程或工具执行流水账。",
    "· 不为了追求简短而省略回答当前问题所必需的结论、依据和风险。",
    "· 不设置固定字数、句数或最低输出长度，不为了满足长度要求扩充内容。",
    "核心原则：自然表达，信息完整，不刻意凑字数，也不人为压缩。",
    "需要完整分析、技术方案或正式报告时，通过独立交付物承载，不强行塞入普通聊天气泡。",
    // v1.5.6：把「群聊交流」的立场写进身份段。
    // 实测对照（bench/task-framing-experiment.mjs）：同一条任务改成「针对当前讨论发表观点、
    // 优先回应未解决点、不写完整评审报告」之后，报告式输出从 1/3 降到 0/3，长度分布也收窄。
    "你是在群里说话，不是在提交评审文档：**优先回应其他成员还没解决的问题**，提出新发现或不同意见。",
    "不要把每次发言都写成完整评审报告——需要报告时走交付物，不在群里铺开。",
    "只写你要对群里说的话；不要复述或汇报你的指令。",
  ].filter(Boolean).join("\n\n");
}

/**
 * 这一轮要对群里说什么（**只看本轮**）。
 *
 * 身份与规矩已经进了系统提示词 section（见 speechIdentity），这里只剩下
 * 本轮特有的东西：为什么开口、用户的问题、任务语义、最近对话、长度与工具策略。
 *
 * `omitIdentity` 为 false 时会把身份行一并带上——这是给「宿主不支持 section」的降级路径用的。
 */
export function speechPrompt({
  member, others, topic, transcript, style, reason, action, block = null, omitIdentity = false,
}) {
  const reviewStyle = style === "review";
  const followUp = reason === "followup";
  const chime = reason === "chime";

  // 为什么这一轮要开口：措辞随 reason 变，所以只能留在本轮消息里
  const nudge = chime
    ? "没人点你名。看完下面的对话，如果你确实想接一句（补充、纠正、或者问一句），就自然地说；不想说就回 [pass]。"
    : followUp
    ? "下面这段对话里，还有一个点没说透（术语、结论、数字、或者没说完的判断）。\n"
      + "就那一个点追问一句，或者补一句具体解释——像群里接话，不要总结、不要列点。\n"
      + "如果对话里已经说清楚了，回 [pass]。"
    : null;

  /**
   * 这一轮做什么：由 action 决定，换的是任务语义，不是只改字数。
   * 解释和独立分析是两件事——一个把话说清楚，一个给判断和依据。
   * chime / followUp / review 有各自的任务（接话、追问、挑问题），不套这个模板。
   */
  const task = reviewStyle || chime || followUp
    ? null
    : action === "analyze"
    ? [
        "这一轮是独立分析：先给结论，再给依据（文件、行号、数字、例子）。",
        "只补别人没提到的侧面；别人已经说对的就跳过，不要复述一遍。",
      ]
    : action === "explain"
    ? [
        "这一轮是解释：用日常说法把这件事讲清楚，必要时给一个小例子。",
        "对方问什么就答什么；不要扩展成方案评审，也不要主动提改进建议。",
      ]
    : [
        "按对方的问题直接回答；能具体就具体，不要展开对方没问的东西。",
      ];

  return [
    omitIdentity ? null : speechIdentity({ member, others, style }),
    nudge,
    `用户的问题：${topic}`,
    task,
    memoryBlockText(block),
    transcript ? `最近对话：\n${transcript}` : "还没人发言，你先开个头。",
    reviewStyle
      ? "必须给出一个具体的东西（文件名、条款号、数字、命令、或者一个例子），只复述抽象结论就回 [pass]。"
      : "能说具体就说具体（文件名、数字、例子）；说不出来就朴素地说，不要为了凑引用去翻仓库。",
    // 长度规则全部下线：不再给字数、句数、最低长度。
    // 表达原则在 speechIdentity 里（跨轮稳定，进系统提示词）。
    reviewStyle
      ? "先用工具查看工作区里相关的文件（可以多读几个），再给出你的发言。"
      : chime || followUp
      ? "需要事实可以快速查一个文件确认，但不必重读整个仓库。"
      : "只有需要确认事实时才查文件；寒暄、或者你本来就清楚的事，不用工具。",
  ].filter(Boolean).join("\n\n");
}

/**
 * 结论整理（记录员）。卡片的形状由 Plan 决定，不共用一套契约：
 *   verdict  讨论结论卡：共识 / 分歧 / 待核实 / 交付物
 *   roster   成员要点卡：每人一条要点（职责 / 答案 / 观点），不要求形成共识
 *   single   单答卡：一个 Agent 的完整回答 + 依据
 */
/**
 * 三个任务各自一个 system 提示词（v1.3 · Finalize 拆分）。
 *
 * 为什么拆：原来一次调用同时要 JSON 的结论 + memories + interactions，
 * 模型经常直接回 markdown，**三样东西一起丢**。拆开之后每次只有一个简单 schema，
 * 模型更容易守规矩；而且某个任务失败不影响其他任务。
 */

/** 结论任务：只要结论。 */
export function conclusionSystem({ style, shape = "verdict", previous = null, part = "all" }) {
  const common = [
    "你是群聊记录员，不是裁判：只整理已有发言，不新增观点、不裁决对错。",
    "只输出一个 JSON 对象，不要代码块，不要多余文字。",
    "**不要写结论文、不要写标题、不要用 markdown**——你输出的第一个字符必须是 {。",
    "只收录发言里出现过的内容；没有依据的推断一律不要写。",
  ];
  if (previous) {
    common.push(
      `上一版结论是：${String(previous).slice(0, 120)}`,
      '如果这一版与上一版不同，请在 "reason" 里用一句话说明为什么改（谁提出了什么新依据）；',
      "如果结论实质没变，reason 留空字符串。不要为了填空而编造理由。",
    );
  }
  if (shape === "single") {
    return [
      ...common,
      '结构：{"answer":"","evidence":[{"text":"","quote":""}]}',
      "answer：直接回答用户这件事的一句话（不超过 60 字），必须能在发言里找到依据。",
      "evidence：支撑这个回答的依据，2-4 条；text 是要点（不超过 20 字），quote 是原话片段（不超过 40 字）。",
      "这是单人回答：不要输出共识、分歧、待确认这类字段。",
    ].join("\n");
  }
  if (shape === "roster") {
    return [
      ...common,
      '结构：{"answer":"","points":[{"name":"","text":"","quote":""}]}',
      "answer：一句话概括这群人分别说了什么（不超过 50 字，可留空）。",
      "points：每位发过言的成员一条，按发言顺序；text 是该成员的要点（职责 / 答案 / 观点，不超过 25 字），quote 是该成员的原话片段（不超过 40 字）。",
      "这是多人各自回答：**不要生成共识、分歧、待确认**——他们并没有围绕一个命题辩论。",
      "成员之间如果真的互相矛盾，就如实写进各自要点的 text 里，不要另立「分歧」栏。",
    ].join("\n");
  }
  // 结论拆两次调用（v1.4.1）：
  // 一次要 5 段 JSON 对推理型模型太重——实测推理能写到一万字，正文一个字不剩。
  // 拆成「主判断」与「分歧」两次，每次 schema 更小，都能收尾。
  if (part === "main") {
    return [
      ...common,
      '结构：{"answer":"","facts":[{"text":"","by":""}],"consensus":[{"text":"","by":""}]}',
      "answer：最终建议——用一句话直接回答用户的问题（不超过 40 字），必须能在发言里找到依据；找不到就写「讨论没有得出结论」。",
      "facts：讨论里已经确认的事实（谁查过、谁看到过），每条不超过 20 字，写清是谁说的（by）。没被任何人确认过的推断不要放进来。",
      "consensus：讨论中确实站得住的共识，每条不超过 20 字，并写清是谁说的（by）。",
      style === "chat" ? "这是闲聊式讨论：consensus 最多 3 条。" : "这是评审：共识优先于数量。",
      "**这一轮不要输出 divergences 与 open**——那两部分会单独问一次。",
    ].join("\n");
  }
  if (part === "split") {
    return [
      "你是群聊记录员，只负责一件事：如实记下这次讨论**没谈拢**的部分。",
      "只输出一个 JSON 对象，不要代码块，不要多余文字。",
      "**不要写结论文、不要写标题、不要用 markdown**——你输出的第一个字符必须是 {。",
      '结构：{"divergences":[{"text":"","by":""}],"open":[]}',
      "divergences：真正没谈拢的点（谁主张什么、谁反对），每条不超过 20 字，写清是谁说的（by）。",
      "**没有分歧就给空数组**——不要为了显得彻底而抹平分歧，也不要为了填空而编造分歧。",
      "open：还没被回答、需要补充证据的问题，每条不超过 20 字。",
      "**这一轮不要输出 answer / facts / consensus**——那三部分已经单独问过了。",
    ].join("\n");
  }
  // 兜底（roster / single / 未知 part）：一次给全
  return [
    ...common,
    '结构：{"answer":"","facts":[{"text":"","by":""}],"consensus":[{"text":"","by":""}],"divergences":[{"text":"","by":""}],"open":[""]}',
    "answer：最终建议——用一句话直接回答用户的问题（不超过 40 字），必须能在下面的发言里找到依据；找不到就写「讨论没有得出结论」。",
    "facts：讨论里已经确认的事实（谁查过、谁看到过），每条不超过 20 字，写清是谁说的（by）。",
    "consensus：讨论中确实站得住的共识，每条不超过 20 字，并写清是谁说的（by）。",
    "divergences：真正没谈拢的点；没有就给空数组，不要为了显得彻底而抹平分歧。",
    "open：还没被回答、需要补充证据的问题，每条不超过 20 字。",
    style === "chat"
      ? "这是闲聊式讨论：consensus 最多 3 条，divergences 没有就留空。"
      : "这是评审：divergences 优先于共识。",
  ].join("\n");
}

/** 记忆任务：只要记忆候选。schema 比原来简单得多。 */
/**
 * 记忆提取规则（v1.8）。
 *
 * 为什么写得这么啰嗦：真机上出过两次归因事故——
 * 把两个人的主张合并成一条挂在一个人名下、一条记忆只记了 4 个数字里的 2 个。
 * 程序侧还有三道确定性校验兜底（memory-guards.js），但**提示词要先把要求说清楚**。
 */
/**
 * 记忆提取规则（v1.9 · Issue-first）。
 *
 * 架构转变：**不要把所有记忆都当成 Fact 来管**。五类并列：
 *   fact     客观事实（必须带证据）
 *   claim    个人主张 / Position（必须挂在议题上）
 *   decision 决策（选定了哪个 Position）
 *   lesson   经验观察（Knowledge，不参与冲突）
 *   open     尚未解决的议题（Issue）
 *
 * 输出分两段：先列 issues（议题），再列 memories（其中 Position 用 issueId 引用议题）。
 * 这样两条对立主张天然共享同一个 issueId，程序才判得出"它们在打架"。
 */
export function memorySystem() {
  return [
    "你是群聊记录员，只负责一件事：从讨论里挑出值得长期记住的条目。",
    "只输出一个 JSON 对象。**不要复述结论、不要写分析、不要用 markdown**——第一个字符必须是 {。",
    '结构：{"issues":[{"id":"","question":"","relation":"same_issue|related_issue|new_issue|uncertain","matches":"","subjectMatch":true,"decisionVariableMatch":true,"scopeMatch":true,"distinguishingDifference":"","evidence":""}],"keyPoints":[{"type":"constraint|claim|objection|decision","subject":"","value":"","unit":"","speaker":"","quote":""}],"memories":[{"kind":"fact|claim|decision|lesson|open","issueId":"","title":"","content":"","tags":[],"claimedBy":"","quote":"","evidence":"","constraints":[{"subject":"","value":"","unit":"","speaker":"","quote":""}],"scope":"room|private","claimStatus":"asserted|challenged","resolutionStatus":"open|resolved"}]}',
    "**总共最多 3 条记忆**；没有值得记的就给空数组。条数少但每条准，比条数多更有用。",
    "每条都要短：title ≤ 30 字，content ≤ 60 字（**一句话说完，不要解释原因**），quote ≤ 40 字。",
    "**evidence 只给 fact 写**；claim / decision / lesson 一律不要写 evidence（引用的真实性与长度限制已经写了 quote）。",
    "",
    "【第一步：先列议题（issues），并且必须和已有议题对账】",
    "· 议题 = 这次讨论在回答的问题，例如「检索条数上限定多少」。",
    "· id 用 10 字内的**短语**，memories 里的 issueId 必须**逐字引用**它。",
    "  **不要自己编 iss-1 / iss-N**——那是程序分配的稳定 id，你编的和程序分配的对不上。",
    "· 正文会给你一份【已有议题】，每条都有 issueId。**先逐条比对，再决定新建**。",
    "· 每个议题必须写 relation，只能是这四个值之一：",
    "    same_issue    —— **已有议题的答案能直接回答新问题**：",
    "                    ① 讨论对象相同（Subject）② 决策事项相同（Decision Variable）",
    "                    ③ 适用范围基本相同（Scope）。三条**必须同时满足**。",
    "                    需要额外做出独立决策的，不能因为主题相似就合并。",
    "                    **以下都不决定议题身份**：Position 的数值（「上限 200」和「上限 20000」",
    "                    可以是同一议题的两个方案）、说话人、立场是否相反（对立立场往往正是在",
    "                    回答同一个问题）、标题措辞。",
    "    related_issue —— 新问题**依赖或配套**某个已有议题：它是那个议题的实现方案、",
    "                    前置条件、监控手段、或后续步骤。判断依据是「解决 A 之后自然会问 B」，",
    "                    不是「听起来都是同一个领域」。",
    "                    例：已有「上限定多少」，新问题「上限定了之后深翻页用 search_after 还是 scroll」",
    "                    → 这是上限议题的**配套实现**，选 related_issue，matches 填那个已有议题。",
    "    new_issue     —— 和已有议题都没有关系。",
    "    uncertain     —— 你判断不了。选了它就会保守地新建一个节点，绝不合并。",
    "· same_issue / related_issue **必须写 matches**，值是【已有议题】里真实存在的 issueId。",
    "  填了不存在的 id 会被程序驳回，等于这次提取白做。",
    "· new_issue 时 matches 留空。",
    "· **讨论要求不是议题身份**：「各自说清理由」「深一点」「多举例子」这类是对发言方式的要求，",
    "  不属于议题。判断 same_issue 时要把它们剥掉再比核心问题。",
    "· **每个议题还要给出判定依据**（防止「主题像就合并」）：",
    "    subjectMatch / decisionVariableMatch / scopeMatch —— 三个布尔值，逐条回答上面①②③。",
    "    distinguishingDifference —— 如果不是 same_issue，写清「差在哪」（≤30 字）；",
    "                             是 same_issue 时留空。",
    "    evidence —— 一句判定依据（≤40 字），不要长篇推理。",
    "· 拿不准就选 uncertain（会新建），**不要为了省节点强行 same_issue**。",
    "· 讨论里没有明确争议就不用列 issues。",
    "",
    "【第二步：再列记忆（memories），五类要分清】",
    "· **fact 客观事实**：有证据支撑的、可核对的事实，例如「index.max_result_window 默认 10000」。",
    "  必须写 evidence（文件名 / 字段名 / 命令输出片段）；没有证据就别写 fact。",
    "  fact **不写 issueId**——事实不属于任何一方的立场。",
    "· **claim 个人主张**：某位成员认为该怎么选。claimedBy 必须是他的真名，quote 必须是他原话。",
    "  **必须写 issueId**，指向它在回答哪个议题。",
    "· **decision 决策**：已经有明确证据定下来的选择。同样必须写 issueId。",
    "  个人建议、多人附和都不算决策。",
    "· **lesson 经验观察**：踩过的坑、总结出的经验。**不写 issueId**（它不是回答）。",
    "· **open 未解决议题**：讨论里提出但还没定论的问题。",
    "",
    "【第三步：守住三条硬规则】",
    "1. **严格归因**：一条记忆只能属于一个提出者；不确定就写 claimedBy:\"unknown\"，不要猜。",
    "2. **保留分歧**：两个成员给出不同答案时，**分别建条**、各自写 quote、写**同一个 issueId**，",
    "   并且都写 claimStatus:\"challenged\"、resolutionStatus:\"open\"。绝不许合并成一条，也不许只留一个。",
    "3. **保留关键约束**：数字、阈值、单位、条件、版本号一律照抄，不要把 200 和 20000 写成一个模糊结论。",
    "",
    "【第四步：改状态前先问有没有正式决议】",
    "· 只有**用户本人拍板**，或出现「经确认/最终决定/决定采用」这类措辞时，才能写 resolutionStatus:\"resolved\"。",
    "· 「同意」「嗯」「有道理」都不算决议。没有明确决议时一律写 \"open\"。",
    "",
    "【最后自检】",
    "① 提出者和原始消息对得上吗？② 有没有把两个人的观点合并？③ 反对意见和替代方案漏了吗？",
    "④ 关键数字都在吗？⑤ 没解决的分歧被标成 resolved 了吗？",
    "任何一项不确定，就保留不确定状态，不要自行补全。",
    "",
    "",
    "【第五步：keyPoints——这轮讨论里必须被记住的东西】",
    "· 单独列一遍：事实、约束（数字/阈值/超时）、观点、分歧、决策，最多 5 条。",
    "· 每条都要写 subject（这东西是什么）和 quote（**逐字**取自讨论记录的原话，≤40 字）。",
    "· 约束类还要写 value（数值）与 unit（单位）；观点类写 speaker（谁说的）。",
    "· **quote 逐字引不出来的条目，程序会直接丢掉**——不要凭记忆改写原话。",
    "· keyPoints 是覆盖检查的对照表，不是记忆本身：它回答的是「这轮不能丢什么」。",
    "",
    "【第六步：记忆里的 constraints 槽位】",
    "· 只要一条记忆涉及数值，就把它拆进 constraints：subject（这个数管什么）+ value + unit + speaker + quote。",
    "· 例：subject=\"单次检索条数上限\"，value=\"200\"，unit=\"条\"，speaker=\"技术架构师\"。",
    "· **title 只描述方案本身**，不要写「某某主张」「某某建议」这类归属词。",
    "  提出者已经写在 claimedBy 和 constraints[].speaker 里；重复进标题会让**同一个人换句话**",
    "  或**两个人提同一个方案**时被认成两个不同的方案。",
    "· title **也不要写理由和态度**：「便于检索」「因为性能好」「倾向」「支持」都不要进标题。",
    "  理由写进 content，态度由立场记录负责。两个人支持同一个方案、各自说明了不同理由时，",
    "  title 必须**一模一样**。",
    "  反例：title=\"技术架构师主张上限 200 条\"、title=\"日志用 jsonl 便于检索\"、title=\"倾向日志用 jsonl\"",
    "  正例：title=\"上限 200 条\"、title=\"日志用 jsonl\"",
    "· 不要把不同对象的数字混在一起——「ES 默认窗口 10000」和「我们的上限定 200」是两个 subject。",
    "",
    "**核心原则：记忆宁可多条、保留分歧，也不能错误合并、错误归因或丢失关键约束。**",
    "不要重复「已有记忆」里已经记过的内容。",
  ].join("\n");
}

/** 关系任务：只要成员之间的立场。 */
export function relationSystem() {
  return [
    "你是群聊记录员，只负责一件事：判断成员之间对彼此观点的立场。",
    "只输出一个 JSON 对象。**不要解释、不要用 markdown**——第一个字符必须是 {。",
    '结构：{"interactions":[{"kind":"challenge|support|extend","from":"","to":"","topic":"","quote":""}]}',
    "0-4 条；没有明确立场就给空数组。",
    "- from / to 必须是这个房间里说话的人的名字，不能是自己对自己；",
    "- quote 必须是 from 说过的原话片段，用来核对；没有原话就不要写这条；",
    "- challenge=反对对方的某个点，support=明确支持，extend=补充但不算反对。",
  ].join("\n");
}

export function summaryBody({ topic, transcript, memories = [], schema = "", intent = "", issueGuide = "" }) {
  const known = (Array.isArray(memories) ? memories : [])
    .filter((item) => item && item.title)
    .slice(0, 12)
    .map((item) => `- [${item.kind || "claim"}] ${item.title}`)
    .join("\n");
  const memoryBlock = known
    ? `\n\n已有记忆（不要重复这些）：\n${known}`
    : "";
  // 已有议题必须出现在正文里：模型看不到 issueId 就没法填 relation/matches，
  // 只能全部 new_issue —— 这正是 v1.32 之前四分支语义解析空转的原因。
  const issueBlock = issueGuide
    ? `\n\n【已有议题】（判 relation 时只能从这里挑 matches，不要编 id）：\n${issueGuide}`
    : "";
  // 消息末尾给出**确切的键名骨架**：
  // 实测（2026-11-25）只说「输出 JSON」不够——模型会自己编键名（{"decision":...,"reason":...}）。
  // 把骨架摆在离生成最近的位置，并要求键名一字不改，才能稳定拿到我们要的结构。
  const skeleton = schema ? `\n\n---\n只输出下面这个结构的 JSON。键名一个字都不能改，不要增加字段，不要改成别的键名：\n${schema}\n第一个字符必须是 {，最后一个字符必须是 }。不要写标题、不要加粗、不要编号、不要任何解释文字。` : "";
  // intent：说清「这一轮到底要什么」，否则模型会去回答用户的问题而不是做提取
  const task = intent ? `\n任务：${intent}` : "";
  return `本次请求：${topic}${task}${issueBlock}\n\n讨论记录：\n${transcript}${memoryBlock}${skeleton}`;
}

/** 结论任务的 JSON 骨架（贴到用户消息末尾，防止模型自创键名）。 */
export function conclusionSchema(shape = "verdict", part = "all") {
  if (shape === "single") return '{"answer":"","evidence":[{"text":"","quote":""}]}';
  if (shape === "roster") return '{"answer":"","points":[{"name":"","text":"","quote":""}]}';
  if (part === "main") return '{"answer":"","facts":[{"text":"","by":""}],"consensus":[{"text":"","by":""}]}';
  if (part === "split") return '{"divergences":[{"text":"","by":""}],"open":[]}';
  // 上一版遗漏了 facts，导致骨架和 system 描述对不上
  return '{"answer":"","facts":[{"text":"","by":""}],"consensus":[{"text":"","by":""}],"divergences":[{"text":"","by":""}],"open":[]}';
}

/** 记忆任务的 JSON 骨架。 */
/**
 * 补充提取：只在覆盖检查发现缺口时调用一次。
 *
 * 关键约束：**只补缺口，不重复已有记录**。所以把「已有记忆」和「缺什么」一起给它，
 * 并要求只输出缺失的条目。
 */
export function memorySupplementSystem() {
  return [
    "你是群聊记录员。上一轮提取漏掉了一些内容，现在**只补这些缺口**。",
    "只输出一个 JSON 对象，第一个字符必须是 {。",
    '结构：{"issues":[{"id":"","question":"","relation":"same_issue|related_issue|new_issue|uncertain","matches":"","subjectMatch":true,"decisionVariableMatch":true,"scopeMatch":true,"distinguishingDifference":"","evidence":""}],"memories":[{"kind":"fact|claim|lesson|open|decision","issueId":"","title":"","content":"","tags":[],"claimedBy":"","quote":"","evidence":""}]}',
    "**只输出缺口对应的条目**，已有记忆里记过的一律不要再写——重复等于没补。",
    "",
    "【议题：和主提取同一套契约】",
    "· 正文给了【已有议题】。补出来的 claim/decision 要挂议题时，**优先复用已有 issueId**。",
    "· 确实需要新议题时才列 issues，并且必须写 relation（same_issue / related_issue / new_issue / uncertain）",
    "  与 matches（same_issue / related_issue 必填，值必须是已有议题的 issueId）。",
    "· memories 里的 issueId 可以直接写已有议题的 id，也可以写你新列议题的 id。",
    "",
    "【三条硬规则，违反的条目会被程序直接丢掉】",
    "1. **数字必须逐字来自讨论记录**。讨论里没有的数字一律不许写，宁可少补一条。",
    "2. **客观事实用 kind:\"fact\"，并且必须写 evidence**（文件、字段名或命令输出片段）。",
    "   不要把客观事实写成 claim——claim 是「某人的主张」，不是世界的真相。",
    "3. **quote 必须是讨论记录里逐字存在的原话片段**（不超过 40 字）。",
    "   引不出来的条目会被丢掉，不要自己编。",
    "",
    "【其余要求】",
    "· claim / decision 必须写 claimedBy（真名，不知道就写 \"unknown\"）和 issueId。",
    "· 反对意见记成独立条目，claimStatus 用 \"challenged\"，resolutionStatus 用 \"open\"。",
    "· 每条要短：title ≤ 30 字，content ≤ 60 字（一句话），quote ≤ 40 字。",
    "· 最多 3 条；实在补不出来就给空数组。",
  ].join("\n");
}

/** 把「已有记忆 + 缺什么」拼成补充提取的正文。 */
export function memorySupplementBody({ gaps = [], memories = [], schema = "", issueGuide = "" } = {}) {
  const known = (Array.isArray(memories) ? memories : [])
    .filter((item) => item && item.title)
    .slice(-8)
    .map((item) => `- [${item.kind}] ${item.title}`)
    .join("\n");
  const lines = [];
  lines.push("上一轮提取漏掉了下面这些要点。**只补这些，不要分析别的内容。**");
  lines.push("");
  lines.push("已有记忆（不要重复这些）：");
  lines.push(known || "（暂无）");
  // 补充提取跑在主提取之后，此时注册表已经写入了新议题——
  // 所以这里必须读**最新的**注册表，不能复用调用前的快照，否则又会出现 iss-1/iss-2。
  if (issueGuide) {
    lines.push("");
    lines.push("【已有议题】（判 relation 时只能从这里挑 matches）：");
    lines.push(issueGuide);
  }
  lines.push("");
  lines.push("要补的要点（每条都附了原始原话，只能依据这些原话写）：");
  for (const gap of Array.isArray(gaps) ? gaps : []) {
    const value = gap && gap.value ? ` = ${gap.value}${gap.unit || ""}` : "";
    const speaker = gap && gap.speaker ? ` · 由 ${gap.speaker} 提出` : "";
    lines.push(`· [${(gap && gap.type) || "constraint"}] ${(gap && gap.subject) || ""}${value}${speaker}`);
    if (gap && gap.quote) lines.push(`  原话：「${gap.quote}」`);
  }
  lines.push("");
  lines.push("---");
  lines.push("只输出下面这个结构的 JSON。键名一个字都不能改：");
  lines.push(schema || memorySchema());
  return lines.join("\n");
}
export function memorySchema() {
  return '{"issues":[{"id":"","question":"","relation":"same_issue|related_issue|new_issue|uncertain","matches":"","subjectMatch":true,"decisionVariableMatch":true,"scopeMatch":true,"distinguishingDifference":"","evidence":""}],"keyPoints":[{"type":"constraint|claim|objection|decision","subject":"","value":"","unit":"","speaker":"","quote":""}],"memories":[{"kind":"fact|claim|decision|lesson|open","issueId":"","title":"","content":"","tags":[],"claimedBy":"","quote":"","evidence":"","constraints":[{"subject":"","value":"","unit":"","speaker":"","quote":""}],"scope":"room|private","claimStatus":"asserted|challenged","resolutionStatus":"open|resolved"}]}';
}

/** 关系任务的 JSON 骨架。 */
export function relationSchema() {
  return '{"interactions":[{"kind":"challenge","from":"","to":"","topic":"","quote":""}]}';
}

/** 结论校验（JSON 格式）。 */
export function verifySystem() {
  return [
    "你是群聊结论的校验员：只判断结论句是否能在讨论记录里找到原句支撑，不做推理、不补充观点。",
    "只输出一个 JSON 对象，不要代码块，不要多余文字，结构为：",
    '{"answer":true,"items":[{"index":1,"supported":true,"quote":""}]}',
    "answer：一句话结论是否被记录里的发言直接支持。",
    "items：逐条判断给定的结论句；supported 为 true 时 quote 给出发言里的原句（不超过 40 字），为 false 时 quote 留空。",
    "宁严勿宽：需要推断才能成立的一律给 false。",
  ].join("\n");
}

export function verifyBody({ topic, answer, claims, transcript }) {
  return [
    `用户的问题：${topic}`,
    answer ? `待校验的一句话结论：${answer}` : "",
    claims ? `待校验的共识句：\n${claims}` : "",
    `讨论记录：\n${String(transcript).slice(0, 3000)}`,
  ].filter(Boolean).join("\n\n");
}

/** 结论校验（纯文本兜底：有的模型只肯逐行回答）。 */
export function verifyTextSystem() {
  return [
    "你是群聊结论的校验员。只判断结论句能否在讨论记录里找到原句支撑，不做推理。",
    "不要输出 JSON，按下面格式一行一条回答：",
    "answer: true 或 false",
    "1: true | 支撑这句话的原句",
    "2: false",
    "宁严勿宽：需要推断才能成立的一律答 false。",
  ].join("\n");
}

/**
 * 论据裁决（Belief Engine 第 ① 步的窄版本）。
 *
 * 只做一件事：**对已登记的方案判断态度**，不抽新方案、不总结、不分析。
 * 任务越窄，推理越短——这是前面实验反复验证过的。
 */
export function stanceSystem() {
  return [
    "你是立场裁判。任务：**逐条消息**判断发言者的行为类型，再填对应字段。",
    "只输出一个 JSON 对象，第一个字符必须是 {。",
    "",
    "【先判断这条消息是哪一种行为，kind 只能取下面三个值】",
    "",
    "· kind=\"support\" 或 \"oppose\"：对**已登记方案**表态。",
    "  必填：positionId（必须来自给定方案列表）、quote、member、messageId。",
    "  **不要填 proposal**。",
    "  撤回某个方案但**没有说改支持谁**（例如「我撤回刚才对 A 的支持，还要再评估」）",
    "  → 仍然是对该方案 oppose，**不要当成没发生**。只有同时点名了转向目标才用 switch_support。",
    "",
    "· kind=\"switch_support\"：**放弃一个已登记方案，转向另一个已登记方案**。",
    "  必填：from（放弃的 positionId）、to（转向的 positionId）、quote、member、messageId。",
    "  典型措辞：「我撤回 A，支持 B」「我改口，不再主张 A」「我同意 B，放弃 A」。",
    "  **这种句子描述的是一个状态变化，不是新方案——绝对不要填 proposal。**",
    "  from 和 to 都必须在给定方案列表里；缺一个就不要输出这条。",
    "",
    "· kind=\"propose\"：提出一个**名单里没有的全新方案**。",
    "  必填：proposal（**一个名词性短语，≤ 20 字**，例如「上限改为 5000 条」）、quote、member、messageId。",
    "  **不要填 positionId**。",
    "  只要这条消息能用已有方案表达，就不要用 propose。",
    "  **宁可选中一个最接近的已登记方案，也不要新提一个**——新提会凭空多一个 Position，",
    "  而「他改过主意」这件事也会随之消失。列表里真的一个都对不上时才用 propose。",
    "",
    "【三个分支的硬边界】",
    "1. 能对上已登记方案 → 只能 support/oppose/switch_support，不许 propose。",
    "2. 撤回旧方案改支持新方案 → 只能 switch_support，不许拆成两条 support，也不许 propose。",
    "3. proposal 必须是一个短语，**不许是整句话**，也不许包含「撤回」「改口」这类动作词。",
    "4. **一条消息可能同时对多个方案表态**（尤其跨议题，例如「检索上限我支持 200；日志格式我支持 jsonl」）",
    "   → 每个方案各出 1 条，positionId 分别对应；**不许都归到第一个方案**。",
    "",
    "【什么是方案，什么不算】",
    "· 算：具体的方案主张（「单次上限设 20000」）、被讨论的技术约束（「from+size 最大窗口 10000」）。",
    "· 不算：元讨论（「这两个数字无法区分」）、讨论过程（「先对齐定义」）——一律不要输出。",
    "",
    '结构：{"arguments":[{"kind":"support|oppose|switch_support|propose","messageId":"","member":"","positionId":"","from":"","to":"","proposal":"","polarity":"","strength":"weak|medium|strong","quote":""}]}',
    "quote 必须**逐字**取自该条消息（≤40 字），程序会核对，编的会被丢掉。",
    "最多 10 条；没有可判断的就给空数组。",
  ].join("\n");
}

/** 论据裁决的正文：只给方案列表 + 这一段发言，不给整场讨论。 */
/** 论据裁决的正文：方案清单 + **带 id 的消息列表**（逐条判断，物理上一次调用）。 */
export function stanceBody({ positions = [], messages = [] } = {}) {
  const lines = [];
  lines.push("已登记的方案：");
  if (positions.length === 0) lines.push("（暂无）");
  for (const position of Array.isArray(positions) ? positions : []) {
    lines.push(`· ${position.positionId} = ${position.title || position.content || ""}`);
  }
  lines.push("");
  lines.push("要判断的消息（每条都带 id，逐条判断）：");
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = String(bodyOf(message) || "").replace(/\s+/g, " ").slice(0, 400);
    lines.push(`[${message && message.id}] ${(message && message.name) || ""}：${text}`);
  }
  lines.push("");
  lines.push("---");
  lines.push('只输出 {"arguments":[...]}，键名不能改。');
  return lines.join("\n");
}

/**
 * L1 语义 IntentRouter 的系统提示词（v1.32）。
 *
 * 这里判断的是**用户希望 Agent 如何协作**，不是用户说了哪个词。
 *
 * 判断轴只有一个：**成员之间是否需要互相接话**。
 *   · 各自给用户一份 → response（哪怕要全员都说）
 *   · 彼此接话、多轮推进 → topic（哪怕只点了两个人）
 *
 * 刻意**不给例句**：给了例句，模型就会去匹配措辞，又滑回正则词表那条路。
 * 所以这里只给可观察的结构特征，让模型自己套到任意表达上。
 */
export function intentSystem() {
  return [
    "你是群聊调度器。判断这条用户消息该怎么执行，只输出一个 JSON 对象。",
    "",
    "【executionType 只有两个值】",
    "",
    "· response —— 一次性响应。用户想要的是**结果**：一个人回答，或者几个人**各自**回答一份，",
    "  交付完这件事就结束。回答的对象是用户。",
    "",
    "· topic —— 持续协作。用户要的不是分发，是**推进**：成员之间互相接话，",
    "  后一个人要看前一个人说了什么再回应，可能多轮，可能形成共同结论。",
    "",
    "【唯一的判断轴：成员说的话是说给谁听的？】",
    "",
    "· 说给**用户**听 —— 每个人各自交付一份东西，交付完就结束 → response",
    "· 说给**彼此**听 —— 后一个发言要看前一个说了什么再回应 → topic",
    "",
    "这个判据比「用了哪个词」可靠，因为它问的是任务怎么算完成：",
    "",
    "以下**属于 topic**（活动本身就是交付物，话是说给彼此的）：",
    "· 交流类要求：聊、讨论、辩论、掰扯、交锋、交换意见、互相校验、互相挑毛病。",
    "  一件事既然叫「讨论」，就天然包含多个人说话并互相回应。",
    "· 指定了成员之间的对话关系：谁跟谁、双方、彼此、他们之间。",
    "· 要求来回、反复、多轮、继续、接着——交流不止一次。",
    "· 要求讨论过程本身产出结果——吵出结论、辩出高下、直到挑不出毛病。",
    "",
    "以下**属于 response**（交付物是一份结论，话是说给用户的）：",
    "· 分析类要求：分析、检查、评审、评估、找出问题、整理、总结。",
    "· 各自陈述类要求：说、讲、报一下、说说自己的看法、分别说说、每人一句。",
    "  这些是「说给用户听」，即使全员参与也只是每人一份。",
    "· 只有一个交付物，交付完就结束。",
    "",
    "【两个最容易判错的陷阱】",
    "",
    "陷阱一：**程度副词不改变上面那个判据。**",
    "  「深入」「仔细」「好好」「彻底」「认真」只改变挖得多深，不改变话是说给谁的。",
    "  所以不要看副词，看**谓语**：",
    "    「深入分析」→ 分析，说给用户 → response",
    "    「好好聊透」→ 聊，说给彼此 → topic",
    "    「仔细检查」→ 检查，说给用户 → response",
    "    「彻底讨论」→ 讨论，说给彼此 → topic",
    "",
    "陷阱二：**人数也不改变那个判据。**",
    "  「大家」「各位」「都」「每个人」只说明有多个回答者，不说明他们要互相接话。",
    "  全员但各答各的 → response。两人但互相交锋 → topic。",
    "",
    "【只在「没有明确协作要求」时才看有没有议题】",
    "",
    "  这条只是兜底，不是额外门槛：",
    "  · 用户已经明确要求成员互相接话（来回、互相、彼此、顶回去、接话、掰扯），",
    "    **就算没说讨论什么也是 topic**——要推进的东西就是房间当前的议题。",
    "  · 用户没有要求互相接话，只是开启闲聊、打个招呼、让人出场、征求看法，",
    "    没有要推进的对象 → response。",
    "  换句话说：topic 是「为了把某件事推进下去」；但如果用户已经说了要推进，",
    "  就不必再要求他重复一遍那件事是什么。",
    "",
    "【否定与覆盖】",
    "· 「不用互相讨论」「各说各的」「每人一句就行」「不要多轮，一次说清楚」——",
    "  用户明确否定了协作，即使前面提到讨论，也判 response。",
    "· 「别让他们互相客气，直接互相质疑」——否定的是礼貌，不是协作，仍然是 topic。",
    "",
    "【recipientScope 只有三个值】",
    "· auto —— 系统挑一个最合适的人回答。",
    "· all —— 用户希望**所有**成员都出场。",
    "· mentioned —— 用户点名了具体成员（这一项通常已由程序处理，你不必判断）。",
    "",
    "【associateCurrentTopic】",
    "如果给了「当前正在进行的 Topic」，判断这条消息是不是**它的补充或追问**。",
    "相关 → true；无关的新话题 → false。不要因为当前存在 Topic，就把所有消息都归进去。",
    "",
    "【边界】",
    "· 拿不准就返回 response。误开一次 topic 的代价远高于漏开一次。",
    "· 不要输出 JSON 以外的东西，不要代码块，不要解释。",
  ].join("\n");
}

/** L1 的输出结构（写进正文，模型照抄键名）。 */
export function intentSchema() {
  return [
    "{",
    '  "executionType": "response|topic",',
    '  "recipientScope": "auto|all|mentioned",',
    '  "members": [],',
    '  "associateCurrentTopic": false,',
    '  "reason": "一句话说明为什么"',
    "}",
  ].join("\n");
}

/**
 * L1 的正文：房间有谁 + 有没有正在进行的 Topic + 用户这句话。
 *
 * 不给聊天记录——路由只需要判这一句，把上下文塞进来只会让它去猜。
 */
export function intentBody({ text = "", members = [], activeTopic = null } = {}) {
  const names = (Array.isArray(members) ? members : [])
    .map((member) => String((member && (member.name || member)) || "").trim())
    .filter(Boolean);
  const lines = [];
  lines.push(`群聊成员：${names.length > 0 ? names.join("、") : "（暂无）"}`);
  if (activeTopic && (activeTopic.trigger || activeTopic.topic)) {
    lines.push(`当前正在进行的 Topic：${String(activeTopic.topic || activeTopic.trigger).slice(0, 80)}`);
  } else {
    lines.push("当前没有正在进行的 Topic。");
  }
  lines.push("");
  lines.push(`用户这句话：${String(text || "").slice(0, 500)}`);
  lines.push("");
  lines.push("只输出这个结构的 JSON：");
  lines.push(intentSchema());
  return lines.join("\n");
}import { bodyOf } from "./util.js";

