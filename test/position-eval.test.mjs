import test from "node:test";
import assert from "node:assert/strict";

import { resolveSemanticConfig, createGatewayLlm, semanticEnabled } from "../scripts/semantic/intent-runner.mjs";
import { runPositionSuite } from "../scripts/semantic/position-runner.mjs";
import { POSITION_MAX_FRAGMENTATION } from "../scripts/semantic/position-corpus.mjs";

/* Position Registry 验集（P2）—— 真实模型层，默认跳过。
 *
 * 想跑：
 *   MUSE_SEMANTIC=1 npm test -- --test-name-pattern Position
 *   node scripts/position-eval.mjs
 *
 * 这条测的是**方案身份会不会碎片化**：同一个方案换个说法之后，
 * 注册表里是 1 个 Position 还是 2 个。
 */

const enabled = process.env.MUSE_SEMANTIC === "1" && semanticEnabled();

test("Position Registry：真实讨论里的方案身份不碎片化", {
  skip: enabled ? false : "需要 MUSE_SEMANTIC=1 且配置了真实模型（见 scripts/position-eval.mjs）",
  timeout: 600000,
}, async (t) => {
  const config = resolveSemanticConfig();
  assert.ok(config, "既然 enabled 了就必须有配置");
  const llm = createGatewayLlm({ ...config, dropSystem: false });
  const summary = await runPositionSuite({ llm });

  for (const item of summary.results) {
    t.diagnostic(`${item.pass ? "✓" : "✗"} ${item.id} ${item.label}：期望 ${item.expected} / 实际 ${item.actual}`);
    for (const check of item.checks.filter((c) => !c.pass)) {
      t.diagnostic(`    ✗ ${check.name} ${check.note}`);
    }
  }

  assert.ok(
    summary.fragmentation <= POSITION_MAX_FRAGMENTATION,
    `碎片化率 ${summary.fragmentation.toFixed(2)} 超过 ${POSITION_MAX_FRAGMENTATION}`,
  );
  assert.equal(
    summary.passed,
    summary.total,
    `有 ${summary.total - summary.passed} 条用例不通过：${summary.failed.map((i) => i.id).join(", ")}`,
  );
});
