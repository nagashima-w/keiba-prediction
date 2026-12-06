// md-lint-hook.mjs と ja-lint-hook.mjs が共有する部分(Issue #838): yomiyasu の lint の呼び出しと、候補の取り出し・整形。
//
// - lint は PYTHONDONTWRITEBYTECODE=1・python3 -I -B で呼ぶ(__pycache__ を作らない)。python3 が無ければ python。
// - どの関数も例外を投げうる。呼び出し側(フックの main)が握りつぶし、書き込みや送信を止めない。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LINT = path.resolve(HERE, "../../../.claude/skills/yomiyasu/scripts/yomiyasu_lint.py");

/** `git diff -U0` の出力から、足された行の番号(1 始まり)の集合を取り出す。 */
export function addedLineNumbers(diff) {
  const added = new Set();
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i++) added.add(start + i);
  }
  return added;
}

/**
 * lint の出力から候補のブロック(`L<行> [区分] 規則: …` と引用の行)を取り出す。keep があれば、書き換えた行の候補だけ残す。
 * 文書全体で決まる候補(箇条書きの比率など)は、空行に置き換えた一時ファイルでは意味を持たないので、行が書き換え対象に無ければ落ちる。
 */
export function keptBlocks(out, keep) {
  return out
    .split(/\n\n+/)
    .filter((b) => /^L\d+ \[/.test(b))
    .filter((b) => keep === null || keep.has(Number(/^L(\d+) /.exec(b)?.[1])));
}

/** 本文を一時ファイル(.md)に書いて lint にかけ、標準出力を返す。起動できない・異常終了なら null。一時ファイルは必ず消す。 */
export function runLint(body, cwd) {
  const tmp = mkdtempSync(path.join(tmpdir(), "ja-lint-"));
  try {
    const tmpFile = path.join(tmp, "target.md");
    writeFileSync(tmpFile, body);
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
    let r = spawnSync("python3", ["-I", "-B", LINT, tmpFile], { cwd, encoding: "utf8", env });
    if (r.error) r = spawnSync("python", ["-I", "-B", LINT, tmpFile], { cwd, encoding: "utf8", env });
    if (r.error || r.status !== 0) return null;
    return r.stdout;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** lint の出力に見直し候補があるか(0 件や出力なしは偽)。 */
export function hasCandidates(out) {
  return out !== null && out.includes("見直し候補:") && !/見直し候補:\s*0件/.test(out);
}

/** フックの出力(additionalContext を持つ JSON)を標準出力に書く。PreToolUse でも permissionDecision は出さない。 */
export function emitContext(eventName, context) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: context } }));
}

/**
 * 候補のブロックの行番号(`L<行>`)を、map(一時ファイルの行 → 元の行)で書き直す。map に無い行(段落の間の空行など)の候補は落とす。
 */
export function remapBlocks(blocks, map) {
  const out = [];
  for (const b of blocks) {
    const m = /^L(\d+) /.exec(b);
    const orig = m ? map.get(Number(m[1])) : undefined;
    if (orig === undefined) continue;
    out.push(b.replace(/^L\d+ /, `L${orig} `));
  }
  return out;
}

/** 候補のブロックのうち、規則名(`L<行> [区分] 規則名:`)が rules に入るものを落とす。 */
export function dropRules(blocks, rules) {
  return blocks.filter((b) => !rules.has(/^L\d+ \[[^\]]*\] ([A-Za-z0-9_]+):/.exec(b)?.[1] ?? ""));
}
