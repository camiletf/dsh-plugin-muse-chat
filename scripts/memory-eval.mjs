#!/usr/bin/env node
/**
 * 记忆抽取验集的独立跑分脚本（P1）。
 *
 *   node scripts/memory-eval.mjs                 # 默认门槛 75%
 *   node scripts/memory-eval.mjs --min 0.85
 *   node scripts/memory-eval.mjs --only m01,m03
 *
 * 退出码：0 通过 / 1 低于门槛 / 2 没有可用模型配置。
 */

import { resolveSemanticConfig, createGatewayLlm } from "./semantic/intent-runner.mjs";
import { runMemorySuite, formatMemoryReport } from "./semantic/memory-runner.mjs";
import { MEMORY_CASES, MEMORY_MIN_SCORE } from "./semantic/memory-corpus.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const min = Number(flag("--min", String(MEMORY_MIN_SCORE)));
const only = String(flag("--only", "")).split(",").filter(Boolean);

const config = resolveSemanticConfig();
if (!config) {
  console.error("没有可用的模型配置：需要 MUSE_SEMANTIC_API_KEY，或本机 .dsh/.credentials.yaml 里的 MUSE_BENCH_API_KEY。");
  process.exit(2);
}

// 记忆抽取的规则只在 system 里，所以必须让网关真的收到 system 消息
const llm = createGatewayLlm({ ...config, dropSystem: false });
const cases = only.length > 0 ? MEMORY_CASES.filter((item) => only.includes(item.id)) : MEMORY_CASES;

console.log(`模型 ${config.model}（effort=${config.effort}）· 用例 ${cases.length} 条`);
const started = Date.now();
const summary = await runMemorySuite({
  llm,
  cases,
  onProgress: (item, done, total) => {
    process.stdout.write(`\r跑分中 ${done}/${total}  ${(item.score * 100).toFixed(0)}%  ${item.id}      `);
  },
});
process.stdout.write("\r".padEnd(60) + "\r");

console.log(formatMemoryReport(summary));
console.log(`用时 ${((Date.now() - started) / 1000).toFixed(1)}s，门槛 ${(min * 100).toFixed(0)}%`);
process.exit(summary.meanScore >= min ? 0 : 1);
