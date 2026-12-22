/**
 * Issue #892(GHSA-wp8c-jm64-5g84)の再現テスト。parse5 が 8.1.1 未満だと、下位サロゲート(U+DC00)が 2 つ続く入力の
 * 構文解析が RangeError になる。取得した HTML にこの並びがあっても、cheerio.load が例外を投げないことを固定する。
 */
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";

const PAIR = "\uDC00\uDC00";

describe("下位サロゲートが 2 つ続く HTML の構文解析(Issue #892)", () => {
  it.each([
    ["本文", `<p>${PAIR}</p>`],
    ["属性値", `<p title="${PAIR}">x</p>`],
    ["コメント", `<!--${PAIR}--><p>x</p>`],
    ["素のテキスト", PAIR],
  ])("%sにあっても cheerio.load が例外を投げない", (_name, html) => {
    expect(() => cheerio.load(html)).not.toThrow();
  });
});
