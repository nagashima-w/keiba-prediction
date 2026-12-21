#!/usr/bin/env node
// JRA・netkeiba への手元からの取得の決まりを守らせるフック(Issue #889。PreToolUse: WebFetch・Bash)。
//   - WebFetch で JRA・netkeiba を取ろうとしたら止める(User-Agent を選べず、間隔も守れないため)。
//   - Bash で JRA を取るのに User-Agent(keiba-ev-tool)が無ければ止める。
//   - Bash で何度も取る形(URL が 2 つ以上・for/while/xargs/parallel)で、間隔をあける sleep が無ければ止める。
//   - 通すときは、前回の取得から JRA は 3 秒・netkeiba は 1.5 秒たつまで待つ(前回の時刻は os.tmpdir() の下のファイルで共有する)。
// 止めるときは終了コード 2 と標準エラー出力(理由と代わりの方法)。想定外の入力・読めない記録のときは終了コード 0(素通し)。
// 同時実行での競合は許す(ベストエフォート。2 本が同時に通ると間隔を詰めてしまうことがある)。
// 本番の Worker の取得とは関係しない。URL を変数に入れるなど、見抜けない書き方は通ってしまう。
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decideBash, decideWebFetch, pace } from "./lib/fetch-pace.mjs";

const DIR = process.env.FETCH_PACE_DIR || tmpdir();
const fileOf = (group) => path.join(DIR, `keiba-fetch-pace-${group}.txt`);

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return 0;
  }
  const tool = input?.tool_name;
  let d;
  if (tool === "WebFetch") d = decideWebFetch(input.tool_input);
  else if (tool === "Bash") d = decideBash(input.tool_input);
  else return 0;
  if (d.block) {
    process.stderr.write(`${d.reason}\n`);
    return 2;
  }
  if (tool === "Bash") {
    pace(d.groups, {
      read: (g) => Number(readFileSync(fileOf(g), "utf8").trim()),
      write: (g, t) => writeFileSync(fileOf(g), String(t)),
      now: () => Date.now(),
      sleep: sleepMs,
    });
  }
  return 0;
}

try {
  process.exitCode = main();
} catch {
  process.exitCode = 0;
}
