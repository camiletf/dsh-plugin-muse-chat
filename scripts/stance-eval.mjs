#!/usr/bin/env node
/**
 * 立场变化提取验集的跑分脚本（P3.2）。
 *
 *   node scripts/stance-eval.mjs                 # 全部用例
 *   node scripts/stance-eval.mjs --only s05,s06
 *
 * 退出码：0 全过且无误报新方案 / 1 有失败 / 2 没有可用模型配置。
 */

import { resolveSemanticConfig, createGatewayLlm } from "./semantic/intent-runner.mjs";
import { runStanceSuite, formatStanceReport } from "./semantic/stance-runner.mjs";
import { STANCE_CASES, STANCE_MAX_PROPOSAL_RATE } from "./semantic/stance-corpus.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const only = String(flag("--only", "")).split(",").filter(Boolean);
const maxProposalRate = Number(flag("--max-proposal", String(STANCE_MAX_PROPOSAL_RATE)));

const config = resolveSemanticConfig();
if (!config) {
  console.error("没有可用的模型配置：需要 MUSE_SEMANTIC_API_KEY，或本机 .dsh/.credentials.yaml 里的 MUSE_BENCH_API_KEY。");
  process.exit(2);
}

// 立场规则在 system 里，必须让网关真的收到 system 消息
const llm = createGatewayLlm({ ...config, dropSystem: false });
const cases = only.length > 0 ? STANCE_CASES.filter((item) => only.includes(item.id)) : STANCE_CASES;

console.log(`模型 ${config.model}（effort=${config.effort}）· 用例 ${cases.length} 条`);
const started = Date.now();
const summary = await runStanceSuite({
  llm,
  cases,
  onProgress: (item, done, total) => {
    process.stdout.write(`\r跑分中 ${done}/${total}  ${item.pass ? "✓" : "✗"} ${item.id}      `);
  },
});
process.stdout.write("\r".padEnd(60) + "\r");

console.log(formatStanceReport(summary));
console.log(`用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
process.exit(summary.passed === summary.total && summary.proposalRate <= maxProposalRate ? 0 : 1);
