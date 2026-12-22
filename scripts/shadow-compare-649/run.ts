/**
 * #649 段階 4 の比較を 1 回だけ流す入口。取得はしない(`extract.sql` を `d1q.sh` に渡した出力のファイルを読む)。
 * 使い方は `docs/investigations/shadow-compare-649/preregistration-addendum.md`。
 */

import { readFileSync } from "node:fs";
import { runComparison } from "./lib.js";

const path = process.argv[2];
if (path === undefined) {
  console.error("使い方: pnpm exec tsx scripts/shadow-compare-649/run.ts <d1q.sh の出力のファイル>");
  process.exit(2);
}
console.log(runComparison(readFileSync(path, "utf8")));
