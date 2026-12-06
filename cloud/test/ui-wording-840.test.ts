import { describe, expect, it } from "vitest";
import { buildSettingsModel, draftFromSettings, type FieldModel } from "../client/settings-form";
import { settingsFailureMessage } from "../client/api-settings";
import { PREVIEW_FAILURE_TEXT } from "../client/api-prompt-preview";
import { BABA_HEADING, DEVELOPMENT_HEADING, MODEL_NONE_TEXT, NO_ALLOCATION_NOTE, UNSET_ALLOCATION_NOTE, UNSET_ALLOCATION_NOTE_VIEWER, courseFitLinesOf } from "../client/result";
import { buildLlmUsage } from "../client/llm-usage";
import { DEFAULT_CLOUD_SETTINGS } from "../src/settings";
import { LLM_NOTE_NO_KEY, LLM_NOTE_UNKNOWN_FALLBACK } from "../src/llm-run";
import { MODEL_BUY_NOTE } from "../src/model-result";
import { WIN_ODDS_NOTE } from "../src/win-odds-format";
import { PLACE_ODDS_NOTE } from "../src/place-odds-format";

/**
 * Issue #840(画面の日本語の文言の見直し。担当 B: 分析の結果・設定)。
 * (1) 分析の主体の呼び方は「LLM」にそろえる(「AI」を画面に出さない。API キー・モデル名は別)。
 * (2) 券種名は「3連複」「3連単」(算用数字)にそろえる。
 * (3) 比喩の「効く」を画面に出さない(「反映されます」「有効です」)。
 * (4) 設定の文言から内部の語(exe・クリップ幅・A/B・リクエスト・UTF-16・フラグ)を出さない。
 * 個別の文言は各テストの全文で固定し、ここでは文言の方針(語の有無)を、全項目に対して固定する。
 */

const text = (f: FieldModel): string => [f.label, f.help ?? "", ...(f.options ?? []).map((o) => o.label)].join("\n");

function allSettingsText(): string {
  const m = buildSettingsModel({
    load: { kind: "ready", source: "d1" },
    draft: draftFromSettings(DEFAULT_CLOUD_SETTINGS),
    errors: {},
    save: { kind: "idle" },
    previewOpen: true,
    previewFetch: { kind: "ready", preview: { text: "x", clamped: false, promptVersion: "v" } },
    sectionOpen: { funds: true, odds: true, llm: true, advanced: true },
  });
  const weightFields = m.weights === null ? [] : m.weights.groups.flatMap((g) => g.fields);
  return [
    ...m.fields.map(text),
    ...weightFields.map(text),
    ...m.sections.flatMap((s) => [s.heading, ...s.fields.map(text)]),
    ...(m.weights === null ? [] : [m.weights.heading, ...m.weights.help]),
    ...(m.preview === null ? [] : [m.preview.toggleLabel, ...m.preview.notes]),
  ].join("\n");
}

describe("設定の画面の文言の方針(Issue #840)", () => {
  const all = allSettingsText();

  it("前提: 項目・注記が実際に集まっている(空振りしない)", () => {
    expect(all.length).toBeGreaterThan(2000);
    expect(all).toContain("LLM");
    expect(all).toContain("3連複");
  });

  it("「効く」「効きます」「効果」の比喩は出さない(反映されます・有効です)", () => {
    expect(all).not.toMatch(/効き|効く/);
    expect(all).toContain("反映されます");
  });

  it("AI の語は出さない(LLM にそろえる)", () => {
    expect(all).not.toMatch(/(^|[^A-Za-z])AI([^A-Za-z]|$)/);
  });

  it("三連複・三連単の漢数字は出さない(3連複・3連単)", () => {
    expect(all).not.toMatch(/三連[複単]/);
    expect(all).toContain("3連単");
  });

  it("内部の語を出さない: exe・クリップ幅・A/B・リクエスト・UTF-16", () => {
    expect(all).not.toMatch(/exe|クリップ幅|A\/B|リクエスト|UTF-16/);
  });

  it("許容幅の選択肢は標準・広め。「夏負けフラグ」でなく「夏負け(該当の有無)」", () => {
    expect(all).toContain("標準(±10%、既定)");
    expect(all).toContain("広め(±15%)");
    expect(all).toContain("夏負け(該当の有無)");
    expect(all).not.toContain("夏負けフラグ");
  });

  it("3連複・3連単のオッズの注記は「頭数ぶん(最大18回)に分けて取得します」", () => {
    expect(all).toContain("地方競馬の3連複・3連単は、頭数ぶん(最大18回)に分けて取得します。");
  });
});

describe("プレビューの切り詰めの注記(Issue #840)", () => {
  it("UTF-16 の語を出さず、切った後の文字数を書く", () => {
    const m = buildSettingsModel({
      load: { kind: "ready", source: "d1" },
      draft: draftFromSettings(DEFAULT_CLOUD_SETTINGS),
      errors: {},
      save: { kind: "idle" },
      previewOpen: true,
      previewFetch: { kind: "ready", preview: { text: "x", clamped: true, promptVersion: "v" } },
    });
    const notes = m.preview!.notes;
    expect(notes).toContain("追加指示が 2,000 文字を超えているため、先頭から 2,000 文字までに切った文面が送られます(このプレビューも切った後の文面です)。");
    expect(notes.join("\n")).not.toContain("UTF-16");
  });
});

describe("設定の通信エラーの文言(Issue #840)", () => {
  it("取得の通信の失敗・想定外の応答", () => {
    expect(settingsFailureMessage({ kind: "network" }, "load")).toBe(
      "設定を取得する通信に失敗しました。ログインの期限切れかもしれません。ページを再読み込みしてください。「再読込」を押してもう一度取得することもできます。",
    );
    expect(settingsFailureMessage({ kind: "unexpected", httpStatus: 418 } as never, "load")).toBe("設定の取得で、想定外の応答が返りました(HTTP 418)。少し待ってから「再読込」を押してください。");
  });

  it("保存の通信の失敗・更新済み・入力の拒否・想定外の応答", () => {
    expect(settingsFailureMessage({ kind: "network" }, "save")).toBe(
      "設定を保存する通信に失敗しました。ログインの期限切れかもしれません。入力した内容は残っているので、もう一度「保存」を押して再試行できます。",
    );
    expect(settingsFailureMessage({ kind: "bad-request", staleScreen: true } as never, "save")).toBe(
      "設定を保存できませんでした。保存しようとした項目が、すでに更新されています。入力した内容を控えてから、ページを再読み込みしてください。",
    );
    expect(settingsFailureMessage({ kind: "bad-request" } as never, "save")).toBe(
      "設定を保存できませんでした。入力が受け付けられませんでした(範囲外の値かもしれません)。入力した内容は残っているので、内容を確認してください。",
    );
    expect(settingsFailureMessage({ kind: "unexpected", httpStatus: 418 } as never, "save")).toBe(
      "設定の保存で、想定外の応答が返りました(HTTP 418)。保存できたかどうかは「再読込」で確かめられます(入力した内容は残っています)。",
    );
  });

  it("プレビューの取得の失敗", () => {
    expect(PREVIEW_FAILURE_TEXT).toBe("プレビューを取得できませんでした。通信の問題か、ログインの期限切れかもしれません。少し待ってから「入力中の内容を反映」を押してください。");
  });
});

describe("分析の結果の文言の方針(Issue #840)", () => {
  it("LLM の語にそろえる: 見出し・列名・使用状況・未使用の表示", () => {
    expect(BABA_HEADING).toBe("LLM に渡した当日の馬場(朝の計測値)");
    expect(DEVELOPMENT_HEADING).toBe("LLM の展開予想");
    expect(MODEL_NONE_TEXT).toBe("LLM 未使用(統計のみ)");
    expect(buildLlmUsage([{ ok: true, ms: 41_234, inputTokens: 15_001, outputTokens: 6_020, stopReason: "end_turn", model: "claude-sonnet-5-5", replayed: false, error: null }])!.summary).toBe("LLM の呼び出し: 1回・41秒・入力 15,001・出力(思考を含む) 6,020 トークン");
  });

  it("配分の未設定の注記に「クラウド版」「入れられます」を出さない", () => {
    expect(UNSET_ALLOCATION_NOTE).toBe("配分の提案は出ていません。「馬券用の総資金」と「1レースの上限」が未設定です(トップの「設定」で入力できます)。");
    expect(UNSET_ALLOCATION_NOTE_VIEWER).toBe("配分の提案は出ていません。「馬券用の総資金」と「1レースの上限」が未設定です。");
    expect(NO_ALLOCATION_NOTE).toBe("この分析には配分の記録がありません。");
  });

  it("コースの類似: 3着内に回の単位、回りが分からない過去走に走の単位", () => {
    const rec = { runs: 5, wins: 1, top3: 2, best: 1 };
    const lines = courseFitLinesOf({ same: rec, similar: { runs: 0, wins: 0, top3: 0, best: null }, unknownRing: 2 } as never)!;
    expect(lines.same).toBe("同じコース: 5走 1勝 3着内2回(最高1着)");
    expect(lines.ring).toBe("回りが分からない過去走: 2走");
  });

  it("LLM を使わなかった理由の固定文言", () => {
    expect(LLM_NOTE_NO_KEY).toBe("LLM の API キーが未登録のため、LLM を使わず統計のみで分析しました");
    expect(LLM_NOTE_UNKNOWN_FALLBACK).toBe("LLM を使えなかったため、3着内率をそのまま採用しました");
  });

  it("新モデルの買いの注記は敬体", () => {
    expect(MODEL_BUY_NOTE).toBe("買い(新モデル)は、発走5分前の確定の計算での判定です(単勝100円の前提)。それより前は判定前です。");
  });

  it("単勝・複勝の想定の注記: 払戻率を3着内率(から推定した勝率)で割る向きに書く。AI の語を出さない", () => {
    expect(WIN_ODDS_NOTE).toContain("払戻率80%(地方も80%と仮定した概算)を、3着内率から推定した勝率で割った目安です。LLMが勝率を直接判断した値ではありません。");
    expect(PLACE_ODDS_NOTE).toContain("払戻率80%(地方も80%と仮定した概算)を、3着内率(出走5〜7頭のレースは複勝が2着までなので2着内率)で割った目安です。LLMが直接判断した値ではありません。");
    expect(`${WIN_ODDS_NOTE}${PLACE_ODDS_NOTE}`).not.toMatch(/AI/);
  });
});
