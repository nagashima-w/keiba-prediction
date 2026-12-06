// ja-lint-hook.mjs が lint にかける文章の取り出し(Issue #838)。厳密な構文解析ではなく、簡単な字句解析で足りる範囲だけ読む。
// 読めないときは null か空配列を返し、呼び出し側は何もしない。
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const JA = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

/**
 * 1 行の TypeScript から、日本語を含む文字列リテラル("…"・'…'・1 行で閉じるテンプレート)の中身を取り出す。
 * - テンプレートの `${…}` は「X」に置き換える。
 * - 行頭が `*`・`//`・`/*` の行、行内の `//` 以降と `/* … *​/` の中は取らない。閉じない文字列(複数行リテラル)は取らない。
 */
export function extractJaLiterals(line) {
  const t = line.trimStart();
  if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) return [];
  const found = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === "/" && line[i + 1] === "/") break;
    if (c === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const r = readString(line, i, c);
      if (r === null) break;
      if (JA.test(r.text)) found.push(r.text);
      i = r.next;
      continue;
    }
    i++;
  }
  return found;
}

/** line[start] の引用符から始まる文字列を読む。閉じていなければ null。 */
function readString(line, start, q) {
  let text = "";
  let i = start + 1;
  while (i < line.length) {
    const c = line[i];
    if (c === "\\") {
      const n = line[i + 1];
      if (n === undefined) return null;
      text += n === "n" || n === "t" ? " " : n;
      i += 2;
      continue;
    }
    if (c === q) return { text, next: i + 1 };
    if (q === "`" && c === "$" && line[i + 1] === "{") {
      let depth = 1;
      i += 2;
      while (i < line.length && depth > 0) {
        if (line[i] === "{") depth++;
        else if (line[i] === "}") depth--;
        i++;
      }
      if (depth > 0) return null;
      text += "X";
      continue;
    }
    text += c;
    i++;
  }
  return null;
}

// ---------------------------------------------------------------- シェルの字句解析(GitHub の本文)

const HEREDOC = /^\$\(\s*cat\s+<<-?\s*(['"])([A-Za-z_]\w*)\1[ \t]*\n([\s\S]*?)\n[ \t]*\2[ \t]*\n?[ \t]*\)/;

/**
 * コマンドを単語に分ける。単引用符・二重引用符・バックスラッシュを解釈し、`;`・`|`・`&`・改行で文を区切る。
 * 二重引用符の中の「区切りを引用符で囲んだヒアドキュメント(`$(cat <<'EOF' … EOF)`)」は中身を本文として読む。
 * それ以外の `$(…)`・`$変数`・バッククォートを含む単語は dynamic にする(値が決まらない)。
 * 引用符が閉じないときは null。戻り値は文ごとの単語の配列(各単語は { text, dynamic })。
 */
export function shellSegments(cmd) {
  const segments = [];
  let words = [];
  let cur = null;
  const add = (s, dyn = false) => {
    cur ??= { text: "", dynamic: false };
    cur.text += s;
    cur.dynamic ||= dyn;
  };
  const endWord = () => {
    if (cur) words.push(cur);
    cur = null;
  };
  const endSeg = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === "\\") {
      if (cmd[i + 1] === undefined) return null;
      if (cmd[i + 1] === "\n") {
        i += 2;
        continue;
      }
      add(cmd[i + 1]);
      i += 2;
    } else if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) return null;
      add(cmd.slice(i + 1, end));
      cur ??= { text: "", dynamic: false };
      i = end + 1;
    } else if (c === '"') {
      cur ??= { text: "", dynamic: false };
      i++;
      for (;;) {
        if (i >= cmd.length) return null;
        const d = cmd[i];
        if (d === '"') {
          i++;
          break;
        }
        if (d === "\\" && '"\\$`\n'.includes(cmd[i + 1] ?? "x")) {
          if (cmd[i + 1] !== "\n") add(cmd[i + 1]);
          i += 2;
        } else if (d === "$" && cmd[i + 1] === "(") {
          const m = HEREDOC.exec(cmd.slice(i));
          if (m) {
            add(m[3]);
            i += m[0].length;
          } else {
            let depth = 0;
            let j = i + 1;
            for (; j < cmd.length; j++) {
              if (cmd[j] === "(") depth++;
              else if (cmd[j] === ")" && --depth === 0) break;
            }
            if (j >= cmd.length) return null;
            add("", true);
            i = j + 1;
          }
        } else if (d === "$" && /[A-Za-z_{]/.test(cmd[i + 1] ?? "")) {
          add("", true);
          i++;
        } else if (d === "`") {
          const end = cmd.indexOf("`", i + 1);
          if (end < 0) return null;
          add("", true);
          i = end + 1;
        } else {
          add(d);
          i++;
        }
      }
    } else if (c === "`") {
      const end = cmd.indexOf("`", i + 1);
      if (end < 0) return null;
      add("", true);
      i = end + 1;
    } else if (c === "$" && /[A-Za-z_{(]/.test(cmd[i + 1] ?? "")) {
      add("", true);
      i++;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      endSeg();
      i++;
    } else {
      add(c);
      i++;
    }
  }
  endSeg();
  return segments;
}

/** 本文のファイルを読む大きさの上限(Issue #846)。 */
export const MAX_BODY_FILE_BYTES = 1024 * 1024;

/**
 * 本文のファイルを読む。通常のファイルでないもの(/dev/zero・ディレクトリなど)と、上限(1 MiB)を超えるものは読まず null(Issue #846)。
 * 読み込みの前に大きさを見るので、終わらないファイルを開いて止まることがない。
 */
function readBodyFile(abs) {
  let st;
  try {
    st = statSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > MAX_BODY_FILE_BYTES) return null;
  return readFileSync(abs, "utf8");
}

/**
 * `gh api` で送る本文(body)を取り出す。扱う形: -f/--raw-field の body=…(文字そのまま)、-F/--field の body=…
 * (@パスならファイル。@- は読まない)、--input パス(JSON の body が文字列のとき)。読めないものは飛ばす。
 */
export function ghApiBodies(command, cwd) {
  if (!/\bgh\s+api\b/.test(command)) return [];
  const segs = shellSegments(command);
  if (segs === null) return [];
  const bodies = [];
  const readFile = (p) => {
    return readBodyFile(path.resolve(cwd, p));
  };
  for (const w of segs) {
    if (w[0]?.text !== "gh" || w[1]?.text !== "api") continue;
    for (let k = 2; k < w.length; k++) {
      const t = w[k].text;
      let flag = t;
      let value = null;
      const eq = /^(--field|--raw-field|--input)=([\s\S]*)$/.exec(t);
      if (eq) {
        flag = eq[1];
        value = { text: eq[2], dynamic: w[k].dynamic };
      } else if (["-f", "-F", "--field", "--raw-field", "--input"].includes(t)) {
        value = w[k + 1] ?? null;
        k++;
      }
      if (value === null || value.dynamic) continue;
      if (flag === "--input") {
        if (value.text === "-") continue;
        try {
          const txt = readFile(value.text);
          const j = txt === null ? null : JSON.parse(txt);
          if (typeof j?.body === "string") bodies.push(j.body);
        } catch {
          // 読めない・壊れた JSON は飛ばす
        }
        continue;
      }
      if (!value.text.startsWith("body=")) continue;
      const v = value.text.slice("body=".length);
      if ((flag === "-F" || flag === "--field") && v.startsWith("@")) {
        if (v === "@-") continue;
        try {
          const txt = readFile(v.slice(1));
          if (txt !== null) bodies.push(txt);
        } catch {
          // 読めないファイルは飛ばす
        }
      } else {
        bodies.push(v);
      }
    }
  }
  return bodies;
}

// ---------------------------------------------------------------- Notion

/** 値(入れ子の配列・オブジェクト)の中の文字列の値を、キー名は見ずに集める。 */
function stringValues(v, out = []) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringValues(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) stringValues(x, out);
  return out;
}

/** Notion の書き込みの引数から、書く文章を取り出す(create-pages: content と properties。update-page: content・new_str・content_updates[].new_str・properties)。 */
export function notionTexts(tool, input) {
  const out = [];
  const s = (v) => typeof v === "string" && out.push(v);
  if (tool === "mcp__Notion__notion-create-pages") {
    if (!Array.isArray(input?.pages)) return out;
    for (const p of input.pages) {
      s(p?.content);
      stringValues(p?.properties, out);
    }
  } else if (tool === "mcp__Notion__notion-update-page") {
    s(input?.content);
    s(input?.new_str);
    if (Array.isArray(input?.content_updates)) for (const u of input.content_updates) s(u?.new_str);
    stringValues(input?.properties, out);
  }
  return out;
}
