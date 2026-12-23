/**
 * Issue #898(domutils の脆弱性。GHSA-f3vc-4w2g-4762・GHSA-5pwf-qwq7-cwxj ほか)の再現と回帰のテスト。
 * domutils が 4.1.0 未満だと、深い入れ子の文書のテキスト抽出と `:has` の検索がスタックを溢れさせて RangeError になる。
 * 4.x は cheerio・css-select が呼ぶ `isTag` などの export を削ったので、pnpm のパッチで戻している。
 * パッチが外れるとセレクタが `isTag is not a function` で動かなくなるため、select・find・filter の結果もここで固定する。
 */
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";

// 5,000 段は、3.2.2 で RangeError になり、読み込みと検索が 1 秒もかからない大きさ。
const DEPTH = 5_000;
const deep = `<div id="r">${"<b>".repeat(DEPTH)}x`;

describe("深い入れ子の HTML(Issue #898)", () => {
  it("読み込んだ文書の段数が前提どおりである", () => {
    const $ = cheerio.load(deep);
    expect($("#r").find("b").length).toBe(DEPTH);
  });

  it(".text() がテキストを返す", () => {
    const $ = cheerio.load(deep);
    expect($("#r").text()).toBe("x");
  });

  it('.prop("innerText") がテキストを返す', () => {
    const $ = cheerio.load(deep);
    expect($("#r").prop("innerText")).toBe("x");
  });

  it(":has を含むセレクタが、一致の有無を返す", () => {
    const $ = cheerio.load(`${deep}<i></i>`);
    expect($("div:has(i)").length).toBe(1);
    expect($("div:has(u)").length).toBe(0);
  });
});

describe("cheerio のセレクタが domutils 4 でも動く(Issue #898)", () => {
  const html = '<div id="a"><p class="x">あ<br>い</p><p>う</p></div><table><tbody><tr><td>1</td></tr></tbody></table>';

  it("select がクラスと子孫の指定で要素を取る", () => {
    const $ = cheerio.load(html);
    expect($("#a p.x").text()).toBe("あい");
    expect($("p:first-of-type").text()).toBe("あい");
  });

  it("find が子孫を取り、複数指定は文書の順に並ぶ", () => {
    const $ = cheerio.load(html);
    expect($("#a").find("p").length).toBe(2);
    expect($("td, p").map((_, e) => e.tagName).get()).toEqual(["p", "p", "td"]);
  });

  it("filter・not・siblings が要素を絞り込む", () => {
    const $ = cheerio.load(html);
    expect($("p").filter(".x").length).toBe(1);
    expect($("p").not(".x").text()).toBe("う");
    expect($("p.x").siblings().length).toBe(1);
  });
});
