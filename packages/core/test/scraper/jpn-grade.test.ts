/**
 * 交流重賞(Jpn1/2/3)判定・抽出の純関数テスト。
 *
 * タスクB1: 地方(NAR)の一覧から「Jpnのみ」を絞り込むための下位関数。
 * grade文字列の判定はテーブル駆動で境界値(全角・空文字・undefined等)を固定する。
 */

import { describe, expect, it } from "vitest";

import { filterJpnOnlyEntries, isJpnGrade } from "../../src/scraper/jpn-grade.js";
import { parseRaceList } from "../../src/scraper/parse-race-list.js";
import type { RaceListEntry } from "../../src/scraper/types.js";
import { loadFixture } from "../support/fixtures.js";

describe("isJpnGrade(交流重賞〈Jpn1〜3 と地方の国際 G1〜G3〉の判定)", () => {
  const cases: Array<[string | undefined, boolean]> = [
    ["Jpn1", true],
    ["Jpn2", true],
    ["Jpn3", true],
    ["JpnⅠ", true],
    ["JpnⅡ", true],
    ["JpnⅢ", true],
    [" Jpn1 ", true],
    // 地方の国際競走は一覧の格付けが "G1" などになる(Issue #907。2026-12-29 の大井の国際 G1)。
    ["G1", true],
    ["G2", true],
    ["G3", true],
    ["GⅠ", true],
    ["GⅡ", true],
    ["GⅢ", true],
    ["  G1 ", true],
    // 本番の出馬表の表記は英字の I の並び(2026-12-29 大井の東京大賞典は "GI")。
    ["GI", true],
    ["GII", true],
    ["GIII", true],
    ["JpnI", true],
    ["JpnII", true],
    ["JpnIII", true],
    ["  GI ", true],
    ["GIV", false],
    ["GIIII", false],
    ["Gi", false],
    ["GI1", false],
    ["G1I", false],
    ["JpnIV", false],
    ["G4", false], // 範囲外の数字
    ["G", false], // 数字なし
    ["Ｇ1", false], // 全角の G は不受理
    ["G１", false], // 全角数字は不受理
    ["G10", false],
    ["JG1", false], // 障害の格(中央の表記)
    ["J・G1", false],
    ["Jpn", false],
    ["g1", false], // 小文字
    ["G1G", false],
    ["重賞", false],
    ["OP", false],
    ["L", false],
    ["", false],
    [undefined, false],
    // 全角数字(Jpn１)は不受理を明示的に固定する(半角のみ受理)。
    ["Jpn１", false],
    // 以下、正規表現が「たまたま通しうる」境界を回帰として固定する(code-reviewer指摘)。
    ["Jpn10", false], // 数字2桁(末尾に余分な"0")
    ["Jpn4", false], // 範囲外の数字
    ["AJpn1", false], // 前方に余分な文字
    ["Jpn1G", false], // 後方に余分な文字
    ["Jpn1\nJpn2", false], // 改行を挟んだ複数行
    ["jpn1", false], // 小文字(大文字小文字を区別する)
  ];

  it.each(cases)("isJpnGrade(%o) は %o を返す", (input, expected) => {
    expect(isJpnGrade(input)).toBe(expected);
  });
});

describe("filterJpnOnlyEntries(交流重賞のみ抽出)", () => {
  /** grade違いの3件(Jpn1・重賞・undefined)を用意する共通ヘルパ。 */
  function makeEntry(
    raceId: string,
    grade: string | undefined,
  ): RaceListEntry {
    return {
      raceId: raceId as RaceListEntry["raceId"],
      name: `テスト${raceId}`,
      courseType: "ダ",
      distance: 1400,
      entryCount: 10,
      raceNumber: 1,
      grade,
    };
  }

  it("Jpn混在一覧からJpnのみ抽出すること", () => {
    const entries = [
      makeEntry("A", "Jpn1"),
      makeEntry("B", "重賞"),
      makeEntry("C", "Jpn2"),
      makeEntry("D", "OP"),
    ];
    const result = filterJpnOnlyEntries(entries);
    expect(result.map((e) => e.raceId)).toEqual(["A", "C"]);
  });

  it("地方の国際 G1〜G3 の行も残すこと(Issue #907)", () => {
    const entries = [makeEntry("A", "G1"), makeEntry("B", "重賞"), makeEntry("C", "Jpn2"), makeEntry("D", "G3")];
    expect(filterJpnOnlyEntries(entries).map((e) => e.raceId)).toEqual(["A", "C", "D"]);
  });

  it("合成フィクスチャ(地方の水沢 10R を GI にしたもの)を parseRaceList に通すと、その1件だけが残ること", () => {
    const entries = parseRaceList(loadFixture("synthetic_nar_race_list_sub_20260927_g1.html"));
    expect(entries).toHaveLength(33);
    const result = filterJpnOnlyEntries(entries);
    expect(result.map((e) => [e.raceId, e.grade])).toEqual([["202636092710", "GI"]]);
  });

  it("grade=undefinedの行は除外すること", () => {
    const entries = [makeEntry("A", "Jpn1"), makeEntry("B", undefined)];
    const result = filterJpnOnlyEntries(entries);
    expect(result.map((e) => e.raceId)).toEqual(["A"]);
  });

  it("空配列を渡した場合は空配列を返すこと", () => {
    expect(filterJpnOnlyEntries([])).toEqual([]);
  });

  it("実データ(さきたま杯Jpn1を含む2026-06-24地方一覧)でJpn1のみが残ること", () => {
    const html = loadFixture("nar_race_list_sub_20260624.html");
    const entries = parseRaceList(html);
    const result = filterJpnOnlyEntries(entries);

    // さきたま杯(浦和・Jpn1)は残る。
    const sakitama = result.find((e) => e.raceId === "202642062411");
    expect(sakitama).toBeDefined();
    expect(sakitama!.grade).toBe("Jpn1");

    // Jpn以外(重賞・OP・無印等)はすべて落ちる。
    expect(result.every((e) => isJpnGrade(e.grade))).toBe(true);
    // 元の一覧よりも件数が減っている(全件がJpnではないこと)ことを確認する。
    expect(result.length).toBeLessThan(entries.length);
  });
});
