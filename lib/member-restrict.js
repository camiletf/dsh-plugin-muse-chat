/**
 * muse-member 预设的权限收口：群聊成员只读。
 *
 * 为什么用「白名单驱动」：
 *   手写一份危险工具黑名单（禁掉 write / exec / rw_* …）是「默认允许」——
 *   宿主以后新增任何有副作用的工具，成员会自动拿到，漏一个就是权限漏洞。
 *   另外：本插件给成员注册的 8 个工具（read/glob/grep + muse_*）走的是
 *   **agent 自有作用域**，不受这里影响——宿主文档写明 restrict 只遮全局工具，
 *   scoped 注册保持可见。所以它们不写进白名单。
 *
 *   这里反过来：只承认 READ_ONLY_TOOLS 里的只读工具，其余全局工具一律禁掉，
 *   宿主新增工具时成员最多少用一个只读工具，不会凭空多出一项写权限。
 *
 *   实现 MUST 排在预设插件列表的最后（见 cordis.patch.yml）：
 *   allow 只承认「此刻已注册的全局工具」，排前面会让后面才注册的远端读工具（rw_*）
 *   还没进 known 就被收口。tool-fs 的 scoped 读工具不受影响：restrict 只遮全局工具。
 *
 * 为什么成员不该有写/执行：
 *   · 讨论产出的是判断，执行产出的是改动，混在一起就无法区分「它建议这么改」
 *     和「它已经改了」；
 *   · 房间里的每条发言都要能核对，有写权限后「我改了 X」变成不可验证的断言；
 *   · 2-5 个成员可能同时改同一个文件，这里没有任何锁或冲突检测；
 *   · 执行类工具（rw_exec / pwsh）无法区分 ls 和 rm，给执行等于给全部权限。
 *
 * 需要落地的改动交给执行者（普通 agent 会话），成员只拿结果继续讨论。
 *
 * 这个插件挂在 agent preset 里，apply 拿到的 ctx 是 agent 作用域——
 * tools.restrict() 要求 scoped context，在全局 ctx 上调用会直接抛错。
 * 任何一步失败都只记录警告，绝不让预设加载失败（否则群聊直接建不出房间）。
 */

/** 只读工具白名单：本地读、远端读、网络读，以及加载说明类。 */
export const READ_ONLY_TOOLS = Object.freeze([
  // 本地读
  // 注意：本插件自己注册的 read/glob/grep **不在这里**——
  // 它们注册在成员 agent 的自有作用域上，而 restrict 只管全局工具，
  // 把它们写进 allow 反而会让 restrict 因「scope-local name」抛错。
  "read_image",
  "working_directory",
  // 远端读
  "rw_read_file",
  "rw_list_dir",
  "rw_search",
  "rw_stat",
  "rw_info",
  "rw_machines",
  // 网络读
  "web_search",
  "web_fetch",
  "research",
  "cache_search",
  "platform_search",
  "domain_search",
  "multi_search",
  "advanced_search",
  "video_search",
  "weather",
  "free_search_test",
  // 说明/依赖（不改任何业务状态）
  "skill",
  "load_workspace_dependencies",
]);

export const name = "muse-member-restrict";

/** 只有挂上 tools 才能收口；拿不到就不激活，让预设的其它插件照常工作。 */
export const inject = ["tools"];

/**
 * 要保留的工具 = 白名单里当前真实存在的那些。
 * 不在白名单里的一律不保留（默认拒绝）；known 里没有的（比如 scoped 注册）
 * 不写进 allow，避免 restrict() 对未知工具名抛错。
 */
export const allowList = (known, wanted = READ_ONLY_TOOLS) =>
  wanted.filter((toolName) => known.has(toolName));

const warn = (message) => {
  // 预设插件没有稳定的 logger 通道，用服务端告警让问题可见，但绝不抛错
  try {
    console.warn(`[muse-member-restrict] ${message}`);
  } catch (error) { /* 忽略 */ }
};

/**
 * 最近一次收口的实况。
 *
 * 为什么要记：成员看不到工具时，唯一能区分「没注册」和「被白名单过滤」的证据
 * 就是这里的 `knownContains`——插件侧 `restrictableNames` 说有的名字，
 * agent 作域这一侧到底有没有。
 */
export const restrictReport = {
  at: null,
  knownCount: 0,
  allowCount: 0,
  allow: [],
  knownOurTools: [],
  missingOurTools: [],
  error: "",
};

const OUR_TOOLS = [
  "read", "glob", "grep",
  "muse_memory_search", "muse_memory_get", "muse_memory_get_source",
  "muse_room_history", "muse_message_get",
];

export function apply(ctx, config = {}) {
  const tools = ctx && ctx.tools;
  if (!tools || typeof tools.restrict !== "function") {
    warn("宿主没有 tools.restrict()，成员权限未能收口");
    return;
  }

  const wanted = Array.isArray(config.allow) && config.allow.length > 0
    ? config.allow
    : READ_ONLY_TOOLS;

  // restrict() 会对「不存在的工具名」抛错，所以先取当前可收口的名字再取交集
  let known = null;
  try {
    const view = typeof tools.view === "function" ? tools.view(ctx) : null;
    known = view && view.restrictableNames instanceof Set ? view.restrictableNames : null;
  } catch (error) {
    known = null;
  }

  /**
   * 用 allow 而不是 deny：
   *   rw_* / ssh_* 是 scoped 注册，不在 restrictableNames（只有全局工具）里，
   *   deny 根本碰不到它们——实测 deny 之后成员仍然拥有 rw_write_file / rw_exec / ssh_exec。
   *   allow 对所有层生效，能挡住它们。
   *
   * 顺序按 cordis.patch.yml：本插件排在最后，等所有全局工具都注册完再收口，
   * 否则 rw_* 这类后面才注册的远端读工具会因为不在 known 里而被 allow 漏掉。
   * scoped 注册（tool-fs 的 read/glob/grep）不受 restrict 影响：宿主文档写明
   * 「restrict 只遮全局工具，scoped registrations remain visible」。
   */
  const allow = known ? allowList(known, wanted) : wanted.slice();

  // 记录实况（诊断用）
  try {
    const knownNames = known ? [...known] : [];
    restrictReport.at = new Date().toISOString();
    restrictReport.knownCount = knownNames.length;
    restrictReport.allowCount = allow.length;
    restrictReport.allow = allow.slice(0, 40);
    restrictReport.knownOurTools = OUR_TOOLS.filter((name) => knownNames.includes(name));
    restrictReport.missingOurTools = OUR_TOOLS.filter((name) => !knownNames.includes(name));
    restrictReport.error = "";
  } catch { /* 记录失败不影响收口 */ }

  if (allow.length === 0) {
    warn("没有可收口的只读工具，跳过（避免 restrict({allow:[]}) 报错）");
    return;
  }

  try {
    tools.restrict({ allow });
    warn(`成员权限已收口：全局工具只留 ${allow.length} 个只读的（其余一律不可见）`);
  } catch (error) {
    restrictReport.error = String((error && error.message) || error);
    warn(`权限收口失败（成员仍拥有默认工具）：${restrictReport.error}`);
  }
}
