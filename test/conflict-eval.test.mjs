import test from "node:test";
import assert from "node:assert/strict";

import { resolveSemanticConfig, createGatewayLlm, semanticEnabled } from "../scripts/semantic/intent-runner.mjs";
import { runConflictSuite } from "../scripts/semantic/conflict-runner.mjs";
import { CONFLICT_MIN_ACCURACY } from "../scripts/semantic/conflict-corpus.mjs";

/* 冲突检测验集（P4）—— 真实模型层，默认跳过。
 *
 *   MUSE_SEMANTIC=1 npm test -- --test-name-pattern 冲突检测
 *   node scripts/conflict-eval.mjs
 *
 * 两条同样重要：
 *   · 真对立**必须**被认出来（漏判 = 记忆把分歧吞掉了）
 *   · 一致意见**不能**被标成冲突（假阳性比漏判更伤可信度）
 */

const enabled = process.env.MUSE_SEMANTIC === "1" && semanticEnabled();

test("冲突检测：真对立要认出、一致意见不能误判", {
  skip: enabled ? false : "需要 MUSE_SEMANTIC=1 且配置了真实模型（见 scripts/conflict-eval.mjs）",
  timeout: 600000,
}, async (t) => {
  const config = resolveSemanticConfig();
  assert.ok(config, "既然 enabled 了就必须有配置");
  const llm = createGatewayLlm({ ...config, dropSystem: false });
  const summary = await runConflictSuite({ llm });

  for (const item of summary.results) {
    t.diagnostic(`${item.pass ? "✓" : "✗"} ${item.id} ${item.label}：条目 ${item.items} / 主张 ${item.positions} / 冲突组 ${item.groups}`);
    for (const check of item.checks.filter((c) => !c.pass)) {
      t.diagnostic(`    ✗ ${check.name} ${check.note}`);
    }
  }

  assert.ok(summary.accuracy >= CONFLICT_MIN_ACCURACY,
    `冲突判定准确率 ${(summary.accuracy * 100).toFixed(1)}% 低于 ${(CONFLICT_MIN_ACCURACY * 100).toFixed(0)}%`);
  assert.equal(summary.falsePositives, 0, `出现 ${summary.falsePositives} 条假阳性`);
  assert.equal(summary.misses, 0, `出现 ${summary.misses} 条漏判`);
});
