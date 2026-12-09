#!/usr/bin/env node
/**
 * 冲突检测验集的跑分脚本（P4）。
 *
 *   node scripts/conflict-eval.mjs
 *   node scripts/conflict-eval.mjs --only c01
 *
 * 退出码：0 全过 / 1 有漏判或假阳性 / 2 没有可用模型配置。
 */

import { resolveSemanticConfig, createGatewayLlm } from "./semantic/intent-runner.mjs";
import { runConflictSuite, formatConflictReport } from "./semantic/conflict-runner.mjs";
import { CONFLICT_CASES } from "./semantic/conflict-corpus.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const only = String(flag("--only", "")).split(",").filter(Boolean);

const config = resolveSemanticConfig();
if (!config) {
  console.error("没有可用的模型配置：需要 MUSE_SEMANTIC_API_KEY，或本机 .dsh/.credentials.yaml 里的 MUSE_BENCH_API_KEY。");
  process.exit(2);
}

// 记忆规则在 system 里，必须让网关真的收到 system 消息
const llm = createGatewayLlm({ ...config, dropSystem: false });
const cases = only.length > 0 ? CONFLICT_CASES.filter((item) => only.includes(item.id)) : CONFLICT_CASES;

console.log(`模型 ${config.model}（effort=${config.effort}）· 用例 ${cases.length} 条`);
const started = Date.now();
const summary = await runConflictSuite({
  llm,
  cases,
  onProgress: (item, done, total) => {
    process.stdout.write(`\r跑分中 ${done}/${total}  ${item.pass ? "✓" : "✗"} ${item.id}      `);
  },
});
process.stdout.write("\r".padEnd(60) + "\r");

console.log(formatConflictReport(summary));
console.log(`用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
process.exit(summary.passed === summary.total ? 0 : 1);
