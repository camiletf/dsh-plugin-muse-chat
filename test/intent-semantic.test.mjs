import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveSemanticConfig,
  createGatewayLlm,
  runSemanticSuite,
  semanticEnabled,
} from "../scripts/semantic/intent-runner.mjs";

/* 第二层：真实模型的语义回归。
 *
 * 默认**跳过**——它要联网、要花额度，不该混在 `npm test` 里。
 * 想跑：
 *
 *   MUSE_SEMANTIC=1 npm test -- --test-name-pattern 语义回归
 *   # 或者直接跑独立脚本，看得更清楚：
 *   node scripts/intent-semantic.mjs
 *
 * 阈值不是拍出来的：先看实际跑分，再定一个「明显低于它就算退步」的线。
 * 目前实测见 docs/specs/intent-router-l0-l1-v1.md 的验收记录。
 */

/** 综合准确率下限（executionType）。低于这个数说明 prompt 或模型退步了。 */
const MIN_ACCURACY = Number(process.env.MUSE_SEMANTIC_MIN || "0.85");

const enabled = process.env.MUSE_SEMANTIC === "1" && semanticEnabled();

test("语义回归：真实模型对八类表达的判定", {
  skip: enabled ? false : "需要 MUSE_SEMANTIC=1 且配置了真实模型（见 scripts/intent-semantic.mjs）",
  timeout: 300000,
}, async (t) => {
  const config = resolveSemanticConfig();
  assert.ok(config, "既然 enabled 了就必须有配置");
  const summary = await runSemanticSuite({ llm: createGatewayLlm(config), concurrency: 4 });

  // 每一类都打一行，失败时能立刻看出是哪一类塌了
  for (const bucket of summary.byCategory) {
    t.diagnostic(`${bucket.category}: ${bucket.passed}/${bucket.total}`);
  }
  for (const item of summary.failed) {
    t.diagnostic(`✗ [${item.id}] ${item.text} → 期望 ${item.expect}，实际 ${item.actual}`);
  }

  // 硬门槛一：验收表里的十句一条都不许错
  assert.equal(
    summary.mustPass.failed.length,
    0,
    `验收十句判错：${summary.mustPass.failed.map((item) => `${item.id}「${item.text}」`).join("、")}`,
  );

  // 硬门槛二：整体准确率
  assert.ok(
    summary.accuracy >= MIN_ACCURACY,
    `准确率 ${(summary.accuracy * 100).toFixed(1)}% 低于 ${(MIN_ACCURACY * 100).toFixed(0)}%（${summary.passed}/${summary.total}）`,
  );

  // 硬门槛三：误开 Topic 最贵，不能超过 2 条
  assert.ok(
    summary.falseTopic.length <= 2,
    `误开 Topic ${summary.falseTopic.length} 条：${summary.falseTopic.map((item) => item.text).join("；")}`,
  );
});
