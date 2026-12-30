import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { NAR_VENUE_CODES, narRaceIdOf, parseNarOddsZip, NarOddsZipError } from "../src/nar-odds-parse";
import { narCsv, zipOf } from "./nar-odds-zip";

/**
 * Issue #919: 地方競馬情報サイトの当日オッズファイル(ZIP の中の CSV 1 本)の読み取り。
 * フィクスチャは 2026-12-30 13:07 JST の見本を小さく切り出したもの(実際のサイトには出ない)。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SAMPLE = new Uint8Array(readFileSync(path.join(ROOT, "fixtures", "nar_odds_daily_20261230.zip")));
const DATE = "20261230";

describe("場の名前から race_id", () => {
  it("平地 14 場の対応表を持ち、ばんえい(帯広ば・65)は入れない", () => {
    expect(NAR_VENUE_CODES).toEqual({ 門別: "30", 盛岡: "35", 水沢: "36", 浦和: "42", 船橋: "43", 大井: "44", 川崎: "45", 金沢: "46", 笠松: "47", 名古屋: "48", 園田: "50", 姫路: "51", 高知: "54", 佐賀: "55" });
  });
  it("race_id は 年 + 場コード + 月日 + レース番号 2 桁", () => {
    expect(narRaceIdOf("水沢", DATE, "4")).toBe("202636123004");
    expect(narRaceIdOf("大井", DATE, "12")).toBe("202644123012");
    expect(narRaceIdOf("帯広ば", DATE, "1")).toBeNull();
    expect(narRaceIdOf("どこか", DATE, "1")).toBeNull();
    expect(narRaceIdOf("水沢", DATE, "x")).toBeNull();
  });
});

describe("見本の ZIP を読む", () => {
  it("単勝・複勝だけを拾い、ばんえいを除き、取消・除外の馬は行が無いので配列に入らない", async () => {
    const { races, unknownVenues } = await parseNarOddsZip(SAMPLE, DATE);
    expect([...races.keys()].sort()).toEqual(["202636123004", "202644123005", "202647123001", "202650123001"]);
    expect(unknownVenues).toEqual([]); // 帯広ばは「未知の場」ではなく、黙って除く
    const mizusawa = races.get("202636123004")!;
    expect(mizusawa.map((h) => h[0])).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]); // 1 番は競走除外
    expect(mizusawa[0]).toEqual([2, 66.9, 10, 5, 8.5, null]);
    expect(races.get("202644123005")!.map((h) => h[0])).not.toContain(5);
    expect(races.get("202644123005")).toHaveLength(13);
  });
  it("別の日付を頼んだら、どのレースも無い", async () => {
    const { races } = await parseNarOddsZip(SAMPLE, "20261231");
    expect(races.size).toBe(0);
  });
});

describe("行の値", () => {
  const parse = async (rows: readonly string[]) => parseNarOddsZip(zipOf("20261230_odds.csv", narCsv(rows)), DATE);
  it("0.0 は null にする(単勝・複勝の下限・上限)。数でないものも null", async () => {
    const { races } = await parse(["水沢,20261230,1,単勝,1,,,0.0,,3", "水沢,20261230,1,複勝,1,,,0.0,0.0,3", "水沢,20261230,1,単勝,2,,,2.5,,1", "水沢,20261230,1,複勝,2,,,---,,1"]);
    expect(races.get("202636123001")).toEqual([
      [1, null, 3, null, null, null],
      [2, 2.5, 1, null, null, null],
    ]);
  });
  it("馬番の順に並べ、単勝の人気だけを残す(複勝の人気は使わない)", async () => {
    const { races } = await parse(["水沢,20261230,1,複勝,3,,,1.5,2.0,9", "水沢,20261230,1,単勝,3,,,5.0,,2", "水沢,20261230,1,単勝,1,,,2.0,,1"]);
    expect(races.get("202636123001")).toEqual([
      [1, 2.0, 1, null, null, null],
      [3, 5.0, 2, 1.5, 2.0, null],
    ]);
  });
  it("単勝が 1 頭も読めないレースは、無いレースとして扱う", async () => {
    const { races } = await parse(["水沢,20261230,1,単勝,1,,,0.0,,", "水沢,20261230,1,複勝,1,,,0.0,0.0,"]);
    expect(races.size).toBe(0);
  });
  it("対応表に無い場の名前は読み飛ばして、名前を返す", async () => {
    const r = await parse(["札幌,20261230,1,単勝,1,,,2.0,,1", "帯広ば,20261230,1,単勝,1,,,2.0,,1"]);
    expect(r.races.size).toBe(0);
    expect(r.unknownVenues).toEqual(["札幌"]);
  });
  it("方式 0(無圧縮)の ZIP も読める", async () => {
    const zip = zipOf("20261230_odds.csv", narCsv(["水沢,20261230,1,単勝,1,,,2.0,,1"]), 0);
    expect((await parseNarOddsZip(zip, DATE)).races.size).toBe(1);
  });
});

describe("壊れたファイル", () => {
  const kindOf = async (bytes: Uint8Array, options?: Parameters<typeof parseNarOddsZip>[2]): Promise<string> => {
    try {
      await parseNarOddsZip(bytes, DATE, options);
      return "ok";
    } catch (error) {
      return error instanceof NarOddsZipError ? error.kind : "other";
    }
  };
  it("ZIP でない・途中で切れた・CSV が無い → bad-zip", async () => {
    expect(await kindOf(new TextEncoder().encode("<html>maintenance</html>"))).toBe("bad-zip");
    expect(await kindOf(SAMPLE.subarray(0, 200))).toBe("bad-zip");
    expect(await kindOf(zipOf("note.txt", "x"))).toBe("bad-zip");
  });
  it("展開の大きさの上限を超える → too-large", async () => {
    expect(await kindOf(SAMPLE, { maxInflatedBytes: 100 })).toBe("too-large");
  });
  it("見出しの大きさが偽り(小さい)でも、展開しながら上限で打ち切る → too-large", async () => {
    const zip = zipOf("a.csv", narCsv(Array.from({ length: 100 }, () => "水沢,20261230,1,単勝,1,,,2.0,,1")));
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const central = view.getUint32(zip.byteLength - 22 + 16, true);
    view.setUint32(central + 24, 10, true); // 中央ディレクトリの展開後の大きさ
    expect(await kindOf(zip, { maxInflatedBytes: 1000 })).toBe("too-large");
  });
  it("列の見出しが違う → bad-csv", async () => {
    expect(await kindOf(zipOf("a.csv", narCsv(["x"], "別の,見出し")))).toBe("bad-csv");
  });
});
