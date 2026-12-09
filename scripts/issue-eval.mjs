#!/usr/bin/env node
/**
 * 议题配对基线跑分（不需要模型，纯确定性）。
 *
 *   node scripts/issue-eval.mjs
 *
 * 退出码：0 无误合并 / 1 出现误合并。
 * **误合并是硬失败**——多一个节点只是冗余，误合并会把两个问题的
 * 立场、冲突、决议混在一起，且无法回退。
 */

import { runIssuePairs, formatIssuePairReport } from "./semantic/issue-pair-runner.mjs";

const result = runIssuePairs();
console.log(formatIssuePairReport(result));
console.log(`当前判定器：findIssueMatch（字符级归一后全等）`);

if (result.totals.fp > 0) {
  console.error(`\n✗ 出现 ${result.totals.fp} 组误合并——任何阈值/语义层都不能带着它上线`);
  process.exit(1);
}
process.exit(0);
