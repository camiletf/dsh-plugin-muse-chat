/* global window, document */
/**
 * Muse 群聊 · 客户端（DSH 原生槽位版）
 *
 * 严格对应三屏原型（docs/prototypes/muse-group-chat.html）：
 *   ① 工作区 · 新建      → conversation.hero.options（空白会话首页，与 workspace/preset 同排的「群聊」）
 *   ③ 群聊设置           → 由 ① 点开的设置弹层（参与者/角色/模式/深度/预算/结论结构）
 *   ② 群聊会话           → 暂在同一个弹层里预览（时间线 + 右栏 + 结论卡）；B 切片改为会话内的聊天行
 *
 * 只读切片：数据为本地假数据，不接引擎。样式全部走 --dsw-alias-* 主题 token。
 */
window.__ModuleLoader__.load({
  id: '@camiletf/dsh-plugin-muse-chat',
  factory: (require) => {
    /** 建完房间后刷新客户端会话/工作区列表，避免新会话落到「未分组」。 */
    let refreshLists = () => {};
    /** apply 时捕获的客户端上下文，用于走和 UI 相同的新建会话路径。 */
    let clientCtx = null;
    /** 哪些 session 已经有群聊房间：用于接管底部输入框。 */
    const roomSessions = new Set();
    /** 正在查看哪一段 Topic（历史段时输入框要禁用）。 */
    const topicView = { roomId: null, topicId: null };
    let roomSessionsReady = false;

    async function loadRoomSessions() {
      try {
        const res = await fetch('/muse-chat/api/rooms');
        const body = await res.json();
        if (body && body.ok && Array.isArray(body.rooms)) {
          roomSessions.clear();
          for (const room of body.rooms) {
            if (room && !room.superseded && typeof room.sessionId === 'string') roomSessions.add(room.sessionId);
          }
          roomSessionsReady = true;
        }
      } catch (error) { /* 忽略 */ }
    }

    const React = require('react');
    const h = React.createElement;

    /** 诊断用错误边界：视图渲染抛错时，把错误与堆栈直接画在面板里。 */
    function withBoundary(Inner, label) {
      return class MuseBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { error: null };
        }
        static getDerivedStateFromError(error) {
          return { error };
        }
        componentDidCatch(error, info) {
          console.error('[muse-chat] ' + label + ' 渲染失败', error, info);
        }
        render() {
          const error = this.state.error;
          if (!error) return h(Inner, this.props);
          const stack = String((error && error.stack) || '').split('\n').slice(0, 8).join('\n');
          return h('div', {
            className: 'muse-scope',
            style: {
              padding: 14, margin: 12, fontSize: 12, lineHeight: 1.6, color: 'var(--muse-danger)',
              fontFamily: 'ui-monospace,SFMono-Regular,monospace', whiteSpace: 'pre-wrap',
              background: 'var(--muse-danger-panel)', border: '1px solid var(--muse-danger-line)', borderRadius: 8,
            },
          },
            '[' + label + '] 渲染出错：' + String((error && error.message) || error),
            '\n\n' + stack);
        }
      };
    }
    const { useState, useEffect, useRef } = React;

    /**
     * 作用域样式层（0.194）。
     *
     * 之前所有样式都是 inline style：没有 hover / focus-visible / disabled，
     * 深色主题下写死的浅色也不会跟着变。这里只做「inline 样式做不到的事」：
     *   · 用 color-mix 从 DSH 主题 token 派生一组随主题明暗自适应的颜色变量；
     *   · 交互状态（hover / active / focus-visible / disabled）；
     *   · 细滚动条和 reduced-motion。
     * 所有选择器都挂在 .muse-scope 下，不碰宿主和别的插件。
     */
    const MUSE_STYLE = `
.muse-scope {
  --muse-danger: color-mix(in srgb, #ef4444 72%, var(--dsw-alias-label-primary, #0f1115));
  --muse-danger-bg: color-mix(in srgb, #ef4444 14%, transparent);
  --muse-danger-panel: color-mix(in srgb, #ef4444 8%, var(--dsw-alias-bg-base, #fff));
  --muse-danger-line: color-mix(in srgb, #ef4444 32%, var(--dsw-alias-border-l2, rgba(0,0,0,.1)));
  --muse-warn: color-mix(in srgb, #f59e0b 72%, var(--dsw-alias-label-primary, #0f1115));
  --muse-warn-bg: color-mix(in srgb, #f59e0b 16%, transparent);
  --muse-warn-panel: color-mix(in srgb, #f59e0b 9%, var(--dsw-alias-bg-base, #fff));
  --muse-warn-line: color-mix(in srgb, #f59e0b 34%, var(--dsw-alias-border-l2, rgba(0,0,0,.1)));
  --muse-ok: color-mix(in srgb, #22c55e 68%, var(--dsw-alias-label-primary, #0f1115));
  --muse-ok-bg: color-mix(in srgb, #22c55e 16%, transparent);
  --muse-blue: color-mix(in srgb, #3b82f6 72%, var(--dsw-alias-label-primary, #0f1115));
  --muse-blue-bg: color-mix(in srgb, #3b82f6 14%, transparent);
  --muse-purple: color-mix(in srgb, #7c3aed 72%, var(--dsw-alias-label-primary, #0f1115));
  --muse-purple-bg: color-mix(in srgb, #7c3aed 14%, transparent);
  --muse-muted: var(--dsw-alias-label-tertiary, #61666b);
  --muse-muted-bg: color-mix(in srgb, #6b7280 14%, transparent);
  /* 中性“抬升面”：深色主题下不能直接用浅色 fill，否则头像/发送按钮会变白块 */
  --muse-soft: color-mix(in srgb, var(--dsw-alias-label-primary, #0f1115) 7%, var(--dsw-alias-bg-base, #fff));
  /* 自己的气泡：浅色主题是淡绿，深色主题自动变暗绿；文字始终用 label-primary */
  --muse-self-bg: color-mix(in srgb, #7cc45f 26%, var(--dsw-alias-bg-base, #fff));
  --muse-self-fg: var(--dsw-alias-label-primary, #0f1115);
}
.muse-scope button {
  transition: filter .12s ease, opacity .12s ease;
}
.muse-scope button:hover:not(:disabled) { filter: brightness(.96); }
.muse-scope button:active:not(:disabled) { filter: brightness(.92); }
.muse-scope button:disabled { opacity: .55; cursor: default !important; }
.muse-scope button:focus-visible,
.muse-scope input:focus-visible,
.muse-scope select:focus-visible,
.muse-scope [tabindex]:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe) !important;
  outline-offset: 2px;
}
.muse-scope textarea:focus-visible { outline: none !important; }
.muse-scope .muse-card:focus-within {
  border-color: var(--dsw-alias-brand-primary, #4d6bfe) !important;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 18%, transparent) !important;
}
.muse-scope * {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--dsw-alias-label-quaternary, #979da6) 55%, transparent) transparent;
}
.muse-scope ::-webkit-scrollbar { width: 8px; height: 8px; }
.muse-scope ::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--dsw-alias-label-quaternary, #979da6) 45%, transparent);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: content-box;
}
.muse-scope ::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--dsw-alias-label-quaternary, #979da6) 68%, transparent);
  background-clip: content-box;
}
.muse-scope ::-webkit-scrollbar-track { background: transparent; }
@media (prefers-reduced-motion: reduce) {
  .muse-scope * { transition: none !important; animation: none !important; }
}
`;

    /* ================================================================ 假数据 */

    const FAKE = {
      topic: '如何把规则引擎从 discussion 运行时里拆出来？',
      mode: '协作讨论',
      depth: 'standard',
      phase: 'challenge',
      turnsUsed: 4,
      turnsMax: 24,
      costCny: 0.42,
      costMax: 3,
      wallLabel: '6:12 / 15:00',
      participants: [
        { id: 'p1', name: '架构师', role: 'architect', model: 'v4-flash', color: 'a1', state: 'done' },
        { id: 'p2', name: '风险官', role: 'risk', model: 'v4-flash', color: 'a2', state: 'now' },
        { id: 'p3', name: '测试员', role: 'tester', model: 'v4-flash', color: 'a3', state: 'wait' },
      ],
      messages: [
        {
          kind: 'speech', who: '架构师', role: 'architect', color: 'a1', time: '14:02', model: 'v4-flash',
          text: '我建议按「规则即数据」拆：先抽出可序列化的规则文档，再谈执行器。理由是现在 11k 行的 discussion 已经把状态机和策略耦在一起，直接切执行器会牵动 schema。',
          tool: 'discussion_get_state · 12ms',
        },
        {
          kind: 'speech', who: '风险官', role: 'risk', color: 'a2', time: '14:03', model: 'v4-flash',
          text: '反对先动 schema。现有 migration 已经到 047，规则文档化会把 15 张表里的三张变成双写；我要求给出回滚路径，否则先做并行写、跑一周再切。',
        },
        { kind: 'user', time: '14:04', text: '@风险官 回滚路径具体指哪一层？表结构还是执行器？' },
        {
          kind: 'speech', who: '风险官', role: 'risk', color: 'a2', time: '14:05', model: 'v4-flash',
          text: '两层都要。表结构层面用双写 + 影子读；执行器层面保留旧路径开关，按 run 粒度灰度。',
          speaking: true,
        },
        { kind: 'speech', who: '测试员', role: 'tester', color: 'a3', time: '14:06', model: 'v4-flash', text: '我补一条：灰度要能按 run 回放，否则验收标准没法定。' },
      ],
      conclusion: {
        consensus: [
          { text: '规则先文档化，再切执行器', by: '架构师' },
          { text: '灰度按 run 粒度，不按项目', by: '风险官' },
        ],
        divergences: [
          { text: '三张表双写周期：1 周 vs 2 周', by: '架构师 / 风险官' },
          { text: '是否先补 migration 047 的审计列', by: '测试员' },
        ],
        evidence: [
          { text: 'src/discussion/run-store.ts:455', note: '一个会话只允许一个活跃 run' },
          { text: 'migrations/047_tool_calls.sql', note: '审计表已存在' },
        ],
        invalid: [{ text: 'src/rule-engine/exec.ts', note: '文件不存在' }],
      },
    };

    /* ================================================================ 设计 token */

    const T = {
      text: 'var(--dsw-alias-label-primary, #0f1115)',
      text2: 'var(--dsw-alias-label-secondary, #43454a)',
      text3: 'var(--dsw-alias-label-tertiary, #61666b)',
      text4: 'var(--dsw-alias-label-quaternary, #979da6)',
      bg: 'var(--dsw-alias-bg-base, #fff)',
      fill: 'var(--dsw-alias-fill-l1, #f5f6f7)',
      fill2: 'var(--dsw-alias-fill-l2, #f1f3f5)',
      line: 'var(--dsw-alias-border-l1, rgba(0,0,0,.05))',
      line2: 'var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
      brand: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      brandSoft: 'var(--dsw-alias-bg-brand-soft, rgba(77,107,254,.08))',
      green: 'var(--dsw-alias-label-success, #22c55e)',
      red: 'var(--dsw-alias-label-error, #ef4444)',
    };

    const S = {
      /* ① 入口卡片 */
      card: {
        maxWidth: 720, margin: '0 auto 8px', display: 'flex', alignItems: 'center', gap: 11,
        padding: '10px 12px', border: `1px solid ${T.line2}`, borderRadius: 10,
        background: 'linear-gradient(180deg, rgba(77,107,254,.05), var(--dsw-alias-bg-base, #fff))', cursor: 'pointer', textAlign: 'left', width: '100%',
      },
      cardIcon: { width: 30, height: 30, borderRadius: 8, background: T.brandSoft, display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', color: T.brand },
      cardBody: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 },
      cardTitle: { fontSize: 13, fontWeight: 600, color: T.text },
      cardSub: { fontSize: 11.5, color: T.text3 },
      spacer: { flex: 1 },
      tag: { fontSize: 10.5, padding: '1px 6px', borderRadius: 999, background: T.brandSoft, color: T.brand, border: '1px solid transparent', whiteSpace: 'nowrap' },
      tagGray: { fontSize: 10.5, padding: '1px 6px', borderRadius: 999, background: 'var(--muse-soft)', color: T.text3, border: `1px solid ${T.line}`, whiteSpace: 'nowrap' },

      /* ③ 设置弹层 */
      overlay: { position: 'fixed', inset: 0, zIndex: 2147483000, background: 'rgba(15,17,21,.28)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 },
      modal: { width: 'min(660px, 94vw)', maxHeight: '88vh', overflow: 'auto', background: T.bg, color: T.text, borderRadius: 12, boxShadow: '0 24px 64px rgba(15,17,21,.2)', fontSize: 13 },
      modalHead: { display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `1px solid ${T.line}` },
      modalTitle: { fontSize: 14, fontWeight: 600 },
      modalBody: { padding: '14px 16px' },
      field: { marginBottom: 14 },
      label: { display: 'block', fontSize: 11.5, color: T.text3, marginBottom: 5 },
      help: { fontSize: 11, color: T.text4, marginTop: 4 },
      input: { width: '100%', boxSizing: 'border-box', border: `1px solid ${T.line2}`, borderRadius: 8, padding: '7px 9px', fontSize: 12.5, background: T.bg, color: T.text, outline: 'none' },
      prow: { display: 'grid', gridTemplateColumns: '26px 1fr 104px 120px 22px', gap: 8, alignItems: 'center', padding: '6px 0', borderBottom: `1px dashed ${T.line}` },
      rm: { color: T.text4, textAlign: 'center', fontSize: 14 },
      add: { display: 'flex', alignItems: 'center', gap: 6, padding: '7px 0', color: T.brand, fontSize: 12 },
      seg: { display: 'inline-flex', border: `1px solid ${T.line2}`, borderRadius: 8, overflow: 'hidden' },
      segOn: { padding: '5px 11px', fontSize: 12, border: 0, background: 'var(--muse-soft)', color: T.text, fontWeight: 600, cursor: 'pointer' },
      segOff: { padding: '5px 11px', fontSize: 12, border: 0, background: 'transparent', color: T.text3, cursor: 'pointer' },
      row2: { display: 'flex', gap: 8 },
      modalFoot: { display: 'flex', alignItems: 'center', gap: 8, padding: '11px 16px', borderTop: `1px solid ${T.line}`, background: 'var(--muse-soft)' },
      btn: { padding: '5px 12px', borderRadius: 8, border: `1px solid ${T.line2}`, background: T.bg, color: T.text2, fontSize: 12.5, cursor: 'pointer' },
      btnPrimary: { padding: '5px 12px', borderRadius: 8, border: `1px solid ${T.text}`, background: T.text, color: T.bg, fontSize: 12.5, cursor: 'pointer' },
      btnSm: { fontSize: 11, padding: '2px 9px', borderRadius: 6, border: `1px solid ${T.line2}`, background: 'transparent', color: T.text2, cursor: 'pointer' },
      btnSmBrand: { borderColor: 'transparent', background: T.brandSoft, color: T.brand },

      /* ② 会话视图 */
      view: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: T.bg, color: T.text, fontSize: 13, lineHeight: 1.55 },
      viewHead: { display: 'flex', alignItems: 'center', gap: 8, padding: '9px 16px', borderBottom: `1px solid ${T.line}` },
      viewTitle: { fontSize: 13, fontWeight: 600 },
      chip: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 999, background: 'var(--muse-soft)', border: `1px solid ${T.line}`, fontSize: 11, color: T.text3, whiteSpace: 'nowrap' },
      chipBrand: { background: T.brandSoft, borderColor: 'transparent', color: T.brand },
      stats: { display: 'flex', gap: 12, fontSize: 11, color: T.text4 },
      body: { display: 'flex', flex: 1, minHeight: 0 },
      scroll: { flex: 1, overflow: 'auto', minHeight: 0, padding: '16px 18px 10px' },
      inner: { maxWidth: 720, margin: '0 auto' },
      sys: { display: 'flex', alignItems: 'center', gap: 8, color: T.text4, fontSize: 11, margin: '2px 0 14px' },
      msg: { display: 'grid', gridTemplateColumns: '26px 1fr', gap: 10, marginBottom: 15 },
      who: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 },
      name: { fontSize: 12.5, fontWeight: 600 },
      role: { fontSize: 10, color: T.text3, background: 'var(--muse-soft)', border: `1px solid ${T.line}`, padding: '0 6px', borderRadius: 999 },
      meta: { fontSize: 10, color: T.text4 },
      time: { fontSize: 10, color: T.text4, marginLeft: 'auto' },
      text: { fontSize: 13, color: T.text2, whiteSpace: 'pre-wrap' },
      bubble: { background: 'var(--dsw-alias-bg-layer-2, #fbfcff)', border: `1px solid ${T.line2}`, borderRadius: 10, padding: '9px 11px', marginLeft: -2 },
      userBubble: { background: 'var(--muse-soft)', borderRadius: 10, padding: '8px 11px' },
      tool: { display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 6, padding: '2px 7px', borderRadius: 6, background: 'var(--muse-soft)', border: `1px solid ${T.line}`, fontSize: 10.5, color: T.text3 },
      util: { display: 'flex', gap: 6, marginTop: 7 },

      /* 结论卡 */
      concl: { border: `1px solid ${T.line2}`, borderRadius: 10, overflow: 'hidden', marginTop: 4, marginBottom: 8 },
      conclHead: { display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', borderBottom: `1px solid ${T.line}`, background: 'var(--muse-soft)' },
      grid: { display: 'grid', gridTemplateColumns: '1fr 1fr' },
      cell: { padding: '9px 12px', borderBottom: `1px solid ${T.line}`, borderRight: `1px solid ${T.line}` },
      cellH: { margin: '0 0 5px', fontSize: 10.5, fontWeight: 600, color: T.text3 },
      li: { listStyle: 'none', fontSize: 12, color: T.text2, margin: '0 0 4px', paddingLeft: 9, position: 'relative' },
      dot: { position: 'absolute', left: 0, top: 7, width: 4, height: 4, borderRadius: '50%', background: T.text4 },
      by: { color: T.text4, fontSize: 10.5, marginLeft: 4 },
      ev: { fontSize: 10.5, color: T.brand, background: T.brandSoft, borderRadius: 4, padding: '0 5px', marginRight: 4 },
      evBad: { color: T.red, background: 'var(--muse-danger-bg)' },
      conclFoot: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', color: T.text4, fontSize: 11 },

      /* 右栏 */
      rail: { width: 212, borderLeft: `1px solid ${T.line}`, padding: 12, background: 'var(--muse-soft)', overflow: 'auto', flex: '0 0 auto' },
      railH: { fontSize: 10.5, color: T.text4, fontWeight: 600, margin: '0 0 8px' },
      prow2: { display: 'flex', alignItems: 'center', gap: 7, padding: '5px 7px', borderRadius: 8, marginBottom: 3 },
      prowOn: { background: T.bg, boxShadow: `inset 0 0 0 1px ${T.line2}` },
      st: { marginLeft: 'auto', fontSize: 9.5, padding: '0 6px', borderRadius: 999, background: T.bg, color: T.text3, border: `1px solid ${T.line}` },
      stNow: { background: T.brandSoft, color: T.brand, borderColor: 'transparent' },
      budget: { marginTop: 10, padding: 9, border: `1px solid ${T.line2}`, borderRadius: 10, background: T.bg },
      bw: { display: 'flex', justifyContent: 'space-between', fontSize: 11, color: T.text3, marginBottom: 4 },
      bar: { height: 4, borderRadius: 999, background: 'var(--muse-soft)', overflow: 'hidden', margin: '0 0 8px' },
      hint: { padding: '8px 16px', borderTop: `1px solid ${T.line}`, color: T.text4, fontSize: 11 },
      /* ───────── 新建群聊向导（v1.4）───────── */
      wizModal: {
        width: 'min(1120px, 96vw)', maxHeight: '92vh', overflow: 'hidden',
        display: 'flex', flexDirection: 'column',
        background: T.bg, color: T.text, borderRadius: 14,
        boxShadow: '0 24px 64px rgba(15,17,21,.22)', fontSize: 13,
      },
      wizHead: { display: 'flex', alignItems: 'center', gap: 10, padding: '14px 18px 10px' },
      wizHeadIcon: {
        width: 34, height: 34, borderRadius: 10, background: T.brandSoft, color: T.brand,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
      },
      wizTitle: { fontSize: 15.5, fontWeight: 600 },
      wizSubtitle: { fontSize: 11.5, color: T.text3, marginTop: 2 },
      wizClose: { border: 0, background: 'transparent', cursor: 'pointer', color: T.text4, padding: 4, display: 'inline-flex' },
      wizSteps: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 0, padding: '4px 18px 14px' },
      wizStep: { display: 'flex', alignItems: 'center', gap: 7 },
      wizDotDone: {
        width: 22, height: 22, borderRadius: '50%', background: T.brand, color: T.bg,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
      },
      wizDotNow: {
        width: 22, height: 22, borderRadius: '50%', background: T.brand, color: '#fff',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 11.5, fontWeight: 600, flex: '0 0 auto',
      },
      wizDotIdle: {
        width: 22, height: 22, borderRadius: '50%', background: 'var(--muse-soft)', color: T.text4,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 11.5, border: `1px solid ${T.line2}`, flex: '0 0 auto',
      },
      wizStepTextNow: { fontSize: 12.5, fontWeight: 600, color: T.text, whiteSpace: 'nowrap' },
      wizStepText: { fontSize: 12.5, color: T.text4, whiteSpace: 'nowrap' },
      wizLine: { width: 96, height: 2, background: T.line2, margin: '0 12px', borderRadius: 1 },
      wizLineOn: { width: 96, height: 2, background: T.brand, margin: '0 12px', borderRadius: 1 },
      wizContent: { padding: '0 18px', overflow: 'auto', flex: 1, minHeight: 0 },
      wizColumns: { display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 380px', gap: 16, alignItems: 'start' },
      wizLeft: {
        border: `1px solid ${T.line}`, borderRadius: 12, padding: 14, background: T.bg,
        display: 'flex', flexDirection: 'column', gap: 14,
      },
      wizRight: {
        border: `1px solid ${T.line}`, borderRadius: 12, background: 'var(--muse-soft)',
        display: 'flex', flexDirection: 'column', minHeight: 0,
      },
      wizRightBody: { padding: '12px 14px 14px', overflow: 'auto' },
      wizSection: { display: 'flex', flexDirection: 'column', gap: 8 },
      wizSectionTitle: { fontSize: 13, fontWeight: 600 },
      wizSectionSub: { fontSize: 11, color: T.text4, marginTop: -4 },
      wizHeadRow: { display: 'flex', alignItems: 'center', gap: 8 },
      wizGhostBtn: {
        fontSize: 11.5, padding: '4px 10px', borderRadius: 8, cursor: 'pointer',
        border: `1px solid ${T.line2}`, background: T.bg, color: T.text2, fontFamily: 'inherit',
      },
      wizCard: {
        display: 'flex', alignItems: 'center', gap: 9, padding: '9px 10px',
        border: `1px solid ${T.line2}`, borderRadius: 10, cursor: 'pointer', background: T.bg,
      },
      wizCardOn: {
        display: 'flex', alignItems: 'center', gap: 9, padding: '9px 10px',
        border: `1px solid ${T.brand}`, borderRadius: 10, cursor: 'pointer',
        background: T.brandSoft, boxShadow: '0 0 0 2px rgba(77,107,254,.08)',
      },
      wizGrip: { color: T.text4, fontSize: 11, letterSpacing: -2, flex: '0 0 auto', cursor: 'grab' },
      wizAvatar: {
        width: 30, height: 30, borderRadius: 9, display: 'flex',
        alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
      },
      wizAvatarLg: {
        width: 38, height: 38, borderRadius: 11, background: T.brandSoft, color: T.brand,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
      },
      wizCardBody: { minWidth: 0, flex: 1 },
      wizCardName: { fontSize: 13, fontWeight: 600, color: T.text },
      wizCardSub: { fontSize: 11, color: T.text4, marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      wizDutyBadge: {
        fontSize: 10.5, padding: '2px 8px', borderRadius: 999, background: 'var(--muse-danger-bg)',
        color: 'var(--muse-danger)', flex: '0 0 auto', whiteSpace: 'nowrap',
      },
      wizModelChip: {
        fontSize: 10.5, padding: '2px 8px', borderRadius: 999, background: 'var(--muse-soft)',
        color: T.text3, border: `1px solid ${T.line}`, flex: '0 0 auto',
        maxWidth: 190, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      wizIconBtn: {
        border: 0, background: 'transparent', cursor: 'pointer', color: T.text4,
        fontSize: 12, padding: 3, flex: '0 0 auto', fontFamily: 'inherit',
      },
      wizStrategyRow: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 },
      wizStrategyLabel: { fontSize: 11.5, color: T.text3 },
      wizOptions: { display: 'flex', gap: 8, flexWrap: 'wrap' },
      wizOption: {
        flex: '1 1 150px', minWidth: 140, textAlign: 'left', cursor: 'pointer',
        padding: '8px 10px', borderRadius: 10, fontFamily: 'inherit',
        border: `1px solid ${T.line2}`, background: T.bg,
      },
      wizOptionOn: {
        flex: '1 1 150px', minWidth: 140, textAlign: 'left', cursor: 'pointer',
        padding: '8px 10px', borderRadius: 10, fontFamily: 'inherit',
        border: `1px solid ${T.brand}`, background: T.brandSoft,
      },
      wizOptionHead: { display: 'flex', alignItems: 'center', gap: 6 },
      wizOptionTitle: { fontSize: 12.5, fontWeight: 600, color: T.text2 },
      wizOptionTitleOn: { fontSize: 12.5, fontWeight: 600, color: T.brand },
      wizOptionDesc: { fontSize: 10.5, color: T.text4, marginTop: 2, lineHeight: 1.5 },
      wizOptionDescOn: { fontSize: 10.5, color: T.text3, marginTop: 2, lineHeight: 1.5 },
      wizOptionTick: {
        marginLeft: 'auto', width: 14, height: 14, borderRadius: '50%', background: T.brand,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      },
      wizDetailHead: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 },
      wizDetailName: { fontSize: 14.5, fontWeight: 600 },
      wizProfileBadge: {
        fontSize: 10, padding: '1px 7px', borderRadius: 999, background: T.brandSoft,
        color: T.brand, display: 'inline-block', marginTop: 3,
      },
      wizDetailDesc: { fontSize: 11.5, color: T.text3, lineHeight: 1.65, marginBottom: 12 },
      wizField: { marginBottom: 12 },
      wizLabel: { display: 'block', fontSize: 11.5, color: T.text3, marginBottom: 5, fontWeight: 600 },
      wizSelect: {
        width: '100%', boxSizing: 'border-box', border: `1px solid ${T.line2}`, borderRadius: 8,
        padding: '6px 8px', fontSize: 12, background: T.bg, color: T.text, outline: 'none', fontFamily: 'inherit',
      },
      wizSelectOff: {
        width: '100%', boxSizing: 'border-box', border: `1px solid ${T.line}`, borderRadius: 8,
        padding: '6px 8px', fontSize: 12, background: 'var(--muse-soft)', color: T.text4, outline: 'none',
        fontFamily: 'inherit', cursor: 'not-allowed',
      },
      wizTextarea: {
        width: '100%', boxSizing: 'border-box', border: `1px solid ${T.line2}`, borderRadius: 8,
        padding: '8px 9px', fontSize: 12, background: T.bg, color: T.text, outline: 'none',
        lineHeight: 1.7, resize: 'vertical', fontFamily: 'inherit',
      },
      wizInput: {
        width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8,
        border: `1px solid ${T.line}`, background: T.bg, color: T.text,
        fontSize: 13, outline: 'none',
      },
      wizCounter: { fontSize: 10, color: T.text4, textAlign: 'right', marginTop: 3 },
      wizCheck: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: T.text3, cursor: 'pointer' },
      wizModelRow: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 7 },
      wizCallout: {
        marginTop: 12, padding: '10px 12px', borderRadius: 10,
        background: T.bg, border: `1px solid ${T.line}`, display: 'flex', flexDirection: 'column', gap: 8,
      },
      wizCalloutTitle: { fontSize: 11.5, fontWeight: 600, color: T.text3 },
      wizCalloutRow: { display: 'flex', alignItems: 'flex-start', gap: 8 },
      wizCalloutIcon: {
        width: 22, height: 22, borderRadius: 7, background: T.brandSoft, color: T.brand,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
      },
      wizCalloutHead: { fontSize: 12, fontWeight: 600, color: T.text },
      wizCalloutText: { fontSize: 11, color: T.text4, lineHeight: 1.6, marginTop: 1 },
      wizTabs: { display: 'flex', borderBottom: `1px solid ${T.line}`, padding: '8px 10px 0', gap: 6 },
      wizTab: {
        flex: 1, border: 0, background: 'transparent', cursor: 'pointer', padding: '6px 8px',
        fontSize: 12, color: T.text4, borderBottom: '2px solid transparent', fontFamily: 'inherit',
      },
      wizTabOn: {
        flex: 1, border: 0, background: 'transparent', cursor: 'pointer', padding: '6px 8px',
        fontSize: 12, color: T.brand, fontWeight: 600, borderBottom: `2px solid ${T.brand}`, fontFamily: 'inherit',
      },
      wizEmpty: { padding: '28px 0', textAlign: 'center', fontSize: 12, color: T.text4 },
      wizHelp: { fontSize: 11, color: T.text4, lineHeight: 1.7, marginBottom: 8 },
      wizLayer: {
        display: 'flex', flexDirection: 'column', gap: 2, padding: '7px 10px',
        borderRadius: 8, background: 'var(--muse-soft)', marginBottom: 6, fontSize: 11.5, lineHeight: 1.6,
      },
      wizSingle: { maxWidth: 640, margin: '0 auto', paddingBottom: 8 },
      wizFoot: {
        display: 'flex', alignItems: 'center', gap: 10, padding: '12px 18px',
        borderTop: `1px solid ${T.line}`, marginTop: 14,
      },
      wizFootText: { fontSize: 11.5, color: T.text4 },
    };

    function barFill(w, warn) {
      return { display: 'block', height: '100%', width: w, background: warn ? 'var(--muse-warn)' : T.brand, borderRadius: 999 };
    }

    function avatarStyle(color, size) {
      return {
        width: size, height: size, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        fontSize: size <= 18 ? 9 : size >= 34 ? 15 : 12, fontWeight: 600, color: T.text2, flex: '0 0 auto',
        background: color === 'a1' ? 'var(--muse-blue-bg)' : color === 'a2' ? 'var(--muse-warn-bg)' : color === 'a3' ? 'var(--muse-ok-bg)' : 'var(--muse-soft)',
        border: '1.5px solid ' + T.bg,
      };
    }

    /* ---------------------------------------------------------------- 房间（B1a）
     * 房间由宿主 /muse-chat/api/rooms 持久到内存；客户端按 sessionId 查，
     * 只有查到房间的会话才渲染讨论卡片，普通会话完全无感。
     */
    async function fetchRoom(sessionId) {
      if (!sessionId) return null;
      try {
        const res = await fetch('/muse-chat/api/rooms/by-session/' + encodeURIComponent(sessionId));
        const body = await res.json();
        return body && body.ok ? body.room : null;
      } catch (error) { return null; }
    }
    async function createRoom(payload) {
      const res = await fetch('/muse-chat/api/rooms', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      let body = null;
      try { body = await res.json(); } catch (error) { body = null; }
      if (!res.ok || !body || body.ok !== true) {
        throw new Error(body && body.error && body.error.message ? body.error.message : 'HTTP ' + res.status);
      }
      return body.room;
    }

    /**
     * 房间快照的共享通道（0.195）。
     *
     * 以前讨论视图和输入框各自轮询，同一个 2.5s 发两个请求。
     * 现在按 sessionId 合并：有订阅者才轮询，视图与输入框共享同一份快照；
     * 任何一方更新（建房/插话/暂停/整理）都会立刻推给另一方。
     */
    const roomChannels = new Map();
    function roomChannel(sessionId) {
      let channel = roomChannels.get(sessionId);
      if (!channel) {
        channel = { room: undefined, loaded: false, listeners: new Set(), timer: null, polling: false };
        roomChannels.set(sessionId, channel);
      }
      return channel;
    }
    function publishRoom(sessionId, room) {
      if (!sessionId) return;
      const channel = roomChannel(sessionId);
      channel.room = room;
      channel.loaded = true;
      for (const listener of [...channel.listeners]) {
        try { listener(room); } catch (error) { /* 单个订阅者失败不影响其它 */ }
      }
    }
    async function pollRoom(sessionId, channel) {
      if (channel.polling || channel.listeners.size === 0) return;
      channel.polling = true;
      try {
        const room = await fetchRoom(sessionId);
        if (roomChannels.get(sessionId) === channel) publishRoom(sessionId, room || null);
      } catch (error) { /* 下一轮再试 */ } finally {
        channel.polling = false;
      }
      if (roomChannels.get(sessionId) !== channel || channel.listeners.size === 0) return;
      const running = channel.room && channel.room.status === 'running';
      channel.timer = setTimeout(() => {
        channel.timer = null;
        void pollRoom(sessionId, channel);
      }, running ? 1500 : 2500);
    }
    /** 视图和输入框共用：返回 [room, update, loaded]。 */
    function useRoomChannel(sessionId) {
      const [room, setRoom] = useState(() => (sessionId ? roomChannel(sessionId).room : null) || null);
      const [loaded, setLoaded] = useState(() => Boolean(sessionId && roomChannel(sessionId).loaded));
      useEffect(() => {
        if (!sessionId) return undefined;
        const channel = roomChannel(sessionId);
        const listener = (value) => { setRoom(value || null); setLoaded(true); };
        channel.listeners.add(listener);
        if (channel.loaded) listener(channel.room);
        else setRoom(null);
        if (!channel.timer && !channel.polling) void pollRoom(sessionId, channel);
        return () => {
          channel.listeners.delete(listener);
          if (channel.listeners.size === 0 && channel.timer) {
            clearTimeout(channel.timer);
            channel.timer = null;
          }
        };
      }, [sessionId]);
      const update = (next) => {
        const current = roomChannel(sessionId).room || null;
        publishRoom(sessionId, typeof next === 'function' ? next(current) : next);
      };
      return [room, update, loaded];
    }

    /* ================================================================ 组件 */

    /** 消息级显式选择：kind 决定谁参与、参与几次；action 由宿主判定。 */
    const PLAN_LABEL = { solo: '单答', panel: '多角度', mention: '点名', debate: '讨论' };
    const TOPIC_STATE_LABEL = { debating: '进行中', open: '进行中', concluded: '已收敛', stopped: '已停' };
    /** 任务台账用：这一条是从哪种意图派出来的。 */
    const REASON_LABEL = {
      opening: '开场', challenge: '接话', followup: '追问', chime: '主动插话',
      mention: '点名', solo: '单答', panel: '多角度',
      interject: '插话', resume: '续跑', review: '评审',
    };
    const TASK_LABEL = {
      running: { text: '进行中', color: T.brand, bg: T.brandSoft },
      queued: { text: '排队', color: T.text3, bg: T.fill },
      done: { text: '完成', color: 'var(--muse-ok)', bg: 'var(--muse-ok-bg)' },
      failed: { text: '失败', color: T.red, bg: 'var(--muse-danger-bg)' },
      interrupted: { text: '未完成', color: 'var(--muse-warn)', bg: 'var(--muse-warn-bg)' },
      skipped: { text: '跳过', color: T.text4, bg: T.fill },
    };

    /**
     * 讨论页签的输入框。
     *
     * 它必须**接管宿主 composer**：如果只画在视图里，页签内一个、底部原生一个，
     * 用户会看到两个输入框。
     * `conversation.composer` 是 chain 槽位，select 只拿得到 sessionId/session/
     * pendingInteraction，没有「当前页签」；但 `conversation.view` 是「一次只渲染一个」，
     * 所以在讨论视图挂载时注册、卸载时 dispose，就等价于「只在讨论页签接管」。
     * 切到「对话」页签时视图卸载，原生 composer 自动回来。
     */
    function GroupComposer(props) {
      const sessionId = props && props.sessionId;
      const [text, setText] = useState('');
      const [members, setMembers] = useState([]);
      const [mentions, setMentions] = useState([]);
      const [query, setQuery] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      // 与讨论视图共用同一个房间通道：不再自己轮询
      const [room, setRoom, roomLoaded] = useRoomChannel(sessionId);
      const [acting, setActing] = useState(false);
      /** 待发送的图片：{ id, name, mediaType, data(base64), preview(dataURL) } */
      const [images, setImages] = useState([]);
      const [dragOver, setDragOver] = useState(false);
      const fileRef = useRef(null);
      const inputRef = useRef(null);
      const [boxRef, boxWidth] = useElementWidth();
      /** 窄栏里成员 chips 会挤成一锅粥：切紧凑布局（chips 横向滚动、内边距收小）。 */
      const compact = typeof boxWidth === 'number' && boxWidth > 0 && boxWidth < 540;

      /** 输入框随内容长高，最多 132px；讨论里经常要写两三行。 */
      useEffect(() => {
        const el = inputRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = Math.min(132, Math.max(22, el.scrollHeight)) + 'px';
      }, [text, sessionId]);

      /** 房间推送过来的成员列表用于 @ chips；房间更新时同步一次。 */
      useEffect(() => {
        if (room && Array.isArray(room.participants)) setMembers(room.participants);
      }, [room]);

      if (!roomLoaded) return null;
      if (!room) {
        // 没有房间时不要留一个能打字但必然失败的输入框
        return h('div', {
          className: 'muse-scope muse-composer',
          style: { padding: '10px 20px 14px', borderTop: `1px solid ${T.line}`, color: T.text3, fontSize: 12.5 },
        }, '先在「讨论」页签里点「新建群聊」，再开始说话。');
      }

      const control = (path) => {
        if (!room || !room.id || acting) return;
        setActing(true);
        setError(null);
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/' + path, { method: 'POST' })
          .then((res) => res.json().then((body) => ({ res, body })))
          .then(({ res, body }) => {
            if (!res.ok || !body || body.ok !== true) {
              throw new Error(body && body.error && body.error.message ? body.error.message : 'HTTP ' + res.status);
            }
            if (body.room) setRoom(body.room);
          })
          .catch((e) => setError(String(e && e.message ? e.message : e)))
          .finally(() => setActing(false));
      };

      /** 光标前最后一个 @ 之后的内容决定候选列表。 */
      const syncQuery = (value) => {
        const at = value.lastIndexOf('@');
        if (at < 0) { setQuery(null); return; }
        const tail = value.slice(at + 1);
        if (/[\s@]/.test(tail)) { setQuery(null); return; }
        setQuery(tail);
      };

      const suggestions = query === null
        ? []
        : members.filter((member) => String(member.name || '').toLowerCase().includes(query.toLowerCase()));

      const pick = (member) => {
        const at = text.lastIndexOf('@');
        const head = at >= 0 ? text.slice(0, at) : text;
        const next = head + '@' + member.name + ' ';
        setText(next);
        setMentions((current) => (current.some((item) => item.id === member.id)
          ? current
          : current.concat([{ id: member.id, name: member.name }])));
        setQuery(null);
      };

      /** 图片：最多 4 张，单张 5MB。粘贴、拖入、点按钮都走这里。 */
      const MAX_IMAGES = 4;
      const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
      const addFiles = (fileList) => {
        const files = Array.from(fileList || [])
          .filter((file) => /^image\/(png|jpeg|webp|gif)$/.test(file.type));
        if (files.length === 0) return;
        const roomLeft = Math.max(0, MAX_IMAGES - images.length);
        if (roomLeft === 0) {
          setError('最多 4 张图片');
          return;
        }
        files.slice(0, roomLeft).forEach((file) => {
          if (file.size > MAX_IMAGE_BYTES) {
            setError('单张图片不能超过 5MB');
            return;
          }
          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = String(reader.result || '');
            const comma = dataUrl.indexOf(',');
            if (comma < 0) return;
            setImages((current) => {
              if (current.length >= MAX_IMAGES) return current;
              return current.concat([{
                id: (file.name || 'image') + '-' + Date.now() + '-' + current.length,
                name: file.name || '图片',
                mediaType: file.type,
                data: dataUrl.slice(comma + 1),
                preview: dataUrl,
              }]);
            });
            setError(null);
          };
          reader.onerror = () => setError('图片读取失败');
          reader.readAsDataURL(file);
        });
      };

      const send = () => {
        const value = text.trim();
        if ((!value && images.length === 0) || busy || !sessionId) return;
        setBusy(true);
        setError(null);
        fetchRoom(sessionId)
          .then((room) => {
            if (!room) throw new Error('这个会话还没有群聊讨论');
            if (room.status === 'running') throw new Error('讨论进行中，等成员说完再插话');
            const payload = {
              text: value,
              // 结构化 mention：宿主据此路由，不再靠正文解析
              mentions: mentions.map((item) => item.id),
              // 显式选择的 Plan 优先于一切自动判断
              explicit: null,
              ...(images.length > 0
                ? { images: images.map((item) => ({ mediaType: item.mediaType, data: item.data, name: item.name })) }
                : {}),
            };
            return fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/interject', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }).then((res) => res.json().then((body) => {
              if (!res.ok || !body || body.ok !== true) {
                throw new Error(body && body.error && body.error.message ? body.error.message : 'HTTP ' + res.status);
              }
              return body;
            }));
          })
          .then((body) => {
            setText('');
            setImages([]);
            setMentions([]);
            setQuery(null);
            if (body && body.room) setRoom(body.room);
          })
          .catch((e) => setError(String(e && e.message ? e.message : e)))
          .finally(() => setBusy(false));
      };

      const viewingHistory = !!(room && topicView.roomId === room.id && topicView.topicId);
      if (viewingHistory) {
        return h('div', { className: 'muse-scope muse-composer', style: { padding: '8px 20px 14px', borderTop: `1px solid ${T.line}`, background: T.bg } },
          h('div', {
            style: {
              maxWidth: 720, margin: '0 auto', display: 'flex', alignItems: 'center', gap: 10,
              border: `1px dashed ${T.line2}`, borderRadius: 14, padding: '10px 12px',
              color: T.text3, fontSize: 12.5,
            },
          },
            h('span', null, '正在看历史段 · 只读'),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button',
              style: { ...V.resumeBtn, cursor: 'pointer' },
              onClick: () => {
                topicView.topicId = null;
                if (typeof topicView.reset === 'function') topicView.reset();
                setRoom((current) => (current ? { ...current } : current));
              },
            }, '回到当前段')));
      }

      const hasMessages = !!(room && Array.isArray(room.messages) && room.messages.length > 0);
      const placeholder = busy
        ? '发送中…'
        : !hasMessages
          ? (compact ? '说点什么开始讨论' : '说点什么，成员就会开始讨论')
          : (compact ? '说点什么，@ 指定成员' : '对大家说点什么，@ 某位成员指定回答');
      const insert = (member) => {
        const next = (text && !/\s$/.test(text) ? text + ' ' : text) + '@' + member.name + ' ';
        setText(next);
        setMentions((current) => (current.some((item) => item.id === member.id)
          ? current
          : current.concat([{ id: member.id, name: member.name }])));
        setQuery(null);
      };

      return h('div', {
        ref: boxRef,
        className: 'muse-scope muse-composer',
        style: {
          padding: compact ? '7px 8px 10px' : '8px 20px 14px',
          borderTop: `1px solid ${T.line}`,
          position: 'relative',
          ...(dragOver ? { background: 'var(--muse-soft)', outline: `1px dashed ${T.line2}`, outlineOffset: -6 } : {}),
        },
        onDragOver: (event) => { event.preventDefault(); if (!dragOver) setDragOver(true); },
        onDragLeave: () => setDragOver(false),
        onDrop: (event) => {
          event.preventDefault();
          setDragOver(false);
          if (event.dataTransfer && event.dataTransfer.files) addFiles(event.dataTransfer.files);
        },
      },
        suggestions.length > 0 ? h('div', { style: compact ? { ...V.mentionList, bottom: 74, width: 'calc(100% - 16px)' } : V.mentionList },
          suggestions.slice(0, 6).map((member, index) => h('button', {
            key: member.id || index,
            type: 'button',
            style: V.mentionItem,
            onMouseDown: (event) => { event.preventDefault(); pick(member); },
          },
            h(ModelAvatar, { provider: member.provider, model: member.model, name: member.name, size: 20 }),
            h('span', { style: { marginLeft: 6 } }, member.name),
            member.role ? h('span', { style: { marginLeft: 6, color: T.text4, fontSize: 11 } }, member.role) : null))) : null,
        h('div', {
          className: 'muse-card',
          style: {
            maxWidth: 720, margin: '0 auto', border: `1px solid ${T.line2}`, borderRadius: 14,
            padding: compact ? '8px 9px 6px' : '9px 11px 7px', background: T.bg, boxShadow: '0 1px 2px rgba(15,17,21,.03)',
          },
        },
          // 待发送的图片缩略图
          images.length > 0 ? h('div', { style: { display: 'flex', gap: 7, flexWrap: 'wrap', marginBottom: 9 } },
            images.map((image, index) => h('div', { key: image.id, style: { position: 'relative' } },
              h('img', {
                src: image.preview,
                alt: image.name || '图片',
                style: { width: compact ? 64 : 86, height: compact ? 46 : 62, objectFit: 'cover', borderRadius: 8, border: `1px solid ${T.line2}`, display: 'block' },
              }),
              h('button', {
                type: 'button',
                title: '移除这张图片',
                'aria-label': '移除这张图片',
                onClick: () => setImages((current) => current.filter((_, at) => at !== index)),
                style: {
                  position: 'absolute', top: -7, right: -7, width: 18, height: 18, padding: 0,
                  borderRadius: '50%', border: 0, background: T.text2, color: T.bg,
                  fontSize: 11, lineHeight: '18px', cursor: 'pointer',
                },
              }, '×')))) : null,
          h('input', {
            ref: fileRef,
            type: 'file',
            accept: 'image/png,image/jpeg,image/webp,image/gif',
            multiple: true,
            style: { display: 'none' },
            onChange: (event) => {
              addFiles(event.target.files);
              event.target.value = '';
            },
          }),
          h('textarea', {
            ref: inputRef,
            value: text,
            rows: 1,
            placeholder,
            'aria-label': '给群聊成员发消息',
            onChange: (e) => { setText(e.target.value); syncQuery(e.target.value); },
            onPaste: (e) => {
              const files = e.clipboardData && e.clipboardData.files;
              if (files && files.length > 0) {
                e.preventDefault();
                addFiles(files);
              }
            },
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (suggestions.length > 0) { pick(suggestions[0]); return; }
                send();
              }
              if (e.key === 'Escape') setQuery(null);
            },
            style: {
              width: '100%', boxSizing: 'border-box', border: 0, outline: 'none', background: 'transparent',
              color: T.text, fontSize: compact ? 13.5 : 14, lineHeight: 1.5, padding: '1px 2px', resize: 'none',
              maxHeight: compact ? 110 : 132, overflowY: 'auto', fontFamily: 'inherit',
            },
          }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 9, flexWrap: 'wrap', rowGap: 6 } },
            h('button', {
              type: 'button',
              title: '添加图片（也可以直接粘贴或拖进来）',
              'aria-label': '添加图片',
              onClick: () => { if (fileRef.current) fileRef.current.click(); },
              style: {
                width: 28, height: 26, padding: 0, borderRadius: 7, display: 'inline-flex',
                alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
                border: `1px solid ${T.line2}`, background: T.bg, color: T.text2,
              },
            }, ICONS.image(T.text2)),
            h('span', { style: { width: 1, height: 16, background: T.line, flex: '0 0 auto' } }),
            compact
              // 窄栏：成员 chips 一排排不下，收成一个 @ 按钮，输入框里再选人
              ? h('button', {
                  type: 'button',
                  title: '@ 某位成员',
                  'aria-label': '提及成员',
                  style: { ...V.mentionChip, padding: '2px 9px', flex: '0 0 auto' },
                  onMouseDown: (event) => {
                    event.preventDefault();
                    setText((current) => (current && !/\s$/.test(current) ? current + ' ' : current) + '@');
                    setQuery('');
                    if (inputRef.current) inputRef.current.focus();
                  },
                }, '@')
              : members.slice(0, 5).map((member) => h('button', {
                  key: member.id,
                  type: 'button',
                  style: V.mentionChip,
                  title: '点名 ' + member.name,
                  onMouseDown: (event) => { event.preventDefault(); insert(member); },
                }, '@' + member.name)),
            h('span', { style: { flex: 1 } }),
            room && room.status === 'paused'
              ? h('button', {
                  type: 'button',
                  onClick: () => control('resume'),
                  disabled: acting,
                  title: '让成员接着说',
                  'aria-label': '继续讨论',
                  style: { ...V.resumeBtn, padding: '4px 12px', fontSize: 12, cursor: acting ? 'default' : 'pointer' },
                }, acting ? '继续中…' : '继续')
              : null,
            room && room.status === 'running'
              ? h('button', {
                  type: 'button',
                  onClick: () => control('stop'),
                  disabled: acting,
                  title: '暂停：立即取消当前成员这一轮，队列保留，可以再继续',
                  'aria-label': '暂停讨论',
                  style: {
                    width: 30, height: 30, borderRadius: '50%', border: 0, cursor: acting ? 'default' : 'pointer',
                    background: 'var(--muse-soft)', color: T.text2,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  },
                }, h('svg', { viewBox: '0 0 24 24', width: 13, height: 13, fill: 'currentColor' },
                    h('rect', { x: 6.5, y: 5, width: 4, height: 14, rx: 1 }),
                    h('rect', { x: 13.5, y: 5, width: 4, height: 14, rx: 1 })))
              : h('button', {
                  type: 'button',
                  onClick: send,
                  disabled: busy,
                  title: '发送',
                  'aria-label': '发送',
                  style: {
                    width: 30, height: 30, borderRadius: '50%', border: 0, cursor: 'pointer',
                    background: (text.trim() || images.length > 0) ? T.brand : 'var(--muse-soft)', color: (text.trim() || images.length > 0) ? '#fff' : T.text4,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 15,
                  },
                }, '↑'))),
        error ? h('div', { style: { maxWidth: 720, margin: '6px auto 0', fontSize: 11.5, color: T.red } }, error) : null);
    }

    function Avatar({ color, size = 22, label }) {
      return h('span', { style: avatarStyle(color, size), 'aria-hidden': true }, label || '');
    }

    /* ---------------------------------------------------------------- 模型头像
     * 每个 provider/model 一套“头像框”：底色 + 描边 + 图形标记。
     * 用 inline SVG 画，不依赖外部图片文件，也跟随主题。
     */
    /** 官方品牌标记（simple-icons，CC0），单 path 24x24。 */
    const BRAND_LOGOS = {
      openai: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
      claude: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
      gemini: "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81",
      deepseek: "M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45",
zhipu: "M11.991 23.503a.24.24 0 00-.244.248.24.24 0 00.244.249.24.24 0 00.245-.249.24.24 0 00-.22-.247l-.025-.001zM9.671 5.365a1.697 1.697 0 011.099 2.132l-.071.172-.016.04-.018.054c-.07.16-.104.32-.104.498-.035.71.47 1.279 1.186 1.314h.366c1.309.053 2.338 1.173 2.286 2.523-.052 1.332-1.152 2.38-2.478 2.327h-.174c-.715.018-1.274.64-1.239 1.368 0 .124.018.23.053.337.209.373.54.658.96.8.75.23 1.517-.125 1.9-.782l.018-.035c.402-.64 1.17-.96 1.92-.711.854.284 1.378 1.226 1.099 2.167a1.661 1.661 0 01-2.077 1.102 1.711 1.711 0 01-.907-.711l-.017-.035c-.2-.323-.463-.58-.851-.711l-.056-.018a1.646 1.646 0 00-1.954.746 1.66 1.66 0 01-1.065.764 1.677 1.677 0 01-1.989-1.279c-.209-.906.332-1.83 1.257-2.043a1.51 1.51 0 01.296-.035h.018c.68-.071 1.151-.622 1.116-1.333a1.307 1.307 0 00-.227-.693 2.515 2.515 0 01-.366-1.403 2.39 2.39 0 01.366-1.208c.14-.195.21-.444.227-.693.018-.71-.506-1.261-1.186-1.332l-.07-.018a1.43 1.43 0 01-.299-.07l-.05-.019a1.7 1.7 0 01-1.047-2.114 1.68 1.68 0 012.094-1.101zm-5.575 10.11c.26-.264.639-.367.994-.27.355.096.633.379.728.74.095.362-.007.748-.267 1.013-.402.41-1.053.41-1.455 0a1.062 1.062 0 010-1.482zm14.845-.294c.359-.09.738.024.992.297.254.274.344.665.237 1.025-.107.36-.396.634-.756.718-.551.128-1.1-.22-1.23-.781a1.05 1.05 0 01.757-1.26zm-.064-4.39c.314.32.49.753.49 1.206 0 .452-.176.886-.49 1.206-.315.32-.74.5-1.185.5-.444 0-.87-.18-1.184-.5a1.727 1.727 0 010-2.412 1.654 1.654 0 012.369 0zm-11.243.163c.364.484.447 1.128.218 1.691a1.665 1.665 0 01-2.188.923c-.855-.36-1.26-1.358-.907-2.228a1.68 1.68 0 011.33-1.038c.593-.08 1.183.169 1.547.652zm11.545-4.221c.368 0 .708.2.892.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.892.524c-.568 0-1.03-.47-1.03-1.048 0-.579.462-1.048 1.03-1.048zm-14.358 0c.368 0 .707.2.891.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.891.524c-.569 0-1.03-.47-1.03-1.048 0-.579.461-1.048 1.03-1.048zm10.031-1.475c.925 0 1.675.764 1.675 1.706s-.75 1.705-1.675 1.705-1.674-.763-1.674-1.705c0-.942.75-1.706 1.674-1.706zm-2.626-.684c.362-.082.653-.356.761-.718a1.062 1.062 0 00-.238-1.028 1.017 1.017 0 00-.996-.294c-.547.14-.881.7-.752 1.257.13.558.675.907 1.225.783zm0 16.876c.359-.087.644-.36.75-.72a1.062 1.062 0 00-.237-1.019 1.018 1.018 0 00-.985-.301 1.037 1.037 0 00-.762.717c-.108.361-.017.754.239 1.028.245.263.606.377.953.305l.043-.01zM17.19 3.5a.631.631 0 00.628-.64c0-.355-.279-.64-.628-.64a.631.631 0 00-.628.64c0 .355.28.64.628.64zm-10.38 0a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64a.631.631 0 00-.628.64c0 .355.279.64.628.64zm-5.182 7.852a.631.631 0 00-.628.64c0 .354.28.639.628.639a.63.63 0 00.627-.606l.001-.034a.62.62 0 00-.628-.64zm5.182 9.13a.631.631 0 00-.628.64c0 .355.279.64.628.64a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64zm10.38.018a.631.631 0 00-.628.64c0 .355.28.64.628.64a.631.631 0 00.628-.64c0-.355-.279-.64-.628-.64zm5.182-9.148a.631.631 0 00-.628.64c0 .354.279.639.628.639a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64zm-.384-4.992a.24.24 0 00.244-.249.24.24 0 00-.244-.249.24.24 0 00-.244.249c0 .142.122.249.244.249zM11.991.497a.24.24 0 00.245-.248A.24.24 0 0011.99 0a.24.24 0 00-.244.249c0 .133.108.236.223.247l.021.001zM2.011 6.36a.24.24 0 00.245-.249.24.24 0 00-.244-.249.24.24 0 00-.244.249.24.24 0 00.244.249zm0 11.263a.24.24 0 00-.243.248.24.24 0 00.244.249.24.24 0 00.244-.249.252.252 0 00-.244-.248zm19.995-.018a.24.24 0 00-.245.248.24.24 0 00.245.25.24.24 0 00.244-.25.252.252 0 00-.244-.248z",
      qwen: "M23.919 14.545 20.817 9.17l1.47-2.544a.56.56 0 0 0 0-.566l-1.633-2.83a.57.57 0 0 0-.49-.283h-6.207L12.487.402a.57.57 0 0 0-.49-.284H8.732a.56.56 0 0 0-.49.284L5.139 5.775h-2.94a.56.56 0 0 0-.49.284L.077 8.887a.56.56 0 0 0 0 .567L3.18 14.83l-1.47 2.545a.56.56 0 0 0 0 .566l1.634 2.83a.57.57 0 0 0 .49.283h6.205l1.47 2.545a.57.57 0 0 0 .49.284h3.266a.57.57 0 0 0 .49-.284l3.104-5.375h2.94a.57.57 0 0 0 .49-.283l1.634-2.828a.55.55 0 0 0-.004-.568M8.733.686l1.634 2.828-1.634 2.828H21.8L20.164 9.17H7.425L5.63 6.06Zm1.306 19.801-6.205-.002 1.634-2.83h3.265L2.201 6.344h3.267q3.182 5.517 6.367 11.032zm10.124-5.66L18.53 12l-6.532 11.315-1.634-2.83c2.129-3.673 4.25-7.351 6.373-11.028h3.592l3.102 5.374z",
      kimi: "m1.053 16.91 9.538 2.55a21 20.981 0 0 0 .06 2.031l5.956 1.592a12 11.99 0 0 1-15.554-6.172m-1.02-5.79 11.352 3.035a21 20.981 0 0 0-.469 2.01l10.817 2.89a12 11.99 0 0 1-1.845 2.004L.658 15.918a12 11.99 0 0 1-.625-4.796m1.593-5.146L13.573 9.17a21 20.981 0 0 0-1.01 1.874l11.297 3.02a21 20.981 0 0 1-.67 2.362l-11.55-3.087L.125 10.26a12 11.99 0 0 1 1.499-4.285ZM6.067 1.58l11.285 3.016a21 20.981 0 0 0-1.688 1.719l7.824 2.091a21 20.981 0 0 1 .513 2.664L2.107 5.218a12 11.99 0 0 1 3.96-3.638M21.68 4.866 7.222 1.003A12 11.99 0 0 1 21.68 4.866",
      minimax: "M11.43 3.92a.86.86 0 1 0-1.718 0v14.236a1.999 1.999 0 0 1-3.997 0V9.022a.86.86 0 1 0-1.718 0v3.87a1.999 1.999 0 0 1-3.997 0V11.49a.57.57 0 0 1 1.139 0v1.404a.86.86 0 0 0 1.719 0V9.022a1.999 1.999 0 0 1 3.997 0v9.134a.86.86 0 0 0 1.719 0V3.92a1.998 1.998 0 1 1 3.996 0v11.788a.57.57 0 1 1-1.139 0zm10.572 3.105a2 2 0 0 0-1.999 1.997v7.63a.86.86 0 0 1-1.718 0V3.923a1.999 1.999 0 0 0-3.997 0v16.16a.86.86 0 0 1-1.719 0V18.08a.57.57 0 1 0-1.138 0v2a1.998 1.998 0 0 0 3.996 0V3.92a.86.86 0 0 1 1.719 0v12.73a1.999 1.999 0 0 0 3.996 0V9.023a.86.86 0 1 1 1.72 0v6.686a.57.57 0 0 0 1.138 0V9.022a2 2 0 0 0-1.998-1.997",
      bytedance: "M19.8772 1.4685L24 2.5326v18.9426l-4.1228 1.0563V1.4685zm-13.3481 9.428l4.115 1.0641v8.9786l-4.115 1.0642v-11.107zM0 2.572l4.115 1.0642v16.7354L0 21.428V2.572zm17.4553 5.6205v11.107l-4.1228-1.0642V9.2568l4.1228-1.0642z",
      baidu: "M9.154 0C7.71 0 6.54 1.658 6.54 3.707c0 2.051 1.171 3.71 2.615 3.71 1.446 0 2.614-1.659 2.614-3.71C11.768 1.658 10.6 0 9.154 0zm7.025.594C14.86.58 13.347 2.589 13.2 3.927c-.187 1.745.25 3.487 2.179 3.735 1.933.25 3.175-1.806 3.422-3.364.252-1.555-.995-3.364-2.362-3.674a1.218 1.218 0 0 0-.261-.03zM3.582 5.535a2.811 2.811 0 0 0-.156.008c-2.118.19-2.428 3.24-2.428 3.24-.287 1.41.686 4.425 3.297 3.864 2.617-.561 2.262-3.68 2.183-4.362-.125-1.018-1.292-2.773-2.896-2.75zm16.534 1.753c-2.308 0-2.617 2.119-2.617 3.616 0 1.43.121 3.425 2.988 3.362 2.867-.063 2.553-3.238 2.553-3.988 0-.745-.62-2.99-2.924-2.99zm-8.264 2.478c-1.424.014-2.708.925-3.323 1.947-1.118 1.868-2.863 3.05-3.112 3.363-.25.309-3.61 2.116-2.864 5.42.746 3.301 3.365 3.237 3.365 3.237s1.93.19 4.171-.31c2.24-.495 4.17.123 4.17.123s5.233 1.748 6.665-1.616c1.43-3.364-.808-5.109-.808-5.109s-2.99-2.306-4.736-4.798c-1.072-1.665-2.348-2.268-3.528-2.257zm-2.234 3.84l1.542.024v8.197H7.758c-1.47-.291-2.055-1.292-2.13-1.462-.072-.173-.488-.976-.268-2.343.635-2.049 2.447-2.196 2.447-2.196h1.81zm3.964 2.39v3.881c.096.413.612.488.612.488h1.614v-4.343h1.689v5.782h-3.915c-1.517-.39-1.59-1.465-1.59-1.465v-4.317zm-5.458 1.147c-.66.197-.978.708-1.05.928-.076.22-.247.78-.1 1.269.294 1.095 1.248 1.144 1.248 1.144h1.37v-3.34z",
      huawei: "M3.67 6.14S1.82 7.91 1.72 9.78v.35c.08 1.51 1.22 2.4 1.22 2.4 1.83 1.79 6.26 4.04 7.3 4.55 0 0 .06.03.1-.01l.02-.04v-.04C7.52 10.8 3.67 6.14 3.67 6.14zM9.65 18.6c-.02-.08-.1-.08-.1-.08l-7.38.26c.8 1.43 2.15 2.53 3.56 2.2.96-.25 3.16-1.78 3.88-2.3.06-.05.04-.09.04-.09zm.08-.78C6.49 15.63.21 12.28.21 12.28c-.15.46-.2.9-.21 1.3v.07c0 1.07.4 1.82.4 1.82.8 1.69 2.34 2.2 2.34 2.2.7.3 1.4.31 1.4.31.12.02 4.4 0 5.54 0 .05 0 .08-.05.08-.05v-.06c0-.03-.03-.05-.03-.05zM9.06 3.19a3.42 3.42 0 00-2.57 3.15v.41c.03.6.16 1.05.16 1.05.66 2.9 3.86 7.65 4.55 8.65.05.05.1.03.1.03a.1.1 0 00.06-.1c1.06-10.6-1.11-13.42-1.11-13.42-.32.02-1.19.23-1.19.23zm8.299 2.27s-.49-1.8-2.44-2.28c0 0-.57-.14-1.17-.22 0 0-2.18 2.81-1.12 13.43.01.07.06.08.06.08.07.03.1-.03.1-.03.72-1.03 3.9-5.76 4.55-8.64 0 0 .36-1.4.02-2.34zm-2.92 13.07s-.07 0-.09.05c0 0-.01.07.03.1.7.51 2.85 2 3.88 2.3 0 0 .16.05.43.06h.14c.69-.02 1.9-.37 3-2.26l-7.4-.25zm7.83-8.41c.14-2.06-1.94-3.97-1.94-3.98 0 0-3.85 4.66-6.67 10.8 0 0-.03.08.02.13l.04.01h.06c1.06-.53 5.46-2.77 7.28-4.54 0 0 1.15-.93 1.21-2.42zm1.52 2.14s-6.28 3.37-9.52 5.55c0 0-.05.04-.03.11 0 0 .03.06.07.06 1.16 0 5.56 0 5.67-.02 0 0 .57-.02 1.27-.29 0 0 1.56-.5 2.37-2.27 0 0 .73-1.45.17-3.14z",
      nvidia: "M8.948 8.798v-1.43a6.7 6.7 0 0 1 .424-.018c3.922-.124 6.493 3.374 6.493 3.374s-2.774 3.851-5.75 3.851c-.398 0-.787-.062-1.158-.185v-4.346c1.528.185 1.837.857 2.747 2.385l2.04-1.714s-1.492-1.952-4-1.952a6.016 6.016 0 0 0-.796.035m0-4.735v2.138l.424-.027c5.45-.185 9.01 4.47 9.01 4.47s-4.08 4.964-8.33 4.964c-.37 0-.733-.035-1.095-.097v1.325c.3.035.61.062.91.062 3.957 0 6.82-2.023 9.593-4.408.459.371 2.34 1.263 2.73 1.652-2.633 2.208-8.772 3.984-12.253 3.984-.335 0-.653-.018-.971-.053v1.864H24V4.063zm0 10.326v1.131c-3.657-.654-4.673-4.46-4.673-4.46s1.758-1.944 4.673-2.262v1.237H8.94c-1.528-.186-2.73 1.245-2.73 1.245s.68 2.412 2.739 3.11M2.456 10.9s2.164-3.197 6.5-3.533V6.201C4.153 6.59 0 10.653 0 10.653s2.35 6.802 8.948 7.42v-1.237c-4.84-.6-6.492-5.936-6.492-5.936z",
      mistral: "M17.143 3.429v3.428h-3.429v3.429h-3.428V6.857H6.857V3.43H3.43v13.714H0v3.428h10.286v-3.428H6.857v-3.429h3.429v3.429h3.429v-3.429h3.428v3.429h-3.428v3.428H24v-3.428h-3.43V3.429z",
      meta: "M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z",
      xai: "M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z",
      openrouter: "M16.778 1.844v1.919q-.569-.026-1.138-.032-.708-.008-1.415.037c-1.93.126-4.023.728-6.149 2.237-2.911 2.066-2.731 1.95-4.14 2.75-.396.223-1.342.574-2.185.798-.841.225-1.753.333-1.751.333v4.229s.768.108 1.61.333c.842.224 1.789.575 2.185.799 1.41.798 1.228.683 4.14 2.75 2.126 1.509 4.22 2.11 6.148 2.236.88.058 1.716.041 2.555.005v1.918l7.222-4.168-7.222-4.17v2.176c-.86.038-1.611.065-2.278.021-1.364-.09-2.417-.357-3.979-1.465-2.244-1.593-2.866-2.027-3.68-2.508.889-.518 1.449-.906 3.822-2.59 1.56-1.109 2.614-1.377 3.978-1.466.667-.044 1.418-.017 2.278.02v2.176L24 6.014Z",
      alibabacloud: "M3.996 4.517h5.291L8.01 6.324 4.153 7.506a1.668 1.668 0 0 0-1.165 1.601v5.786a1.668 1.668 0 0 0 1.165 1.6l3.857 1.183 1.277 1.807H3.996A3.996 3.996 0 0 1 0 15.487V8.513a3.996 3.996 0 0 1 3.996-3.996m16.008 0h-5.291l1.277 1.807 3.857 1.182c.715.227 1.17.889 1.165 1.601v5.786a1.668 1.668 0 0 1-1.165 1.6l-3.857 1.183-1.277 1.807h5.291A3.996 3.996 0 0 0 24 15.487V8.513a3.996 3.996 0 0 0-3.996-3.996m-4.007 8.345H8.002v-1.804h7.995Z",
    };

    const BRANDS = {
      deepseek: { ring: '#4d6bfe', bg: '#eef2ff', fg: '#4d6bfe' },
      openai: { ring: '#0f1115', bg: '#f4f5f7', fg: '#0f1115' },
      claude: { ring: '#d97757', bg: '#fbeee8', fg: '#c96442' },
      gemini: { ring: '#8e75b2', bg: '#f1edfa', fg: '#8e75b2' },
      qwen: { ring: '#615ced', bg: '#efeeff', fg: '#615ced' },
      zhipu: { ring: '#3859ff', bg: '#eef1ff', fg: '#3859ff' },
      kimi: { ring: '#0f1115', bg: '#f1f3f5', fg: '#0f1115' },
      minimax: { ring: '#e2162c', bg: '#fdeef1', fg: '#e2162c' },
      bytedance: { ring: '#325ab4', bg: '#eef3ff', fg: '#325ab4' },
      baidu: { ring: '#2932e1', bg: '#eef0ff', fg: '#2932e1' },
      huawei: { ring: '#cf0a2c', bg: '#fdeef1', fg: '#cf0a2c' },
      nvidia: { ring: '#76b900', bg: '#f2f9e6', fg: '#4d7a00' },
      mistral: { ring: '#fa520f', bg: '#fdf0e9', fg: '#fa520f' },
      meta: { ring: '#0866ff', bg: '#eaf2ff', fg: '#0866ff' },
      xai: { ring: '#0f1115', bg: '#f1f3f5', fg: '#0f1115' },
      openrouter: { ring: '#6466e9', bg: '#efeeff', fg: '#6466e9' },
      alibabacloud: { ring: '#ff6a00', bg: '#fff0e6', fg: '#ff6a00' },
      generic: { ring: '#9aa0a6', bg: '#f1f3f5', fg: '#61666b' },
    };

    function modelBrand(provider, model) {
      // 先认模型名：同一个 provider 下可能同时挂着不同厂商的模型
      // （例如 gateway 既有 deepseek-*，也有 glm-*）。
      const name = String(model || '').toLowerCase();
      if (/kimi|moonshot/.test(name)) return 'kimi';
      if (/glm|zhipu|chatglm|bigmodel/.test(name)) return 'zhipu';
      if (/deepseek/.test(name)) return 'deepseek';
      if (/gpt|openai|codex|^o\d/.test(name)) return 'openai';
      if (/claude|anthropic/.test(name)) return 'claude';
      if (/gemini|google/.test(name)) return 'gemini';
      if (/qwen|tongyi|aliyun/.test(name)) return 'qwen';
      if (/minimax|abab/.test(name)) return 'minimax';
      if (/doubao|bytedance|volcengine|seed-/.test(name)) return 'bytedance';
      if (/ernie|wenxin|baidu/.test(name)) return 'baidu';
      if (/grok|xai|^x-/.test(name)) return 'xai';
      if (/mistral|mixtral|codestral/.test(name)) return 'mistral';
      if (/llama|meta/.test(name)) return 'meta';
      if (/nemotron|nvidia/.test(name)) return 'nvidia';
      if (/hunyuan|tencent/.test(name)) return 'huawei';
      if (/openrouter/.test(name)) return 'openrouter';

      const key = String(provider || '').toLowerCase();
      if (/deepseek/.test(key)) return 'deepseek';
      if (/openai/.test(key)) return 'openai';
      if (/anthropic|claude/.test(key)) return 'claude';
      if (/google|gemini/.test(key)) return 'gemini';
      if (/qwen|aliyun|tongyi|dashscope/.test(key)) return 'qwen';
      if (/kimi|moonshot/.test(key)) return 'kimi';
      if (/zhipu|glm/.test(key)) return 'zhipu';
      if (/minimax/.test(key)) return 'minimax';
      if (/bytedance|doubao|volcengine/.test(key)) return 'bytedance';
      if (/baidu|ernie/.test(key)) return 'baidu';
      if (/xai|grok/.test(key)) return 'xai';
      if (/mistral/.test(key)) return 'mistral';
      if (/meta|llama/.test(key)) return 'meta';
      if (/nvidia/.test(key)) return 'nvidia';
      if (/huawei|hunyuan|tencent/.test(key)) return 'huawei';
      if (/openrouter/.test(key)) return 'openrouter';
      return 'generic';
    }

    /**
     * 品牌标记：统一规格的矢量底片。
     *
     * 原图只有几十像素，放大会糊；这里重画成 24×24 的 SVG，任何尺寸都清晰。
     * 三个标记同一套规则——圆角方块底片（rx=6）+ 居中标记 + 品牌色，
     * 所以并排时视觉重量一致，不会一个像贴纸一个像图标。
     */
    /**
     * 官方鲸鱼：从 DSH 自己的 resources/icon.png 抠出来（1024px 原图 → 去背景 → 320px）。
     * 内联成 data URI，客户端不依赖资源路径；320px 源图在 16–96px 显示尺寸下都清晰。
     */
    const DEEPSEEK_WHALE = "data:image/png;base64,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";

    const BRAND_TILES = {
      deepseek: {
        // 鲸鱼本身是深色的，底片必须是浅色，否则它自己看不清。
        // 这也和 DSH 官方图标一致：浅灰圆角底 + 深色鲸鱼。
        bg: '#f4f5f7', stroke: '#e3e7f0',
        mark: () => [
          h('image', {
            key: 'whale', href: DEEPSEEK_WHALE, x: 1.6, y: 1.6, width: 20.8, height: 20.8,
            preserveAspectRatio: 'xMidYMid meet',
          }),
        ],
      },
      zhipu: {
        bg: '#0f1115', stroke: '#0f1115',
        mark: () => [
          h('path', { key: 'z', d: 'M7.4 7.2h9.2v2.5l-5.6 5h5.6v2.3H7.4v-2.5l5.6-5H7.4V7.2Z', fill: '#ffffff' }),
        ],
      },
    };

    function brandIcon(brand, px, fg, name) {
      const tile = BRAND_TILES[brand];
      if (tile) {
        return h('svg', { width: px, height: px, viewBox: '0 0 24 24', fill: 'none' },
          h('rect', {
            key: 'tile', x: 0.5, y: 0.5, width: 23, height: 23, rx: 6,
            fill: tile.bg, stroke: tile.stroke,
          }),
          ...tile.mark(fg));
      }
      const path = BRAND_LOGOS[brand];
      if (path) {
        return h('svg', { width: px, height: px, viewBox: '0 0 24 24', fill: fg },
          h('path', { d: path }));
      }
      return h('span', {
        style: { fontSize: Math.round(px * 0.62), fontWeight: 700, color: fg, lineHeight: 1 },
      }, String(name || '?').slice(0, 1));
    }

    /* 同一个品牌下还有多个型号：用模型名的哈希给头像底色上色，
       这样换模型（例如 v4-flash → v4-pro）也能一眼看出变化。 */
    const MODEL_TINTS = [
      '#eef2ff', '#eaf6ef', '#fdf1e7', '#f0eefd', '#e9f4fb',
      '#fbeef2', '#f3f6e6', '#e8f5f5', '#f6efff', '#fdeef0',
    ];

    function modelTint(provider, model) {
      const key = String(provider || '') + '/' + String(model || '');
      let hash = 0;
      for (let index = 0; index < key.length; index += 1) {
        hash = (hash * 31 + key.charCodeAt(index)) % 100000;
      }
      return MODEL_TINTS[hash % MODEL_TINTS.length];
    }

    /** 尝试打开某个成员会话；拿不到能力就复制会话 id 兜底。 */
    function openMemberSession(sessionId) {
      if (!sessionId) return 'none';
      const candidates = ['sessions', 'uiSession', 'router', 'navigation'];
      for (const name of candidates) {
        let svc = null;
        try { svc = clientCtx && clientCtx.get ? clientCtx.get(name) : null; } catch (error) { svc = null; }
        if (!svc) continue;
        for (const method of ['open', 'select', 'openSession', 'selectSession', 'activate', 'navigate']) {
          if (typeof svc[method] !== 'function') continue;
          try { svc[method](sessionId); return 'opened'; } catch (error) { /* 换下一个 */ }
        }
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(sessionId);
          return 'copied';
        }
      } catch (error) { /* 忽略 */ }
      return 'none';
    }

    /** 模型头像：图形代表品牌家族，底色代表具体型号。 */
    function ModelAvatar({ provider, model, name, size = 38, title }) {
      const brand = modelBrand(provider, model);
      const cfg = BRANDS[brand] || BRANDS.generic;
      // 有统一底片的品牌：图标自己带底，不再叠一层 tinted 背景
      const tiled = Boolean(BRAND_TILES[brand]);
      const generic = brand === 'generic';
      const px = tiled ? size : Math.round(size * 0.62);
      return h('span', {
        title: title || [provider, model].filter(Boolean).join(' · ') || (name || ''),
        style: {
          width: size, height: size, borderRadius: '30%', flex: '0 0 auto',
          background: tiled ? 'transparent' : (generic ? 'var(--muse-soft)' : modelTint(provider, model)),
          boxShadow: generic ? `inset 0 0 0 1px ${T.line2}` : 'none',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          overflow: 'hidden',
        },
      }, brandIcon(brand, px, generic ? T.text3 : cfg.fg, name));
    }

    function Chip({ brand, children }) {
      return h('span', { style: brand ? { ...S.chip, ...S.chipBrand } : S.chip }, children);
    }

    function MessageRow(m) {
      if (m.kind === 'user') {
        return h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginBottom: 15 } },
          h('div', { style: { maxWidth: '82%' } },
            h('div', { style: { ...S.who, justifyContent: 'flex-end' } }, h('b', { style: S.name }, '你'), h('span', { style: S.time }, m.time)),
            h('div', { style: S.userBubble }, h('span', { style: S.text }, m.text))));
      }
      return h('div', { style: S.msg },
        h(Avatar, { color: m.color, label: (m.who || '?').slice(0, 1) }),
        h('div', { style: m.speaking ? S.bubble : undefined },
          h('div', { style: S.who },
            h('b', { style: S.name }, m.who),
            h('span', { style: S.role }, m.role),
            h('span', { style: S.meta }, m.model),
            m.speaking ? h('span', { style: { ...S.role, ...S.chipBrand } }, '发言中') : null,
            h('span', { style: S.time }, m.time)),
          h('div', { style: S.text }, m.text),
          m.tool ? h('div', { style: S.tool }, h('span', { style: { color: T.green } }, '✓'), m.tool) : null,
          m.speaking ? h('div', { style: S.util },
            h('button', { style: S.btnSm, type: 'button' }, '打断'),
            h('button', { style: { ...S.btnSm, ...S.btnSmBrand }, type: 'button' }, '让下一棒发言')) : null));
    }

    function ConclusionCard({ conclusion }) {
      const cell = (title, extra, rows, render) => h('div', { style: S.cell },
        h('h4', { style: S.cellH }, title, extra || null),
        rows.map(render));
      return h('div', { style: S.concl },
        h('div', { style: S.conclHead },
          h('b', { style: { fontSize: 12.5 } }, '讨论结论'),
          h('span', { style: S.chip }, '整理自 19 条发言 · 未裁决'),
          h('span', { style: { ...S.chip, marginLeft: 'auto' } }, 'v1')),
        h('div', { style: S.grid },
          cell('共识', null, conclusion.consensus, (r, i) => h('div', { key: 'c' + i, style: S.li }, h('i', { style: S.dot }), r.text, h('span', { style: S.by }, '（' + r.by + '）'))),
          cell('未决分歧', h('span', { style: { ...S.tag, background: 'var(--muse-warn-bg)', color: 'var(--muse-warn)', marginLeft: 4 } }, conclusion.divergences.length),
            conclusion.divergences, (r, i) => h('div', { key: 'd' + i, style: S.li }, h('i', { style: S.dot }), r.text, h('span', { style: S.by }, '（' + r.by + '）'))),
          cell('已验证证据', null, conclusion.evidence, (r, i) => h('div', { key: 'e' + i, style: S.li },
            h('span', { style: S.ev }, r.text), h('span', { style: { color: T.text3 } }, r.note))),
          cell('未通过校验', h('span', { style: { color: T.red, marginLeft: 4, fontSize: 10.5 } }, conclusion.invalid.length),
            conclusion.invalid, (r, i) => h('div', { key: 'i' + i, style: S.li },
              h('span', { style: { ...S.ev, ...S.evBad } }, r.text), h('span', { style: { color: T.text3 } }, r.note)))),
        h('div', { style: S.conclFoot },
          h('span', null, '结论只整理、不裁决'),
          h('span', { style: { flex: 1 } }),
          h('button', { style: S.btnSm, type: 'button' }, '裁决分歧…'),
          h('button', { style: S.btnSm, type: 'button' }, '标为最佳答案')));
    }

    function Rail({ data }) {
      const label = { now: '发言中', done: '已发言', wait: '等待' };
      return h('aside', { style: S.rail },
        h('h3', { style: S.railH }, '参与者 · ' + data.participants.length),
        data.participants.map((p) => h('div', { key: p.id, style: p.state === 'now' ? { ...S.prow2, ...S.prowOn } : S.prow2 },
          h(Avatar, { color: p.color, size: 20, label: p.name.slice(0, 1) }),
          h('span', { style: { minWidth: 0 } },
            h('span', { style: { display: 'block', fontSize: 12.5 } }, p.name),
            h('span', { style: { display: 'block', fontSize: 10, color: T.text4 } }, p.role + ' · ' + p.model)),
          h('span', { style: p.state === 'now' ? { ...S.st, ...S.stNow } : S.st }, label[p.state] || p.state))),
        h('div', { style: S.budget },
          h('div', { style: S.bw }, h('span', null, '轮次'), h('b', { style: { color: T.text } }, data.turnsUsed + ' / ' + data.turnsMax)),
          h('div', { style: S.bar }, h('i', { style: barFill('17%') })),
          h('div', { style: S.bw }, h('span', null, '花费'), h('b', { style: { color: T.text } }, '¥' + data.costCny.toFixed(2) + ' / ' + data.costMax.toFixed(2))),
          h('div', { style: S.bar }, h('i', { style: barFill('14%') })),
          h('div', { style: S.bw }, h('span', null, '墙钟'), h('b', { style: { color: T.text } }, data.wallLabel)),
          h('div', { style: S.bar }, h('i', { style: barFill('41%', true) }))),
        h('h3', { style: { ...S.railH, marginTop: 14 } }, '发言队列'),
        h('div', { style: { fontSize: 11.5, color: T.text3 } },
          h('div', { style: { display: 'flex', gap: 6, padding: '3px 0' } }, '测试员', h('span', { style: { marginLeft: 'auto' } }, '下一棒')),
          h('div', { style: { display: 'flex', gap: 6, padding: '3px 0' } }, '架构师', h('span', { style: { marginLeft: 'auto' } }, 'challenge'))),
        h('div', { style: { marginTop: 8, fontSize: 10.5, color: T.text4 } }, '每人连续 ≤ 2 轮 · round_robin'));
    }

    /* ================================================================ 讨论页签 */

    /* 立场标签：写在名字后面的一句话人设，比「工种」更像在讨论。 */
    const STANCES = {
      主张: { label: '主张 / 方案提出', bg: 'var(--muse-warn-bg)', fg: 'var(--muse-warn)' },
      反驳: { label: '质疑 / 风险审视', bg: 'var(--muse-blue-bg)', fg: 'var(--muse-blue)' },
      成本: { label: '成本 / 取舍评估', bg: 'rgba(16,163,127,.12)', fg: 'var(--muse-ok)' },
      验收: { label: '验收 / 结论把关', bg: 'var(--muse-purple-bg)', fg: 'var(--muse-purple)' },
      外部: { label: '外部 / 常识校验', bg: 'var(--muse-muted-bg)', fg: 'var(--muse-muted)' },
    };

    function stanceOf(member) {
      const raw = String((member && member.role) || '');
      const key = Object.keys(STANCES).find((item) => raw.includes(item));
      return key ? STANCES[key] : null;
    }

    /* 线性小图标：不引外部资源，颜色跟随主题。 */
    const ICONS = {
      search: (c) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: c, strokeWidth: 1.8, strokeLinecap: 'round' },
        h('circle', { cx: 11, cy: 11, r: 6.4 }), h('path', { d: 'm16 16 4.2 4.2' })),
      more: (c) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: c },
        h('circle', { cx: 5.4, cy: 12, r: 1.5 }), h('circle', { cx: 12, cy: 12, r: 1.5 }), h('circle', { cx: 18.6, cy: 12, r: 1.5 })),
      grid: (c) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: c, strokeWidth: 1.7 },
        h('rect', { x: 3.6, y: 3.6, width: 7, height: 7, rx: 1.6 }), h('rect', { x: 13.4, y: 3.6, width: 7, height: 7, rx: 1.6 }),
        h('rect', { x: 3.6, y: 13.4, width: 7, height: 7, rx: 1.6 }), h('rect', { x: 13.4, y: 13.4, width: 7, height: 7, rx: 1.6 })),
      doc: (c) => h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: c, strokeWidth: 1.6, strokeLinejoin: 'round' },
        h('path', { d: 'M6.5 3.5h6.6L18 8.4v12.1H6.5z' }), h('path', { d: 'M13 3.6v5h4.9' })),
      person: (c) => h('svg', { viewBox: '0 0 24 24', width: 21, height: 21, fill: 'none', stroke: c, strokeWidth: 1.7, strokeLinecap: 'round' },
        h('circle', { cx: 12, cy: 9, r: 3.5 }), h('path', { d: 'M5.6 20c1.1-3.5 3.9-5.3 6.4-5.3s5.3 1.8 6.4 5.3' })),
      tasks: (c) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: c, strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M4 7h10M4 12h10M4 17h6' }), h('path', { d: 'm16 15 2 2 3.2-3.6' })),
      close: (c) => h('svg', { viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', stroke: c, strokeWidth: 2, strokeLinecap: 'round' },
        h('path', { d: 'm6 6 12 12M18 6 6 18' })),
      check: (c) => h('svg', { viewBox: '0 0 24 24', width: 11, height: 11, fill: 'none', stroke: c, strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'm5 12.5 4 4 10-10' })),
      play: (c) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: c, strokeWidth: 1.7, strokeLinejoin: 'round' },
        h('path', { d: 'M8.5 5.2 19 12 8.5 18.8z' })),
      image: (c) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: c, strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.4 }),
        h('circle', { cx: 9, cy: 10, r: 1.7 }),
        h('path', { d: 'm4.6 17.2 5-4.6 3.3 3 2.6-2.3 4.4 3.9' })),
      users: (c) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: c, strokeWidth: 1.7, strokeLinecap: 'round' },
        h('circle', { cx: 9, cy: 8.4, r: 3.2 }), h('path', { d: 'M3.4 19c.9-3.1 3.1-4.7 5.6-4.7s4.7 1.6 5.6 4.7' }),
        h('path', { d: 'M16.2 6.2a3 3 0 0 1 0 5.6M17.4 14.6c2 .5 3.4 2.1 4 4.4' })),
      copy: (c) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: c, strokeWidth: 1.7, strokeLinejoin: 'round' },
        h('rect', { x: 8.6, y: 8.6, width: 11, height: 11, rx: 2 }), h('path', { d: 'M15.4 8.6V6.4a2 2 0 0 0-2-2H6.4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2.2' })),
      trash: (c) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: c, strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M4.5 7h15M9.5 7V4.8h5V7M6.6 7l.9 12.2h9l.9-12.2M10 10.6v5.4M14 10.6v5.4' })),
    };

    const V = {
      /* 0.167：记忆面板从「顶部内嵌」改成「右侧抽屉」——顶部横条会把讨论挤成一条缝 */
      // minHeight 保底：height:100% 在父容器无确定高度时会算成 0，
      // 曾经的 minHeight:0 让它真的塌掉——视图整块看不见，只剩独立槽位里的输入框。
      shell: { display: 'flex', flexDirection: 'row', height: '100%', minHeight: 360, position: 'relative', background: T.bg, color: T.text },
      root: { position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, flex: '1 1 auto', minWidth: 0, background: T.bg, color: T.text },
      drawer: {
        flex: '0 0 auto', width: '30%', minWidth: 340, maxWidth: 560,
        display: 'flex', flexDirection: 'column', minHeight: 0,
        borderLeft: `1px solid ${T.line}`, background: T.bg,
        boxShadow: '-10px 0 24px rgba(61,45,32,.05)',
      },
      /* 抽屉：头部固定，只有正文滚——不然标题和页签会被滚走 */
      /* 不能 overflow:hidden——那会让 sticky 失效（sticky 只对最近的滚动祖先生效） */
      pane: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: 0, padding: '12px 16px 0', background: T.bg },
      paneFixed: { flex: '0 0 auto', position: 'sticky', top: 0, zIndex: 3, background: T.bg, paddingBottom: 2 },
      paneCount: { fontSize: 11, color: T.text4, background: 'var(--muse-soft)', borderRadius: 999, padding: '2px 8px' },
      filterRow: { display: 'flex', gap: 6, alignItems: 'center', margin: '8px 0 2px', flexWrap: 'wrap' },
      searchBox: { flex: '1 1 140px', minWidth: 120, display: 'flex', alignItems: 'center', gap: 5, border: `1px solid ${T.line}`, borderRadius: 7, padding: '0 8px', background: T.bg },
      searchInput2: { flex: 1, minWidth: 0, border: 0, outline: 'none', background: 'transparent', fontSize: 12, color: T.text, height: 27 },
      select: { fontSize: 11.5, border: `1px solid ${T.line}`, borderRadius: 7, background: T.bg, color: T.text3, height: 28, padding: '0 6px', outline: 'none' },
      /* 记忆卡片 */
      memCard: { border: `1px solid ${T.line}`, borderRadius: 8, padding: '9px 11px', marginBottom: 8, background: T.bg },
      memCardHead: { display: 'flex', alignItems: 'center', gap: 7 },
      memCardTitle: { flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: 600, color: T.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      memCardQuote: { marginTop: 5, paddingLeft: 8, borderLeft: `2px solid ${T.line}`, fontSize: 12, color: T.text2, lineHeight: 1.55 },
      memCardMeta: { display: 'flex', alignItems: 'center', gap: 5, marginTop: 6, fontSize: 10.5, color: T.text4, flexWrap: 'wrap' },
      memMore: { border: 0, background: 'transparent', cursor: 'pointer', color: T.text4, fontSize: 14, lineHeight: 1, padding: '0 2px' },
      linkBtn: { border: 0, background: 'transparent', cursor: 'pointer', color: T.brand, fontSize: 10.5, padding: 0 },
      paneHead: { display: 'flex', alignItems: 'center', gap: 8 },
      paneTitle: { fontSize: 15, fontWeight: 700, color: T.text, letterSpacing: '-.2px' },
      paneSub: { fontSize: 11, color: T.text4, marginTop: 2, marginBottom: 6 },
      paneBody: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', marginTop: 8, paddingBottom: 16 },
      /* 页签：议题/记忆 与详情里的 概览/观点/证据 共用 */
      tabsBar: { display: 'flex', alignItems: 'center', gap: 16, borderBottom: `1px solid ${T.line}`, marginBottom: 4 },
      tab: { border: 0, background: 'transparent', cursor: 'pointer', padding: '7px 0', fontSize: 12.5, color: T.text3, borderBottom: '2px solid transparent' },
      tabOn: { border: 0, background: 'transparent', cursor: 'pointer', padding: '7px 0', fontSize: 12.5, color: T.brand, borderBottom: `2px solid ${T.brand}`, fontWeight: 600 },
      tabCount: { marginLeft: 4, fontSize: 11, color: T.text4 },
      /* 面包屑 */
      crumb: { border: 0, background: 'transparent', cursor: 'pointer', padding: '6px 0 0', fontSize: 11.5, color: T.text3, textAlign: 'left' },
      detailTitle: { fontSize: 17, fontWeight: 700, lineHeight: 1.4, color: T.text, margin: '6px 0 4px', letterSpacing: '-.2px' },
      /* 事实 / 观点引用 */
      factCard: { borderLeft: `3px solid ${T.text4}`, background: 'var(--muse-soft)', borderRadius: 6, padding: '8px 10px', marginBottom: 6 },
      factMark: { display: 'flex', gap: 6, fontSize: 12.5, color: T.text, lineHeight: 1.55 },
      factQuote: { flex: 1, minWidth: 0 },
      factMeta: { fontSize: 10.5, color: T.text4, marginTop: 3 },
      pointRow: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 0', borderBottom: `1px dashed ${T.line}` },
      pointNo: { flex: '0 0 auto', width: 16, height: 16, borderRadius: '50%', background: 'var(--muse-soft)', color: T.text4, fontSize: 10, display: 'grid', placeItems: 'center', marginTop: 1 },
      pointText: { fontSize: 12.5, color: T.text, lineHeight: 1.5 },
      paneHint: { flex: '1 1 auto', display: 'flex', alignItems: 'center', justifyContent: 'center', color: T.text4, fontSize: 12, padding: 20 },
      /* 提议：成员提，人批，插件执行 */
      proposalBanner: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', margin: '8px 0', border: `1px solid ${T.brand}`, background: T.brand + '0d', borderRadius: 8, cursor: 'pointer' },
      proposalCard: { border: `1px solid ${T.line}`, borderRadius: 8, padding: '9px 11px', marginBottom: 8 },
      proposalHead: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' },
      proposalRisk: { fontSize: 10.5, padding: '1px 6px', borderRadius: 999, background: 'var(--muse-soft)', color: T.text3 },
      proposalPath: { fontSize: 12.5, fontFamily: 'ui-monospace,monospace', color: T.text, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      proposalBy: { fontSize: 10.5, color: T.text4 },
      proposalWhy: { fontSize: 12, color: T.text2, marginTop: 5, lineHeight: 1.55 },
      proposalActions: { display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 8 },
      proposalApprove: { fontSize: 12, padding: '4px 10px', borderRadius: 7, border: 0, background: T.brand, color: '#fff', cursor: 'pointer' },
      proposalReject: { fontSize: 12, padding: '4px 10px', borderRadius: 7, border: `1px solid ${T.line}`, background: T.bg, color: T.text3, cursor: 'pointer' },
      /* diff：批准前看见"哪几行会变" */
      diffBox: { marginTop: 7, border: `1px solid ${T.line}`, borderRadius: 6, overflow: 'hidden', fontFamily: 'ui-monospace,SFMono-Regular,monospace', fontSize: 11.5 },
      diffHead: { display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px', background: 'var(--muse-soft)', color: T.text3, fontSize: 10.5 },
      diffLine: { display: 'flex', gap: 6, padding: '0 8px', lineHeight: '17px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      diffAdd: { display: 'flex', gap: 6, padding: '0 8px', lineHeight: '17px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'var(--muse-ok-bg)' },
      diffDel: { display: 'flex', gap: 6, padding: '0 8px', lineHeight: '17px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'var(--muse-danger-bg)' },
      diffNo: { flex: '0 0 26px', color: T.text4, textAlign: 'right', userSelect: 'none' },
      diffSign: { flex: '0 0 8px', color: T.text3 },
      diffMore: { padding: '3px 8px', color: T.text4, fontSize: 10.5, borderTop: `1px dashed ${T.line}` },
      staleNote: { marginTop: 6, fontSize: 11, color: 'var(--muse-danger)' },
      /* 命令与执行输出 */
      cmdBox: { marginTop: 6, padding: '6px 9px', borderRadius: 6, background: '#1f2328', color: '#e6edf3', fontFamily: 'ui-monospace,SFMono-Regular,monospace', fontSize: 11.5, display: 'flex', gap: 6, wordBreak: 'break-all' },
      cmdPrompt: { color: '#7ee787', flex: '0 0 auto' },
      resultBox: { marginTop: 6, border: `1px solid ${T.line}`, borderRadius: 6, overflow: 'hidden' },
      resultHead: { display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px', background: 'var(--muse-soft)', fontSize: 10.5, color: T.text3 },
      resultBadge: (ok) => ({ fontSize: 10, padding: '1px 6px', borderRadius: 999, background: ok ? 'var(--muse-ok-bg)' : 'var(--muse-danger-bg)', color: ok ? 'var(--muse-ok)' : 'var(--muse-danger)' }),
      resultPre: { margin: 0, padding: '6px 8px', fontSize: 11, lineHeight: 1.5, fontFamily: 'ui-monospace,SFMono-Regular,monospace', color: T.text2, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 180, overflow: 'auto' },
      resultPreErr: { margin: 0, padding: '6px 8px', fontSize: 11, lineHeight: 1.5, fontFamily: 'ui-monospace,SFMono-Regular,monospace', color: 'var(--muse-danger)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 140, overflow: 'auto', borderTop: `1px dashed ${T.line}` },
      menuGroup: { fontSize: 11, color: T.text3, padding: '7px 9px 3px', fontWeight: 600 },
      menuItemDanger: { display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left', padding: '8px 9px', border: 0, background: 'transparent', color: 'var(--muse-danger)', fontSize: 13, cursor: 'pointer', borderRadius: 8 },
      memBtn: {
        display: 'inline-flex', alignItems: 'center', gap: 5, height: 28, padding: '0 10px',
        borderRadius: 8, border: `1px solid ${T.line}`, background: T.bg, color: T.text3,
        fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
      },
      memBtnOn: {
        display: 'inline-flex', alignItems: 'center', gap: 5, height: 28, padding: '0 10px',
        borderRadius: 8, border: `1px solid ${T.brand}`, background: T.brand + '14', color: T.brand,
        fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
      },
      ctaBtn: {
        display: 'inline-flex', alignItems: 'center', height: 28, padding: '0 11px',
        borderRadius: 8, border: `1px solid ${T.brand}`, background: T.brand, color: '#fff',
        fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
      },

      /* 头部：头像堆叠 + 条数 + 三个图标（标题在会话顶栏，这里不重复） */
      /* 顶栏 + 搜索条 + 浮层合成一个 sticky 容器：它们的定位参照必须是同一个「不动」的元素。
         head 只做 relative，给菜单/浮层当定位参照；sticky 交给外层 stack。 */
      headStack: { position: 'sticky', top: 0, zIndex: 30, flex: '0 0 auto', background: T.bg },
      head: { position: 'relative', flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8, padding: '9px 14px', borderBottom: `1px solid ${T.line}`, background: T.bg, flexWrap: 'wrap', rowGap: 6 },
      headMain: { flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 12 },
      stack: { display: 'flex', alignItems: 'center', flex: '0 0 auto' },
      headSub: { fontSize: 12, color: T.text4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      headActs: { display: 'flex', alignItems: 'center', gap: 2, flex: '0 0 auto', flexWrap: 'wrap', justifyContent: 'flex-end' },
      iconBtn: { width: 30, height: 30, borderRadius: 8, border: 0, background: 'transparent', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' },
      toolBtn: {
        display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 8px',
        borderRadius: 8, border: `1px solid ${T.line}`, background: T.bg, color: T.text3,
        fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
      },
      toolBtnOn: {
        display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 8px',
        borderRadius: 8, border: `1px solid ${T.brand}`, background: T.brand + '14', color: T.brand,
        fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
      },
      iconBtnOn: { background: 'var(--muse-soft)' },

      topicBar: { flex: '0 0 auto', padding: '8px 14px 9px', borderBottom: `1px solid ${T.line}`, background: 'var(--muse-soft)' },
      topicHead: { display: 'flex', alignItems: 'center', gap: 8 },
      topicKicker: { fontSize: 10.5, letterSpacing: '.4px', color: T.text4, textTransform: 'uppercase' },
      topicState: { fontSize: 10.5, padding: '1px 7px', borderRadius: 999, background: T.bg, color: T.text3, border: `1px solid ${T.line}` },
      topicHistoryBtn: { marginLeft: 'auto', fontSize: 11, color: T.brand, background: 'transparent', border: 0, cursor: 'pointer', padding: 0 },
      topicOrigin: { marginTop: 3, fontSize: 13, lineHeight: 1.6, color: T.text, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
      topicMeta: { marginTop: 3, fontSize: 10.5, color: T.text4 },
      topicList: { marginTop: 7, borderTop: `1px solid ${T.line}`, paddingTop: 6, display: 'flex', flexDirection: 'column', gap: 6 },
      topicRow: { display: 'flex', alignItems: 'flex-start', gap: 8 },
      topicRowState: { flex: '0 0 auto', fontSize: 10, padding: '1px 6px', borderRadius: 999, background: T.bg, color: T.text4, border: `1px solid ${T.line}` },
      topicRowOrigin: { fontSize: 12, color: T.text2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      topicRowMeta: { marginTop: 1, fontSize: 10, color: T.text4 },
      sessionPanel: { flex: '0 0 auto', maxHeight: 320, overflow: 'auto', padding: '10px 14px 12px', borderBottom: `1px solid ${T.line}`, background: 'var(--muse-soft)' },
      sessionHead: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 },
      sessionTitle: { fontSize: 12.5, fontWeight: 600, color: T.text },
      sessionClose: { marginLeft: 'auto', border: 0, background: 'transparent', cursor: 'pointer', color: T.text4, display: 'inline-flex', padding: 2 },
      sessionStats: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 },
      sessionChip: { fontSize: 10.5, padding: '1px 7px', borderRadius: 999, background: T.bg, border: `1px solid ${T.line}`, color: T.text3 },
      sessionChipWarn: { fontSize: 10.5, padding: '1px 7px', borderRadius: 999, background: 'var(--muse-warn-bg)', color: 'var(--muse-warn)', border: '1px solid transparent' },
      /* 记忆面板：沿用会话面板的结构，不引入新交互 */
      memFilter: { display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 8 },
      memFilterBtn: (on) => ({
        fontSize: 10.5, padding: '2px 9px', borderRadius: 999, cursor: 'pointer',
        border: `1px solid ${on ? T.text : T.line}`, background: on ? T.text : T.bg,
        color: on ? T.bg : T.text3,
      }),
      /* 议题视图（U1）：沿用面板的整体密度，不引入新的容器 */
      viewSwitch: { display: 'flex', gap: 3, marginLeft: 6 },
      viewSwitchBtn: (on) => ({
        fontSize: 10.5, padding: '1px 8px', borderRadius: 999, cursor: 'pointer',
        border: `1px solid ${on ? T.text : T.line}`, background: on ? T.text : 'transparent',
        color: on ? T.bg : T.text4,
      }),
      issueGroup: { fontSize: 10.5, color: T.text4, letterSpacing: '.4px', margin: '8px 0 4px' },
      issueRow: { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '6px 6px', borderBottom: `1px dashed ${T.line}`, cursor: 'pointer', borderRadius: 6 },
      issueRowOn: { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '6px 6px', cursor: 'pointer', borderRadius: 6, background: 'var(--muse-soft)', borderBottom: `1px dashed transparent` },
      issueQuestion: { fontSize: 12.5, color: T.text, lineHeight: 1.45 },
      issueMeta: { fontSize: 10.5, color: T.text4, marginTop: 2 },
      issueArrow: { color: T.text4, fontSize: 12, flex: '0 0 auto', paddingTop: 2 },
      issueStatus: (status) => ({
        fontSize: 10.5, padding: '1px 7px', borderRadius: 999,
        border: `1px solid ${T.line}`, background: T.bg,
        color: status === 'resolved' ? 'var(--muse-ok)' : (status === 'conflict' ? 'var(--muse-warn)' : T.text3),
      }),
      issueDetailTitle: { fontSize: 13.5, fontWeight: 600, color: T.text, lineHeight: 1.45, margin: '2px 0 2px' },
      issueSection: { fontSize: 10.5, color: T.text4, letterSpacing: '.4px', margin: '10px 0 4px' },
      planRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 6px', borderRadius: 7, border: `1px solid ${T.line}`, background: T.bg, marginBottom: 5 },
      planRadio: (on) => ({
        width: 13, height: 13, borderRadius: '50%', flex: '0 0 auto',
        border: `1.5px solid ${on ? 'var(--muse-ok)' : T.text4}`, background: on ? 'var(--muse-ok)' : 'transparent',
      }),
      planTitle: { fontSize: 12.5, color: T.text, lineHeight: 1.4 },
      planRight: { flex: '0 0 auto', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 1 },
      planMuted: { fontSize: 10, color: T.text4 },
      conflictBox: { border: `1px solid var(--muse-warn-line)`, background: 'var(--muse-warn-panel)', borderRadius: 7, padding: '7px 9px' },
      conflictWhy: { fontSize: 10, color: 'var(--muse-warn)', fontFamily: 'ui-monospace,monospace', marginBottom: 3 },
      conclusionQuote: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0', fontSize: 12.5, color: T.text, lineHeight: 1.55 },
      conclusionBar: { width: 2, alignSelf: 'stretch', background: T.text4, flex: '0 0 auto', borderRadius: 1 },
      stanceRow: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0' },
      stanceRail: { width: 1, alignSelf: 'stretch', background: T.line, flex: '0 0 auto', marginLeft: 3 },
      stanceWho: { display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 11.5, color: T.text2 },
      stanceWhen: { fontSize: 10, color: T.text4, fontVariantNumeric: 'tabular-nums' },
      stanceWhat: { fontSize: 11, color: T.text3, marginTop: 1 },
      memItem: { padding: '6px 0', borderBottom: `1px dashed ${T.line}` },
      memItemHead: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' },
      memKind: (kind) => {
        const palette = {
          decision: ['var(--muse-ok)', 'var(--muse-ok-bg)'], claim: ['var(--muse-blue)', 'var(--muse-blue-bg)'],
          lesson: ['var(--muse-warn)', 'var(--muse-warn-bg)'], open: ['var(--muse-warn)', 'var(--muse-warn-bg)'],
          fact: ['var(--muse-purple)', 'var(--muse-purple-bg)'],
        };
        const pair = palette[kind] || palette.claim;
        return { fontSize: 9.5, padding: '0 6px', borderRadius: 4, background: pair[1], color: pair[0], lineHeight: 1.7, flexShrink: 0 };
      },
      memStatus: (status) => ({
        fontSize: 9.5, padding: '0 5px', borderRadius: 4, flexShrink: 0,
        background: status === 'disputed' ? 'var(--muse-danger-bg)' : status === 'superseded' ? T.fill : 'transparent',
        color: status === 'disputed' ? 'var(--muse-danger)' : T.text4,
        border: `1px solid ${status === 'superseded' ? T.line : 'transparent'}`,
      }),
      memTitle: { fontSize: 12, color: T.text, lineHeight: 1.65, flex: 1, minWidth: 0 },
      memTitleOld: { textDecoration: 'line-through', color: T.text4 },
      memQuote: { marginTop: 3, fontSize: 11, color: T.text3, lineHeight: 1.65, paddingLeft: 8, borderLeft: `2px solid ${T.line}` },
      memMeta: { marginTop: 3, fontSize: 10.5, color: T.text4, display: 'flex', gap: 8, flexWrap: 'wrap' },
      memEmpty: { padding: '18px 0', textAlign: 'center', fontSize: 12, color: T.text4, lineHeight: 1.7 },
      /* 关系浏览（v1.3）：列表点得进去，详情里每条关系都能继续点 */
      memItemClickable: {
        padding: '6px 4px', borderBottom: `1px dashed ${T.line}`, cursor: 'pointer',
        borderRadius: 4,
      },
      memBack: {
        border: 0, background: 'transparent', cursor: 'pointer', color: T.text3,
        fontSize: 11.5, padding: '2px 6px 2px 0', fontFamily: 'inherit',
      },
      memDetailTitle: { marginTop: 4, fontSize: 13, lineHeight: 1.6, fontWeight: 600, color: T.text },
      memDetailTitleText: { color: T.text },
      // 列表用 320 够了；详情是阅读视图，320 会把后半截截掉
      memDetailPanel: {
        flex: '0 0 auto', maxHeight: 560, overflow: 'auto',
        padding: '10px 14px 12px', borderBottom: `1px solid ${T.line}`, background: 'var(--muse-soft)',
      },
      memSection: { marginTop: 10, paddingTop: 8, borderTop: `1px solid ${T.line}` },
      memSectionTitle: { fontSize: 10.5, color: T.text4, marginBottom: 5, letterSpacing: 0.2 },
      memEvidence: {
        display: 'flex', gap: 6, alignItems: 'baseline', fontSize: 11, color: T.text3,
        padding: '3px 0', lineHeight: 1.6, wordBreak: 'break-all',
      },
      memEdge: {
        display: 'flex', gap: 6, alignItems: 'center', padding: '5px 6px', marginBottom: 2,
        borderRadius: 5, cursor: 'pointer', fontSize: 11.5, color: T.text2,
        background: 'var(--muse-soft)', border: `1px solid ${T.line}`,
      },
      memEdgeText: { flex: 1, minWidth: 0, lineHeight: 1.6 },
      memEdgeArrow: { color: T.text4, fontSize: 11, flexShrink: 0 },
      memSource: {
        display: 'flex', gap: 6, alignItems: 'baseline', fontSize: 11, color: T.text3,
        padding: '3px 0', lineHeight: 1.65,
      },
      memEdgeKind: { fontSize: 9.5, padding: '0 5px', borderRadius: 4, background: T.bg, color: T.text4, flexShrink: 0 },
      /* 整理任务状态条（v1.3）：三个任务分开显示，失败的单独重试 */
      // 通栏太长：改成自适应宽度的一行小状态
      jobBar: {
        display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap',
        alignSelf: 'flex-start', width: 'fit-content', maxWidth: '100%',
        padding: '4px 9px', margin: '6px 0 0', borderRadius: 999,
        background: 'transparent', border: `1px solid ${T.line}`, fontSize: 11,
      },
      jobBarLabel: { fontSize: 10.5, color: T.text4, marginRight: 2 },
      jobChip: (status) => {
        const tone = {
          succeeded: ['var(--muse-ok)', 'var(--muse-ok-bg)'],
          retryable_failed: ['var(--muse-warn)', 'var(--muse-warn-bg)'],
          permanent_failed: ['var(--muse-danger)', 'var(--muse-danger-bg)'],
          running: ['var(--muse-blue)', 'var(--muse-blue-bg)'],
          pending: [T.text4, T.bg],
        }[status] || [T.text3, T.bg];
        return {
          display: 'inline-flex', alignItems: 'center', gap: 4,
          padding: '1px 7px', borderRadius: 999, background: tone[1], color: tone[0],
          border: `1px solid ${T.line}`,
        };
      },
      jobChipName: { fontSize: 10.5, opacity: 0.8 },
      jobChipState: { fontSize: 10.5, fontWeight: 600 },
      jobChipCount: { fontSize: 9.5, opacity: 0.7 },
      jobRetry: {
        border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer',
        fontSize: 10, textDecoration: 'underline', padding: '0 0 0 2px', fontFamily: 'inherit',
      },
      jobBarError: { fontSize: 10, color: T.text4, marginLeft: 'auto', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      sessionRow: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '4px 0', borderBottom: `1px dashed ${T.line}`, fontSize: 11.5, color: T.text2 },
      sessionRoom: { fontSize: 11.5, color: T.text, fontWeight: 600, marginTop: 4 },
      sessionTagLive: { fontSize: 10, padding: '0 5px', borderRadius: 4, background: 'var(--muse-ok-bg)', color: 'var(--muse-ok)' },
      sessionTagDirty: { fontSize: 10, padding: '0 5px', borderRadius: 4, background: 'var(--muse-warn-bg)', color: 'var(--muse-warn)' },
      sessionTagArchived: { fontSize: 10, padding: '0 5px', borderRadius: 4, background: 'var(--muse-soft)', color: T.text4 },
      sessionActions: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, flexWrap: 'wrap' },
      sessionNote: { fontSize: 10.5, color: T.text4, marginTop: 6, lineHeight: 1.6 },
      sessionSelect: { fontSize: 11, padding: '2px 6px', borderRadius: 8, border: `1px solid ${T.line2}`, background: T.bg, color: T.text2 },
      artifactRow: { marginTop: 7, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      artifactBtn: { fontSize: 11, padding: '2px 9px', borderRadius: 999, border: `1px solid ${T.line2}`, background: T.bg, color: T.text2, cursor: 'pointer' },
      artifactChip: { fontSize: 11, padding: '2px 9px', borderRadius: 999, border: `1px solid ${T.line}`, background: T.bg, color: T.text3, cursor: 'pointer' },
      artifactChipOn: { fontSize: 11, padding: '2px 9px', borderRadius: 999, border: '1px solid transparent', background: T.brandSoft, color: T.brand, cursor: 'pointer' },
      artifactPreview: { marginTop: 7, maxHeight: 260, overflow: 'auto', padding: '9px 11px', borderRadius: 10, background: T.bg, border: `1px solid ${T.line}`, fontSize: 11.5, lineHeight: 1.7, color: T.text2, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
      artifactActions: { marginTop: 6, display: 'flex', gap: 6, alignItems: 'center' },
      searchBar: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8, padding: '0 14px 9px', borderBottom: `1px solid ${T.line}` },
      searchInput: { flex: 1, border: `1px solid ${T.line2}`, borderRadius: 8, padding: '5px 9px', fontSize: 12, background: T.bg, color: T.text, outline: 'none' },

      menu: { position: 'absolute', right: 12, top: 'calc(100% - 2px)', zIndex: 40, width: 232, background: T.bg, border: `1px solid ${T.line2}`, borderRadius: 12, boxShadow: '0 14px 36px rgba(15,17,21,.14)', padding: 6 },
      menuItem: { display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '8px 9px', borderRadius: 8, border: 0, background: 'transparent', color: T.text, fontSize: 13, textAlign: 'left', cursor: 'pointer' },
      menuSep: { height: 1, background: T.line, margin: '4px 4px' },

      pop: { position: 'absolute', right: 12, top: 50, zIndex: 20, width: 286, background: T.bg, border: `1px solid ${T.line2}`, borderRadius: 14, boxShadow: '0 16px 40px rgba(15,17,21,.16)', padding: 7 },
      popRow: { display: 'flex', alignItems: 'center', gap: 9, padding: '7px 8px', borderRadius: 9 },
      popName: { fontSize: 12.5, fontWeight: 600, color: T.text },
      popModel: { fontSize: 10.5, color: T.text4, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
      popCount: { marginLeft: 'auto', fontSize: 11, color: T.text4 },
      popFoot: { padding: '7px 8px 2px', marginTop: 4, borderTop: `1px solid ${T.line}`, fontSize: 11, color: T.text4 },

      /* 滚动区 */
      scroll: { flex: 1, minHeight: 0, overflow: 'auto', padding: '16px 20px 6px' },
      col: { maxWidth: 720, margin: '0 auto' },
      day: { display: 'flex', justifyContent: 'center', margin: '2px 0 14px' },
      dayPill: { background: 'var(--muse-soft)', color: T.text4, fontSize: 11.5, padding: '3px 10px', borderRadius: 999 },

      /* 成员消息 */
      msg: { display: 'grid', gridTemplateColumns: '40px 1fr', gap: 12, marginBottom: 20, alignItems: 'start' },
      msgGrouped: { display: 'grid', gridTemplateColumns: '40px 1fr', gap: 12, marginBottom: 6, alignItems: 'start' },
      avatarSlot: { width: 40 },
      avatarBtn: { width: 40, height: 40, padding: 0, border: 0, background: 'transparent', cursor: 'pointer' },
      who: { display: 'flex', alignItems: 'center', gap: 8, margin: '1px 0 6px', flexWrap: 'wrap', rowGap: 4 },
      name: { fontSize: 14.5, fontWeight: 600, color: T.text },
      stance: { fontSize: 11.5, lineHeight: 1.15, padding: '4px 9px', borderRadius: 999, whiteSpace: 'nowrap' },
      time: { fontSize: 11, color: T.text4, fontVariantNumeric: 'tabular-nums' },
      bubble: {
        display: 'inline-block', maxWidth: '100%', background: T.bg, border: `1px solid ${T.line2}`, borderRadius: 14,
        padding: '11px 15px 10px', fontSize: 14, lineHeight: 1.8, color: T.text,
        boxShadow: '0 1px 2px rgba(15,17,21,.03)', wordBreak: 'break-word', whiteSpace: 'pre-wrap',
      },
      files: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 9 },
      file: { display: 'inline-flex', alignItems: 'center', gap: 7, background: 'var(--muse-soft)', border: 0, borderRadius: 8, padding: '5px 10px', fontSize: 12.5, lineHeight: 1.5, color: T.text2, cursor: 'pointer' },
      fileCtx: { color: T.text4, fontSize: 11 },
      refPlain: { display: 'inline-flex', alignItems: 'center', fontSize: 11, color: T.text3, background: 'var(--muse-soft)', borderRadius: 999, padding: '1px 8px' },

      /* 引用：原地展开，不做弹层 */
      quote: { marginTop: 9, border: `1px solid ${T.line2}`, borderRadius: 10, background: T.bg, overflow: 'hidden', whiteSpace: 'normal' },
      quoteHead: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: `1px solid ${T.line}` },
      quotePath: { fontSize: 12, fontWeight: 600, color: T.text, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
      quoteMeta: { fontSize: 11, color: T.text4 },
      quoteClose: { marginLeft: 'auto', border: 0, background: 'transparent', cursor: 'pointer', display: 'inline-flex', padding: 2 },
      quoteBody: { margin: 0, padding: '7px 0', fontSize: 12, lineHeight: 1.62, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', overflow: 'auto' },
      quoteLine: { display: 'flex', gap: 12, padding: '0 12px', color: T.text2 },
      quoteLineOn: { display: 'flex', gap: 12, padding: '0 12px', color: T.text, background: 'rgba(250,204,21,.16)' },
      quoteNo: { flex: '0 0 auto', width: 26, textAlign: 'right', color: T.text4 },
      quoteCode: { whiteSpace: 'pre-wrap' },
      quoteLoading: { padding: '14px 12px', fontSize: 11.5, color: T.text4 },
      quoteError: { padding: '14px 12px', fontSize: 11.5, color: T.red },

      /* 自己的话 */
      me: { display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', gap: 10, marginBottom: 20 },
      meWrap: { maxWidth: '78%', display: 'flex', flexDirection: 'column', alignItems: 'flex-end' },
      meBubble: {
        background: 'var(--muse-self-bg)', color: 'var(--muse-self-fg)', borderRadius: 14, padding: '10px 14px 8px',
        fontSize: 14, lineHeight: 1.7, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      },
      meStamp: { display: 'block', marginTop: 2, textAlign: 'right', fontSize: 10.5, color: 'color-mix(in srgb, var(--muse-self-fg) 45%, transparent)' },
      meAvatar: { width: 38, height: 38, borderRadius: '50%', background: 'var(--muse-soft)', border: `1px solid ${T.line2}`, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto' },

      /* 回执 / 系统 / 提示 */
      ack: { margin: '-8px 0 16px 52px', fontSize: 11.5, color: T.text4, lineHeight: 1.6 },
      ackName: { fontWeight: 600, color: T.text3 },
      system: { textAlign: 'center', color: T.text4, fontSize: 11.5, margin: '2px 0 16px' },
      note: { textAlign: 'center', color: T.text4, fontSize: 11.5, margin: '2px 0 14px' },
      typing: { display: 'flex', alignItems: 'center', gap: 7, margin: '2px 0 12px 52px', fontSize: 11.5, color: T.text4 },
      dot: { width: 5, height: 5, borderRadius: '50%', background: T.green, display: 'inline-block' },

      /* 结论 */
      sum: { margin: '2px 0 14px 52px', background: 'var(--muse-soft)', borderRadius: 12, padding: '11px 13px' },
      sumTag: { display: 'inline-flex', alignItems: 'center', gap: 4, background: T.text, color: T.bg, fontSize: 10.5, borderRadius: 999, padding: '2px 8px', lineHeight: 1.6 },
      sumAnswer: { marginTop: 8, fontSize: 14, fontWeight: 600, lineHeight: 1.7, color: T.text },
      sumDetail: { marginTop: 5, fontSize: 11.5, color: T.text3, lineHeight: 1.75 },
      sumSection: { marginTop: 8 },
      sumSectionTitle: { fontSize: 10.5, color: T.text4, marginBottom: 3, letterSpacing: 0.2 },
      sumVerify: { marginTop: 5, fontSize: 10.5, color: T.text4 },

      /* 空房间 */
      blank: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, padding: '56px 0 20px' },
      blankTitle: { fontSize: 14, fontWeight: 600, color: T.text },
      blankSub: { fontSize: 12.5, color: T.text4, textAlign: 'center', maxWidth: 360, lineHeight: 1.7 },
      blankChips: { display: 'flex', gap: 6, marginTop: 2, flexWrap: 'wrap', justifyContent: 'center' },
      blankChip: { fontSize: 11.5, color: T.text3, background: 'var(--muse-soft)', borderRadius: 999, padding: '2px 9px' },

      /* 其它 */
      empty: { flex: 1, minHeight: 160, padding: 20, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, color: T.text4, fontSize: 12.5 },
      toast: { position: 'absolute', left: '50%', bottom: 78, transform: 'translateX(-50%)', maxWidth: '80%', padding: '7px 12px', background: 'var(--muse-soft)', color: T.text2, borderRadius: 10, fontSize: 11.5, zIndex: 30 },
      mention: { color: T.brand, background: T.brandSoft, borderRadius: 5, padding: '0 3px', fontWeight: 500 },
      mentionList: { position: 'absolute', bottom: 92, left: '50%', transform: 'translateX(-50%)', width: 'min(520px, 90%)', background: T.bg, border: `1px solid ${T.line2}`, borderRadius: 12, boxShadow: '0 8px 24px rgba(15,17,21,.12)', padding: 6, zIndex: 30, whiteSpace: 'normal' },
      mentionItem: { display: 'flex', alignItems: 'center', width: '100%', padding: '6px 8px', border: 0, borderRadius: 8, background: 'transparent', color: T.text, fontSize: 12.5, cursor: 'pointer', textAlign: 'left' },
      mentionChip: { fontSize: 11.5, color: T.text3, background: 'var(--muse-soft)', border: 0, borderRadius: 999, padding: '2px 9px', cursor: 'pointer' },
      thinkToggle: { display: 'block', marginTop: 6, fontSize: 10.5, color: T.text4, border: 0, background: 'transparent', padding: 0, cursor: 'pointer' },
      thinkToggleOn: { display: 'block', marginTop: 6, fontSize: 10.5, color: T.text3, border: 0, background: 'transparent', padding: 0, cursor: 'pointer' },
      // 和气泡建立视觉关联：左侧色条 + 略缩进，一眼看出是这条发言的展开内容
      thinkBody: {
        marginTop: 5, marginLeft: 2, maxWidth: 640, padding: '8px 10px',
        borderRadius: '2px 9px 9px 2px', borderLeft: `2px solid ${T.line2}`,
        background: 'var(--muse-soft)', color: T.text3, fontSize: 11.5, lineHeight: 1.7, whiteSpace: 'pre-wrap',
      },
      resumeBtn: { fontSize: 11.5, color: T.brand, background: T.brandSoft, border: 0, borderRadius: 999, padding: '3px 10px', cursor: 'pointer' },
      interrupt: { display: 'flex', alignItems: 'center', gap: 8, margin: '2px auto 12px', padding: '8px 12px', borderRadius: 10, fontSize: 11.5, color: 'var(--muse-warn)', background: 'var(--muse-warn-bg)' },
      warn: { margin: '8px 20px 0', padding: '7px 12px', borderRadius: 10, fontSize: 11.5, background: 'var(--muse-warn-bg)', color: 'var(--muse-warn)' },
    };

    function headIcon(name, title, onClick, active) {
      return h('button', {
        type: 'button', title, 'aria-label': title, onClick,
        style: active ? { ...V.iconBtn, ...V.iconBtnOn } : V.iconBtn,
      }, ICONS[name](active ? T.text : T.text3));
    }

    /** 头像堆叠：群聊头部那一排，最多 max 个，多的折成 +N。 */
    function MemberStack({ members, size = 32, max = 4 }) {
      const list = Array.isArray(members) ? members : [];
      const shown = list.slice(0, max);
      return h('div', { style: V.stack },
        shown.map((member, index) => h('span', {
          key: member.id || index,
          style: { display: 'inline-flex', marginLeft: index === 0 ? 0 : -9, borderRadius: '30%', boxShadow: '0 0 0 2px ' + T.bg },
        }, h(ModelAvatar, { provider: member.provider, model: member.model, name: member.name, size }))),
        list.length > max
          ? h('span', {
              style: {
                marginLeft: -9, width: size, height: size, borderRadius: '30%', background: 'var(--muse-soft)', color: T.text3,
                fontSize: 11, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 0 0 2px ' + T.bg,
              },
            }, '+' + (list.length - max))
          : null);
    }

    function renderText(text) {
      const parts = String(text || '').split(/(@[\u4e00-\u9fa5A-Za-z0-9_\-]+)/g);
      return parts.map((part, index) =>
        part.startsWith('@') ? h('span', { key: index, style: V.mention }, part) : part);
    }

    /** 把 refs 拆成可点击的 {label, file, line}。 */
    function refTargets(refs) {
      const out = [];
      let lastFile = null;
      for (const ref of Array.isArray(refs) ? refs : []) {
        const text = String(ref || '').trim();
        if (!text) continue;
        const lineMatch = /^第\s*(\d+)\s*行$/.exec(text);
        if (lineMatch) {
          out.push({ label: text, file: lastFile, line: Number(lineMatch[1]) });
          continue;
        }
        if (/\.(?:md|markdown|txt|json|ya?ml|toml|ts|tsx|js|mjs|cjs|jsx|py|sh|go|rs|java|sql|css|html)$/i.test(text)
          || /\//.test(text)) {
          lastFile = text;
          out.push({ label: text, file: text, line: null });
          continue;
        }
        // D2 / m23 / §一 这类是讨论里的编号，不是文件：别让上一张文件卡的路径串到它身上
        out.push({ label: text, file: null, line: null });
      }
      return out;
    }

    /**
     * 气泡正文：完整保存，**超长时默认折叠**（v1.5.3）。
     *
     * 以前是服务端 `toChatLine(…, 160)` 直接截断，256 字的回答只显示 113 字。
     * 现在不改内容，只改默认展示密度：超过阈值先给前段 + 「查看完整回答」。
     */
    function BubbleText({ text, compact }) {
      const [open, setOpen] = useState(false);
      const LIMIT = 320;
      const raw = String(text || '');
      const bubbleStyle = compact
        ? { ...V.bubble, padding: '8px 11px', fontSize: 13.5, lineHeight: 1.7 }
        : V.bubble;
      if (raw.length <= LIMIT) return h('div', { style: bubbleStyle }, renderText(raw));
      const shown = open ? raw : raw.slice(0, LIMIT).replace(/\s+$/, '') + '…';
      return h('div', null,
        h('div', { style: bubbleStyle }, renderText(shown)),
        h('button', {
          type: 'button',
          style: V.thinkToggle,
          onClick: () => setOpen((value) => !value),
        }, (open ? '▾ ' : '▸ ') + (open ? '收起完整回答' : '查看完整回答（共 ' + raw.length + ' 字）')));
    }

    /** 一条消息：回执 / 系统行 / 自己 / 成员，全走这里。 */
    function ViewMessage({ message, member, prev, quote, roomId, compact, onOpenMember, onQuote, onCloseQuote }) {
      if (message.memberId === 'system') {
        return h('div', { style: V.system }, String(message.text || ''));
      }
      const time = hhmm(message.at);
      const openQuote = quote && quote.messageId === message.id ? quote : null;
      const attachedImages = Array.isArray(message.images)
        ? message.images.filter((image) => image && image.attachmentId)
        : [];

      if (message.memberId === 'you') {
        return h('div', { style: compact ? { ...V.me, marginBottom: 14 } : V.me },
          h('div', { style: compact ? { ...V.meWrap, maxWidth: '94%' } : V.meWrap },
            h('div', { style: compact ? { ...V.meBubble, padding: '9px 12px 7px', fontSize: 13.5 } : V.meBubble },
              attachedImages.length > 0 ? h('div', {
                style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: message.text ? 7 : 0 },
              },
                attachedImages.map((image) => h('img', {
                  key: image.attachmentId,
                  src: '/muse-chat/api/rooms/' + encodeURIComponent(roomId || '') + '/attachments/' + encodeURIComponent(image.attachmentId),
                  alt: image.name || '图片',
                  loading: 'lazy',
                  style: { maxWidth: compact ? 150 : 210, maxHeight: compact ? 110 : 150, borderRadius: 9, display: 'block', border: `1px solid ${T.line2}` },
                }))) : null,
              message.text ? renderText(message.text) : null,
              h('span', { style: V.meStamp }, time)),
            openQuote ? h(QuotePanel, { quote: openQuote, onClose: onCloseQuote }) : null),
          compact ? null : h('span', { style: V.meAvatar, title: '你' }, ICONS.person(T.text2)));
      }

      const grouped = prev && prev.memberId === message.memberId && prev.kind !== 'ack';
      const stance = stanceOf(member);
      const refs = [];
      for (const ref of Array.isArray(message.refs) ? refTargets(message.refs) : []) {
        const previous = refs[refs.length - 1];
        if (/^第\s*\d+\s*行$/.test(ref.label) && previous && previous.file === ref.file) {
          refs[refs.length - 1] = { ...previous, line: ref.line };
          continue;
        }
        refs.push(ref);
      }
      return h('div', { style: compact
        ? { ...(grouped ? V.msgGrouped : V.msg), gridTemplateColumns: '1fr', gap: 0, marginBottom: grouped ? 12 : 14 }
        : (grouped ? V.msgGrouped : V.msg) },
        compact
          ? null
          : (grouped
            ? h('span', { style: V.avatarSlot })
            : h('button', {
                type: 'button',
                title: member && member.sessionId ? '查看这个成员的会话' : [member && member.provider, member && member.model].filter(Boolean).join(' · '),
                style: V.avatarBtn,
                onClick: () => onOpenMember && onOpenMember(member),
              }, h(ModelAvatar, { provider: member && member.provider, model: member && member.model, name: message.name, size: 40 }))),
        h('div', { style: { minWidth: 0, maxWidth: '100%' } },
          grouped ? null : h('div', { style: V.who },
            // 显示长期身份的名字（Agent Profile），而不是房间里的临时编号
            h('span', { style: compact ? { ...V.name, fontSize: 13.5 } : V.name },
              (member && member.snapshot && member.snapshot.name) || message.name || '成员'),
            stance ? h('span', { style: compact
              ? { ...V.stance, padding: '2px 7px', fontSize: 10.5, background: stance.bg, color: stance.fg }
              : { ...V.stance, background: stance.bg, color: stance.fg } }, stance.label) : null,
            compact ? null : h('span', { style: V.time }, time)),
          // 过程行：弱化、可折叠，不算群聊气泡（v1.5.2）
          Array.isArray(message.commentary) && message.commentary.length > 0
            ? h(ReasoningNote, {
                text: message.commentary.join('\n'),
                label: '过程 ' + message.commentary.length + ' 条',
                openLabel: '收起过程',
              })
            : null,
          h(BubbleText, { text: message.text, compact }),
          refs.length > 0
            ? h('div', { style: V.files }, refs.map((ref, index) => refChip(ref, index, message.id, onQuote)))
            : null,
          openQuote ? h(QuotePanel, { quote: openQuote, onClose: onCloseQuote }) : null,
          h(ReasoningNote, {
            text: message.fullText || message.reasoning,
            label: message.fullText ? '展开全文' : '思考过程',
            openLabel: message.fullText ? '收起全文' : '收起',
          })));
    }

    /** 引用：指向文件的是可点的文件卡，D2 / m23 这种编号就只是灰色标签。 */
    function refChip(ref, index, messageId, onQuote) {
      const label = String(ref.file || ref.label || '');
      if (!/[./]/.test(label)) {
        return h('span', { key: ref.label + index, style: V.refPlain, title: '讨论里提到的编号' },
          ref.label + (ref.line ? ' 第 ' + ref.line + ' 行' : ''));
      }
      return h('button', {
        key: ref.label + index,
        type: 'button',
        title: '看原文',
        style: V.file,
        onClick: () => onQuote(messageId, ref.file, ref.line),
      },
        ICONS.doc(T.text3),
        h('span', null, label),
        ref.line ? h('span', { style: V.fileCtx }, '第 ' + ref.line + ' 行') : null);
    }

    /** 引用面板：在气泡下面就地展开，点同一张卡片收起。 */
    function QuotePanel({ quote, onClose }) {
      return h('div', { style: V.quote },
        h('div', { style: V.quoteHead },
          h('b', { style: V.quotePath }, quote.path || quote.file || '引用'),
          quote.total ? h('span', { style: V.quoteMeta }, '共 ' + quote.total + ' 行') : null,
          h('button', { type: 'button', style: V.quoteClose, title: '收起', onClick: onClose }, ICONS.close(T.text4))),
        quote.loading
          ? h('div', { style: V.quoteLoading }, '读取中…')
          : (quote.error
            ? h('div', { style: V.quoteError }, quote.error)
            : h('pre', { style: V.quoteBody },
                (quote.lines || []).map((item) => h('div', {
                  key: item.n,
                  style: item.n === quote.line ? V.quoteLineOn : V.quoteLine,
                },
                  h('span', { style: V.quoteNo }, String(item.n)),
                  h('span', { style: V.quoteCode }, item.text || ' '))))));
    }

    /** 折叠内容：思考过程 / 展开全文，默认收起，保证消息本身像聊天。 */
    function ReasoningNote({ text, label, openLabel }) {
      const [open, setOpen] = useState(false);
      if (!text) return null;
      // 按钮文案要跟着状态走：展开之后还写「展开全文」会让人以为没生效
      const text_ = open ? (openLabel || '收起') : (label || '思考过程');
      return h('div', null,
        h('button', {
          type: 'button',
          style: open ? V.thinkToggleOn : V.thinkToggle,
          onClick: () => setOpen((value) => !value),
        }, (open ? '▾ ' : '▸ ') + text_),
        open ? h('div', { style: V.thinkBody }, text) : null);
    }

    /** 活动行：谁在干什么、已经多久，避免长时间等待没有反馈。 */
    function ActivityLine({ activity }) {
      const name = activity && activity.name ? activity.name : '下一位成员';
      const tool = activity && activity.tool ? String(activity.tool) : '';
      const phase = activity && activity.phase === 'tool'
        ? (tool ? '正在用 ' + tool : '正在使用工具')
        : '正在思考';
      let elapsed = '';
      if (activity && activity.since) {
        const start = Date.parse(activity.since);
        if (!Number.isNaN(start)) {
          const seconds = Math.max(0, Math.round((Date.now() - start) / 1000));
          elapsed = ' · ' + seconds + 's';
        }
      }
      return h('div', { style: V.typing },
        h('span', { style: V.dot }),
        h('span', null, name + ' ' + phase + '…' + elapsed));
    }

    /** 结论：末尾一块，不做成卡片；共识 / 待确认 / 核实行都压成小字。 */
    /**
     * 结论卡按 Plan 的形状渲染：
     *   single  单答卡：答案 + 依据
     *   roster  成员要点卡：每人一条要点（职责/答案/观点），不假装有共识
     *   verdict 讨论结论卡：共识 / 分歧 / 待核实 / 交付物
     */
    const MEM_KIND_LABEL = {
      decision: '决策', claim: '主张', lesson: '经验', open: '未解决',
      fact: '事实', insight: '合并',
    };

    /**
     * 客户端 bundle 的版本。
     *
     * 为什么需要它：改 lib/client.js 必须重启 DSH 才会重新加载，
     * 只刷新页面会继续用旧的 bundle——之前反复出现「我改了但你看不到」。
     * 抽屉里显示这个版本号，一眼就能判断浏览器跑的是哪一份。
     *
     * 必须与 package.json 的 version 一致（有闸门测试守着）。
     */
    const CLIENT_VERSION = '0.201.0';

    const MEM_STATUS_LABEL = { active: '', disputed: '有争议', superseded: '已被取代', rejected: '已拒绝', archived: '已归档' };

    /**
     * 关系索引：把散在各字段上的边收成一张双向图。
     *
     * 「按关系浏览」的前提是双向——只知道「我取代了谁」不够，
     * 站在旧条目上时必须能看见「谁取代了我」。
     * 数据里 supersedes 和 supersededBy 可能只写了一边，两个都读，按 (from,to,kind) 去重。
     */
    function memoryGraph(items) {
      const byId = new Map();
      for (const item of items) if (item && item.id) byId.set(item.id, item);
      const out = new Map();
      const inn = new Map();
      const seen = new Set();
      const push = (map, key, value) => {
        const list = map.get(key) || [];
        list.push(value);
        map.set(key, list);
      };
      const link = (fromId, toId, kind) => {
        if (!fromId || !toId || fromId === toId) return;
        if (!byId.has(fromId) || !byId.has(toId)) return;
        const key = fromId + '|' + toId + '|' + kind;
        if (seen.has(key)) return;
        seen.add(key);
        push(out, fromId, { kind, otherId: toId });
        push(inn, toId, { kind, otherId: fromId });
      };
      for (const item of items) {
        if (!item) continue;
        if (item.supersedes) link(item.id, item.supersedes, 'supersede');
        if (item.supersededBy) link(item.supersededBy, item.id, 'supersede');
        for (const rid of Array.isArray(item.relatedIds) ? item.relatedIds : []) link(item.id, rid, 'related');
        for (const cid of Array.isArray(item.consolidates) ? item.consolidates : []) link(item.id, cid, 'consolidate');
      }
      return { byId, out, inn };
    }

    /**
     * 集体记忆面板：列表 ←→ 关系详情。
     *
     * 展示原则（对应 spec 的硬规则）：
     *   · 每条都能看到原话——「核对不过不入库」的承诺要在界面上直接兑现；
     *   · 被取代的不隐藏，划线显示——「为什么改判断」是最值钱的记忆；
     *   · 有争议的明确标出——观点冲突不等于失效，两条都在；
     *   · 关系可点穿——建议、取代、合并、证据都能顺着点下去，而不是只给一行标题。
     */
    /* ================================================================ 议题视图
     *
     * U1：**以 Issue 为入口**，不按实体分页。用户的心智单位是「我们在讨论什么问题」，
     * Position / Claim / StanceEvent / Conflict / Evidence 都是它的属性。
     *
     * 为什么是「列表 → 钻取」而不是两栏：这个面板嵌在讨论页签里（maxHeight 320），
     * 两栏会挤成两列窄条。钻取和现有记忆面板的「关系详情 → 返回」是同一套交互。
     */

    /** beliefs 是 `member::positionId -> { logodds }` 的对象，摊平成数组。 */
    function beliefRowsOf(beliefs) {
      if (!beliefs || typeof beliefs !== 'object') return [];
      return Object.keys(beliefs).map((key) => beliefs[key]).filter(Boolean);
    }

    /**
     * 某个方案的支持者与立场强度。
     * 强度用 log-odds → 概率：1 / (1 + e^-x)。没有立场事件时返回 null，
     * **不要兜底成 0%**——「没人表过态」和「强烈反对」是两件事。
     */
    function supportOf(beliefRows, positionId) {
      const rows = beliefRows.filter((row) => row && row.positionId === positionId && Number.isFinite(row.logodds));
      const supporters = rows.filter((row) => row.logodds > 0).sort((a, b) => b.logodds - a.logodds);
      const top = rows.length > 0 ? Math.max(...rows.map((row) => row.logodds)) : null;
      return { supporters, prob: top == null ? null : 1 / (1 + Math.exp(-top)) };
    }

    /**
     * 把五张表按 Issue 组织起来。
     *
     * 状态是**推导**的，不是人标的：有 decision 记忆 → 已定；有冲突组 → 冲突；否则未决。
     * 这一点必须在 UI 上注明（「据决策记忆推导」），否则用户以为是自己确认的。
     */
    function issueBoardOf({ issues = [], positions = [], memories = [], beliefs = null, stanceEvents = [] }) {
      const list = Array.isArray(issues) ? issues.filter(Boolean) : [];
      const positionsByIssue = new Map();
      for (const position of Array.isArray(positions) ? positions : []) {
        if (!position) continue;
        const key = position.issueId || '__none';
        if (!positionsByIssue.has(key)) positionsByIssue.set(key, []);
        positionsByIssue.get(key).push(position);
      }
      const memoriesByIssue = new Map();
      for (const memory of Array.isArray(memories) ? memories : []) {
        if (!memory || !memory.issueId) continue;
        if (!memoriesByIssue.has(memory.issueId)) memoriesByIssue.set(memory.issueId, []);
        memoriesByIssue.get(memory.issueId).push(memory);
      }
      const beliefRows = beliefRowsOf(beliefs);
      const issueIds = new Set(list.map((issue) => issue.issueId));

      const rows = list.map((issue) => {
        const own = memoriesByIssue.get(issue.issueId) || [];
        const conflict = own.some((memory) => memory.conflictGroup);
        const decided = own.some((memory) => memory.kind === 'decision');
        return {
          issue,
          positions: positionsByIssue.get(issue.issueId) || [],
          memories: own,
          status: decided ? 'resolved' : (conflict ? 'conflict' : 'open'),
        };
      });

      const unassigned = (Array.isArray(memories) ? memories : [])
        .filter((memory) => memory && !memory.issueId && (memory.kind === 'claim' || memory.kind === 'decision'));

      /* 立场变化：把事件按「这个人对这条议题」归拢，同一议题的多个方案算同一题 */
      const issueOfPosition = new Map();
      for (const position of Array.isArray(positions) ? positions : []) {
        if (position && position.positionId) issueOfPosition.set(position.positionId, position.issueId || null);
      }
      const changes = [];
      for (const event of Array.isArray(stanceEvents) ? stanceEvents : []) {
        if (!event || !event.member) continue;
        const touched = event.from && event.to
          ? [issueOfPosition.get(event.from.positionId), issueOfPosition.get(event.to.positionId)]
          : [issueOfPosition.get(event.positionId)];
        for (const issueId of touched) {
          if (!issueId || !issueIds.has(issueId)) continue;
          changes.push({ event, issueId });
        }
      }

      const byIssue = (issueId, kind) => changes.filter((row) => row.issueId === issueId && (!kind || row.event.type === kind));

      return {
        rows,
        unassigned,
        issueIds,
        positionIds: new Set((Array.isArray(positions) ? positions : []).map((position) => position && position.positionId).filter(Boolean)),
        beliefRows,
        changesOf: (issueId) => byIssue(issueId).sort((a, b) => String(a.event.at || '').localeCompare(String(b.event.at || ''))),
        conflictsOf: (issueId) => byIssue(issueId, 'stance/switch_support'),
      };
    }

    /**
     * 让插件填满「视口里剩下的高度」。
     *
     * 为什么必须量：宿主的挂载点不一定给确定高度，height:100% 会退化成 auto，
     * 于是**整页在滚、内部面板不滚**——聊天顶栏、记忆抽屉的固定头都会跟着滚走。
     * 这里直接量一次：height = innerHeight - 元素上边界，然后固定成像素。
     */
    function useFillHeight() {
      const [height, setHeight] = useState(null);
      const [width, setWidth] = useState(null);
      const observerRef = useRef(null);
      const resizeCleanup = useRef(null);

      // 用 callback ref：视图可能先在「没有房间」的分支挂载，等房间建好才出现真正的根节点
      const ref = React.useCallback((el) => {
        if (observerRef.current) { observerRef.current.disconnect(); observerRef.current = null; }
        if (resizeCleanup.current) { resizeCleanup.current(); resizeCleanup.current = null; }
        if (!el || typeof window === 'undefined') return;
        const measure = () => {
          const rect = el.getBoundingClientRect();
          const top = rect.top;
          const parent = el.parentElement;
          const parentHeight = parent ? parent.getBoundingClientRect().height : 0;
          const room = window.innerHeight - top;
          // 父容器有确定高度时按它收口：算得比容器还高的话，滚动会落到容器上，sticky 白设
          setHeight(Math.max(320, parentHeight > 40 ? Math.min(room, parentHeight) : room));
          setWidth(rect.width);
        };
        measure();
        window.addEventListener('resize', measure);
        resizeCleanup.current = () => window.removeEventListener('resize', measure);
        if (typeof ResizeObserver !== 'undefined') {
          observerRef.current = new ResizeObserver(measure);
          observerRef.current.observe(el);
        }
      }, []);

      useEffect(() => () => {
        if (observerRef.current) observerRef.current.disconnect();
        if (resizeCleanup.current) resizeCleanup.current();
      }, []);

      return [ref, height, width];
    }

    /**
     * 量元素自己的宽度：侧栏被拖窄时 window resize 不一定触发，
     * 所以用 ResizeObserver。返回 [ref, width]，首帧 null。
     */
    function useElementWidth() {
      const [width, setWidth] = useState(null);
      const observerRef = useRef(null);

      const ref = React.useCallback((el) => {
        if (observerRef.current) { observerRef.current.disconnect(); observerRef.current = null; }
        if (!el) return;
        const measure = () => setWidth(el.getBoundingClientRect().width);
        measure();
        if (typeof ResizeObserver !== 'undefined') {
          observerRef.current = new ResizeObserver(measure);
          observerRef.current.observe(el);
        }
      }, []);

      useEffect(() => () => {
        if (observerRef.current) observerRef.current.disconnect();
      }, []);

      return [ref, width];
    }

    const ACTION_LABEL = { up: '支持', down: '反对', switch: '改口' };



    /** 议题 / 记忆 两个视图的切换（记忆列表保留，不做回归） */
    /** 议题 / 记忆 / 整理 的顶部页签（和详情里的子页签同一套视觉） */
    function ViewSwitch({ view, onChange, issueCount = 0, memoryCount = 0, dreamCount = 0 }) {
      const tabs = [
        ['issue', '议题', issueCount],
        ['memory', '记忆', memoryCount],
        ['dream', '整理', dreamCount],
      ];
      return h('div', { style: V.tabsBar },
        tabs.map(([key, label, count]) => h('button', {
          key: key, type: 'button',
          style: view === key ? V.tabOn : V.tab,
          onClick: () => onChange(key),
        }, label, count > 0 ? h('span', { style: V.tabCount }, String(count)) : null)));
    }

    /** 抽屉头：图标 + 标题 + 副标题 + 关闭 */
    function paneHead(title, subtitle, onClose, count = null) {
      return h('div', null,
        h('div', { style: V.paneHead },
          h('span', { style: V.paneTitle }, title),
          h('span', { style: { flex: 1 } }),
          count != null ? h('span', { style: V.paneCount }, '共 ' + count + ' 条') : null,
          h('button', { type: 'button', style: V.sessionClose, onClick: onClose }, ICONS.close(T.text4))),
        subtitle
          ? h('div', { style: V.paneSub }, subtitle, h('span', { style: { marginLeft: 6, color: T.text4 } }, '· v' + CLIENT_VERSION))
          : null);
    }

    /** 议题列表：标题 + ISS-id · 证据数 + 状态徽章 */
    function IssueBoardView({ board, onOpen, onClose, onSwitch, onDream = null, jobs = null, roomName = '', memoryCount = 0, dreamCount = 0, proposals = [], actions = [] }) {
      const groups = [
        ['conflict', '有冲突', board.rows.filter((row) => row.status === 'conflict')],
        ['open', '未决', board.rows.filter((row) => row.status === 'open')],
        ['resolved', '已定', board.rows.filter((row) => row.status === 'resolved')],
      ];
      const body = [];
      for (const [key, label, rows] of groups) {
        if (rows.length === 0) continue;
        body.push(h('div', { key: 'g-' + key, style: V.issueGroup }, label + ' · ' + rows.length));
        for (const row of rows) {
          body.push(h('div', {
            key: row.issue.issueId,
            style: V.issueRow,
            onClick: () => onOpen(row.issue.issueId),
          },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: V.issueQuestion }, row.issue.question || row.issue.issueId),
              h('div', { style: V.issueMeta },
                row.issue.issueId + ' · ' + row.positions.length + ' 条观点' + (row.memories.length ? '' : ''),
                row.issue.relatedTo ? ' · 相关 ' + row.issue.relatedTo : ''),
              h('div', { style: { marginTop: 4 } },
                h('span', { style: V.issueStatus(row.status) },
                  row.status === 'resolved' ? '已达成结论' : row.status === 'conflict' ? '有冲突' : '未决'))),
            h('span', { style: V.issueArrow }, '›')));
        }
      }
      if (body.length === 0) {
        const job = jobs || {};
        const ran = Boolean((job.conclusion && job.conclusion.status) || (job.memory && job.memory.status));
        body.push(h('div', { key: 'empty', style: V.memEmpty },
          ran
            ? h('span', null, '这轮讨论整理过了，但没有形成待决问题。', h('br'), '闲聊、寒暄不会产生议题。')
            : h('span', null, '还没有整理过这个房间。', h('br'), '点右上角 ⋯ → 「整理结论」，就会从讨论里归纳议题。')));
      }
      if (board.unassigned.length > 0) {
        body.push(h('div', { key: 'g-un', style: V.issueGroup }, '未归属 · ' + board.unassigned.length));
        body.push(h('div', { key: 'un', style: V.issueRow, onClick: () => onOpen('__unassigned') },
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: V.issueQuestion }, board.unassigned.length + ' 条主张没有挂到议题上'),
            h('div', { style: V.issueMeta }, '合法的未归属，可以补关联')),
          h('span', { style: V.issueArrow }, '›')));
      }
      const pending = (proposals || []).filter((item) => item && item.status === 'pending');
      return h('div', { style: V.pane },
        h('div', { style: V.paneFixed },
          paneHead('集体记忆', '本群讨论沉淀的关键观点、事实与结论', onClose, board.rows.length),
          h(ViewSwitch, {
            view: 'issue',
            onChange: (next) => {
              if (next === 'dream') { if (onDream) onDream(); }
              else if (onSwitch) onSwitch();
            },
            issueCount: board.rows.length,
            memoryCount,
            dreamCount,
          })),
        h('div', { style: V.paneBody },
          (actions || []).length > 0
            ? h('div', { style: V.issueRow, onClick: () => onOpen('__actions') },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { style: V.issueQuestion }, '执行记录 ' + actions.length + ' 条'),
                  h('div', { style: V.issueMeta }, '每次批准执行的审计：命令 / 退出码 / 用时')),
                h('span', { style: V.issueArrow }, '›'))
            : null,
          pending.length > 0
            ? h('div', { style: V.proposalBanner, onClick: () => onOpen('__proposals') },
                h('span', { style: { flex: 1, fontSize: 12, color: T.brand } },
                  pending.length + ' 条提议待批准（成员只提，不会自己动手）'),
                h('span', { style: V.issueArrow }, '›'))
            : null,
          body));
    }

    /** 引用块：事实与观点都用它 */
    function quoteCard(memory, index) {
      return h('div', { key: memory.id || index, style: V.factCard },
        h('div', { style: V.factMark }, '“', h('span', { style: V.factQuote }, memory.quote || memory.content || memory.title || '')),
        h('div', { style: V.factMeta },
          (memory.claimedBy || '未署名') + (memory.createdAt ? ' · ' + String(memory.createdAt).slice(5, 16).replace('T', ' ') : '')));
    }

    /** 议题详情：概览 / 观点 / 证据 */
    function IssueDetailView({ board, issueId, onBack, onClose, proposals = [], roomId = null, onChanged = null, actions = [] }) {
      const [tab, setTab] = useState('overview');
      const [actError, setActError] = useState('');

      if (issueId === '__actions') {
        const list = (actions || []).slice().reverse();
        return h('div', { style: V.pane },
          paneHead('集体记忆', '本群讨论沉淀的关键观点、事实与结论', onClose, list.length),
          h('button', { type: 'button', style: V.crumb, onClick: onBack }, '← 议题列表 / 执行记录'),
          h('div', { style: { fontSize: 11, color: T.text4, margin: '6px 0 10px' } },
            '每一次批准执行都留档：命令、退出码、用时、是否回滚。'),
          list.length === 0
            ? h('div', { style: V.memEmpty }, '还没有执行记录。')
            : list.map((item, index) => h('div', { key: index, style: V.proposalCard },
                h('div', { style: V.proposalHead },
                  h('span', { style: V.resultBadge(Boolean(item.ok)) }, item.ok ? '成功' : '失败'),
                  h('span', { style: V.proposalPath, title: item.command || item.path || '' },
                    item.command || item.path || item.proposalId),
                  h('span', { style: V.proposalBy }, String(item.at || '').slice(5, 16).replace('T', ' '))),
                h('div', { style: V.factMeta },
                  (item.kind === 'exec'
                    ? '退出码 ' + (item.exitCode == null ? '—' : item.exitCode)
                    : '写入 ' + (item.strategy || 'executor'))
                  + (item.durationMs ? ' · ' + Math.round(item.durationMs) + 'ms' : '')
                  + (item.timedOut ? ' · 超时' : '')
                  + (item.rolledBack ? ' · 已回滚' : '')
                  + (item.reason ? ' · ' + item.reason : '')))));
      }

      if (issueId === '__proposals') {
        const pending = (proposals || []).filter((item) => item && item.status === 'pending');
        const act = (proposalId, action) => {
          if (!roomId) return;
          setActError('');
          fetch('/muse-chat/api/rooms/' + encodeURIComponent(roomId) + '/proposals/'
            + encodeURIComponent(proposalId) + '/' + action, { method: 'POST' })
            .then((res) => res.json().then((body) => ({ res, body })))
            .then(({ res, body }) => {
              if (!res.ok || !body || body.ok !== true) {
                throw new Error((body && body.error && body.error.message) || ('HTTP ' + res.status));
              }
              if (typeof onChanged === 'function') onChanged();
            })
            .catch((error) => setActError(String((error && error.message) || error)));
        };
        return h('div', { style: V.pane },
          paneHead('集体记忆', '本群讨论沉淀的关键观点、事实与结论', onClose, pending.length),
          h('button', { type: 'button', style: V.crumb, onClick: onBack }, '← 议题列表 / 待批准的提议'),
          h('div', { style: { fontSize: 11, color: T.text4, margin: '6px 0 10px' } },
            '成员只能提议。改动只有你点了「批准并写入」才会发生。'),
          actError ? h('div', { style: { fontSize: 11, color: 'var(--muse-danger)', marginBottom: 8 } }, actError) : null,
          pending.length === 0
            ? h('div', { style: V.memEmpty }, '没有待批准的提议。')
            : pending.map((item) => h('div', { key: item.id, style: V.proposalCard },
                h('div', { style: V.proposalHead },
                  h('span', { style: V.proposalRisk }, item.risk || 'L?'),
                  h('span', { style: V.proposalPath, title: item.path }, item.path),
                  h('span', { style: V.proposalBy }, '提出：' + (item.proposedBy || '未署名'))),
                h('div', { style: V.proposalWhy }, item.rationale || '（没有写理由）'),
                item.evidence && item.evidence.length > 0
                  ? h('div', { style: V.factMeta }, '依据：' + item.evidence.join('、'))
                  : null,
                item.kind === 'exec'
                  ? h('div', null,
                      h('div', { style: V.cmdBox },
                        h('span', { style: V.cmdPrompt }, '$ '),
                        h('span', null, [item.executable, ...(item.args || [])].filter(Boolean).join(' '))),
                      item.result
                        ? h('div', { style: V.resultBox },
                            h('div', { style: V.resultHead },
                              h('span', { style: V.resultBadge(item.result.exitCode === 0 && !item.result.timedOut) },
                                item.result.timedOut ? '超时' : (item.result.exitCode === 0 ? '成功' : '失败')),
                              h('span', null, '退出码 ' + (item.result.exitCode == null ? '—' : item.result.exitCode)),
                              h('span', null, ' · ' + Math.round(item.result.durationMs || 0) + 'ms'),
                              item.result.truncated ? h('span', null, ' · 输出已截断') : null),
                            item.result.stdout ? h('pre', { style: V.resultPre }, item.result.stdout) : null,
                            item.result.stderr ? h('pre', { style: V.resultPreErr }, item.result.stderr) : null,
                            item.result.reason ? h('div', { style: V.factMeta }, item.result.reason) : null)
                        : h('div', { style: V.factMeta }, '还没执行'))
                  : h('div', null,
                h('div', { style: V.factMeta },
                  (item.beforeExists ? '覆盖已有文件 · ' : '新建文件 · ')
                  + item.contentChars + ' 字'
                  + (item.diff && item.diff.summary ? ' · ' + item.diff.summary : '')),
                item.stale
                  ? h('div', { style: V.staleNote }, '文件在提议之后被改过，批准会被拒绝（需要重新提议）')
                  : null,
                item.diff && item.diff.rows && item.diff.rows.length > 0
                  ? h('div', { style: V.diffBox },
                      h('div', { style: V.diffHead },
                        h('span', null, item.path),
                        h('span', { style: { flex: 1 } }),
                        h('span', null, item.diff.summary || '')),
                      item.diff.rows.slice(0, 40).map((row, index) => h('div', {
                        key: index,
                        style: row.type === 'add' ? V.diffAdd : row.type === 'del' ? V.diffDel : V.diffLine,
                      },
                        h('span', { style: V.diffNo }, String(row.oldNo || row.newNo || '')),
                        h('span', { style: V.diffSign }, row.type === 'add' ? '+' : row.type === 'del' ? '−' : ' '),
                        h('span', null, row.text || ' '))),
                      item.diff.rows.length > 40
                        ? h('div', { style: V.diffMore }, '还有 ' + (item.diff.rows.length - 40) + ' 行没有显示')
                        : null,
                      item.diff.truncated ? h('div', { style: V.diffMore }, '文件较大，只比对了前 800 行') : null)
                  : null),
                h('div', { style: V.proposalActions },
                  h('button', { type: 'button', style: V.proposalReject, onClick: () => act(item.id, 'reject') }, '拒绝'),
                  h('button', { type: 'button', style: V.proposalApprove, onClick: () => act(item.id, 'approve') }, '批准并写入')))));
      }

      if (issueId === '__unassigned') {
        return h('div', { style: V.pane },
          paneHead('集体记忆', '本群讨论沉淀', onClose),
          h('button', { type: 'button', style: V.crumb, onClick: onBack }, '← 议题列表 / 未归属'),
          h('div', { style: V.issueMeta, marginBottom: 10 }, '这些主张是合法的，只是还没确认在回答哪个问题'),
          board.unassigned.map((memory, index) => h('div', { key: memory.id || index, style: V.memItem },
            h('div', { style: V.memItemHead },
              h('span', { style: V.memKind(memory.kind) }, MEM_KIND_LABEL[memory.kind] || memory.kind),
              h('span', { style: V.memTitle }, memory.title || '（无标题）'),
              memory.claimedBy ? h('span', { style: V.memMeta }, memory.claimedBy) : null),
            memory.quote ? h('div', { style: V.memQuote }, '「' + memory.quote + '」') : null,
            h('div', { style: V.factMeta }, '补关联：POST /memories/:id/link-issue'))));
      }

      const row = board.rows.find((entry) => entry.issue.issueId === issueId);
      if (!row) return null;
      const { issue, positions, memories, status } = row;
      const statusText = status === 'resolved' ? '已达成结论' : status === 'conflict' ? '有冲突' : '未决';
      const facts = memories.filter((memory) => memory.kind === 'fact');
      const points = memories.filter((memory) => memory.kind !== 'fact');
      const decisions = memories.filter((memory) => memory.kind === 'decision');

      const overview = h('div', null,
        positions.length > 0 ? h('div', { key: 'pos' },
          h('div', { style: V.issueSection }, '方案'),
          positions.map((position) => {
            const { supporters, prob } = supportOf(board.beliefRows, position.positionId);
            const adopted = decisions.some((memory) => memory.positionId === position.positionId);
            return h('div', { key: position.positionId, style: V.planRow },
              h('span', { style: V.planRadio(adopted || (prob != null && prob > 0.75)) }),
              h('span', { style: V.planTitle }, position.title || position.positionId),
              h('span', { style: V.planRight },
                h('span', { style: V.planMuted }, '提出：' + (position.proposedBy || supporters.map((item) => item.member).join('、') || '未署名')),
                h('span', { style: V.issueArrow }, '›')));
          })) : null,

        decisions.length > 0 ? h('div', { key: 'dec' },
          h('div', { style: V.issueSection }, '结论'),
          h('div', { style: V.conclusionQuote },
            h('span', { style: V.conclusionBar }),
            h('span', null, decisions[0].content || decisions[0].title || ''))) : null,

        facts.length > 0 ? h('div', { key: 'facts' },
          h('div', { style: V.issueSection }, '关键事实'),
          facts.map(quoteCard)) : null,

        points.length > 0 ? h('div', { key: 'points' },
          h('div', { style: V.issueSection }, '相关观点'),
          points.map((memory, index) => h('div', { key: memory.id || index, style: V.pointRow },
            h('span', { style: V.pointNo }, String(index + 1)),
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: V.pointText }, (memory.quote ? memory.quote : memory.title || '') + (memory.quote ? ' ”' : '')),
              h('div', { style: V.factMeta },
                (memory.claimedBy || '未署名') + (memory.createdAt ? ' · ' + String(memory.createdAt).slice(5, 16).replace('T', ' ') : ''))),
            memory.positionId ? h('span', { style: V.pointNo }, '') : null))) : null,

        positions.length === 0 && memories.length === 0
          ? h('div', { style: V.memEmpty }, '这个议题还没有方案和证据。')
          : null);

      const pointsView = h('div', null,
        points.length === 0
          ? h('div', { style: V.memEmpty }, '还没有观点')
          : points.map((memory, index) => h('div', { key: memory.id || index, style: V.pointRow },
            h('span', { style: V.pointNo }, String(index + 1)),
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: V.pointText }, memory.title || memory.content || ''),
              memory.quote ? h('div', { style: V.memQuote }, '「' + memory.quote + '」') : null,
              h('div', { style: V.factMeta }, (memory.claimedBy || '未署名'))))));

      const evidenceView = h('div', null,
        memories.length === 0
          ? h('div', { style: V.memEmpty }, '还没有证据')
          : memories.map((memory, index) => {
            const hasSource = Array.isArray(memory.sourceMessageIds) && memory.sourceMessageIds.length > 0;
            return h('div', { key: memory.id || index, style: V.memItem },
              h('div', { style: V.memItemHead },
                h('span', { style: V.memKind(memory.kind) }, MEM_KIND_LABEL[memory.kind] || memory.kind),
                h('span', { style: V.memTitle }, memory.title || '（无标题）'),
                memory.claimedBy ? h('span', { style: V.memMeta }, memory.claimedBy) : null),
              memory.quote ? h('div', { style: V.memQuote }, '「' + memory.quote + '」') : null,
              h('div', { style: V.factMeta },
                hasSource
                  ? h('span', { style: { color: 'var(--muse-ok)' } }, '来源 ' + memory.sourceMessageIds.length + ' 条')
                  : (memory.sourceUnresolved
                    ? h('span', { style: V.sessionChipWarn }, '追溯不到原话')
                    : h('span', null, '无来源'))));
          }));

      const subTabs = [['overview', '概览'], ['points', '观点'], ['evidence', '证据']];

      return h('div', { style: V.pane },
        paneHead('集体记忆', '本群讨论沉淀', onClose),
        h('button', { type: 'button', style: V.crumb, onClick: onBack }, '← 议题列表 / ' + (issue.issueId || '')),
        h('div', { style: { marginTop: 8 } },
          h('span', { style: V.issueStatus(status) }, statusText)),
        h('h2', { style: V.detailTitle }, issue.question || issue.issueId),
        h('div', { style: V.issueMeta }, positions.length + ' 个方案 · ' + memories.length + ' 条证据'),
        h('div', { style: V.tabsBar },
          subTabs.map(([key, label]) => h('button', {
            key: key, type: 'button',
            style: tab === key ? V.tabOn : V.tab,
            onClick: () => setTab(key),
          }, label))),
        h('div', { style: V.paneBody },
          tab === 'overview' ? overview : tab === 'points' ? pointsView : evidenceView));
    }

    const DREAM_KIND_LABEL = { merge: '合并', supersede: '替换', archive: '归档', promote: '提升', create: '新建' };
    const DREAM_STATUS_LABEL = {
      running: '整理中', review: '待审阅', applied: '已应用', rejected: '已拒绝', failed: '失败', stale: '已过期',
      cancelled: '已取消', rolledback: '已撤销', interrupted: '已中断',
    };

    /**
     * 记忆整理（Dreaming M1）。
     *
     * 只做一件事：把后台生成的 diff 展示出来，让用户决定写不写。
     * 这里不直接改记忆；apply 之后由宿主写 memoryEvents / private store。
     */
    function DreamPanel({ roomId = null, participants = [], onClose, onChanged = null, onSwitch = null }) {
      const profiles = [];
      for (const member of Array.isArray(participants) ? participants : []) {
        if (!member || !member.profileId) continue;
        if (profiles.some((item) => item.id === member.profileId)) continue;
        profiles.push({ id: member.profileId, name: member.name || member.profileId });
      }
      const [profileId, setProfileId] = useState(profiles[0] ? profiles[0].id : '');
      const [runs, setRuns] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const [picked, setPicked] = useState({});
      const [tick, setTick] = useState(0);
      const [settings, setSettings] = useState({ auto: false, intervalMs: 86400000, dailyBudgetTokens: 200000, spentTokens: 0 });
      const [scopeView, setScopeView] = useState('room');
      const [filter, setFilter] = useState('pending');
      const [sharedMemories, setSharedMemories] = useState([]);

      const DS = {
        bar: { display: 'flex', alignItems: 'center', gap: 6, margin: '6px 0 8px', flexWrap: 'wrap' },
        run: { border: `1px solid ${T.line}`, borderRadius: 9, padding: '9px 10px', marginBottom: 8, background: T.bg },
        head: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 4 },
        badge: { fontSize: 10, padding: '1px 6px', borderRadius: 999, background: T.fill, color: T.text3 },
        status: { fontSize: 10.5, padding: '1px 6px', borderRadius: 999, background: T.fill },
        time: { fontSize: 10.5, color: T.text4 },
        summary: { fontSize: 11.5, color: T.text2, lineHeight: 1.6, margin: '2px 0 4px' },
        op: { borderTop: `1px dashed ${T.line}`, padding: '7px 0' },
        opHead: { display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' },
        kind: { fontSize: 10, padding: '1px 5px', borderRadius: 5, background: T.fill, color: T.text3 },
        reason: { fontSize: 11.5, color: T.text2 },
        before: { fontSize: 11, color: T.text4, lineHeight: 1.6, marginTop: 3 },
        after: { fontSize: 11.5, color: T.text2, background: T.fill, borderRadius: 6, padding: '4px 7px', marginTop: 4 },
        evidence: { fontSize: 10, color: T.text4, marginTop: 3 },
        tools: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 5 },
        filters: { display: 'flex', gap: 5, flexWrap: 'wrap', margin: '0 0 8px' },
        empty: { padding: '18px 0', textAlign: 'center', fontSize: 12, color: T.text4, lineHeight: 1.7 },
        error: { fontSize: 11.5, color: 'var(--muse-danger)', margin: '4px 0' },
      };

      const post = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(async (res) => {
        let data = null;
        try { data = await res.json(); } catch (error) { data = null; }
        if (!res.ok || !data || data.ok !== true) {
          throw new Error((data && data.error && data.error.message) || ('HTTP ' + res.status));
        }
        return data;
      });

      useEffect(() => {
        let alive = true;
        const urls = [];
        if (scopeView === 'all') {
          urls.push('/muse-chat/api/dreams');
        } else if (scopeView === 'shared') {
          urls.push('/muse-chat/api/dreams?scope=shared');
        } else {
          if (roomId) urls.push('/muse-chat/api/dreams?roomId=' + encodeURIComponent(roomId));
          if (profileId) urls.push('/muse-chat/api/dreams?profileId=' + encodeURIComponent(profileId));
        }
        if (urls.length === 0) { setLoading(false); return undefined; }
        setLoading(true);
        Promise.all(urls.map((url) => fetch(url).then((res) => res.json()).catch(() => null)))
          .then((bodies) => {
            if (!alive) return;
            const merged = new Map();
            for (const body of bodies) {
              for (const run of (body && body.runs) || []) if (run && run.id) merged.set(run.id, run);
            }
            setRuns([...merged.values()].sort((left, right) => String(right.at || '').localeCompare(String(left.at || ''))));
            setLoading(false);
          })
          .catch((err) => { if (alive) { setError(String(err && err.message ? err.message : err)); setLoading(false); } });
        return () => { alive = false; };
      }, [roomId, profileId, scopeView, tick]);

      // 有 run 在跑就轻量轮询；结束后自动停，不常驻定时器
      useEffect(() => {
        if (!runs.some((run) => run.status === 'running')) return undefined;
        const timer = setTimeout(() => setTick((n) => n + 1), 2500);
        return () => clearTimeout(timer);
      }, [runs, tick]);

      useEffect(() => {
        let alive = true;
        fetch('/muse-chat/api/dream-settings')
          .then((res) => res.json())
          .then((body) => { if (alive && body && body.ok && body.settings) setSettings(body.settings); })
          .catch(() => { /* 设置读不到就用默认值 */ });
        return () => { alive = false; };
      }, []);

      useEffect(() => {
        if (scopeView !== 'shared') { setSharedMemories([]); return undefined; }
        let alive = true;
        fetch('/muse-chat/api/shared-memory')
          .then((res) => res.json())
          .then((body) => { if (alive && body && body.ok) setSharedMemories(body.memories || []); })
          .catch(() => { /* 共享库读不到不影响 run 列表 */ });
        return () => { alive = false; };
      }, [scopeView, tick]);

      const saveSettings = (patch) => {
        if (busy === 'settings') return;
        setBusy('settings');
        setError('');
        post('/muse-chat/api/dream-settings', patch)
          .then((data) => { if (data.settings) setSettings(data.settings); })
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const start = (scope) => {
        if (busy) return;
        const payload = scope === 'profile'
          ? { scope, profileId }
          : scope === 'shared' ? { scope: 'shared' }
            : { scope: 'room', roomId };
        setBusy('start');
        setError('');
        post('/muse-chat/api/dreams', payload)
          .then((data) => {
            if (data.run) setRuns((prev) => [data.run, ...prev.filter((run) => run.id !== data.run.id)]);
            setTick((n) => n + 1);
          })
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const applyRun = (run) => {
        const ops = pendingOf(run).filter((op) => picked[run.id + ':' + op.id] === true).map((op) => op.id);
        if (ops.length === 0 || busy) return;
        const destructive = pendingOf(run).some((op) => picked[run.id + ':' + op.id] === true
          && ['archive', 'supersede', 'promote'].includes(op.kind));
        if (destructive && typeof window !== 'undefined' && typeof window.confirm === 'function') {
          const ok = window.confirm('这次整理包含归档/替换/提升，会改变现有记忆状态。确认应用 ' + ops.length + ' 条？');
          if (!ok) return;
        }
        setBusy(run.id + ':apply');
        setError('');
        post('/muse-chat/api/dreams/' + encodeURIComponent(run.id) + '/apply', { ops })
          .then(() => { setTick((n) => n + 1); if (onChanged) onChanged(); })
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const rejectRun = (run) => {
        if (busy) return;
        setBusy(run.id + ':reject');
        setError('');
        post('/muse-chat/api/dreams/' + encodeURIComponent(run.id) + '/reject', {})
          .then(() => setTick((n) => n + 1))
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const cancelRun = (run) => {
        if (busy) return;
        setBusy(run.id + ':cancel');
        setError('');
        post('/muse-chat/api/dreams/' + encodeURIComponent(run.id) + '/cancel', {})
          .then(() => setTick((n) => n + 1))
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const rollbackRun = (run) => {
        if (busy) return;
        setBusy(run.id + ':rollback');
        setError('');
        post('/muse-chat/api/dreams/' + encodeURIComponent(run.id) + '/rollback', {})
          .then(() => { setTick((n) => n + 1); if (onChanged) onChanged(); })
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const retryRun = (run) => {
        if (busy) return;
        const payload = run.scope === 'profile'
          ? { scope: 'profile', profileId: (run.profileIds || [])[0] }
          : run.scope === 'shared' ? { scope: 'shared' }
            : { scope: 'room', roomId: (run.roomIds || [])[0] };
        setBusy(run.id + ':retry');
        setError('');
        post('/muse-chat/api/dreams', payload)
          .then((data) => {
            if (data.run) setRuns((prev) => [data.run, ...prev.filter((item) => item.id !== data.run.id)]);
            setTick((n) => n + 1);
          })
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const undoOp = (run, op) => {
        if (busy) return;
        setBusy(run.id + ':' + op.id + ':undo');
        setError('');
        post('/muse-chat/api/dreams/' + encodeURIComponent(run.id) + '/rollback', { ops: [op.id] })
          .then(() => { setTick((n) => n + 1); if (onChanged) onChanged(); })
          .catch((err) => setError(String(err && err.message ? err.message : err)))
          .finally(() => setBusy(''));
      };

      const fmtTokens = (value) => {
        const number = Number(value) || 0;
        if (number >= 1_000_000) return (number / 1_000_000).toFixed(1) + 'M';
        if (number >= 1000) return (number / 1000).toFixed(number >= 10_000 ? 0 : 1) + 'k';
        return String(number);
      };

      const toggle = (key) => setPicked((prev) => ({ ...prev, [key]: !prev[key] }));

      const pendingOf = (run) => (run.ops || []).filter((op) => op.status === 'pending');
      const matchesFilter = (run) => {
        if (filter === 'pending') return run.status === 'review';
        if (filter === 'applied') return run.status === 'applied';
        if (filter === 'closed') return run.status === 'rejected' || run.status === 'rolledback';
        if (filter === 'failed') return ['failed', 'stale', 'interrupted', 'cancelled'].includes(run.status);
        return true;
      };
      const visibleRuns = runs.filter(matchesFilter);

      const renderRun = (run) => {
        const statusColor = ['failed', 'stale', 'interrupted'].includes(run.status)
          ? 'var(--muse-danger)'
          : run.status === 'review' ? 'var(--muse-warn)' : run.status === 'applied' ? 'var(--muse-ok)' : T.text3;
        const pending = pendingOf(run);
        const scopeLabel = run.scope === 'profile'
          ? '私有 · ' + ((profiles.find((item) => item.id === (run.profileIds || [])[0]) || {}).name || (run.profileIds || [])[0] || '')
          : run.scope === 'shared' ? '共享记忆'
            : (run.roomName ? '房间 · ' + run.roomName : '房间');
        const canRetry = ['failed', 'stale', 'interrupted', 'cancelled'].includes(run.status);
        return h('div', { key: run.id, style: DS.run },
          h('div', { style: DS.head },
            h('span', { style: DS.badge }, scopeLabel),
            run.trigger ? h('span', { style: DS.badge }, run.trigger === 'auto' ? '自动' : '手动') : null,
            h('span', { style: { ...DS.status, color: statusColor } }, DREAM_STATUS_LABEL[run.status] || run.status),
            h('span', { style: DS.time }, String(run.at || '').slice(5, 16).replace('T', ' ')),
            pending.length > 0 ? h('span', { style: DS.time }, pending.length + ' 条待定') : null,
            h('span', { style: { flex: 1 } }),
            run.status === 'review' && pending.length > 0 ? h('button', {
              type: 'button', style: V.btnPrimary, disabled: Boolean(busy),
              onClick: () => applyRun(run),
            }, busy === run.id + ':apply' ? '应用中…' : '应用选中') : null,
            run.status === 'review' && pending.length > 0 ? h('button', {
              type: 'button', style: V.linkBtn, disabled: Boolean(busy),
              onClick: () => rejectRun(run),
            }, busy === run.id + ':reject' ? '拒绝中…' : '全部拒绝') : null,
            run.status === 'running' ? h('button', {
              type: 'button', style: V.linkBtn, disabled: Boolean(busy),
              onClick: () => cancelRun(run),
            }, busy === run.id + ':cancel' ? '取消中…' : '取消') : null,
            run.status === 'applied' ? h('button', {
              type: 'button', style: V.linkBtn, disabled: Boolean(busy),
              onClick: () => rollbackRun(run),
            }, busy === run.id + ':rollback' ? '撤销中…' : '撤销') : null,
            canRetry ? h('button', {
              type: 'button', style: V.linkBtn, disabled: Boolean(busy),
              onClick: () => retryRun(run),
            }, busy === run.id + ':retry' ? '重试中…' : '重试') : null),

          run.summary ? h('div', { style: DS.summary }, run.summary) : null,
          run.error ? h('div', { style: DS.error }, run.error) : null,
          run.status === 'running'
            ? h('div', { style: { ...DS.summary, color: T.text4 } }, '正在读记忆并生成整理建议…')
            : null,
          run.usage && run.usage.ms ? h('div', { style: DS.evidence },
            '耗时 ' + Math.round(run.usage.ms / 100) / 10 + 's'
            + (run.usage.totalTokens ? ' · ' + fmtTokens(run.usage.totalTokens) + ' tokens' : '')) : null,

          (run.ops || []).map((op) => {
            const key = run.id + ':' + op.id;
            const before = (op.before || []).map((item) => {
              const label = MEM_KIND_LABEL[item.kind] || item.kind || '';
              const body = item.content ? ' · ' + String(item.content).slice(0, 50) : '';
              return '[' + label + '] ' + (item.title || item.id) + body;
            }).filter(Boolean).join(' / ');
            const after = op.after
              ? [op.after.title, op.after.content ? String(op.after.content).slice(0, 80) : ''].filter(Boolean).join(' · ')
              : '';
            const evidence = (op.evidence || []).map((item) => item.memoryId || item.messageId).filter(Boolean).join(', ');
            const opLabel = op.status === 'applied' ? '已应用' : op.status === 'rejected' ? '已拒绝'
              : op.status === 'rolledback' ? '已撤销' : '';
            return h('div', { key: op.id, style: DS.op },
              h('div', { style: DS.opHead },
                op.status === 'pending'
                  ? h('input', {
                    type: 'checkbox', checked: picked[key] === true,
                    onChange: () => toggle(key),
                  })
                  : null,
                h('span', { style: DS.kind }, DREAM_KIND_LABEL[op.kind] || op.kind),
                h('span', { style: DS.reason }, op.reason || ''),
                op.owner ? h('span', { style: DS.badge }, op.owner === 'shared' ? '→ 共享' : '→ ' + op.owner) : null,
                opLabel ? h('span', { style: DS.badge }, opLabel) : null,
                op.status === 'applied' ? h('button', {
                  type: 'button', style: V.linkBtn, disabled: Boolean(busy),
                  onClick: () => undoOp(run, op),
                }, busy === run.id + ':' + op.id + ':undo' ? '撤销中…' : '撤销这条') : null),
              before ? h('div', { style: DS.before }, '前：' + before) : null,
              after ? h('div', { style: DS.after }, '后：' + after) : null,
              evidence ? h('div', { style: DS.evidence }, '证据：' + evidence) : null);
          }));
      };

      return h('div', { style: V.pane },
        h('div', { style: V.paneFixed },
          paneHead('记忆整理', 'Dreaming · 只出建议，确认后才写回', onClose),
          h(ViewSwitch, {
            view: 'dream', onChange: (next) => { if (onSwitch) onSwitch(next); },
            issueCount: 0, memoryCount: 0,
          }),
          h('div', { style: DS.bar },
            h('span', { style: { display: 'inline-flex', gap: 4 } },
              h('button', {
                type: 'button', style: scopeView === 'room' ? V.btnPrimary : V.btn,
                onClick: () => setScopeView('room'),
              }, '本房间'),
              h('button', {
                type: 'button', style: scopeView === 'all' ? V.btnPrimary : V.btn,
                onClick: () => { setScopeView('all'); setFilter('pending'); },
              }, '全部'),
              h('button', {
                type: 'button', style: scopeView === 'shared' ? V.btnPrimary : V.btn,
                onClick: () => { setScopeView('shared'); setFilter('pending'); },
              }, '共享')),
            scopeView === 'shared' ? h('button', {
              type: 'button', style: V.btnPrimary, disabled: busy === 'start',
              onClick: () => start('shared'),
            }, busy === 'start' ? '整理中…' : '整理共享记忆') : h('button', {
              type: 'button', style: V.btnPrimary, disabled: !roomId || busy === 'start',
              onClick: () => start('room'),
            }, busy === 'start' ? '整理中…' : '整理本房间'),
            profiles.length > 0 && scopeView === 'room' ? h('select', {
              style: V.select, value: profileId,
              onChange: (e) => setProfileId(e.target.value),
            }, profiles.map((item) => h('option', { key: item.id, value: item.id }, item.name))) : null,
            profiles.length > 0 && scopeView === 'room' ? h('button', {
              type: 'button', style: V.btn, disabled: !profileId || Boolean(busy),
              onClick: () => start('profile'),
            }, '整理该 Profile') : null,
            h('label', {
              style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: T.text3 },
              title: '自动整理只生成建议，不会自动应用',
            },
              h('input', {
                type: 'checkbox', checked: Boolean(settings.auto), disabled: busy === 'settings',
                onChange: (e) => saveSettings({ auto: e.target.checked }),
              }),
              '自动'),
            h('select', {
              style: { ...V.select, width: 76 },
              value: String(settings.intervalMs), disabled: busy === 'settings',
              onChange: (e) => saveSettings({ intervalMs: Number(e.target.value) }),
            },
              [[3600000, '1 小时'], [21600000, '6 小时'], [86400000, '24 小时'], [604800000, '7 天']]
                .map(([value, label]) => h('option', { key: value, value: String(value) }, label))),
            h('select', {
              style: { ...V.select, width: 92 },
              title: '自动整理的每日 token 预算；手动整理不受限',
              value: String(settings.dailyBudgetTokens),
              disabled: busy === 'settings',
              onChange: (e) => saveSettings({ dailyBudgetTokens: Number(e.target.value) }),
            },
              [[0, '预算不限'], [100000, '预算 100k'], [200000, '预算 200k'], [500000, '预算 500k'], [2000000, '预算 2M']]
                .map(([value, label]) => h('option', { key: value, value: String(value) }, label))),
            h('span', { style: DS.time, title: '自动整理今日已用 tokens' },
              '今日 ' + fmtTokens(settings.spentTokens) + (Number(settings.dailyBudgetTokens) > 0
                ? ' / ' + fmtTokens(settings.dailyBudgetTokens) : '')),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: V.linkBtn, onClick: () => setTick((n) => n + 1) }, '刷新')),
          error ? h('div', { style: DS.error }, error) : null,
          h('div', { style: DS.filters },
            [['pending', '待审阅'], ['applied', '已应用'], ['closed', '已拒绝/撤销'], ['failed', '失败'], ['all', '全部']]
              .map(([key, label]) => h('button', {
                key, type: 'button',
                style: filter === key ? { ...V.btnPrimary, padding: '3px 9px', fontSize: 11 } : { ...V.btn, padding: '3px 9px', fontSize: 11 },
                onClick: () => setFilter(key),
              }, label)))),
        h('div', { style: V.paneBody },
          scopeView === 'shared'
            ? h('div', { style: { ...DS.summary, borderBottom: `1px solid ${T.line}`, paddingBottom: 6, marginBottom: 8 } },
                sharedMemories.length === 0
                  ? '共享库还是空的。房间整理里把 lesson/claim 提升到 shared 后会出现在这里。'
                  : '共享库 ' + sharedMemories.length + ' 条：' + sharedMemories.slice(0, 6).map((item) => item.title).join(' / '))
            : null,
          loading && runs.length === 0
            ? h('div', { style: DS.empty }, '正在读取整理记录…')
            : runs.length === 0
              ? h('div', { style: DS.empty },
                  h('span', null, '还没有整理建议。'),
                  h('br'),
                  h('span', null, scopeView === 'all'
                    ? '自动整理生成建议后会出现在这里；也可以回到本房间手动整理。'
                    : '点「整理本房间」，从最近的记忆里做一次去重、合并和归档。'),
                  h('br'),
                  h('span', null, '整理只产出建议，不会自动改记忆。'))
              : visibleRuns.length === 0
                ? h('div', { style: DS.empty }, '这个筛选下没有整理记录。')
                : visibleRuns.map(renderRun)));
    }

    function MemoryPanel({ memories = [], events = [], topics = [], messages = [], interactions = [], issues = [], positions = [], beliefs = null, stanceEvents = [], jobs = null, roomName = '', roomId = null, participants = [], dreamPending = 0, proposals = [], actions = [], onChanged = null, onClose }) {
      const [filter, setFilter] = useState('live');
      const [kind, setKind] = useState('all');
      const [needle, setNeedle] = useState('');
      // 关系浏览：focus 是当前聚焦的条目 id，history 用来返回
      const [history, setHistory] = useState([]);
      /**
       * 议题视图是**默认入口**（U1）：以问题为单位组织。
       * 记忆列表原样保留在第二个页签里，不删功能、不改交互。
       */
      const [view, setView] = useState('issue');
      const [issueId, setIssueId] = useState(null);
      const focusId = history.length > 0 ? history[history.length - 1] : null;

      const all = (Array.isArray(memories) ? memories : []).filter(Boolean);
      const live = all.filter((item) => item.status === 'active' || item.status === 'disputed');
      const graph = memoryGraph(all);
      const byId = graph.byId;
      // 渲染期不能 setState：条目不存在时直接回落到列表（byId 必须先就位）
      const focused = focusId ? byId.get(focusId) : null;

      /* ───────────── 议题视图（U1）───────────── */
      if (view === 'issue') {
        const board = issueBoardOf({ issues, positions, memories: all, beliefs, stanceEvents });
        // 抽屉只有 30%，两栏会挤成两条缝：列表 → 钻取 → 返回，和关系详情同一套交互
        return issueId
          ? h(IssueDetailView, {
            board, issueId, key: issueId, onBack: () => setIssueId(null), onClose,
            proposals, roomId, onChanged, actions,
          })
          : h(IssueBoardView, {
            board, onOpen: setIssueId, onClose, onSwitch: () => setView('memory'), onDream: () => setView('dream'),
            jobs, roomName, memoryCount: all.length, dreamCount: dreamPending, proposals, actions,
          });
      }

      if (view === 'dream') {
        return h(DreamPanel, {
          roomId, participants, onClose, onChanged,
          onSwitch: (next) => setView(next),
        });
      }

      const topicTitle = (id) => {
        const hit = (Array.isArray(topics) ? topics : []).find((t) => t && t.id === id);
        return hit ? (hit.title || hit.queryOf || id) : id;
      };
      const messageOf = (id) => (Array.isArray(messages) ? messages : []).find((m) => m && m.id === id);

      const open = (id) => {
        if (!byId.has(id)) return;
        setHistory((prev) => [...prev, id]);
      };
      const back = () => setHistory((prev) => prev.slice(0, -1));

      /* ───────────── 关系详情 ───────────── */
      if (focused) {
        const item = focused;
        const superseded = item.status === 'superseded';
        // active 的中文标签是空串（不显示徽章）；不能用 || 兜底，否则会漏出英文 active
        const statusLabel = item.status in MEM_STATUS_LABEL ? MEM_STATUS_LABEL[item.status] : item.status;
        const outgoing = graph.out.get(item.id) || [];
        const incoming = graph.inn.get(item.id) || [];

        // 把边按「站在当前条目看」的语义分组
        const groups = [];
        const collect = (list, kindName, title, direction) => {
          const rows = list.filter((edge) => edge.kind === kindName);
          if (rows.length === 0) return;
          groups.push({ title, direction, rows: rows.map((edge) => byId.get(edge.otherId)).filter(Boolean) });
        };
        collect(outgoing, 'supersede', '取代了这几条', 'out');
        collect(incoming, 'supersede', '被这条取代', 'in');
        collect(outgoing, 'consolidate', '由这几条合并而成', 'out');
        collect(incoming, 'consolidate', '被合并进这条', 'in');
        // 关联天然是双向的：同一对条目互为关联，分成「关联/被关联」两组只会把同一条显示两遍
        const relatedRows = [...new Set([
          ...outgoing.filter((edge) => edge.kind === 'related').map((edge) => edge.otherId),
          ...incoming.filter((edge) => edge.kind === 'related').map((edge) => edge.otherId),
        ])].map((id) => byId.get(id)).filter(Boolean);
        if (relatedRows.length > 0) groups.push({ title: '相互关联', rows: relatedRows });

        const sourceMessages = (Array.isArray(item.sourceRefs) ? item.sourceRefs : [])
          .map(messageOf).filter(Boolean).slice(0, 5);
        const topicIds = Array.isArray(item.supportingTopics) ? item.supportingTopics : [];
        // 针对提出者的立场冲突：interaction.to 是谁，就说明有人在对这个人的主张表态
        const stances = (Array.isArray(interactions) ? interactions : [])
          .filter((entry) => entry && entry.to === item.claimedBy).slice(-4).reverse();

        return h('div', { style: V.memDetailPanel },
          h('div', { style: V.sessionHead },
            h('button', { type: 'button', style: V.memBack, onClick: back }, '← 返回集体记忆'),
            h('span', { style: V.memKind(item.kind) }, MEM_KIND_LABEL[item.kind] || item.kind),
            statusLabel ? h('span', { style: V.memStatus(item.status) }, statusLabel) : null,
            h('button', { type: 'button', style: V.sessionClose, onClick: onClose }, ICONS.close(T.text4))),

          h('div', { style: V.memDetailTitle },
            h('span', { style: superseded ? V.memTitleOld : V.memDetailTitleText }, item.title || '（无标题）')),

          item.quote ? h('div', { style: V.memQuote }, '「' + item.quote + '」') : null,
          h('div', { style: V.memMeta },
            item.claimedBy ? h('span', null, '提出：' + item.claimedBy) : null,
            (item.tags || []).length > 0 ? h('span', null, item.tags.join(' · ')) : null,
            item.createdAt ? h('span', null, String(item.createdAt).slice(5, 16).replace('T', ' ')) : null,
            !item.quote ? h('span', null, '无原话') : null),

          // 证据：事实之所以是事实
          (Array.isArray(item.evidenceRefs) && item.evidenceRefs.length > 0)
            ? h('div', { style: V.memSection },
                h('div', { style: V.memSectionTitle }, '证据（他读过这些才开始这么说）'),
                item.evidenceRefs.map((ev, index) => h('div', { key: 'ev' + index, style: V.memEvidence },
                  h('span', { style: V.memEdgeKind }, ev.tool || '工具'),
                  h('span', null, ev.target || ''))))
            : null,

          item.promotedFrom
            ? h('div', { style: V.memSection },
                h('div', { style: V.memSectionTitle }, '升级来源'),
                h('div', { style: V.memMeta }, '由 claim 升级为 fact（本人读过并提到该目标）'))
            : null,

          // 关系分组，每条都能点下去
          groups.length > 0
            ? h('div', { style: V.memSection },
                h('div', { style: V.memSectionTitle }, '关系（可点开）'),
                groups.map((group, gi) => h('div', { key: 'g' + gi, style: { marginBottom: 6 } },
                  h('div', { style: V.memMeta }, group.title + ' ' + group.rows.length + ' 条'),
                  group.rows.map((row) => h('div', {
                    key: row.id,
                    style: V.memEdge,
                    onClick: () => open(row.id),
                  },
                    h('span', { style: V.memKind(row.kind) }, MEM_KIND_LABEL[row.kind] || row.kind),
                    h('span', { style: V.memEdgeText }, row.title || row.id),
                    h('span', { style: V.memEdgeArrow }, '→'))))))
            : null,

          // 所属讨论段
          topicIds.length > 0
            ? h('div', { style: V.memSection },
                h('div', { style: V.memSectionTitle }, '所属讨论段'),
                h('div', { style: V.memMeta }, topicIds.map(topicTitle).join('；')))
            : null,

          // 出处发言：能回到原话
          sourceMessages.length > 0
            ? h('div', { style: V.memSection },
                h('div', { style: V.memSectionTitle }, '出处发言'),
                sourceMessages.map((message) => h('div', { key: message.id, style: V.memSource },
                  h('span', { style: V.memEdgeKind }, message.name || (message.kind === 'user' ? '你' : '成员')),
                  h('span', null, String(message.text || '').slice(0, 90)))))
            : null,

          // 针对提出者的立场
          stances.length > 0
            ? h('div', { style: V.memSection },
                h('div', { style: V.memSectionTitle }, '关于 ' + item.claimedBy + ' 的立场'),
                stances.map((stance) => h('div', { key: stance.id, style: V.memSource },
                  h('span', { style: V.memEdgeKind }, stance.from),
                  h('span', null, (stance.kind === 'challenge' ? '反对' : stance.kind === 'support' ? '支持' : '补充')
                    + '：「' + String(stance.quote || '').slice(0, 60) + '」'))))
            : null,

          groups.length === 0 && !item.evidenceRefs && topicIds.length === 0 && sourceMessages.length === 0
            ? h('div', { style: V.memEmpty },
                h('span', null, '这条还没有建立任何关系。', h('br'),
                  '它可能是单独记录的一条，还没进入任何取代/关联链。'))
            : null);
      }

      /* ───────────── 列表 ───────────── */
      const list = (filter === 'live' ? live : all)
        .filter((item) => kind === 'all' || item.kind === kind)
        .slice()
        .reverse(); // 新的在前

      const count = (type) => all.filter((item) => item.kind === type && item.status !== 'superseded').length;
      const rejected = (Array.isArray(events) ? events : []).filter((event) => event && event.type === 'memory/rejected').length;
      // 有条目带关系的，才值得提示「可以点开」
      const linked = all.filter((item) => (graph.out.get(item.id) || []).length > 0
        || (graph.inn.get(item.id) || []).length > 0).length;

      const filters = [
        ['live', '生效中 ' + live.length],
        ['all', '全部 ' + all.length],
      ];
      const kinds = ['all', 'decision', 'claim', 'fact', 'lesson', 'insight', 'open']
        .filter((type) => type === 'all' || count(type) > 0)
        .map((type) => [type, type === 'all' ? '全部类型' : MEM_KIND_LABEL[type] + ' ' + count(type)]);

      const needleText = String(needle || '').trim().toLowerCase();
      const visible = list.filter((item) => {
        if (!needleText) return true;
        const hay = [item.title, item.quote, item.content, item.claimedBy, ...(item.tags || [])]
          .filter(Boolean).join(' ').toLowerCase();
        return hay.includes(needleText);
      });
      const memoryCard = (item, index) => {
        const superseded = item.status === 'superseded';
        const statusLabel = item.status in MEM_STATUS_LABEL ? MEM_STATUS_LABEL[item.status] : item.status;
        return h('div', { key: item.id || index, style: V.memCard },
          h('div', { style: V.memCardHead },
            h('span', { style: V.memKind(item.kind) }, MEM_KIND_LABEL[item.kind] || item.kind),
            superseded ? h('span', { style: V.memStatus(item.status) }, statusLabel) : null,
            h('span', { style: superseded ? V.memTitleOld : V.memCardTitle }, item.title || '（无标题）'),
            h('button', { type: 'button', style: V.memMore, title: '查看详情', onClick: () => open(item.id) }, '⋯')),
          item.quote ? h('div', { style: V.memCardQuote }, '「' + item.quote + '」') : null,
          h('div', { style: V.memCardMeta },
            h('span', null, item.claimedBy ? '👤 ' + item.claimedBy : '未署名'),
            item.createdAt ? h('span', null, '· ' + String(item.createdAt).slice(5, 16).replace('T', ' ')) : null,
            item.tags && item.tags.length > 0 ? h('span', null, '· ' + item.tags.slice(0, 2).join(' · ')) : null,
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: V.linkBtn, onClick: () => open(item.id) }, '查看来源 ↗')));
      };
      return h('div', { style: V.pane },
        h('div', { style: V.paneFixed },
          paneHead('集体记忆', '本群讨论沉淀的关键观点、事实与结论', onClose, all.length),
          h(ViewSwitch, { view: 'memory', onChange: (next) => setView(next), memoryCount: all.length, dreamCount: dreamPending }),
          h('div', { style: V.filterRow },
            h('div', { style: V.searchBox },
              h('input', {
                style: V.searchInput2, value: needle, placeholder: '搜索记忆…',
                onChange: (e) => setNeedle(e.target.value),
              })),
            h('select', {
              style: V.select, value: kind, onChange: (e) => setKind(e.target.value),
            }, kinds.map(([key, label]) => h('option', { key: key, value: key }, '类型：' + label))),
            h('select', {
              style: V.select, value: filter, onChange: (e) => setFilter(e.target.value),
            }, filters.map(([key, label]) => h('option', { key: key, value: key }, '状态：' + label))))),
        h('div', { style: V.paneBody },
          visible.length === 0
            ? h('div', { style: V.memEmpty },
                all.length === 0
                  ? h('span', null, '这个房间还没有沉淀出记忆。', h('br'), '更多 → 整理结论 就会从讨论里提取。')
                  : h('span', null, needleText ? '没有匹配「' + needle + '」的条目。' : '这个筛选下没有条目。'))
            : visible.map(memoryCard)));
    }

    /**
     * 整理任务状态条（v1.3）。
     *
     * 以前放不下三个任务，只能给一句「小结生成失败」——看不出到底是哪一步坏了，
     * 也没法只重跑坏掉的那一步。现在分开显示，失败的可以单独重试。
     */
    const JOB_ORDER = ['conclusion', 'memory', 'relation'];
    const JOB_LABEL_CLIENT = { conclusion: '结论', memory: '记忆', relation: '关系' };
    const JOB_STATUS_TEXT = {
      pending: '待处理',
      running: '处理中',
      succeeded: '已生成',
      retryable_failed: '失败·可重试',
      permanent_failed: '失败',
    };
    /** 与服务端 MAX_RUNS 保持一致：跑够次数就不再给重试入口。 */
    const JOB_MAX_RUNS = 3;
    const canRetryJob = (job) => Boolean(job)
      && (job.status === 'retryable_failed' || job.status === 'pending')
      && (Number(job.runs) || 0) < JOB_MAX_RUNS;

    function JobBar({ jobs, retrying = '', onRetry }) {
      if (!jobs || typeof jobs !== 'object') return null;
      const rows = JOB_ORDER.filter((type) => jobs[type]);
      if (rows.length === 0) return null;
      // 三个都还没跑过就别占地方
      if (rows.every((type) => (jobs[type].status || 'pending') === 'pending')) return null;
      const done = rows.every((type) => jobs[type].status === 'succeeded');
      return h('div', { style: V.jobBar },
        h('span', { style: V.jobBarLabel }, done ? '整理完成' : '整理状态'),
        rows.map((type) => {
          const job = jobs[type];
          const status = job.status || 'pending';
          const busy = retrying === type;
          return h('span', { key: type, style: V.jobChip(status) },
            h('span', { style: V.jobChipName }, JOB_LABEL_CLIENT[type]),
            h('span', { style: V.jobChipState }, busy ? '重试中…' : (JOB_STATUS_TEXT[status] || status)),
            status === 'succeeded' && job.written
              ? h('span', { style: V.jobChipCount }, String(job.written))
              : null,
            canRetryJob(job) && !busy
              ? h('button', {
                  type: 'button',
                  style: V.jobRetry,
                  onClick: () => onRetry(type),
                }, '重试')
              : null);
        }),
        // 失败原因给一行提示，不用点开也知道坏在哪
        (() => {
          const failed = rows.map((type) => jobs[type]).find((job) => job.status === 'retryable_failed' || job.status === 'permanent_failed');
          if (!failed || !failed.error) return null;
          return h('span', { style: V.jobBarError, title: String(failed.error) },
            String(failed.error).slice(0, 60));
        })());
    }

    /** v1.0：结论卡外面包一层，显示版本号与历史变更链；SummaryNote 本身不动。 */
    function SummaryCard({ conclusion, conclusions = [], delivery }) {
      const [showHistory, setShowHistory] = useState(false);
      const history = (Array.isArray(conclusions) ? conclusions : []).filter(
        (item) => item && item.status !== 'active',
      );
      if (history.length === 0) return h(SummaryNote, { conclusion, delivery });
      return h('div', null,
        h(SummaryNote, { conclusion, delivery }),
        h('div', { style: { marginTop: 6, fontSize: 11, color: T.text4 } },
          'v' + (conclusion.rev || 1) + ' · ',
          h('button', {
            type: 'button',
            style: {
              background: 'none', border: 'none', padding: 0, cursor: 'pointer',
              color: T.text4, fontSize: 11, textDecoration: 'underline',
            },
            onClick: () => setShowHistory((value) => !value),
          }, showHistory ? '收起历史' : '查看历史 ' + history.length + ' 版'),
          showHistory
            ? h('div', {
                style: { marginTop: 6, paddingTop: 6, borderTop: '1px dashed rgba(128,128,128,0.35)' },
              },
                [...history].reverse().map((item, index) => h('div', {
                  key: item.id || index,
                  style: { fontSize: 11, color: T.text3, lineHeight: 1.7 },
                },
                  'v' + (item.rev || '?') + '：' + String(item.answer || '（无结论）').slice(0, 80),
                  item.reason ? h('span', { style: { color: T.text4 } }, '　— ' + String(item.reason).slice(0, 60)) : null,
                )))
            : null,
        ),
      );
    }

    function SummaryNote({ conclusion, delivery }) {
      if (!conclusion) return null;
      const shape = conclusion.shape || 'verdict';
      const answer = conclusion.answer ? String(conclusion.answer) : '';
      const rowStyle = { fontSize: 12, color: T.text2, lineHeight: 1.7 };
      const nameStyle = { fontWeight: 600, color: T.text };

      const header = (label) => h('span', { style: V.sumTag }, ICONS.check(T.bg), label);
      const verifyLine = (text) => (text ? h('div', { style: V.sumVerify }, text) : null);

      if (shape === 'roster') {
        const points = (Array.isArray(conclusion.points) ? conclusion.points : [])
          .filter((item) => item && String(item.text || '').trim());
        if (points.length === 0 && !answer) return null;
        const verified = conclusion.verified;
        const unchecked = points.filter((item) => item.checked === false).length;
        return h('div', { style: V.sum },
          header('成员要点'),
          answer ? h('div', { style: V.sumAnswer }, answer) : null,
          h('div', { style: { marginTop: 7, display: 'flex', flexDirection: 'column', gap: 3 } },
            points.map((item, index) => h('div', { key: index, style: rowStyle },
              h('span', { style: nameStyle }, (item.name || '成员') + '：'),
              String(item.text || ''),
              item.checked === false ? h('span', { style: { marginLeft: 6, fontSize: 10, color: T.text4 } }, '（原话未核对上）') : null))),
          verifyLine(verified
            ? '引用核对 ' + verified.supported + '/' + (verified.supported + verified.moved)
              + (unchecked > 0 ? ' · ' + unchecked + ' 条没对上原话' : ' · 都出自本人发言')
            : ''));
      }

      if (shape === 'single') {
        const evidence = (Array.isArray(conclusion.evidence) ? conclusion.evidence : [])
          .filter((item) => item && String(item.text || '').trim());
        if (!answer && evidence.length === 0) return null;
        const verified = conclusion.verified;
        return h('div', { style: V.sum },
          header('回答'),
          answer ? h('div', { style: V.sumAnswer }, answer) : null,
          evidence.length > 0
            ? h('div', { style: { marginTop: 7, display: 'flex', flexDirection: 'column', gap: 3 } },
                evidence.map((item, index) => h('div', { key: index, style: rowStyle },
                  '· ' + String(item.text || ''),
                  item.checked === false ? h('span', { style: { marginLeft: 6, fontSize: 10, color: T.text4 } }, '（未核对上）') : null)))
            : null,
          verifyLine(verified
            ? '引用核对 ' + verified.supported + '/' + (verified.supported + verified.moved)
            : ''));
      }

      // verdict：讨论结论卡
      // 五段结构：事实 / 共识 / 分歧 / 待补证据 / 最终建议。
      // 分歧和待补证据**允许非空**——收敛不等于把分歧抹平。
      const rowsOf = (list) => (Array.isArray(list) ? list : [])
        .map((item) => (typeof item === 'string' ? { text: item } : (item || {})))
        .filter((item) => String(item.text || '').trim());
      const facts = rowsOf(conclusion.facts);
      const consensus = rowsOf(conclusion.consensus);
      const divergences = rowsOf(conclusion.divergences);
      const open = rowsOf(conclusion.open);
      if (!answer && facts.length + consensus.length + divergences.length + open.length === 0) return null;

      const section = (title, rows) => (rows.length === 0 ? null
        : h('div', { style: V.sumSection },
            h('div', { style: V.sumSectionTitle }, title + ' ' + rows.length),
            rows.map((row, index) => h('div', { key: index, style: rowStyle },
              row.by ? h('span', { style: nameStyle }, row.by + '：') : null,
              String(row.text || '')))));

      const verified = conclusion.verified;
      const verifyText = verified
        ? '已核实 ' + verified.supported + '/' + (verified.supported + verified.moved) + ' 行'
          + (conclusion.answerVerified === false ? ' · 一句话结论未核实' : '')
          + (verified.by ? ' · 校验 ' + verified.by : '')
        : (conclusion.verifyError
          ? (/unparsable|空输出/.test(String(conclusion.verifyError)) ? '结论未校验（模型这次没回）' : '未校验（' + String(conclusion.verifyError).slice(0, 40) + '）')
          : '');
      const deliveryText = delivery ? '交付物：' + String(delivery.label || 'Markdown 快照') : '';

      return h('div', { style: V.sum },
        header('整理结论'),
        answer
          ? h('div', { style: V.sumSection },
              h('div', { style: V.sumSectionTitle }, '最终建议'),
              h('div', { style: V.sumAnswer }, answer))
          : null,
        section('已确认的事实', facts),
        section('达成的共识', consensus),
        section('尚存的分歧', divergences),
        section('待补充的证据', open),
        deliveryText ? h('div', { style: V.sumDetail }, deliveryText) : null,
        verifyLine(verifyText));
    }

    function hhmm(iso) {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    function dayLabel(iso) {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      const hm = pad(date.getHours()) + ':' + pad(date.getMinutes());
      const now = new Date();
      if (date.toDateString() === now.toDateString()) return '今天 ' + hm;
      const yesterday = new Date(now.getTime() - 86400000);
      if (date.toDateString() === yesterday.toDateString()) return '昨天 ' + hm;
      return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + hm;
    }

    /** 讨论页签的输入框：接管原生 composer，把内容作为「插话」送进房间。 */
    function GroupChatView(props) {
      const sessionId = props && props.sessionId;
      // 与输入框共用同一个房间通道（同一份快照、只轮询一次）
      const [room, setRoom] = useRoomChannel(sessionId);
      const [setup, setSetup] = useState(false);
      const [error, setError] = useState(null);
      const [tick, setTick] = useState(0);
      const [menu, setMenu] = useState(false);
      const [pop, setPop] = useState(false);
      const [tasksOpen, setTasksOpen] = useState(false);
      const [topicHistoryOpen, setTopicHistoryOpen] = useState(false);
      // null = 跟随当前段；有值 = 正在看历史段
      const [viewTopicId, setViewTopicId] = useState(null);
      const [artifactOpenId, setArtifactOpenId] = useState(null);
      const [artifactBusy, setArtifactBusy] = useState(false);
      const [exporting, setExporting] = useState(false);
      const [sessionOpen, setSessionOpen] = useState(false);
      const [shellRef, shellHeight, shellWidth] = useFillHeight();
      /**
       * 窄栏紧凑模式：IDE 侧栏里讨论视图可能只有 220–400px。
       * 头部动作、成员 chips、头像列在这个宽度下会互相挤，按宽度切一套更紧凑的布局。
       */
      const compact = typeof shellWidth === 'number' && shellWidth > 0 && shellWidth < 560;
      /** 接管失败时的兜底：宁可暂时出现两个输入框，也不能让讨论页签完全没有输入。 */
      const [takeoverBroken, setTakeoverBroken] = useState(false);

      /**
       * 只在「讨论」页签挂载期间接管 composer。
       *
       * conversation.view 槽位是「一次只渲染一个」，所以卸载即代表用户切走了。
       * 不要把这个注册挪到 apply：那样 select 只能按 session 判断，会把「对话」
       * 页签的原生输入框也一起换掉。
       */
      useEffect(() => {
        const slots = clientCtx && clientCtx.slots;
        if (!sessionId || !slots || typeof slots.register !== 'function') return undefined;
        const Takeover = withBoundary(function GroupComposerTakeover(props) {
          const matched = props && props.matched;
          return h(GroupComposer, { sessionId: (matched && matched.sessionId) || props.sessionId });
        }, '讨论输入框');
        // select 返回稳定对象：每次求值都造新对象会让 chain 反复重渲染
        const match = { sessionId };
        let dispose;
        try {
          dispose = slots.register({
            name: 'conversation.composer',
            select: (owner) => (owner && owner.sessionId === sessionId ? match : null),
            priority: 20,
          }, Takeover);
        } catch (error) {
          console.warn('[muse-chat] 注册讨论输入框失败', error);
          setTakeoverBroken(true);
        }
        return () => {
          try { if (typeof dispose === 'function') dispose(); } catch (error) { /* 视图卸载时槽位可能已经没了 */ }
        };
      }, [sessionId]);

      // 提议列表单独拉一次：diff 是服务端现算的（对比当前文件），不能塞进房间快照
      const [proposalDetail, setProposalDetail] = useState(null);
      const [memOpen, setMemOpen] = useState(false);
      useEffect(() => {
        if (!memOpen || !room || !room.id) { setProposalDetail(null); return undefined; }
        let alive = true;
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/proposals')
          .then((res) => res.json())
          .then((body) => { if (alive && body && body.ok) setProposalDetail(body.proposals || []); })
          .catch(() => { /* 拉不到就用房间快照里的，至少能看到有提议 */ });
        return () => { alive = false; };
      }, [memOpen, room && room.id, tick]);
      const [memFilter, setMemFilter] = useState('all');
      const [sessionDetail, setSessionDetail] = useState(null);
      const [cleanupPreview, setCleanupPreview] = useState(null);
      const [cleanupBusy, setCleanupBusy] = useState(false);
      const [retention, setRetention] = useState('604800000');
      const [searching, setSearching] = useState(false);
      const [query, setQuery] = useState('');
      const [toast, setToast] = useState(null);
      const [quote, setQuote] = useState(null);
      const [resuming, setResuming] = useState(false);
      const [finalizing, setFinalizing] = useState(false);
      const [retryingJob, setRetryingJob] = useState('');
      const scrollRef = useRef(null);
      const stickRef = useRef(true);

      // 通道里出现房间就记进 roomSessions（输入框接管判断用）
      useEffect(() => {
        if (room && sessionId) roomSessions.add(sessionId);
      }, [room && room.id, sessionId]);

      const running = !!(room && room.status === 'running');
      const resumeRun = () => {
        if (!room || !room.id || resuming) return;
        setResuming(true);
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/resume', { method: 'POST' })
          .then((res) => res.json().then((body) => {
            if (!res.ok || !body || body.ok !== true) {
              throw new Error(body && body.error && body.error.message ? body.error.message : 'HTTP ' + res.status);
            }
            setRoom((current) => (current ? { ...current, status: 'running', stopReason: null } : current));
            setTick((value) => value + 1);
          }))
          .catch((e) => showToast(String(e && e.message ? e.message : e)))
          .finally(() => setResuming(false));
      };

      const showToast = (text) => {
        setToast(text);
        window.setTimeout(() => setToast(null), 3200);
      };

      /** 结论卡改为按需生成：点了才跑记录员 */
      const finalizeRun = () => {
        if (!room || !room.id || finalizing) return;
        setFinalizing(true);
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/finalize', { method: 'POST' })
          .then((res) => res.json().then((body) => {
            if (!res.ok || !body || body.ok !== true) {
              throw new Error(body && body.error && body.error.message ? body.error.message : 'HTTP ' + res.status);
            }
            if (body.conclusion) {
              setRoom((current) => (current ? { ...current, conclusion: body.conclusion } : current));
            }
            // v1.3：三个任务各自的状态，别再统一说「结论已生成」
            if (body.jobs && body.jobs.jobs) {
              setRoom((current) => (current ? { ...current, jobs: body.jobs.jobs } : current));
            }
            showToast(toastOfJobs(body.jobs) || '整理完成');
            setTick((value) => value + 1);
          }))
          .catch((e) => showToast(String(e && e.message ? e.message : e)))
          .finally(() => setFinalizing(false));
      };
      /** 把任务状态翻成一句人话。 */
      const toastOfJobs = (jobs) => {
        if (!jobs || !jobs.jobs) return '';
        const failed = JOB_ORDER.filter((type) => {
          const status = jobs.jobs[type] && jobs.jobs[type].status;
          return status === 'retryable_failed' || status === 'permanent_failed';
        });
        if (failed.length === 0) return '整理完成';
        const names = failed.map((type) => JOB_LABEL_CLIENT[type]).join('、');
        const done = JOB_ORDER.filter((type) => jobs.jobs[type] && jobs.jobs[type].status === 'succeeded')
          .map((type) => JOB_LABEL_CLIENT[type]);
        return done.length > 0
          ? done.join('、') + '已生成；' + names + '失败（可单独重试）'
          : names + '失败';
      };

      /** 只重跑一个任务：结论成功、记忆失败时不会把结论再算一遍。 */
      const retryJob = (type) => {
        if (!room || !room.id || retryingJob) return;
        setRetryingJob(type);
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/retry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ job: type }),
        })
          .then((res) => res.json().then((body) => {
            if (!res.ok || !body || body.ok !== true) {
              throw new Error(body && body.error && body.error.message ? body.error.message : 'HTTP ' + res.status);
            }
            if (body.conclusion) {
              setRoom((current) => (current ? { ...current, conclusion: body.conclusion } : current));
            }
            if (body.jobs && body.jobs.jobs) {
              setRoom((current) => (current ? { ...current, jobs: body.jobs.jobs } : current));
            }
            showToast(toastOfJobs(body.jobs) || '重试完成');
            setTick((value) => value + 1);
          }))
          .catch((e) => showToast(String(e && e.message ? e.message : e)))
          .finally(() => setRetryingJob(''));
      };

      const openQuote = (messageId, file, line) => {
        if (quote && quote.messageId === messageId) { setQuote(null); return; }
        if (!file) { showToast('这条引用没有指向具体文件'); return; }
        setQuote({ messageId, file, line, loading: true, lines: [], path: '' });
        const target = room && room.id ? room.id : '';
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(target) + '/quote?file='
          + encodeURIComponent(file) + '&line=' + (line || 1))
          .then((res) => res.json())
          .then((body) => {
            if (!body || body.ok !== true) {
              throw new Error(body && body.error && body.error.message ? body.error.message : '读取失败');
            }
            setQuote({ messageId, file, line: body.line, lines: body.lines, path: body.path, total: body.total });
          })
          .catch((e) => setQuote({ messageId, file, line, lines: [], path: '', error: String(e && e.message ? e.message : e) }));
      };

      const handleOpenMember = (member) => {
        if (!member || !member.sessionId) return;
        const result = openMemberSession(member.sessionId);
        if (result === 'copied') showToast('已复制该成员的会话 ID：' + member.sessionId);
        else if (result === 'none') showToast('这个成员的会话 ID：' + member.sessionId);
      };

      // 有新消息时贴底；用户往上翻看时不打扰
      const messageCount = room && Array.isArray(room.messages) ? room.messages.length : 0;
      useEffect(() => {
        const el = scrollRef.current;
        if (!el || !stickRef.current) return;
        el.scrollTop = el.scrollHeight;
      }, [messageCount, room && room.id]);
      useEffect(() => { stickRef.current = true; }, [room && room.id]);
      useEffect(() => {
        if (!room || !room.id) return undefined;
        return () => { topicView.roomId = null; topicView.topicId = null; };
      }, [room && room.id]);

      if (!sessionId) {
        return h('div', { style: V.empty }, '选择一个会话后可以在这里发起群聊讨论');
      }

      if (!room) {
        return h('div', { style: V.empty },
          h('div', { style: { fontSize: 13, color: T.text2 } }, '这个会话还没有群聊'),
          h('button', {
            type: 'button',
            style: { ...S.btnPrimary, marginTop: 4 },
            onClick: () => setSetup(true),
          }, '新建群聊'),
          error ? h('div', { style: { color: T.red, fontSize: 11.5 } }, error) : null,
          setup ? h(SetupModal, {
            sessionId,
            onClose: () => setSetup(false),
            onStart: (payload) => createRoom({ ...payload, sessionId })
              .then((created) => {
                setSetup(false);
                setError(null);
                setTick((n) => n + 1);
                if (created) setRoom(created);
              })
              .catch((e) => setError(String(e && e.message ? e.message : e))),
          }) : null);
      }

      const topics = Array.isArray(room.topics) ? room.topics : [];
      const activeTopic = topics.find((topic) => topic && topic.id === room.activeTopicId) || null;
      const viewedTopic = (viewTopicId && topics.find((topic) => topic.id === viewTopicId)) || activeTopic;
      const isHistory = !!(viewedTopic && activeTopic && viewedTopic.id !== activeTopic.id);
      const topicIndex = viewedTopic ? topics.indexOf(viewedTopic) + 1 : 0;
      topicView.roomId = room.id;
      topicView.topicId = isHistory ? viewedTopic.id : null;
      topicView.reset = () => setViewTopicId(null);
      // 只显示正在看的那一段（一次性回答没有 topicId，照常显示）
      const allMessages = Array.isArray(room.messages) ? room.messages : [];
      const messages = room.planKind === 'debate'
        ? allMessages.filter((message) => !message.topicId || message.topicId === (viewedTopic ? viewedTopic.id : room.activeTopicId))
        : allMessages;
      const participants = Array.isArray(room.participants) ? room.participants : [];
      const memberById = new Map(participants.map((member) => [member.id, member]));
      const needle = query.trim().toLowerCase();
      /** 图片消息也要能被搜到：按文件名，或搜「图 / 图片 / 附图」时命中。 */
      const imageHit = (message) => {
        const images = Array.isArray(message.images) ? message.images : [];
        if (images.length === 0 || !needle) return false;
        if ('图片附图'.includes(needle) || needle === 'image' || needle === 'img') return true;
        return images.some((image) => String((image && image.name) || '').toLowerCase().includes(needle));
      };
      const visible = needle
        ? messages.filter((message) => String(message.text || '').toLowerCase().includes(needle)
          || String(message.name || '').toLowerCase().includes(needle)
          || imageHit(message))
        : messages;
      const counts = new Map();
      for (const message of messages) {
        if (message.memberId && message.memberId !== 'you' && message.memberId !== 'system') {
          counts.set(message.memberId, (counts.get(message.memberId) || 0) + 1);
        }
      }
      const shortStatus = running
        ? '进行中'
        : room.status === 'paused'
          ? '已暂停'
          : room.status === 'done' && room.stopReason === 'awaiting_user'
            ? '等你回答'
            : room.status === 'done' ? '已结束' : '';
      const head = h('div', { style: compact ? { ...V.head, padding: '7px 10px', gap: 6 } : V.head },
        h('div', { style: V.headMain },
          h(MemberStack, { members: participants, size: compact ? 24 : 32, max: compact ? 3 : 4 }),
          h('span', { style: V.headSub },
            compact
              ? shortStatus
              : (room.planKind === 'debate' && viewedTopic
                ? '讨论 · 第 ' + topicIndex + ' 段 · 本段 ' + (viewedTopic.turnCount || 0) + ' 轮'
                  + (viewedTopic.state === 'concluded' ? ' · 已收束' : viewedTopic.state === 'stopped' ? ' · 已停' : '')
                  + (isHistory ? ' · 历史' : '')
                : (PLAN_LABEL[room.planKind] || '未开始'))
              + ' · ' + participants.length + ' 位 Agent · '
              + messages.length + ' 条消息'
              + (running ? ' · 进行中'
                : room.status === 'idle' ? ''
                : room.status === 'paused' ? ' · 已暂停'
                // awaiting_user 是有内容的结束态：头部说「等你回答」，底部就别再说「已结束」
                : room.status === 'done' && room.stopReason === 'awaiting_user' ? ' · 等你回答'
                : ' · 已结束'))),
        h('div', { style: V.headActs },
          !compact && !running && messages.length > 0
            ? h('button', {
                type: 'button',
                style: { ...V.ctaBtn, opacity: finalizing ? 0.65 : 1, cursor: finalizing ? 'default' : 'pointer' },
                disabled: finalizing,
                title: room.conclusion ? '重新整理这一轮的结论' : '从这轮讨论里整理结论',
                onClick: finalizeRun,
              }, finalizing ? '整理中…' : (room.conclusion ? '重新整理' : '生成结论'))
            : null,
          !compact ? h('button', {
            type: 'button',
            style: memOpen ? V.memBtnOn : V.memBtn,
            title: room ? '查看集体记忆' : '还没有房间',
            disabled: !room,
            onClick: () => { if (room) setMemOpen((value) => !value); },
          }, '集体记忆', room && room.dreamPending > 0
            ? h('span', {
                style: {
                  marginLeft: 4, minWidth: 15, height: 15, padding: '0 4px', borderRadius: 999,
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  background: 'var(--muse-warn)', color: '#fff', fontSize: 9.5, fontWeight: 700,
                },
              }, String(room.dreamPending))
            : null) : null,

          headIcon('search', '在讨论里搜', () => { setSearching((v) => !v); setQuery(''); }, searching),
          headIcon('more', '更多', () => { setMenu((v) => !v); setPop(false); }, menu),
          !compact ? h('button', {
            type: 'button',
            title: '成员',
            style: pop ? V.toolBtnOn : V.toolBtn,
            onClick: () => { setPop((v) => !v); setMenu(false); setTasksOpen(false); },
          }, ICONS.grid(pop ? T.brand : T.text3), h('span', null, '成员')) : null,
          !compact ? h('button', {
            type: 'button',
            title: '任务台账',
            style: tasksOpen ? V.toolBtnOn : V.toolBtn,
            onClick: () => { setTasksOpen((v) => !v); setMenu(false); setPop(false); },
          }, ICONS.tasks(tasksOpen ? T.brand : T.text3), h('span', null, tasksOpen ? '收起' : '台账')) : null,
          menu ? h('div', { style: compact ? { ...V.menu, width: 'calc(100% - 16px)', right: 8 } : V.menu },
            h('div', { style: V.menuGroup }, '本轮讨论'),
            h('button', { type: 'button', style: V.menuItem, onClick: () => { setMenu(false); setSetup(true); } },
              ICONS.play(T.text2), h('span', null, '开始新一轮讨论')),
            h('button', {
              type: 'button', style: V.menuItem,
              onClick: () => { setMenu(false); finalizeRun(); },
            }, ICONS.doc(T.text2), h('span', null, finalizing ? '整理中…' : (room.conclusion ? '重新生成本轮结论' : '生成本轮结论'))),
            h('div', { style: V.menuSep }),
            h('div', { style: V.menuGroup }, '房间管理'),
            h('button', {
              type: 'button', style: V.menuItem,
              onClick: () => { setMenu(false); setPop(true); },
            }, ICONS.users(T.text2), h('span', null, '成员能力与权限')),
            h('button', {
              type: 'button', style: V.menuItem,
              onClick: () => {
                setMenu(false);
                try {
                  navigator.clipboard.writeText(room.id);
                  showToast('房间 ID 已复制');
                } catch (e) { showToast('房间 ID：' + room.id); }
              },
            }, ICONS.copy(T.text2), h('span', null, '复制房间 ID')),
            compact ? h('button', {
              type: 'button', style: V.menuItem,
              onClick: () => { setMenu(false); setMemOpen((value) => !value); },
            }, ICONS.doc(T.text2), h('span', null, '集体记忆')) : null,
            compact ? h('button', {
              type: 'button', style: V.menuItem,
              onClick: () => { setMenu(false); setTasksOpen((value) => !value); },
            }, ICONS.tasks(T.text2), h('span', null, '任务台账')) : null,
            h('div', { style: V.menuSep }),
            h('button', {
              type: 'button', style: V.menuItemDanger,
              onClick: () => { setMenu(false); setSessionOpen(true); loadSessions(); },
            }, ICONS.trash('var(--muse-danger)'), h('span', null, '清理房间会话与记忆…'))
            ) : null));


      const topicHistory = topicHistoryOpen && activeTopic
        ? topics
            .filter((topic) => topic.id !== activeTopic.id)
            .slice()
            .reverse()
            .map((topic) => h('button', {
              key: topic.id,
              type: 'button',
              title: '查看这一段（只读）',
              onClick: () => { setViewTopicId(topic.id); setTopicHistoryOpen(false); },
              style: { ...V.topicRow, border: 0, background: 'transparent', cursor: 'pointer', textAlign: 'left', width: '100%', padding: '2px 0' },
            },
              h('span', { style: V.topicRowState }, TOPIC_STATE_LABEL[topic.state] || topic.state),
              h('div', { style: { minWidth: 0 } },
                h('div', { style: V.topicRowOrigin, title: topic.origin || '' }, topic.origin || '（未记录）'),
                h('div', { style: V.topicRowMeta },
                  (hhmm(topic.startedAt) || '') + ' · ' + (topic.turnCount || 0) + ' 轮'))))
        : null;

      const artifacts = Array.isArray(room.artifacts) ? room.artifacts : [];
      const openArtifact = artifacts.find((artifact) => artifact && artifact.id === artifactOpenId) || null;
      const generateArtifact = () => {
        if (artifactBusy || !room.id) return;
        setArtifactBusy(true);
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/artifact', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ topicId: viewedTopic ? viewedTopic.id : null }),
        })
          .then((res) => res.json().then((body) => ({ res, body })))
          .then(({ res, body }) => {
            if (!res.ok || !body || body.ok !== true) {
              throw new Error((body && body.error && body.error.message) || 'HTTP ' + res.status);
            }
            setRoom((current) => (current
              ? { ...current, artifacts: [...(Array.isArray(current.artifacts) ? current.artifacts : []), body.artifact] }
              : current));
            setArtifactOpenId(body.artifact.id);
          })
          .catch((e) => showToast(String(e && e.message ? e.message : e)))
          .finally(() => setArtifactBusy(false));
      };

      const loadSessions = () => {
        fetch('/muse-chat/api/sessions?detail=1')
          .then((res) => res.json())
          .then((body) => { if (body && body.ok) setSessionDetail(body); })
          .catch((e) => showToast('读取会话统计失败：' + String(e && e.message ? e.message : e)));
      };
      const openSessionPanel = () => {
        setSessionOpen((value) => !value);
        if (!sessionOpen) loadSessions();
      };
      const runCleanup = (dryRun) => {
        if (cleanupBusy) return;
        setCleanupBusy(true);
        fetch('/muse-chat/api/sessions/cleanup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dryRun, olderThanMs: Number(retention) }),
        })
          .then((res) => res.json().then((body) => ({ res, body })))
          .then(({ res, body }) => {
            if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error && body.error.message) || 'HTTP ' + res.status);
            setCleanupPreview(body);
            if (!dryRun) { showToast('已归档 ' + body.archived + ' 个旧会话（不释放存储）'); loadSessions(); }
          })
          .catch((e) => showToast(String(e && e.message ? e.message : e)))
          .finally(() => setCleanupBusy(false));
      };

      const exportArtifact = (artifact) => {
        if (exporting || !artifact) return;
        setExporting(true);
        fetch('/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/artifact/' + encodeURIComponent(artifact.id) + '/export', { method: 'POST' })
          .then((res) => res.json().then((body) => ({ res, body })))
          .then(({ res, body }) => {
            if (!res.ok || !body || body.ok !== true) {
              throw new Error((body && body.error && body.error.message) || 'HTTP ' + res.status);
            }
            showToast('已写入 ' + body.relative + (body.remote ? '（远程工作区）' : ''));
          })
          .catch((e) => showToast(String(e && e.message ? e.message : e)))
          .finally(() => setExporting(false));
      };

      const sessionStatsNow = sessionDetail && sessionDetail.stats;
      const sessionPanel = sessionOpen ? h('div', { style: V.sessionPanel },
        h('div', { style: V.sessionHead },
          h('span', { style: V.sessionTitle }, '会话与会话清理'),
          h('button', { type: 'button', style: V.sessionClose, onClick: () => setSessionOpen(false) }, ICONS.close(T.text4))),
        h('div', { style: V.sessionStats },
          h('span', { style: V.sessionChip }, '房间 ' + (sessionStatsNow ? sessionStatsNow.rooms : '—')),
          h('span', { style: V.sessionChip }, '活跃 ' + (sessionStatsNow ? sessionStatsNow.activeSessions : '—')),
          h('span', { style: V.sessionChip }, '被替换 ' + (sessionStatsNow ? sessionStatsNow.replacedSessions : '—')),
          h('span', { style: sessionStatsNow && sessionStatsNow.dirtyMembers > 0 ? V.sessionChipWarn : V.sessionChip },
            '脏 ' + (sessionStatsNow ? sessionStatsNow.dirtyMembers : 0)),
          h('span', { style: V.sessionChip }, '已归档 ' + (sessionStatsNow ? sessionStatsNow.prunedSessions : 0))),
        h('div', { style: V.sessionActions },
          h('select', {
            value: retention,
            onChange: (event) => setRetention(event.target.value),
            style: V.sessionSelect,
          },
            h('option', { value: '604800000' }, '保留 7 天'),
            h('option', { value: '2592000000' }, '保留 30 天'),
            h('option', { value: '0' }, '全部（立即）')),
          h('button', {
            type: 'button', style: V.artifactBtn, disabled: cleanupBusy,
            onClick: () => runCleanup(true),
          }, '预检'),
          h('button', {
            type: 'button', style: V.artifactBtn, disabled: cleanupBusy || !cleanupPreview,
            onClick: () => runCleanup(false),
          }, cleanupBusy ? '处理中…' : '确认归档'),
          cleanupPreview
            ? h('span', { style: V.sessionChip },
                cleanupPreview.dryRun ? '候选 ' + cleanupPreview.candidates + ' 个' : '已归档 ' + cleanupPreview.archived + ' 个')
            : null),
        (sessionDetail && Array.isArray(sessionDetail.rooms) ? sessionDetail.rooms : []).slice(0, 12).map((entry) => h('div', { key: entry.id },
          h('div', { style: V.sessionRoom },
            String(entry.topic || entry.id).slice(0, 36) + ' · ' + entry.status),
          (entry.members || []).map((member) => h('div', { key: member.name, style: V.sessionRow },
            h('span', null, member.name),
            member.dirty ? h('span', { style: V.sessionTagDirty }, '脏') : null,
            member.archived ? h('span', { style: V.sessionTagArchived }, '已归档')
              : (member.sessionId ? h('span', { style: V.sessionTagLive }, '活跃') : null),
            member.replaced ? h('span', { style: { marginLeft: 'auto', fontSize: 10.5, color: T.text4 } },
              '旧会话 ' + member.replaced) : null)))),
        h('div', { style: V.sessionNote },
          '「归档」只是把会话移出侧栏，不释放存储；真正删除仍需在 DSH 会话管理里操作。只处理已结束的房间。'))
        : null;

      const topicBar = viewedTopic ? h('div', { style: V.topicBar },
        h('div', { style: V.topicHead },
          h('span', { style: V.topicKicker }, isHistory ? '历史段的原始诉求' : '原始诉求'),
          h('span', { style: V.topicState }, TOPIC_STATE_LABEL[viewedTopic.state] || viewedTopic.state),
          isHistory
            ? h('button', {
                type: 'button',
                style: V.topicHistoryBtn,
                onClick: () => setViewTopicId(null),
              }, '回到当前段')
            : (topics.length > 1
              ? h('button', {
                  type: 'button',
                  style: V.topicHistoryBtn,
                  onClick: () => setTopicHistoryOpen((value) => !value),
                }, topicHistoryOpen ? '收起' : '还有 ' + (topics.length - 1) + ' 段历史')
              : null)),
        h('div', { style: V.topicOrigin, title: viewedTopic.origin || '' },
          viewedTopic.origin || '（这段没有记录原始诉求）'),
        h('div', { style: V.topicMeta },
          '第 ' + topicIndex + ' 段 · ' + (hhmm(viewedTopic.startedAt) || '')
          + ' · ' + (viewedTopic.turnCount || 0) + ' 轮发言'
          + (isHistory ? ' · 只读' : '')),
        topicHistory ? h('div', { style: V.topicList }, topicHistory) : null,
        h('div', { style: V.artifactRow },
          h('button', {
            type: 'button',
            style: V.artifactBtn,
            onClick: generateArtifact,
            disabled: artifactBusy,
            title: '把这一段整理成一份 Markdown 快照（可独立保存/转发）',
          }, artifactBusy ? '生成中…' : '生成快照'),
          artifacts.slice(-4).map((artifact) => h('button', {
            key: artifact.id,
            type: 'button',
            style: artifact.id === artifactOpenId ? V.artifactChipOn : V.artifactChip,
            title: artifact.title || '查看快照',
            onClick: () => setArtifactOpenId(artifact.id === artifactOpenId ? null : artifact.id),
          }, 'v' + artifact.version + ' · ' + artifact.status))),
        openArtifact
          ? h('div', null,
              h('pre', { style: V.artifactPreview }, openArtifact.markdown),
              h('div', { style: V.artifactActions },
                h('button', {
                  type: 'button',
                  style: V.artifactBtn,
                  onClick: () => {
                    try {
                      navigator.clipboard.writeText(openArtifact.markdown);
                      showToast('快照已复制');
                    } catch (e) { showToast('复制失败，可点下载'); }
                  },
                }, '复制'),
                h('a', {
                  href: '/muse-chat/api/rooms/' + encodeURIComponent(room.id) + '/artifact/' + encodeURIComponent(openArtifact.id),
                  download: 'muse-artifact-' + openArtifact.id + '.md',
                  style: { ...V.artifactBtn, textDecoration: 'none' },
                }, '下载 .md'),
                h('button', {
                  type: 'button',
                  style: V.artifactBtn,
                  disabled: exporting,
                  title: '写入工作区 docs/muse-artifacts/（默认不覆盖已有文件）',
                  onClick: () => exportArtifact(openArtifact),
                }, exporting ? '导出中…' : '导出到工作区'),
                h('span', { style: { fontSize: 10.5, color: T.text4 } }, 'v' + openArtifact.version)))
          : null
      ) : null;

      /**
       * 结论卡只在「这一轮结论还对应现在看到的对话」时展示。
       * 之前的 bug：只要 room.conclusion 存在就渲染，上一轮的结论会一直挂着。
       */
      const lastUserAt = (() => {
        const list = Array.isArray(room.messages) ? room.messages : [];
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const item = list[i];
          if (item && item.role === "user" && item.at) return String(item.at);
        }
        return null;
      })();
      const conclusionVisible = Boolean(room.conclusion)
        && !(lastUserAt && room.conclusion.at && String(room.conclusion.at) < lastUserAt);

      return h('div', {
        ref: shellRef,
        className: 'muse-scope muse-view',
        // 实测高度优先：宿主给不出确定高度时，这是唯一能让内部面板真正滚起来的办法
        style: shellHeight == null ? V.shell : { ...V.shell, height: shellHeight + 'px', minHeight: 0 },
      },
        h('div', { style: V.root },
        // 顶栏 + 搜索条 + 三个浮层一起 sticky：它们的定位参照必须是同一个「不动」的元素
        h('div', { style: V.headStack },
          head,
          searching ? h('div', { style: V.searchBar },
            h('input', {
              autoFocus: true,
              value: query,
              placeholder: '搜发言内容或成员名',
              onChange: (e) => setQuery(e.target.value),
              style: V.searchInput,
            }),
            h('span', { style: { fontSize: 11.5, color: T.text4, whiteSpace: 'nowrap' } },
              needle ? visible.length + ' 条' : '直接输入'),
            h('button', {
              type: 'button',
              style: { ...V.iconBtn, width: 24, height: 24 },
              title: '关闭搜索',
              onClick: () => { setSearching(false); setQuery(''); },
            }, ICONS.close(T.text4))) : null,
          tasksOpen ? h('div', { style: V.pop },
            h('div', { style: { padding: '2px 8px 7px', fontSize: 11.5, color: T.text4 } },
              '任务台账 · ' + (Array.isArray(room.tasks) ? room.tasks.length : 0) + ' 条'),
            (Array.isArray(room.tasks) ? room.tasks.slice(-12) : []).map((task, index) => {
              const state = TASK_LABEL[task.status] || TASK_LABEL.queued;
              const ms = task.endedAt && task.startedAt ? Date.parse(task.endedAt) - Date.parse(task.startedAt) : null;
              return h('div', {
                key: task.id || index,
                style: { ...V.popRow, alignItems: 'flex-start', flexWrap: 'wrap', rowGap: 2 },
              },
                h('span', { style: { ...V.stance, background: state.bg, color: state.color, fontSize: 10.5, padding: '2px 7px' } }, state.text),
                h('span', { style: { fontSize: 12.5, color: T.text } }, task.memberName || '成员'),
                h('span', { style: { fontSize: 11, color: T.text4 } }, REASON_LABEL[task.reason] || task.reason || ''),
                h('span', { style: { marginLeft: 'auto', fontSize: 10.5, color: T.text4 } },
                  ms !== null ? Math.max(1, Math.round(ms / 1000)) + 's' : ''),
                task.error ? h('span', { style: { flexBasis: '100%', fontSize: 10.5, color: T.red } }, String(task.error).slice(0, 60)) : null);
            }),
            h('div', { style: V.popFoot }, '失败或未完成的任务会在暂停/继续时保留，不会悄悄消失')) : null,
          pop ? h('div', { style: compact ? { ...V.pop, width: 'calc(100% - 16px)', right: 8 } : V.pop },
            participants.map((member) => h('div', { key: member.id, style: V.popRow },
              h(ModelAvatar, { provider: member.provider, model: member.model, name: member.name, size: 28 }),
              h('span', { style: { minWidth: 0 } },
                h('span', { style: { display: 'block' } }, h('span', { style: V.popName }, member.name),
                  stanceOf(member) ? h('span', { style: { ...V.stance, marginLeft: 6, background: stanceOf(member).bg, color: stanceOf(member).fg } }, stanceOf(member).label) : null),
                h('span', { style: V.popModel },
                  [member.provider, member.model].filter(Boolean).join(' · ') || '默认模型',
                  // 配置的模型没切成功时要说出来：否则界面显示的是一个模型，实际跑的是另一个
                  member.modelWarning
                    ? h('span', { style: { color: T.red, cursor: 'help' }, title: member.modelWarning }, ' ⚠ ' + member.modelWarning)
                    : null)),
              h('span', { style: V.popCount }, (counts.get(member.id) || 0) + ' 条'))),
            h('div', { style: V.popFoot }, participants.length + ' 位成员 · 只读预设 · 看不到写操作')) : null,
        ),
        sessionPanel,
        topicBar,
        h('div', {
          style: compact ? { ...V.scroll, padding: '12px 10px 4px' } : V.scroll,
          ref: scrollRef,
          onScroll: (event) => {
            const el = event.currentTarget;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
          },
        },
          h('div', { style: V.col },
            messages.length === 0
              ? h('div', { style: V.blank },
                  h(MemberStack, { members: participants, size: 44 }),
                  h('div', { style: V.blankTitle }, '还没有人说话'),
                  h('div', { style: V.blankSub }, '你发第一句，' + participants.length + ' 位成员就着它开始讨论；话题就是你第一句话。'),
                  h('div', { style: V.blankChips },
                    participants.map((member) => h('span', { key: member.id, style: V.blankChip }, member.name))))
              : null,
            messages.length > 0 && dayLabel(messages[0].at)
              ? h('div', { style: V.day }, h('span', { style: V.dayPill }, dayLabel(messages[0].at)))
              : null,
            visible.map((message, index) => h(ViewMessage, {
              key: message.id || index,
              message,
              prev: index > 0 ? visible[index - 1] : null,
              member: memberById.get(message.memberId) || null,
              roomId: room && room.id,
              compact,
              quote,
              onOpenMember: handleOpenMember,
              onQuote: openQuote,
              onCloseQuote: () => setQuote(null),
            })),
            needle && visible.length === 0
              ? h('div', { style: { ...V.system, padding: '24px 0' } }, '没有匹配的发言')
              : null,
            running ? h(ActivityLine, { activity: room.activity }) : null,
            room.status === 'done' && room.stopReason === 'quiet' && room.planKind === 'debate'
              ? h('div', { style: V.note }, '（没人再被点名，讨论到此结束）')
              : null,
            room.status === 'done' && room.stopReason === 'awaiting_user'
              ? h('div', { style: V.note }, '成员在等你回答上面的问题')
              : null,
            room.status === 'paused'
              ? h('div', { style: V.interrupt },
                  h('span', null, (() => {
                    const pending = (Array.isArray(room.tasks) ? room.tasks : [])
                      .filter((task) => task && (task.status === 'interrupted' || task.status === 'queued'));
                    if (pending.length === 0) return '已暂停';
                    return '已暂停，' + pending.length + ' 条没跑完（'
                      + pending.slice(0, 3).map((task) => task.memberName || '成员').join('、')
                      + (pending.length > 3 ? '…' : '') + '）';
                  })()),
                  h('button', { type: 'button', style: { ...V.resumeBtn, marginLeft: 'auto' }, disabled: resuming, onClick: resumeRun }, resuming ? '继续中…' : '继续'))
              : null,
            room.status === 'done' && room.stopReason === 'interrupted'
              ? h('div', { style: V.interrupt },
                  h('span', null, '上次讨论被中断，还有 ' + (Array.isArray(room.tasks) ? room.tasks.filter((task) => task && (task.status === 'interrupted' || task.status === 'queued')).length : 0) + ' 个任务没跑完'),
                  h('button', { type: 'button', style: { ...V.resumeBtn, marginLeft: 'auto' }, disabled: resuming, onClick: resumeRun }, resuming ? '继续中…' : '继续'))
              : null,
            conclusionVisible
              ? h(SummaryCard, {
                  conclusion: room.conclusion,
                  conclusions: room.conclusions,
                  delivery: (() => {
                    const list = (Array.isArray(room.artifacts) ? room.artifacts : [])
                      .filter((item) => item && (!viewedTopic || item.topicId === viewedTopic.id));
                    const last = list[list.length - 1];
                    return last ? { label: 'Markdown 快照 v' + last.version } : null;
                  })(),
                })
              : null),
            // v1.3：三个任务各自的状态；失败的可以单独重试
            h(JobBar, {
              jobs: room.jobs,
              retrying: retryingJob,
              onRetry: retryJob,
            })),
        // 正常路径由 GroupChatView 接管宿主 composer；这里只在接管失败时兜底
        takeoverBroken ? h(GroupComposer, { sessionId }) : null,
        room.presetWarning ? h('div', { style: V.warn }, '只读预设未生效，成员可能拥有写权限：' + room.presetWarning) : null,
        toast ? h('div', { style: V.toast }, toast) : null,
        setup ? h(SetupModal, {
          sessionId,
          onClose: () => setSetup(false),
          onStart: (payload) => createRoom({ ...payload, sessionId })
            .then((created) => {
              setSetup(false);
              setError(null);
              roomSessions.add(sessionId);
              setTick((n) => n + 1);
              if (created) setRoom(created);
            })
            .catch((e) => setError(String(e && e.message ? e.message : e))),
        }) : null),
        memOpen && room ? h('div', {
          // 抽屉必须有确定高度：height 不定的容器里，sticky 头没有活动空间，
          // 整页滚的时候会跟着一起走
          // 窄栏里改成覆盖式抽屉：30% + minWidth 340 在 220px 里会直接把聊天挤没
          style: compact
            ? {
                ...V.drawer, position: 'absolute', top: 0, right: 0, bottom: 0,
                width: 'min(100%, 360px)', minWidth: 0, maxWidth: '100%', height: 'auto', zIndex: 35,
              }
            : (shellHeight == null
              ? { ...V.drawer, position: 'sticky', top: 0, alignSelf: 'flex-start', height: 'calc(100vh - 90px)' }
              : { ...V.drawer, position: 'sticky', top: 0, alignSelf: 'flex-start', height: shellHeight + 'px', minHeight: 0 }),
        }, h(MemoryPanel, {
          memories: room.memories,
          events: room.memoryEvents,
          topics: room.topics,
          messages: room.messages,
          interactions: room.interactions,
          issues: room.issueRegistry,
          positions: room.positionRegistry,
          beliefs: room.beliefs,
          stanceEvents: room.stanceEvents,
          jobs: room.jobs,
          roomName: room.name || room.topic,
          roomId: room.id,
          participants: room.participants || [],
          dreamPending: room.dreamPending || 0,
          proposals: proposalDetail || room.proposals,
          actions: room.actions,
          onChanged: () => setTick((n) => n + 1),
          onClose: () => setMemOpen(false),
        })) : null);
    }

    /* ================================================================ ③ 设置弹层 */

    /** 立场，不是工种：评审台要的是分歧，不是角色扮演。 */
    const ROLES = ['主张', '反驳', '成本', '验收', '外部'];
    const MODELS = ['deepseek-v4-flash', 'deepseek-v4'];

    function Seg({ options, value, onChange }) {
      return h('span', { style: S.seg }, options.map((opt) =>
        h('button', { key: opt, type: 'button', style: opt === value ? S.segOn : S.segOff, onClick: () => onChange(opt) }, opt)));
    }

    /* ───────────── 新建群聊（v1.4）───────────── */
    const DUTY_OPTIONS = [
      { id: '主张', label: '方案提出者' },
      { id: '反驳', label: '方案挑战者' },
      { id: '验收', label: '方案验收者' },
    ];
    const DUTY_LABEL = Object.fromEntries(DUTY_OPTIONS.map((item) => [item.id, item.label]));
    const DUTY_DEFAULT_TEXT = {
      主张: '提出可执行的方案或技术路线\n说明关键假设、依据与代价\n回应其他成员的挑战与质疑\n根据新证据及时修正方案',
      反驳: '找出方案里不成立的地方\n指出边界条件与失败场景\n要求给出可验证的依据\n被证据说服时明确收回',
      验收: '只问能不能验证、怎么验收\n给出明确的验收标准\n确认证据是否足以支撑结论\n不代替主管拍板',
    };
    const MEMBER_TINT = ['#4d6bfe', '#8b5cf6', '#16a34a', 'var(--muse-warn)', '#0ea5e9'];

    /**
     * 没有任何 Agent Profile 时的默认成员。
     *
     * 以前兜底成「角色1 / 角色2 / 角色3」，结果这些名字被写进 Profile 变成**长期身份**，
     * 界面上看起来像三个临时角色，而不是三个长期存在的 Agent。
     */
    const DEFAULT_IDENTITIES = [
      { name: '技术架构师', role: '主张', capabilities: ['architect'], identity: '擅长系统架构设计、技术选型与工程可行性评估，关注长期演进与成本。' },
      { name: '风险分析师', role: '反驳', capabilities: ['risk'], identity: '专注失败场景与边界条件，习惯先问「哪里会坏」。' },
      { name: '验证工程师', role: '验收', capabilities: ['testing'], identity: '只关心能不能验证、怎么验收，不代替主管拍板。' },
    ];
    /** 能力 ID → 中文名（与服务端 CAPABILITY_NAMES 对齐）。 */
    const CAP_LABEL = (id) => ({
      architect: '架构设计', cost: '成本评估', code_review: '代码审查', testing: '测试验证',
      research: '技术研究', risk: '风险识别', compatibility: '兼容性', generalist: '通用',
    }[id] || id);

    function SetupModal({ onClose, onStart, sessionId }) {
      const [step, setStep] = useState(1);
      const [profiles, setProfiles] = useState(null);
      const [catalog, setCatalog] = useState([]);
      /** 用户当前会话正在用的模型：新建房间时“跟随当前会话”就是它。 */
      const [sessionModel, setSessionModel] = useState(null);
      const [members, setMembers] = useState([]);
      const [activeKey, setActiveKey] = useState('');
      const [tab, setTab] = useState('detail');
      const [roomName, setRoomName] = useState('');
      const [topic, setTopic] = useState('');
      const [style, setStyle] = useState('chat');
      const [mode, setMode] = useState('collaborative');
      const [depth, setDepth] = useState('standard');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');

      const memberFrom = (profile, index) => {
        const fallback = DEFAULT_IDENTITIES[index % DEFAULT_IDENTITIES.length];
        const role = profile ? (DUTY_OPTIONS[index] || DUTY_OPTIONS[0]).id : fallback.role;
        return {
          key: 'm' + Date.now() + index + Math.random().toString(36).slice(2, 6),
          profileId: profile ? profile.id : '',
          name: profile ? profile.name : fallback.name,
          capabilities: profile ? profile.capabilities || [] : fallback.capabilities,
          identity: profile ? profile.identity || '' : fallback.identity,
          role,
          duty: DUTY_DEFAULT_TEXT[role],
          provider: profile ? profile.provider || '' : '',
          model: profile ? profile.model || '' : '',
          override: false,
        };
      };

      useEffect(() => {
        let alive = true;
        Promise.all([
          fetch('/muse-chat/api/profiles').then((res) => res.json()).catch(() => null),
          fetch('/muse-chat/api/models').then((res) => res.json()).catch(() => null),
          sessionId
            ? fetch('/muse-chat/api/session-model?sessionId=' + encodeURIComponent(sessionId)).then((res) => res.json()).catch(() => null)
            : Promise.resolve(null),
        ]).then(([profileBody, modelBody, sessionBody]) => {
          if (!alive) return;
          const list = profileBody && profileBody.ok && Array.isArray(profileBody.profiles)
            ? profileBody.profiles : [];
          const providers = modelBody && modelBody.ok && Array.isArray(modelBody.providers)
            ? modelBody.providers.filter((item) => Array.isArray(item.models) && item.models.length > 0)
            : [];
          setProfiles(list);
          setCatalog(providers);
          setSessionModel(sessionBody && sessionBody.ok && sessionBody.model ? sessionBody.model : null);
          const seed = (list.length > 0 ? list.slice(0, 3) : [null, null, null]).map(memberFrom);
          setMembers(seed);
          setActiveKey(seed[0] ? seed[0].key : '');
        });
        return () => { alive = false; };
      }, []);

      const active = members.find((item) => item.key === activeKey) || members[0] || null;
      const modelNameOf = (provider, model) => {
        if (!model) return '';
        const hitProvider = catalog.find((item) => item.id === provider);
        const hit = hitProvider && hitProvider.models.find((item) => item.id === model);
        return (hit && hit.name) || model;
      };
      /** 这一个成员实际会用哪个模型：覆盖优先，否则跟随当前会话。 */
      const effectiveModel = (item) => {
        if (!item) return null;
        if (item.override && item.model) {
          return { provider: item.provider, model: item.model, name: modelNameOf(item.provider, item.model) };
        }
        if (sessionModel) return sessionModel;
        if (item.model) return { provider: item.provider, model: item.model, name: modelNameOf(item.provider, item.model) };
        return null;
      };
      const patch = (key, changes) => setMembers((list) => list.map((item) => (item.key === key ? { ...item, ...changes } : item)));
      const patchActive = (changes) => { if (active) patch(active.key, changes); };

      const changeDuty = (role) => {
        const isDefault = active && Object.values(DUTY_DEFAULT_TEXT).includes(active.duty);
        patchActive({ role, ...(isDefault ? { duty: DUTY_DEFAULT_TEXT[role] } : {}) });
      };

      const addMember = () => {
        if (members.length >= 5) return;
        const used = new Set(members.map((item) => item.profileId));
        const next = (profiles || []).find((profile) => !used.has(profile.id)) || null;
        const created = memberFrom(next, members.length);
        setMembers(members.concat([created]));
        setActiveKey(created.key);
        setTab('detail');
      };

      const removeMember = (key) => {
        if (members.length <= 2) return;
        const rest = members.filter((item) => item.key !== key);
        setMembers(rest);
        if (activeKey === key) setActiveKey(rest[0] ? rest[0].key : '');
      };

      const reuseCount = members.filter((item) => item.profileId).length;

      // busy 是 state，同一次渲染里两次点击都读到 false，用普通对象拦
      const submittingRef = { current: false };
      const submit = () => {
        if (!onStart || busy || submittingRef.current) return;
        submittingRef.current = true;
        setBusy(true);
        const payload = {
          // 名称兜底：空名用主题前 20 字，再空用默认名
          name: roomName.trim() || topic.trim().slice(0, 20) || '新群聊',
          topic: topic.trim(),
          mode: mode === 'independent' ? '独立首答' : '协作讨论',
          style: style === 'review' ? 'review' : 'chat',
          depth,
          participants: members.map((item) => ({
            name: item.name,
            role: item.role,
            duty: item.duty,
            ...(item.profileId ? { profileId: item.profileId } : {}),
            // 不覆盖（或覆盖但没选具体模型）→ 由宿主解析成“当前会话正在用的模型”
            ...(item.override && item.model ? { provider: item.provider, model: item.model } : { inheritModel: true }),
          })),
        };
        const result = onStart(payload);
        if (result && typeof result.catch === 'function') {
          result.catch((e) => setError(String((e && e.message) || e))).finally(() => {
            submittingRef.current = false;
            setBusy(false);
          });
        } else {
          submittingRef.current = false;
          setBusy(false);
        }
      };

      const STEP_LABELS = ['话题设置', '成员配置', '确认创建'];
      const stepBar = h('div', { style: S.wizSteps },
        STEP_LABELS.map((label, index) => {
          const no = index + 1;
          const done = step > no;
          const now = step === no;
          return h('div', { key: label, style: S.wizStep },
            h('span', { style: done ? S.wizDotDone : now ? S.wizDotNow : S.wizDotIdle },
              done ? ICONS.check(T.bg) : String(no)),
            h('span', { style: now ? S.wizStepTextNow : S.wizStepText }, label),
            index < STEP_LABELS.length - 1 ? h('span', { style: now || done ? S.wizLineOn : S.wizLine }) : null);
        }));

      const memberCard = (item, index) => {
        const on = active && active.key === item.key;
        const tint = MEMBER_TINT[index % MEMBER_TINT.length];
        const modelForAvatar = effectiveModel(item);
        const chip = item.override
          ? (item.model ? (modelForAvatar && modelForAvatar.name || item.model) : '跟随当前会话')
          : (modelForAvatar ? '跟随 · ' + modelForAvatar.name : '跟随当前会话');
        return h('div', {
          key: item.key,
          style: on ? S.wizCardOn : S.wizCard,
          onClick: () => { setActiveKey(item.key); setTab('detail'); },
        },
          h('span', { style: S.wizGrip }, '⋮⋮'),
          // 选了哪个模型就显示哪个模型的头像；没覆盖时显示“当前会话”的模型头像
          modelForAvatar
            ? h(ModelAvatar, { provider: modelForAvatar.provider, model: modelForAvatar.model, name: item.name, size: 30 })
            : h('span', { style: { ...S.wizAvatar, background: tint + '1a', color: tint } }, ICONS.person(tint)),
          h('div', { style: S.wizCardBody },
            h('div', { style: S.wizCardName }, item.name || '（未命名）'),
            h('div', { style: S.wizCardSub }, item.profileId
              ? ((item.capabilities || []).length > 0
                ? item.capabilities.map((id) => CAP_LABEL(id)).join(' · ')
                : 'Agent Profile')
              : '新建身份')),
          h('span', { style: S.wizDutyBadge }, DUTY_LABEL[item.role] || item.role),
          h('span', {
            style: S.wizModelChip,
            title: item.override ? '本房间已覆盖模型' : (modelForAvatar ? '跟随当前会话：' + modelForAvatar.name : '跟随当前会话的模型'),
          }, chip),
          h('button', {
            type: 'button', style: S.wizIconBtn, title: '复制这一位',
            onClick: (e) => {
              e.stopPropagation();
              if (members.length >= 5) return;
              const copy = { ...item, key: 'c' + Date.now() + Math.random().toString(36).slice(2, 6) };
              setMembers(members.concat([copy]));
              setActiveKey(copy.key);
            },
          }, '⧉'),
          h('button', {
            type: 'button', style: S.wizIconBtn, title: '移除',
            onClick: (e) => { e.stopPropagation(); removeMember(item.key); },
          }, '✕'));
      };


      const activeModel = effectiveModel(active);

      const detailPanel = active ? h('div', null,
        h('div', { style: S.wizDetailHead },
          activeModel
            ? h(ModelAvatar, { provider: activeModel.provider, model: activeModel.model, name: active.name, size: 38 })
            : h('span', { style: S.wizAvatarLg }, ICONS.person(T.brand)),
          h('div', { style: { minWidth: 0 } },
            h('div', { style: S.wizDetailName }, active.name || '（未命名）'),
            h('span', { style: S.wizProfileBadge }, active.profileId ? 'Agent Profile' : '新建身份'))),
        h('div', { style: S.wizDetailDesc },
          active.identity || ((active.capabilities || []).length > 0
            ? '擅长：' + active.capabilities.map((id) => CAP_LABEL(id)).join('、')
            : '还没有描述这个身份擅长什么。')),

        h('div', { style: S.wizField },
          h('label', { style: S.wizLabel }, '本场分工'),
          h('select', {
            style: S.wizSelect,
            value: active.role,
            onChange: (e) => changeDuty(e.target.value),
          }, DUTY_OPTIONS.map((option) => h('option', { key: option.id, value: option.id }, option.label)))),

        h('div', { style: S.wizField },
          h('label', { style: S.wizLabel }, '职责与行为指引'),
          h('textarea', {
            style: S.wizTextarea,
            value: active.duty || '',
            maxLength: 200,
            rows: 5,
            onChange: (e) => patchActive({ duty: e.target.value }),
          }),
          h('div', { style: S.wizCounter }, String((active.duty || '').length) + ' / 200')),

        h('div', { style: S.wizField },
          h('label', { style: S.wizLabel }, '模型配置（可在本房间覆盖）'),
          h('label', { style: S.wizCheck },
            h('input', {
              type: 'checkbox',
              checked: Boolean(active.override),
              onChange: (e) => {
                const on = e.target.checked;
                // 打开覆盖时把“当前会话”的模型填进去，别再出现空的「继承」
                patchActive(on && !active.model && sessionModel
                  ? { override: true, provider: sessionModel.provider, model: sessionModel.model }
                  : { override: on });
              },
            }),
            h('span', null, active.override ? '使用本房间指定的模型' : '跟随当前会话的模型')),
          sessionModel && !active.override
            ? h('div', { style: S.wizHelp }, '当前会话：' + sessionModel.name)
            : null,
          // 常驻显示：不覆盖时置灰，用户能直接看到「跟随的是哪个」
          h('div', { style: S.wizModelRow },
            h('select', {
              style: active.override ? S.wizSelect : S.wizSelectOff,
              disabled: !active.override,
              value: active.override ? (active.provider || '') : (sessionModel ? sessionModel.provider : (active.provider || '')),
              onChange: (e) => {
                const provider = catalog.find((item) => item.id === e.target.value);
                patchActive({
                  provider: e.target.value,
                  model: provider && provider.models[0] ? provider.models[0].id : (sessionModel ? sessionModel.model : active.model),
                });
              },
            }, (() => {
              const providers = catalog.length > 0 ? catalog.slice() : [{ id: active.provider || 'default', name: active.provider || '跟随当前会话' }];
              const current = !active.override && sessionModel ? sessionModel.provider : active.provider;
              if (current && !providers.some((item) => item.id === current)) providers.unshift({ id: current, name: current });
              return providers.map((item) => h('option', { key: item.id, value: item.id }, item.name || item.id));
            })()),
            h('select', {
              style: active.override ? S.wizSelect : S.wizSelectOff,
              disabled: !active.override,
              value: active.override ? (active.model || '') : (sessionModel ? sessionModel.model : (active.model || '')),
              onChange: (e) => patchActive({ model: e.target.value }),
            }, (() => {
              const providerId = active.override ? active.provider : (sessionModel ? sessionModel.provider : active.provider);
              const provider = catalog.find((item) => item.id === providerId);
              const models = provider ? provider.models.slice() : [];
              const current = active.override ? active.model : (sessionModel ? sessionModel.model : active.model);
              if (current && !models.some((item) => item.id === current)) models.unshift({ id: current, name: modelNameOf(providerId, current) });
              if (models.length === 0) models.push({ id: current || 'default', name: current || '跟随当前会话' });
              return models.map((item) => h('option', { key: item.id, value: item.id }, item.name || item.id));
            })()))),

        h('div', { style: S.wizCallout },
          h('div', { style: S.wizCalloutTitle }, '身份与分工的区别'),
          h('div', { style: S.wizCalloutRow },
            h('span', { style: S.wizCalloutIcon }, ICONS.person(T.brand)),
            h('div', null,
              h('div', { style: S.wizCalloutHead }, 'Agent Profile（长期身份）'),
              h('div', { style: S.wizCalloutText }, '稳定的能力、经验与记忆，可跨房间复用'))),
          h('div', { style: S.wizCalloutRow },
            h('span', { style: S.wizCalloutIcon }, ICONS.tasks(T.brand)),
            h('div', null,
              h('div', { style: S.wizCalloutHead }, '本场分工（房间职责）'),
              h('div', { style: S.wizCalloutText }, '在本次讨论中的角色与任务，可按需变更')))))
        : h('div', { style: S.wizEmpty }, '先添加一个成员');

      const structurePanel = h('div', { style: S.wizField },
        h('div', { style: S.wizSectionTitle }, '这一场是怎么组织的'),
        h('div', { style: S.wizHelp }, '每个成员由四层组成，改一层不会影响另外几层：'),
        h('div', { style: S.wizLayer },
          h('b', null, 'Agent Profile'), h('span', null, '长期身份：能力、经验、记忆。跨房间复用。')),
        h('div', { style: S.wizLayer },
          h('b', null, '本场分工'), h('span', null, '这次讨论里它负责什么（提出 / 挑战 / 验收）。只属于这个房间。')),
        h('div', { style: S.wizLayer },
          h('b', null, '职责指引'), h('span', null, '对本次任务的具体要求，含「根据证据修正观点」这类行为约束。')),
        h('div', { style: S.wizLayer },
          h('b', null, '模型'), h('span', null, '默认跟随当前会话；也可以只在这个房间里换掉。')));

      const stepBody = step === 1
        ? h('div', { style: S.wizSingle },
            h('div', { style: S.wizSectionTitle }, '群聊信息'),
            h('div', { style: S.wizField },
              h('label', { style: S.wizLabel }, '群聊名称'),
              h('input', {
                style: S.wizInput,
                value: roomName,
                maxLength: 60,
                placeholder: '例如：项目技术讨论',
                onChange: (e) => setRoomName(e.target.value),
              })),
            h('div', { style: S.wizField },
              h('label', { style: S.wizLabel }, '讨论主题'),
              h('textarea', {
                style: S.wizTextarea, rows: 4, value: topic, maxLength: 200,
                placeholder: '例如：讨论检索性能、缓存策略与相关技术方案。',
                onChange: (e) => setTopic(e.target.value),
              }),
              h('div', { style: S.wizCounter }, String(topic.length) + ' / 200')))
        : step === 3
        ? h('div', { style: S.wizSingle },
            h('div', { style: S.wizSectionTitle }, '确认创建'),
            h('div', { style: S.wizLayer }, h('b', null, '话题'), h('span', null, topic.trim() || '（留空，等你说第一句）')),
            h('div', { style: S.wizLayer },
              h('b', null, '成员'),
              h('span', null, members.map((item) => item.name + '（' + (DUTY_LABEL[item.role] || item.role) + '）').join('、'))),
            h('div', { style: S.wizLayer },
              h('b', null, '执行方式'),
              h('span', null, '按每条消息的意图自动选择：一次性响应（Response）或协作讨论（Topic）')))
        : h('div', { style: S.wizColumns },
            h('div', { style: S.wizLeft },
              h('div', { style: S.wizSection },
                h('div', { style: S.wizHeadRow },
                  h('span', { style: S.wizSectionTitle }, '成员配置'),
                  h('span', { style: S.tagGray }, members.length + ' 人'),
                  h('span', { style: S.spacer }),
                  h('button', { type: 'button', style: S.wizGhostBtn, onClick: addMember }, '＋ 添加成员')),
                h('div', { style: S.wizSectionSub }, '选择已有 Agent Profile，并配置本场分工、职责与讨论策略'),
                members.map(memberCard)),
              ),
            h('div', { style: S.wizRight },
              h('div', { style: S.wizTabs },
                h('button', {
                  type: 'button', style: tab === 'detail' ? S.wizTabOn : S.wizTab,
                  onClick: () => setTab('detail'),
                }, '成员详情'),
                h('button', {
                  type: 'button', style: tab === 'structure' ? S.wizTabOn : S.wizTab,
                  onClick: () => setTab('structure'),
                }, '结构说明')),
              h('div', { style: S.wizRightBody }, tab === 'detail' ? detailPanel : structurePanel)));

      return h('div', { style: S.overlay, onClick: (e) => { if (e.target === e.currentTarget) onClose(); } },
        h('div', { style: S.wizModal },
          h('div', { style: S.wizHead },
            h('span', { style: S.wizHeadIcon }, ICONS.grid(T.brand)),
            h('div', { style: { minWidth: 0 } },
              h('div', { style: S.wizTitle }, '新建群聊'),
              h('div', { style: S.wizSubtitle }, '配置一个多 Agent 讨论房间，支持复用已有 Agent 与自定义本场分工')),
            h('span', { style: S.spacer }),
            h('button', { type: 'button', style: S.wizClose, onClick: onClose }, ICONS.close(T.text4))),
          stepBar,
          h('div', { style: S.wizContent }, profiles === null
            ? h('div', { style: S.wizEmpty }, '正在读取已有 Agent…')
            : stepBody),
          h('div', { style: S.wizFoot },
            h('span', { style: S.wizFootText },
              step === 2
                ? '将创建 1 个房间 · ' + members.length + ' 个成员（复用 ' + reuseCount + ' 个已有 Agent）'
                : error || '创建后以普通讨论方式运行：系统按每条消息的意图自动选择一次性响应（Response）或协作讨论（Topic）。'),
            h('span', { style: S.spacer }),
            h('button', { type: 'button', style: S.btn, onClick: step === 1 ? onClose : () => setStep(step - 1) },
              step === 1 ? '取消' : '上一步'),
            h('button', {
              type: 'button',
              style: S.btnPrimary,
              // 什么都不填也能往下走：名字只是给人辨认用的，不该是门槛
              disabled: busy || (step === 2 && members.length < 2),
              onClick: () => { if (step < 3) setStep(step + 1); else submit(); },
            }, busy ? '创建中…' : (step === 3 ? '确认创建' : '下一步')))));
    }

    function HeroEntry(props) {
      const [setup, setSetup] = useState(false);
      const [error, setError] = useState(null);
      const [created, setCreated] = useState(false);
      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          onClick: () => setSetup(true),
          title: '新建群聊：2–5 个角色讨论',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 10px', borderRadius: 999,
            border: `1px solid ${T.line2}`, background: T.bg, color: T.text2, fontSize: 12, cursor: 'pointer',
          },
        },
          h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
            h('circle', { cx: 6, cy: 6, r: 2.1 }),
            h('circle', { cx: 11.2, cy: 6.8, r: 1.6 }),
            h('path', { d: 'M2.6 13c.5-1.9 1.8-2.8 3.4-2.8s2.9.9 3.4 2.8M9.9 12.6c.3-1.3 1.1-2 2.2-2 1 0 1.7.6 2 1.7' })),
          '群聊'),
        setup ? h(SetupModal, {
          sessionId: props && props.sessionId,
          onClose: () => setSetup(false),
          onStart: (payload) => {
            const sessionId = props && props.sessionId;
            if (!sessionId) { setError('拿不到 sessionId'); return undefined; }
            return createRoom({ ...payload, sessionId })
              .then(() => { setError(null); setCreated(true); roomSessions.add(sessionId); refreshLists(); })
              .catch((e) => setError(String(e && e.message ? e.message : e)));
          },
        }) : null,
        error ? h('span', { style: { marginLeft: 8, fontSize: 11, color: T.red } }, error) : null,
        created ? h('span', { style: { marginLeft: 8, fontSize: 11, color: T.text4 } }, '群聊已创建 · 切到上方「讨论」页签查看') : null);
    }

    return {
      inject: ['slots', 'uiConversation'],
      apply(ctx) {
        clientCtx = ctx;
        // 作用域样式只注入一次；卸载时清掉（HMR/禁用插件都不留脏 style）
        try {
          const existing = document.querySelector('style[data-muse-style]');
          if (existing) existing.remove();
          const style = document.createElement('style');
          style.setAttribute('data-muse-style', '');
          style.textContent = MUSE_STYLE;
          document.head.appendChild(style);
          if (typeof ctx.effect === 'function') {
            ctx.effect(() => () => style.remove(), 'muse-chat: scope styles');
          }
        } catch (error) { /* 样式失败不影响功能 */ }
        refreshLists = () => {
          try { ctx.get('sessions')?.refresh?.(); } catch (error) { /* 服务不可用则跳过 */ }
          try { ctx.get('workspaces')?.refresh?.(); } catch (error) { /* 同上 */ }
        };
        void loadRoomSessions();
        const mount = (slot, id, order, Component, label) => {
          try {
            ctx.slots.inject(slot, () => ctx.slots.register({
              name: slot, id, order, ...(label ? { label: () => label } : {}),
              // 不再传 inject：它不在槽位契约里，sessionId 由 standardProps 自动提供
            }, Component));
          } catch (error) {
            console.warn('[muse-chat] 注册槽位失败: ' + slot, error);
          }
        };
        /**
         * conversation.view 的注册选项**只有** id / order / label（DSH 槽位契约）。
         *
         * 之前还多传了 name 和 inject：
         *   · name 会被当成"格子 key"，而契约说「重复某个 id 会占用并替换那个格子」——
         *     实测结果是宿主把整张视图列表投影坏了：对话/轨迹/编辑器连同「讨论」一起消失。
         *   · inject 不在这个槽位的选项里；sessionId 走 standardProps 自动提供。
         */
        // 二分排查：先不注册会话视图，只留输入框与入口，
        // 看宿主的页签是否恢复正常。定位后再决定注册方式。
        if (true) {
          try {
            ctx.slots.inject('conversation.view', () => ctx.slots.register({
              name: 'conversation.view',
              id: 'muse-chat',
              order: 40,
              label: () => '讨论',
            }, withBoundary(GroupChatView, '讨论视图')));
          } catch (error) {
            console.warn('[muse-chat] 注册 conversation.view 失败', error);
          }
        }
        /**
         * 不再接管宿主输入框（用户明确要求用原生输入框）。
         *
         * 接管的历史包袱：
         *   · 判据只能看"会话有没有房间"，无法按页签开关
         *   · 一旦接管，切到「对话」页签打字也会进群聊
         *   · 新会话场合还会把用户困住
         * 现在群聊输入框只在「讨论」页签里出现。
         */
        // 首页那个「群聊」入口已移除：它在无 session 时创建会静默失败，
        // 而且入口本来就有两处（讨论页签 + ⋯ 菜单），不必再占首页一行。
        try {
          const candidates = ['sessions', 'workspaces', 'uiSession', 'uiWorkspace', 'sessionController',
            'router', 'navigation', 'view', 'panels', 'tabs', 'conversationOpen', 'openSession'];
          const found = candidates.filter((name) => {
            try { return !!ctx.get(name); } catch (error) { return false; }
          });
          fetch('/muse-chat/api/client-report', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ event: 'apply', detail: 'services=' + found.join(',') }),
          }).catch(() => {});
        } catch (error) { /* 忽略 */ }
      },
    };
  },
});
