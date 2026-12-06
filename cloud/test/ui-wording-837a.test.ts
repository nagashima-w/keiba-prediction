import { describe, expect, it } from "vitest";
import { failureMessage } from "../client/api";
import { runFailureMessage } from "../client/api-run";
import { reportRunFailureMessage } from "../client/api-report";
import { settingsFailureMessage } from "../client/api-settings";
import { CARD_DESCRIPTIONS } from "../client/race";
import { trackingMessage } from "../client/tracker";
import { bulkDayCapText } from "../client/bulk";
import { buildMarketEdgesView } from "../src/market-edges-view";
import type { MarketEdgeMeta } from "../src/market-edge-repository";

/**
 * Issue #837(画面の日本語の文言の見直し。担当 A: 一覧・レース・狙い目・指標・共通の通信エラー)。
 * 通信の用語(Origin・リクエスト)を画面に出さないこと・単位をそろえること・比喩を使わないことを、文言の全文で固定する(言い換えを素通りさせない)。
 */

describe("通信エラーの文言(Issue #837): Origin・リクエストの語を画面に出さない", () => {
  it("api.ts の failureMessage: 送信元・指定・取得の向き", () => {
    expect(failureMessage({ kind: "origin-mismatch" })).toBe("操作の送信元を確認できませんでした。ページを再読み込みしてください。直らないときは、別のブラウザで開いてください。");
    expect(failureMessage({ kind: "bad-request" })).toBe("指定が正しくありません(日付または区分を確認してください)。");
    expect(failureMessage({ kind: "netkeiba-unavailable", reason: "busy" })).toBe("netkeiba からの取得が混み合っています。少し待ってから「更新」してください。");
  });

  it("api-run.ts の runFailureMessage", () => {
    expect(runFailureMessage({ kind: "origin-mismatch" })).toBe("起動の操作の送信元を確認できませんでした。ページを再読み込みしてください。直らないときは、別のブラウザで開いてください。");
    expect(runFailureMessage({ kind: "bad-request" })).toBe("起動の指定が正しくありません(日付とレースを確認してください)。");
  });

  it("api-settings.ts: 同じ文(送信元)を同じ言い方にする。入力が残る案内はそのまま", () => {
    expect(settingsFailureMessage({ kind: "origin-mismatch" }, "save")).toBe(
      "設定を保存できませんでした。操作の送信元を確認できませんでした。入力した内容は残っています。ページを再読み込みすると失われるので、控えてから再読み込みしてください。直らないときは、別のブラウザで開いてください。",
    );
  });

  it("api-report.ts の reportRunFailureMessage(日報の作成): Origin を出さない", () => {
    const m = reportRunFailureMessage({ kind: "origin-mismatch" });
    expect(m).toBe("日報の作成の操作の送信元を確認できませんでした。ページを再読み込みしてください。");
    expect(m).not.toContain("Origin");
  });
});

describe("一覧の一括実行の上限の文(Issue #837): 単位は件(予約の行を数える)", () => {
  it("単位を添える", () => {
    expect(bulkDayCapText({ limit: 100, used: 99, needed: 2 })).toBe("この開催日に受け付けられる上限(100 件)を超えるため、何も予約していません(現在 99 件・追加で必要 2 件)。");
  });
});

describe("レース画面の説明(Issue #837)", () => {
  it("事前分析の説明: 『発走前に』と時刻に読めない書き方にする", () => {
    expect(CARD_DESCRIPTIONS.morning).toContain("戦績・調教・騎手の成績は、発走前の分析で使い回します。分析の履歴には残しません。");
  });
  it("発走前の説明: キーが無いときは統計のみ(『間』は一時的な状態の言い方)", () => {
    expect(CARD_DESCRIPTIONS.pre_race).toContain("キーが無いときは統計のみです。");
    expect(CARD_DESCRIPTIONS.pre_race).not.toContain("キーが無い間");
  });
  it("追跡の停止の注記: 括弧の中が理由として読める", () => {
    expect(trackingMessage("timeout")).toBe("状態の自動更新を止めました(5分たったため)。「状態を更新」で再開できます。");
    expect(trackingMessage("failures")).toBe("状態の自動更新を止めました(通信に失敗したため)。「状態を更新」で再開できます。");
  });
});

describe("騎手・調教師の指標の注記(Issue #837)", () => {
  const META: MarketEdgeMeta = { computedOn: "2026-11-16", windowFrom: "2024-11-17", windowTo: "2026-11-15", coef: [2.857, 0.922, -0.556], converged: true, iterations: 6, races: 7718, horses: 105316 };
  it("計算前の注記: 『値』の語を使わず、この一覧が参考であると主語を置く", () => {
    const v = buildMarketEdgesView("jockey", [], null);
    expect(v.note).toBe("まだ計算していません。毎晩の計算(JST 3:00 以降)が終わると、ここに一覧が出ます。この一覧は参考(確かめ中)で、分析(LLM・配分)には使いません。");
  });
  it("計算後の注記: 2 文に分け、使っていないことを残す", () => {
    const v = buildMarketEdgesView("jockey", [], META);
    expect(v.note.startsWith("この一覧は参考(確かめ中)です。時期を分けて確かめた値ではありません。分析(LLM・配分)にも使っていません。")).toBe(true);
  });
});
