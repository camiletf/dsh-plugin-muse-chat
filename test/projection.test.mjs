import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createProjection, BLOCK_BUDGET, SPEECH_WINDOW, SPEECH_TOTAL_CHARS,
} from "../lib/runtime/projection.js";
import { speechPrompt } from "../lib/runtime/prompts.js";

/** 把六段拼成一个整体再看——去重后条目可能落在任意段。 */
const joinBlock = (block) => Object.values(block || {}).map((text) => String(text || "")).join("\n");


/* Collective Memory v1.0 · M4：Context Block 六段
 *
 *   · 五段记忆拼进提示词，没有内容的段不占位；
 *   · 角色化：不同能力的成员召回不同的「相关记忆」；
 *   · 裁剪顺序固定 ①→⑥，决策与未解决最后才砍。 */

const withProjection = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "muse-m4-"));
  const projection = createProjection({ store: { persist() {} } });
  try {
    fn(projection);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const msg = (name, text, id) => ({ id, name, kind: "result", text, memberId: name });

const mem = (over) => ({
  id: over.id,
  kind: over.kind || "claim",
  title: over.title,
  content: over.title,
  tags: over.tags || [],
  claimedBy: over.claimedBy || "",
  status: over.status || "active",
  createdAt: "2026-11-25T10:00:00.000Z",
});

const ARCHITECT = { id: "p1", name: "架构师", snapshot: { capabilities: ["architect"] } };
const RISK = { id: "p2", name: "风险官", snapshot: { capabilities: ["risk"] } };

const roomWith = (memories, over = {}) => ({
  id: "room-m4",
  participants: [ARCHITECT, RISK],
  messages: [msg("架构师", "先看分层再说", "m1"), msg("风险官", "回滚路径要先验证", "m2")],
  memories,
  ...over,
});

test("没有记忆时，提示词里不出现记忆区块", () => {
  withProjection((projection) => {
    const room = roomWith([]);
    const seen = projection.speakContext(room, ARCHITECT, "panel");
    assert.equal(seen.block.relevant, "");
    const prompt = speechPrompt({
      member: ARCHITECT, others: "风险官", topic: "t", transcript: seen.transcript,
      style: "chat", reason: "panel", action: "explain", block: seen.block,
    });
    assert.ok(!prompt.includes("长期记忆"), "没记忆就不该出现记忆区块");
    assert.ok(prompt.includes("最近对话"), "最近对话照常在");
  });
});

test("六段里的五段记忆都会进提示词，且各有标题", () => {
  withProjection((projection) => {
    const room = roomWith([
      mem({ id: "a", kind: "decision", title: "采用 jsonl 存储" }),
      mem({ id: "b", kind: "open", title: "回滚脚本没验证" }),
      mem({ id: "c", kind: "claim", title: "整份重写太慢", claimedBy: "架构师", tags: ["architect"] }),
      mem({ id: "d", kind: "lesson", title: "大表加索引先验回滚" }),
    ]);
    room.topics = [
      { id: "t1", state: "concluded", title: "存储选型", conclusion: { answer: "选 jsonl" } },
    ];
    const seen = projection.speakContext(room, ARCHITECT, "panel");
    const prompt = speechPrompt({
      member: ARCHITECT, others: "风险官", topic: "t", transcript: seen.transcript,
      style: "chat", reason: "panel", action: "explain", block: seen.block,
    });
    for (const header of ["【之前定过的】", "【相关记忆】", "【已定决策，不要重复讨论】", "【还没解决的】"]) {
      assert.ok(prompt.includes(header), `应有 ${header}`);
    }
    assert.ok(prompt.includes("采用 jsonl 存储"), "决策内容要在");
    assert.ok(prompt.includes("回滚脚本没验证"), "未解决要在");
    assert.ok(prompt.includes("［有争议］="), "要解释有争议标记的含义");
  });
});

test("角色化：架构师和风险官召回的「相关记忆」不同", () => {
  withProjection((projection) => {
    const room = roomWith([
      mem({ id: "a", kind: "claim", title: "分层要按模块边界切", claimedBy: "架构师", tags: ["architect"] }),
      mem({ id: "b", kind: "claim", title: "回滚路径没验证过", claimedBy: "风险官", tags: ["risk"] }),
      mem({ id: "c", kind: "claim", title: "接口返回 500", claimedBy: "架构师", tags: ["architect"] }),
    ]);
    const forArchitect = projection.speakContext(room, ARCHITECT, "panel").block;
    const forRisk = projection.speakContext(room, RISK, "panel").block;

    // 架构师：两条架构类都在，风险类不在
    assert.ok(forArchitect.relevant.includes("分层要按模块边界切"), "架构师应看到架构类记忆");
    assert.ok(forArchitect.relevant.includes("接口返回 500"), "架构师应看到第二条架构类记忆");
    assert.ok(!forArchitect.relevant.includes("回滚路径没验证过"), "架构师不该捞到风险官的专业记忆");
    // 风险官：只看到风险类
    assert.ok(forRisk.relevant.includes("回滚路径没验证过"), "风险官应看到风险类记忆");
    assert.ok(!forRisk.relevant.includes("分层要按模块边界切"), "风险官不该捞到架构师的专业记忆");
    assert.notEqual(forArchitect.relevant, forRisk.relevant, "两人的相关记忆不应完全相同");
  });
});

test("experiences 只取本人参与的记忆，不拿别人的", () => {
  withProjection((projection) => {
    const room = roomWith([
      mem({ id: "a", kind: "claim", title: "分层要按边界切", claimedBy: "架构师", tags: ["architect"] }),
      mem({ id: "b", kind: "claim", title: "回滚要先验", claimedBy: "风险官", tags: ["risk"] }),
    ]);
    const forArchitect = projection.speakContext(room, ARCHITECT, "panel").block;
    // 去重后自己的记忆可能被分到 relevant；要守的是「本人在块里能看到」+「别人的不进我这段」
    assert.ok(joinBlock(forArchitect).includes("分层要按边界切"), "自己的要在块里");
    assert.ok(!forArchitect.experiences.includes("回滚要先验"), "别人的不能进 experiences");
  });
});

test("superseded 的记忆不进任何一段", () => {
  withProjection((projection) => {
    const room = roomWith([
      mem({ id: "a", kind: "decision", title: "旧决策", status: "superseded" }),
      mem({ id: "b", kind: "decision", title: "新决策" }),
    ]);
    const block = projection.speakContext(room, ARCHITECT, "panel").block;
    assert.ok(!block.decisions.includes("旧决策"), "被取代的决策不该再喂给模型");
    assert.ok(block.decisions.includes("新决策"));
  });
});

test("有争议的记忆带标记，但不会被丢掉", () => {
  withProjection((projection) => {
    const room = roomWith([mem({ id: "a", kind: "claim", title: "A 成本更低", status: "disputed", claimedBy: "架构师" })]);
    const block = projection.speakContext(room, ARCHITECT, "panel").block;
    assert.ok(block.relevant.includes("［有争议］"), "冲突不等于失效，要留着并标出");
  });
});

test("没有 recent 段，total 是真正生效的总预算", () => {
  withProjection((projection) => {
    const room = roomWith([
      mem({ id: "a", kind: "decision", title: "采用 jsonl 存储" }),
      mem({ id: "b", kind: "open", title: "回滚脚本没验证" }),
    ]);
    // v1.7.2：contextBlock 不再收 recent（它从来没被渲染过）
    const block = projection.contextBlock(room, ARCHITECT);
    assert.equal(block.recent, undefined, "不该再有 recent 段");

    const total = Object.values(block).reduce((sum, text) => sum + String(text).length, 0);
    assert.ok(total <= BLOCK_BUDGET.total + 6, `总长 ${total} 不应超过预算 ${BLOCK_BUDGET.total}`);

    assert.ok(block.decisions.includes("采用 jsonl 存储"), "决策要在");
    assert.ok(block.unresolved.includes("回滚脚本没验证"), "未解决要在");

    // 段间去重：同一条记忆只能出现一次（以前 2 条记忆会渲染 3–4 遍）
    const handles = Object.values(block)
      .map((text) => String(text || ""))
      .join("\n")
      .split("\n")
      .filter((line) => line.startsWith("- #"))
      .map((line) => line.slice(2, line.indexOf(" ", 2)));
    assert.equal(new Set(handles).size, handles.length, "同一条记忆不该重复出现：" + handles.join(","));
  });
});

test("决策不按最近几条硬截断：老决策仍然有效，不该被挤出投影", () => {
  withProjection((projection) => {
    // 以前决策只取最近 5 条，第 6 条起被静默挤掉——但它们并没有失效。
    // 现在上限 12，超出由合并/归档收口。
    const many = Array.from({ length: 12 }, (_, index) =>
      mem({ id: "d" + index, kind: "decision", title: "决策 " + index }));
    const room = roomWith(many);
    const block = projection.speakContext(room, ARCHITECT, "panel").block;
    const lines = block.decisions.split("\n").filter(Boolean);
    assert.equal(lines.length, 12, "12 条都在上限内，应该全给");
    assert.ok(block.decisions.includes("决策 0"), "最早那条决策也要在——它没失效");
    assert.ok(block.decisions.includes("决策 11"), "最新那条也在");
    assert.ok(!block.decisions.endsWith("…"), "条数没超上限时不该触发字符截断");
  });
});

test("决策超过 12 条时按上限截断，但每条仍完整成形", () => {
  withProjection((projection) => {
    const many = Array.from({ length: 20 }, (_, index) =>
      mem({ id: "e" + index, kind: "decision", title: "决策 " + index }));
    const block = projection.speakContext(roomWith(many), ARCHITECT, "panel").block;
    const lines = block.decisions.split("\n").filter(Boolean);
    assert.equal(lines.length, 12);
    assert.ok(lines.every((line) => /^- #\d+ \[decision\] /.test(line)), "每条都要带句柄且完整成形：" + lines[0]);
  });
});

test("Thread Summary 只取已结束的讨论段", () => {
  withProjection((projection) => {
    const room = roomWith([], {
      topics: [
        { id: "t1", state: "concluded", title: "存储选型", conclusion: { answer: "选 jsonl" } },
        { id: "t2", state: "open", title: "正在讨论", conclusion: { answer: "还没定" } },
        { id: "t3", state: "stopped", title: "被中断的", conclusion: { answer: "暂缓" } },
      ],
    });
    const block = projection.speakContext(room, ARCHITECT, "panel").block;
    assert.ok(block.threadSummary.includes("存储选型：选 jsonl"));
    assert.ok(block.threadSummary.includes("被中断的：暂缓"));
    assert.ok(!block.threadSummary.includes("还没定"), "进行中的段不该当成「之前定过的」");
  });
});

test("临时值不挂在 room 上（否则会被 journal 当成待落盘字段）", () => {
  withProjection((projection) => {
    const room = roomWith([]);
    projection.speakContext(room, ARCHITECT, "panel");
    assert.ok(!("_recentText" in room), "不该往 room 上写临时字段");
  });
});


/* ---------------- v1.5.4：transcript 不再切单条消息 ----------------
 *
 * 以前 `.slice(0, 160)` 把 1288 字的发言砍成 160 字，下一位成员只看到 12%。
 * 现在的权衡只发生在**消息之间**：整条进或整条不进，绝不切半句。 */

test("长发言完整进入 transcript，一个字都不切", () => {
  withProjection((projection) => {
    const long = "核".repeat(1200) + "尾巴上的关键证据";
    const room = roomWith([], {
      messages: [msg("架构师", "先看分层", "a1"), msg("风险官", long, "a2")],
    });
    const seen = projection.speakContext(room, ARCHITECT, "panel");
    assert.ok(seen.transcript.includes("尾巴上的关键证据"), "整条都要在，不能只剩开头");
    assert.equal(
      seen.transcript.split("风险官：")[1].length,
      long.length,
      "这条发言的长度必须和原文一致",
    );
  });
});

test("超过总额度时只丢整条最早的，保留的条目仍然完整", () => {
  withProjection((projection) => {
    // 两条大消息各自接近总额度，加起来必然超：从最近往前取时，最早那条会被整条丢弃
    // 两条大消息要用不同字符，否则「甲」出现在被保留的那条里，断言分不清谁被丢了
    const older = "甲".repeat(Math.floor(SPEECH_TOTAL_CHARS * 0.8));
    const newer = "丙".repeat(Math.floor(SPEECH_TOTAL_CHARS * 0.8));
    const room = roomWith([], {
      messages: [
        msg("架构师", older, "b1"),
        msg("风险官", "第二条", "b2"),
        msg("架构师", newer, "b3"),
      ],
    });
    const seen = projection.speakContext(room, ARCHITECT, "panel");
    assert.ok(!seen.transcript.includes("甲".repeat(10)), "最早的整条被丢弃");
    assert.ok(seen.transcript.includes("第二条"), "后面的整条完整保留");
    assert.ok(seen.transcript.includes("丙".repeat(10)), "最近那条完整保留");
  });
});

test("至少保留最后一条：哪怕它自己就超过总额度", () => {
  withProjection((projection) => {
    const huge = "乙".repeat(SPEECH_TOTAL_CHARS + 100);
    const room = roomWith([], { messages: [msg("风险官", huge, "c1")] });
    const seen = projection.speakContext(room, ARCHITECT, "panel");
    assert.ok(seen.transcript.includes(huge.slice(0, 20)), "不能给成员空上下文");
    assert.equal(seen.transcript.split("风险官：")[1].length, huge.length);
  });
});

test("上文条数上限是 24（比以前宽，但也还有边界）", () => {
  assert.equal(SPEECH_WINDOW, 24);
  withProjection((projection) => {
    const messages = Array.from({ length: 40 }, (_, index) => msg("架构师", "第" + index + "条", "d" + index));
    const seen = projection.speakContext(roomWith([], { messages }), ARCHITECT, "panel");
    assert.ok(!seen.transcript.includes("第15条"), "超出窗口的早期消息不进来");
    assert.ok(seen.transcript.includes("第39条"), "最近的都在");
  });
});
