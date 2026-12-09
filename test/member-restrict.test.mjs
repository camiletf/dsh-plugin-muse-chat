import test from "node:test";
import assert from "node:assert/strict";
import { READ_ONLY_TOOLS, allowList } from "../lib/member-restrict.js";

/* P2-7b：群聊成员只读。
 *
 * 这里测可测的部分：允许留下哪些工具。
 * 真实收口效果要重启 DSH 才能验证——member-restrict 是预设里的独立插件入口，
 * 模块有进程级缓存，改完必须重启。
 *
 * 关键约束（踩过两次）：
 *   1. 必须用 allow 而不是 deny：rw_* / ssh_* 是 scoped 注册，不在 restrictableNames 里，
 *      deny 碰不到它们（实测 deny 之后成员仍拥有 rw_write_file / rw_exec / ssh_exec）。
 *   2. allow 会连 scoped 读工具一起挡（read/glob/grep 实测挡前挡后都没有），
 *      但 member-restrict 必须排在预设插件最后：known 只包含「此刻已注册的全局工具」，
 *      放前面会让 rw_read_file 等远端读工具还没注册就收口，成员连远端都读不了。 */

test("allow 只保留白名单里真实存在的工具", () => {
  const known = new Set([
    "read_image", "rw_read_file", "web_search", "working_directory",
    "write", "edit", "pwsh", "rw_write_file", "rw_exec", "ssh_exec", "plugin_manager",
  ]);
  const allow = allowList(known);
  assert.deepEqual(
    allow.sort(),
    ["read_image", "rw_read_file", "web_search", "working_directory"],
    "只有只读工具能留下",
  );
  for (const danger of ["write", "edit", "pwsh", "rw_write_file", "rw_exec", "ssh_exec", "plugin_manager"]) {
    assert.ok(!allow.includes(danger), `${danger} 不能被保留`);
  }
});

test("宿主以后新增的全局工具默认拿不到（白名单驱动）", () => {
  const known = new Set(["web_search", "future_dangerous_tool", "some_new_global"]);
  const allow = allowList(known);
  assert.deepEqual(allow, ["web_search"], "没进白名单的新工具一律不保留");
});

test("known 里没有的名字不写进 allow（避免 restrict 对未知工具抛错）", () => {
  // scoped 注册的工具（本插件自己的 read/glob/grep、muse_*）不会出现在 known 里；allow 里只放 known 有的
  const known = new Set(["rw_read_file"]);
  assert.deepEqual(allowList(known), ["rw_read_file"]);
});

test("白名单里不该出现写或执行类工具", () => {
  const forbidden = /(^|_)(write|edit|append|remove|mkdir|move|push|upload|exec|delete|kill|restart)($|_)/i;
  const bad = READ_ONLY_TOOLS.filter((name) => forbidden.test(name));
  assert.deepEqual(bad, [], `只读白名单里混进了写/执行类工具：${bad.join(", ")}`);
});

test("白名单覆盖本地读、远端读、网络读三类", () => {
  // v1.7.4：本插件自己的 read/glob/grep 注册在 agent 作用域上，不再进全局白名单；
  // 本地读这一类由 read_image / working_directory 代表。
  assert.ok(READ_ONLY_TOOLS.includes("read_image"), "本地读");
  assert.ok(READ_ONLY_TOOLS.includes("rw_read_file"), "远端读");
  assert.ok(READ_ONLY_TOOLS.includes("web_search"), "网络读");
  assert.ok(READ_ONLY_TOOLS.includes("working_directory"), "工作目录切换（只改工作面，不写文件）");
});
