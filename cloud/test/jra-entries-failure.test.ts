import { describe, expect, it } from "vitest";

import { buildJraEntriesFailureEmbed } from "../src/notify-embeds";
import { classifyJraFailure, describeJraFailure, JRA_FAILURE_STEP_LABEL, sanitizeJraFailureWord } from "../src/jra-entries-failure";

/**
 * Issue #874: JRA の出馬表の取得の失敗の語を、(1) 一時的/構造的に分け、(2) 日本語の説明にし、(3) Discord の embed にする。
 * 前夜の試しと朝の本番の段が同じ部品を使う。
 */

describe("classifyJraFailure: 一時的(取り直す)と構造的(すぐ知らせて止める)", () => {
  it.each([
    ["timeout", "transient"],
    ["network", "transient"],
    ["redirect", "transient"],
    ["http-500", "transient"],
    ["http-503", "transient"],
    ["http-599", "transient"],
    ["no-venues", "transient"],
    ["shape-mismatch", "structural"],
    ["race-mismatch", "structural"],
    ["param-error", "structural"],
    ["too-large", "structural"],
    ["http-400", "structural"],
    ["http-403", "structural"],
    ["http-404", "structural"],
    ["http-429", "structural"],
    ["http-301", "structural"],
    ["save-failed", "structural"],
    ["time-limit", "structural"],
    ["other", "structural"],
    ["想定外の語", "structural"],
  ])("%s は %s", (word, expected) => {
    expect(classifyJraFailure(word)).toBe(expected);
  });
});

describe("sanitizeJraFailureWord: 知らない語・怪しい語は other に落とす", () => {
  it("既知の語はそのまま", () => {
    expect(sanitizeJraFailureWord("race-mismatch")).toBe("race-mismatch");
    expect(sanitizeJraFailureWord("http-503")).toBe("http-503");
  });
  it("URL・改行・長すぎる語は other", () => {
    expect(sanitizeJraFailureWord("https://www.jra.go.jp/secret")).toBe("other");
    expect(sanitizeJraFailureWord("http-5\n03")).toBe("other");
    expect(sanitizeJraFailureWord("a".repeat(100))).toBe("other");
    expect(sanitizeJraFailureWord("")).toBe("other");
  });
});

describe("describeJraFailure: 日本語の説明を主にし、語は括弧で添える", () => {
  it("race-mismatch は日本語の説明のあとに (race-mismatch) が付く", () => {
    const text = describeJraFailure("race-mismatch", "race");
    expect(text).toContain("日付・場・レース番号");
    expect(text).toContain("(race-mismatch)");
    expect(text.indexOf("日付")).toBeLessThan(text.indexOf("race-mismatch"));
  });
  it("no-venues と、レースの選択・詳細の shape-mismatch には「まだ公開されていない可能性もあります」を付ける", () => {
    expect(describeJraFailure("no-venues", "venues")).toContain("まだ公開されていない可能性もあります");
    expect(describeJraFailure("shape-mismatch", "races")).toContain("まだ公開されていない可能性もあります");
    expect(describeJraFailure("shape-mismatch", "race")).toContain("まだ公開されていない可能性もあります");
  });
  it("開催の選択の shape-mismatch(ページに開催の入口が 1 件も無い)と、ほかの語には付けない(形の変化を未公開と言わない)", () => {
    expect(describeJraFailure("shape-mismatch", "venues")).not.toContain("まだ公開");
    expect(describeJraFailure("race-mismatch", "race")).not.toContain("まだ公開");
    expect(describeJraFailure("timeout", "races")).not.toContain("まだ公開");
  });
  it("http-NNN は番号を出す。語として怪しいものは other の説明になる", () => {
    expect(describeJraFailure("http-503", "venues")).toContain("503");
    expect(describeJraFailure("https://x.invalid/", "venues")).toContain("(other)");
    expect(describeJraFailure("https://x.invalid/", "venues")).not.toContain("x.invalid");
  });
  it("ステップの名前は日本語(venues・races・race・save)", () => {
    expect(JRA_FAILURE_STEP_LABEL).toEqual({ venues: "開催の選択", races: "レースの選択", race: "出馬表の詳細", save: "保存" });
  });
});

describe("buildJraEntriesFailureEmbed", () => {
  it("前夜: 日付・曜日・日本語の説明・失敗の語(括弧)が入り、URL は入らない", () => {
    const embed = buildJraEntriesFailureEmbed({ kaisaiDate: "20261219", phase: "eve", items: [{ venue: "06", step: "race", word: "race-mismatch" }] });
    const text = JSON.stringify(embed);
    expect(embed.title).toContain("12/19(土)");
    expect(embed.title).toContain("試し読み");
    expect(embed.description).toContain("【要確認】");
    expect(embed.description).toContain("前夜");
    expect(text).toContain("中山");
    expect(text).toContain("出馬表の詳細");
    expect(text).toContain("(race-mismatch)");
    expect(text).not.toMatch(/https?:/);
  });
  it("朝: 取りきれなかった場ごとに 1 項目。取り残しのレース数と、開催の選択の失敗(場なし)も載せる", () => {
    const embed = buildJraEntriesFailureEmbed({
      kaisaiDate: "20261219",
      phase: "morning",
      items: [
        { venue: "06", step: "race", word: "race-mismatch", left: 12 },
        { venue: "09", step: "races", word: "shape-mismatch" },
        { step: "venues", word: "no-venues" },
      ],
    });
    expect(embed.title).toContain("取得できませんでした");
    expect(embed.description).toContain("本日");
    expect(embed.description).toContain("初めて出る馬の血統などが発走前に入らず、それを使う画面(新モデルの印)の材料が欠けることがあります。");
    expect(JSON.stringify(embed)).not.toContain("影響しません"); // 言い切らない(新モデルの画面は horse_profiles を発走前に読む)
    expect(embed.fields).toHaveLength(3);
    const text = JSON.stringify(embed.fields);
    expect(text).toContain("中山");
    expect(text).toContain("阪神");
    expect(text).toContain("取り残し 12 レース");
    expect(text).toContain("全体");
  });
  it("項目が多くても Discord の上限に収まる(fitEmbed)", () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ venue: String((i % 10) + 1).padStart(2, "0"), step: "race" as const, word: "race-mismatch", left: i }));
    const embed = buildJraEntriesFailureEmbed({ kaisaiDate: "20261219", phase: "morning", items });
    expect((embed.fields ?? []).length).toBeLessThanOrEqual(25);
    expect(JSON.stringify(embed).length).toBeLessThan(6000);
  });
  it("知らない場コードは数字 2 桁以外なら載せない", () => {
    const embed = buildJraEntriesFailureEmbed({ kaisaiDate: "20261219", phase: "eve", items: [{ venue: "https://x", step: "venues", word: "timeout" }] });
    expect(JSON.stringify(embed)).not.toContain("https://x");
  });
});
