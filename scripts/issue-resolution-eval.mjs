#!/usr/bin/env node
/**
 * Issue Semantic Resolution 跑分（真实模型）。
 *
 *   MUSE_SEMANTIC_CREDENTIALS=/tmp/cred.yaml node scripts/issue-resolution-eval.mjs
 *   node scripts/issue-resolution-eval.mjs --only rs01,rs25
 *
 * 退出码：
 *   0  达到验收（错误合并率 0 且 recall / precision 达标）
 *   1  **出现错误合并**（硬失败）
 *   2  没有错误合并，但 recall / precision 没达标
 *   3  没有可用模型配置
 */

import { resolveSemanticConfig, createGatewayLlm } from "./semantic/intent-runner.mjs";
import { runResolutionSuite, formatResolutionReport } from "./semantic/issue-resolution-runner.mjs";
import { RESOLUTION_CASES, RESOLUTION_TARGET } from "./semantic/issue-resolution-corpus.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const only = String(flag("--only", "")).split(",").map((item) => item.trim()).filter(Boolean);

const config = resolveSemanticConfig();
if (!config) {
  console.error("没有可用的模型配置：需要 MUSE_SEMANTIC_API_KEY，或本机 .dsh/.credentials.yaml 里的 MUSE_BENCH_API_KEY。");
  process.exit(3);
}

const llm = createGatewayLlm({ ...config, dropSystem: false });
const cases = only.length > 0 ? RESOLUTION_CASES.filter((item) => only.includes(item.id)) : RESOLUTION_CASES;

console.log(`模型 ${config.model}（effort=${config.effort}）· 用例 ${cases.length} 组`);
const started = Date.now();
const summary = await runResolutionSuite({
  llm,
  cases,
  onProgress: (row, done, total) => {
    process.stdout.write(`\r判定中 ${done}/${total}  ${row.id} ${row.wrongMerge ? "✗" : "·"}      `);
  },
});
process.stdout.write("\r".padEnd(60) + "\r");

console.log(formatResolutionReport(summary));
console.log(`用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);

if (!summary.totals.reliable) {
  console.error(`
△ 有 ${summary.totals.emptyOutput} 组空输出——这轮结论不可靠，请重跑`);
  process.exit(2);
}
if (summary.totals.falseMergeRate > RESOLUTION_TARGET.falseMergeRate) {
  console.error(`\n✗ 错误合并 ${summary.totals.fp} 组——不允许通过合并来降低碎片化率`);
  process.exit(1);
}
const recallOk = summary.totals.sameIssueRecall >= RESOLUTION_TARGET.sameIssueRecall;
const precisionOk = summary.totals.sameIssuePrecision >= RESOLUTION_TARGET.sameIssuePrecision;
if (!recallOk || !precisionOk) {
  console.error(`\n△ 无错误合并，但指标未达标：recall ${(summary.totals.sameIssueRecall * 100).toFixed(1)}% / precision ${(summary.totals.sameIssuePrecision * 100).toFixed(1)}%`);
  process.exit(2);
}
console.log("\n✓ 达到验收");
process.exit(0);
