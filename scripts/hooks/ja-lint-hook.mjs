#!/usr/bin/env node
// 日本語の文章を書くたびに yomiyasu の lint にかけるフック(Issue #838。md は md-lint-hook.mjs が受け持つ)。
//   A. 画面の文言(PostToolUse: Edit・Write・MultiEdit): cloud/client/ と cloud/src/ の .ts で足した行の、日本語を含む文字列リテラル。
//   B. GitHub の本文(PreToolUse: Bash): `gh api` で送る body。
//   C. Notion の本文(PreToolUse: notion-create-pages・notion-update-page): 書き込む content・properties の文字列。
//
// - 候補を additionalContext で返すだけで、書き込み・送信は止めない(常に終了コード 0。PreToolUse でも permissionDecision は出さない)。
// - 候補が無いとき・対象外のとき・読めないとき・失敗したときは何も出さない。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addedLineNumbers, dropRules, emitContext, hasCandidates, keptBlocks, remapBlocks, runLint } from "./lib/ja-lint.mjs";
import { extractJaLiterals, ghApiBodies, notionTexts } from "./lib/ja-sources.mjs";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);
const NOTION_TOOLS = new Set(["mcp__Notion__notion-create-pages", "mcp__Notion__notion-update-page"]);

/** リポジトリのルートからの相対パスが、画面の文言の対象か。 */
export function isScreenTextFile(rel) {
  if (!/^cloud\/(client|src)\//.test(rel) || !rel.endsWith(".ts")) return false;
  return rel !== "cloud/src/client-bundle.generated.ts" && !rel.endsWith(".test.ts");
}

/**
 * 画面の文言の検査で落とす規則(2026-12-06 の実測)。cloud/client・cloud/src の全 .ts(263 ファイル)の日本語リテラル 1979 個を、
 * 1 つずつ別の段落にして lint にかけ、疑似文書にしたことによる誤候補と確かめた規則だけを落とす。それ以外の規則は落とさない。
 *   - excess_list: 文書全体の箇条書きの比率。「- 」で始まるリテラルを並べると、文書の性質と関係なく超える(cloud/src/monthly-report-prompt.ts)。
 *   - trailing_colon: UI のラベル(「予想:」「オッズ:」)の末尾のコロンは、値を別のリテラルでつなぐ書式であって、文として書いたコロンではない。
 *   - metaphor_label: 文書の 1 行目や単独の短い行を見出しの比喩のラベルと見る。UI の短い語(「会場不明」「中央 地方」)は見出しではない。
 * 別々のリテラルをつなげて 1 段落にすると、文末の重なり(sentence_end_repetition)が別の文字列の間で数えられるので、段落を分けて対処する(落とさない)。
 */
export const SCREEN_TEXT_DROPPED_RULES = new Set(["excess_list", "trailing_colon", "metaphor_label"]);

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

/** lint の出力から候補を整形して返す。無ければ null。 */
function report(out, keep, label, eventName, { map = null, drop = null } = {}) {
  if (out === null || !hasCandidates(out)) return false;
  let blocks = map ? remapBlocks(keptBlocks(out, null), map) : keptBlocks(out, keep);
  if (drop) blocks = dropRules(blocks, drop);
  if (blocks.length === 0) return false;
  emitContext(
    eventName,
    `yomiyasu の検査(${label})で見直し候補が${blocks.length}件出ました。直すかどうかは文脈で判断してください。\n\n${blocks.join("\n\n")}`,
  );
  return true;
}

function screenText(input) {
  const filePath = input?.tool_input?.file_path;
  if (typeof filePath !== "string" || !filePath.endsWith(".ts")) return;
  const abs = path.resolve(input.cwd ?? process.cwd(), filePath);
  if (!existsSync(abs)) return;
  const dir = path.dirname(abs);
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return;
  const root = top.stdout.trim();
  const rel = path.relative(root, abs).split(path.sep).join("/");
  if (!isScreenTextFile(rel)) return;

  const lines = readFileSync(abs, "utf8").split("\n");
  let keep = null; // null = 全体(未追跡)
  if (git(root, ["ls-files", "--error-unmatch", "--", rel]).status === 0) {
    const diff = git(root, ["diff", "-U0", "HEAD", "--", rel]);
    if (diff.status !== 0) return;
    keep = addedLineNumbers(diff.stdout);
    if (keep.size === 0) return;
  }
  // リテラルの中身を 1 つずつ別の段落(間に空行)にして並べる。一時ファイルの行 → 元の行の対応を map に持ち、候補の行番号を元に戻す。
  const parts = [];
  const map = new Map();
  lines.forEach((l, i) => {
    if (keep !== null && !keep.has(i + 1)) return;
    for (const t of extractJaLiterals(l)) {
      parts.push(t);
      map.set(2 * parts.length - 1, i + 1);
    }
  });
  if (parts.length === 0) return;
  const scope = keep ? "足した行だけ" : "ファイル全体";
  report(runLint(parts.join("\n\n"), root), keep, `${rel} の画面の文言。${scope}。行番号は元のファイルのもの`, "PostToolUse", {
    map,
    drop: SCREEN_TEXT_DROPPED_RULES,
  });
}

function bashBody(input) {
  const command = input?.tool_input?.command;
  if (typeof command !== "string") return;
  const bodies = ghApiBodies(command, input.cwd ?? process.cwd());
  if (bodies.length === 0) return;
  report(runLint(bodies.join("\n\n"), input.cwd ?? process.cwd()), null, "GitHub に送る本文", "PreToolUse");
}

function notionBody(input) {
  const texts = notionTexts(input.tool_name, input.tool_input);
  if (texts.length === 0) return;
  report(runLint(texts.join("\n\n"), process.cwd()), null, "Notion に書く本文", "PreToolUse");
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return;
  }
  const tool = input?.tool_name;
  if (EDIT_TOOLS.has(tool)) screenText(input);
  else if (tool === "Bash") bashBody(input);
  else if (NOTION_TOOLS.has(tool)) notionBody(input);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch {
    // フックの失敗で書き込み・送信を妨げない
  }
  process.exit(0);
}
