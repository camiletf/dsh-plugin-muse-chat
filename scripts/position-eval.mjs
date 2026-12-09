#!/usr/bin/env node
/**
 * Position Registry 验集的独立跑分脚本（P2）。
 *
 *   node scripts/position-eval.mjs              # 默认门槛：碎片化率 ≤ 1.35
 *   node scripts/position-eval.mjs --only p01
 *
 * 退出码：0 通过 / 1 有碎片或低于门槛 / 2 没有可用模型配置。
 */

import { resolveSemanticConfig, createGatewayLlm } from "./semantic/intent-runner.mjs";
import { runPositionSuite, formatPositionReport } from "./semantic/position-runner.mjs";
import { POSITION_CASES, POSITION_MAX_FRAGMENTATION } from "./semantic/position-corpus.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const max = Number(flag("--max", String(POSITION_MAX_FRAGMENTATION)));
const only = String(flag("--only", "")).split(",").filter(Boolean);

const config = resolveSemanticConfig();
if (!config) {
  console.error("没有可用的模型配置：需要 MUSE_SEMANTIC_API_KEY，或本机 .dsh/.credentials.yaml 里的 MUSE_BENCH_API_KEY。");
  process.exit(2);
}

// Position 的判定规则在 system 里，必须让网关真的收到 system 消息
const llm = createGatewayLlm({ ...config, dropSystem: false });
const cases = only.length > 0 ? POSITION_CASES.filter((item) => only.includes(item.id)) : POSITION_CASES;

console.log(`模型 ${config.model}（effort=${config.effort}）· 用例 ${cases.length} 条`);
const started = Date.now();
const summary = await runPositionSuite({
  llm,
  cases,
  onProgress: (item, done, total) => {
    process.stdout.write(`\r跑分中 ${done}/${total}  ${item.pass ? "✓" : "✗"} ${item.id}      `);
  },
});
process.stdout.write("\r".padEnd(60) + "\r");

console.log(formatPositionReport(summary));
console.log(`用时 ${((Date.now() - started) / 1000).toFixed(1)}s，碎片化率门槛 ≤ ${max.toFixed(2)}`);
process.exit(summary.passed === summary.total && summary.fragmentation <= max ? 0 : 1);
