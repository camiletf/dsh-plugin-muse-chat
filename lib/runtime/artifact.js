/**
 * Muse 群聊 · Markdown Artifact（P1）
 *
 * 一次讨论的**快照**：生成后不依赖 Room 现状，能单独查看/分享。
 * 三个特性：独立、可追溯（Topic/原始诉求/成员/证据）、快照化（新版本不覆盖旧版）。
 * 非收敛（预算耗尽 / 用户停止）必须标「未收敛」。
 */

const pad = (n) => String(n).padStart(2, "0");
const dateLabel = (iso) => {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const titleOf = (topic) => {
  const origin = String((topic && topic.origin) || "").trim().split(/\n+/)[0] || "";
  return origin ? `${origin.replace(/[。.!！?？]$/, "")} · 讨论快照` : "讨论快照";
};

/** 收敛状态：只有「自然收敛」算已收敛；预算耗尽、用户停止、进程中断都算未收敛。 */
export const artifactStatus = (topic) => {
  const reason = topic && topic.stopReason;
  if (!topic) return "未收敛（没有讨论段）";
  // 先看结束原因：预算/暂停/中断都不是收敛，哪怕 Topic 已关闭
  if (reason === "budget") return "未收敛（预算耗尽）";
  if (reason === "paused") return "未收敛（用户暂停）";
  if (reason === "interrupted") return "未收敛（进程中断）";
  if (topic.state === "concluded") return "已收敛";
  if (topic.state === "stopped") return "未收敛（用户停止）";
  return "未收敛";
};

/** 从这一段的发言里收集证据：文件:行号，去重后最多 20 条。 */
const evidenceOf = (room, topic) => {
  const out = [];
  let lastFile = null;
  for (const message of Array.isArray(room.messages) ? room.messages : []) {
    if (message.topicId && message.topicId !== topic.id) continue;
    for (const ref of Array.isArray(message.refs) ? message.refs : []) {
      const text = String(ref || "").trim();
      if (!text) continue;
      const line = /^第\s*(\d+)\s*行$/.exec(text);
      if (line) {
        if (lastFile) out.push(`${lastFile}:${line[1]}`);
        continue;
      }
      if (/\.[a-z0-9]{2,5}$/i.test(text) || text.includes("/")) {
        lastFile = text;
        out.push(text);
      }
    }
  }
  return [...new Set(out)].slice(0, 20);
};

const bullets = (rows, fallback) => {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row) => String((row && row.text) || row || "").trim())
    .filter(Boolean);
  if (list.length === 0) return [`- ${fallback}`];
  return list.map((text) => `- ${text}`);
};

/** 这一段里用户发的图片：附件 id 是稳定事实，宽高只作辅助。 */
const imagesOf = (room, topic) => {
  const out = [];
  for (const message of Array.isArray(room.messages) ? room.messages : []) {
    if (message.topicId && message.topicId !== topic.id) continue;
    for (const image of Array.isArray(message.images) ? message.images : []) {
      if (!image || !image.attachmentId) continue;
      out.push({
        name: image.name || "图片",
        dims: image.width && image.height ? `${image.width}×${image.height}` : "",
        id: String(image.attachmentId),
        by: message.memberId === "you" ? "你" : (message.name || ""),
      });
    }
  }
  return out;
};

/** 生成 Markdown 正文（纯函数，便于单测）。 */
export function buildArtifactMarkdown({ room, topic, version = 1, at = new Date().toISOString() }) {
  const conclusion = room.conclusion || {};
  const members = (room.participants || []).map((member) => member.name).filter(Boolean).join("、") || "（无成员）";
  const index = Array.isArray(room.topics) ? room.topics.indexOf(topic) + 1 : 1;
  const status = artifactStatus(topic);
  const answer = String(conclusion.answer || "").trim() || "讨论没有得出结论。";
  const open = [
    ...(Array.isArray(conclusion.divergences) ? conclusion.divergences : []),
    ...(Array.isArray(conclusion.open) ? conclusion.open : []),
  ];
  const evidence = evidenceOf(room, topic);
  const images = imagesOf(room, topic);

  const lines = [
    `# ${titleOf(topic)}`,
    "",
    `**${status}**`,
    "",
    `Topic #${index > 0 ? index : 1} · ${dateLabel(topic.startedAt || at)} · 参与成员：${members}`,
    "",
    "## 一、原始诉求",
    "",
    String(topic.origin || "（这段没有记录原始诉求）").trim(),
    "",
    "## 二、最终答案",
    "",
    answer,
    "",
    "## 三、达成共识",
    "",
    ...bullets(conclusion.consensus, "没有形成可复述的共识。"),
    "",
    "## 四、分歧与待确认",
    "",
    ...bullets(open, "没有记录到未解决的分歧。"),
    "",
    "## 五、证据与引用",
    "",
    ...(evidence.length > 0 ? evidence.map((item) => `- ${item}`) : ["- （这段讨论没有引用具体文件）"]),
  ];

  if (images.length > 0) {
    lines.push(
      "",
      "## 六、图片",
      "",
      ...images.map((image) => `- ${image.by ? image.by + "：" : ""}${image.name}`
        + (image.dims ? `（${image.dims}）` : "") + ` · 附件 \`${image.id}\``),
      "",
      "> 图片保存在 DSH 附件里，可在会话的「讨论」页签里查看原图。",
    );
  }

  lines.push(
    "",
    "---",
    "",
    `快照 v${version} · 生成于 ${dateLabel(at)} · Muse 群聊`,
    "",
  );
  return lines.join("\n");
}

/** @param {{ store: { persist: () => void } }} deps */
export function createArtifacts({ store }) {
  /** 为某一段生成一份新版本快照（不覆盖旧版）。 */
  const generate = (room, { topicId = null } = {}) => {
    if (!room || !Array.isArray(room.topics) || room.topics.length === 0) return null;
    const topic = room.topics.find((item) => item.id === (topicId || room.activeTopicId))
      || room.topics[room.topics.length - 1];
    if (!topic) return null;
    if (!Array.isArray(room.artifacts)) room.artifacts = [];
    const previous = room.artifacts.filter((artifact) => artifact && artifact.topicId === topic.id);
    const version = previous.length + 1;
    const at = new Date().toISOString();
    const artifact = {
      id: `${room.id}-art${room.artifacts.length + 1}`,
      topicId: topic.id,
      version,
      at,
      status: artifactStatus(topic),
      title: titleOf(topic),
      markdown: buildArtifactMarkdown({ room, topic, version, at }),
    };
    room.artifacts.push(artifact);
    store.persist();
    return artifact;
  };

  const find = (room, artifactId) =>
    (Array.isArray(room.artifacts) ? room.artifacts : []).find((artifact) => artifact && artifact.id === artifactId) || null;

  return { generate, find, build: buildArtifactMarkdown, statusOf: artifactStatus };
}
