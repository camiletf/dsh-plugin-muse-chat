import test from "node:test";
import assert from "node:assert/strict";

import { resolveSemanticConfig, createGatewayLlm, semanticEnabled } from "../scripts/semantic/intent-runner.mjs";
import { runStanceSuite } from "../scripts/semantic/stance-runner.mjs";
import { STANCE_MAX_PROPOSAL_RATE } from "../scripts/semantic/stance-corpus.mjs";

/* 立场变化提取验集（P3.2）—— 真实模型层，默认跳过。
 *
 *   MUSE_SEMANTIC=1 npm test -- --test-name-pattern 立场变化
 *   node scripts/stance-eval.mjs
 *
 * 重点不是"能不能判出 support/oppose"，而是**改口会不会被判成新方案**：
 * 一旦判成 propose，Position 凭空多一个，"他改过主意"这件事从轨迹里消失。
 */

const enabled = process.env.MUSE_SEMANTIC === "1" && semanticEnabled();

test("立场变化提取：改口不能被判成新方案", {
  skip: enabled ? false : "需要 MUSE_SEMANTIC=1 且配置了真实模型（见 scripts/stance-eval.mjs）",
  timeout: 600000,
}, async (t) => {
  const config = resolveSemanticConfig();
  assert.ok(config, "既然 enabled 了就必须有配置");
  const llm = createGatewayLlm({ ...config, dropSystem: false });
  const summary = await runStanceSuite({ llm });

  for (const item of summary.results) {
    t.diagnostic(`${item.pass ? "✓" : "✗"} ${item.id} ${item.label}：判断 ${item.arguments.length} / 事件 ${item.events}（改口 ${item.switchEvents}）`);
    for (const detail of item.details.filter((d) => !d.pass)) {
      t.diagnostic(`    ✗ ${detail.name} ${detail.note}`);
    }
  }

  assert.ok(
    summary.proposalRate <= STANCE_MAX_PROPOSAL_RATE,
    `出现 ${summary.proposals} 次新方案误报（改口被判成 propose）`,
  );
  assert.equal(
    summary.passed,
    summary.total,
    `有 ${summary.total - summary.passed} 条用例不通过：${summary.failed.map((i) => i.id).join(", ")}`,
  );
});
