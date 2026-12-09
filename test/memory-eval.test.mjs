import test from "node:test";
import assert from "node:assert/strict";

import { resolveSemanticConfig, createGatewayLlm, semanticEnabled } from "../scripts/semantic/intent-runner.mjs";
import { runMemorySuite } from "../scripts/semantic/memory-runner.mjs";
import { MEMORY_MIN_SCORE } from "../scripts/semantic/memory-corpus.mjs";

/* 记忆抽取验集（P1）—— 真实模型层，默认跳过。
 *
 * 想跑：
 *   MUSE_SEMANTIC=1 npm test -- --test-name-pattern 记忆抽取验集
 *   node scripts/memory-eval.mjs           # 看得更清楚
 *
 * 判据是确定性的（关键词/数字/说话人/规则），不用模型打分——
 * 否则"质量"会变成另一个模型的主观意见。
 */

const enabled = process.env.MUSE_SEMANTIC === "1" && semanticEnabled();

test("记忆抽取验集：真实模型的抽取质量", {
  skip: enabled ? false : "需要 MUSE_SEMANTIC=1 且配置了真实模型（见 scripts/memory-eval.mjs）",
  timeout: 600000,
}, async (t) => {
  const config = resolveSemanticConfig();
  assert.ok(config, "既然 enabled 了就必须有配置");
  // 记忆的规则只在 system 里，必须让网关真的收到 system 消息
  const llm = createGatewayLlm({ ...config, dropSystem: false });
  const summary = await runMemorySuite({ llm });

  for (const dim of summary.byDimension) {
    t.diagnostic(`${dim.name}: ${dim.passed}/${dim.total}`);
  }
  for (const item of summary.failed) {
    for (const detail of item.details.filter((d) => !d.pass)) {
      t.diagnostic(`✗ [${item.id}] ${detail.name} ${detail.note}`);
    }
  }

  // 结构必须解析得出来：解析失败说明 prompt/schema 出了问题，不是质量问题
  assert.equal(summary.parseFailures.length, 0, `有 ${summary.parseFailures.length} 条解析失败`);

  assert.ok(
    summary.meanScore >= MEMORY_MIN_SCORE,
    `平均得分 ${(summary.meanScore * 100).toFixed(1)}% 低于门槛 ${(MEMORY_MIN_SCORE * 100).toFixed(0)}%`,
  );
});
