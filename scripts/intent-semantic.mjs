#!/usr/bin/env node
/**
 * L1 语义回归的独立跑分脚本（第二层）。
 *
 *   node scripts/intent-semantic.mjs                    # 调参集，阈值 85%
 *   node scripts/intent-semantic.mjs --min 0.9          # 提高阈值
 *   node scripts/intent-semantic.mjs --heldout          # 跑留出集（没参与调参）
 *   node scripts/intent-semantic.mjs --repeat 3         # 连跑 3 遍看采样波动
 *   node scripts/intent-semantic.mjs --quiet            # 只打汇总
 *
 * 退出码：0 通过 / 1 低于阈值或有验收句判错 / 2 没有可用的模型配置。
 *
 * 两层的分工：
 *   test/intent-judge.test.mjs   验证「模型答对时系统有没有把它改坏」
 *   这个脚本                      验证「模型自己判得对不对」
 */

import {
  resolveSemanticConfig,
  createGatewayLlm,
  runSemanticSuite,
  formatReport,
} from "./semantic/intent-runner.mjs";
import { HELDOUT } from "./semantic/intent-heldout.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const quiet = args.includes("--quiet");
const heldout = args.includes("--heldout");
const min = Number(flag("--min", "0.85"));
const repeat = Math.max(1, Number(flag("--repeat", "1")));

const config = resolveSemanticConfig();
if (!config) {
  console.error("没有可用的模型配置：需要 MUSE_SEMANTIC_API_KEY，或本机 .dsh/.credentials.yaml 里的 MUSE_BENCH_API_KEY。");
  process.exit(2);
}

const samples = heldout ? HELDOUT : null;
console.log(`${heldout ? "留出集" : "调参集"} · 模型 ${config.model} @ ${config.baseUrl}（effort=${config.effort}）`);
const llm = createGatewayLlm(config);
const started = Date.now();
const runs = [];

for (let round = 1; round <= repeat; round += 1) {
  if (repeat > 1) console.log(`\n--- 第 ${round}/${repeat} 遍 ---`);
  const summary = await runSemanticSuite({
    llm,
    concurrency: Number(flag("--concurrency", "4")),
    ...(samples ? { samples, checkMustPass: false } : {}),
    onProgress: quiet || repeat > 1 ? null : (item, done, total) => {
      process.stdout.write(`\r跑分中 ${done}/${total}  ${item.pass ? "✓" : "✗"} ${item.id}      `);
    },
  });
  if (!quiet && repeat === 1) process.stdout.write("\r".padEnd(60) + "\r");
  runs.push(summary);
  console.log(formatReport(summary, { verbose: !quiet }));
}

if (repeat > 1) {
  const accuracies = runs.map((item) => (item.accuracy * 100).toFixed(1) + "%");
  console.log(`\n${repeat} 遍准确率：${accuracies.join(" / ")}`);
}

const worst = runs.reduce((a, b) => (b.accuracy < a.accuracy ? b : a));
console.log(`用时 ${((Date.now() - started) / 1000).toFixed(1)}s，阈值 ${(min * 100).toFixed(0)}%`);

const mustPassOk = runs.every((item) => item.mustPass.passed === item.mustPass.total);
const accuracyOk = worst.accuracy >= min;
if (!mustPassOk) {
  const missed = runs.flatMap((item) => item.mustPass.failed).map((item) => item.id);
  console.error(`✗ 验收十句有判错：${[...new Set(missed)].join(", ")}`);
}
if (!accuracyOk) {
  console.error(`✗ 最低一遍准确率 ${(worst.accuracy * 100).toFixed(1)}% 低于阈值 ${(min * 100).toFixed(0)}%`);
}
process.exit(mustPassOk && accuracyOk ? 0 : 1);
