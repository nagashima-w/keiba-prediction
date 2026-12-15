/**
 * JRA の出馬表の取得の失敗の語の扱い(Issue #874)。**純関数**: ネットワーク・D1・DO に触れない。
 * 前夜の試し読み(`race-day-jra-entries-probe.ts`)と、朝の本番の取得(`race-day-jra-entries.ts`)が、同じ分類・同じ日本語の説明を使う。
 *
 * ## 語
 * 取得口の失敗の語(`JraPageFailure`: `timeout` `network` `redirect` `too-large` `http-NNN` `param-error` `shape-mismatch` `race-mismatch`)に、段が足す語を加える。
 *  - `no-venues`: 開催の選択は読めたが、対象の日の開催(場)が見つからない。
 *  - `save-failed`: 詳細は読めたが、D1 に保存できなかった(朝の段だけ)。
 *  - `time-limit`: 取得の時間(15:00)までに、取りに行けなかった(朝の段だけ)。
 *  - `other`: 想定外の失敗、または知らない語・怪しい語(URL・改行・長すぎる語は、通知に出さずここに落とす)。
 *
 * ## 一時的と構造的({@link classifyJraFailure})
 * 一時的(`timeout` `network` `redirect` `http-5xx` `no-venues`)は、時間を置けば直る見込みがあるので、取り直してから知らせる。
 * 構造的(それ以外。`http-4xx` と `http-3xx` も含む)は、取り直しても同じ結果になる見込みなので、すぐ知らせて止める。
 */

/** どの本で失敗したか。`save` は D1 への保存(朝の段だけ)。 */
export type JraFailureStep = "venues" | "races" | "race" | "save";

export const JRA_FAILURE_STEP_LABEL: Readonly<Record<JraFailureStep, string>> = { venues: "開催の選択", races: "レースの選択", race: "出馬表の詳細", save: "保存" };

const FIXED_WORDS = new Set(["timeout", "network", "redirect", "too-large", "param-error", "shape-mismatch", "race-mismatch", "no-venues", "save-failed", "time-limit", "other"]);
const HTTP_WORD = /^http-\d{3}$/;

/** 通知に出してよい語だけを通す(固定の語と `http-NNN`)。それ以外は `other`。 */
export function sanitizeJraFailureWord(word: string): string {
  return FIXED_WORDS.has(word) || HTTP_WORD.test(word) ? word : "other";
}

/** 一時的(取り直す)か構造的(すぐ知らせて止める)か。 */
export function classifyJraFailure(word: string): "transient" | "structural" {
  const w = sanitizeJraFailureWord(word);
  if (w === "timeout" || w === "network" || w === "redirect" || w === "no-venues") {
    return "transient";
  }
  return HTTP_WORD.test(w) && w.startsWith("http-5") ? "transient" : "structural";
}

const FIXED_TEXT: Readonly<Record<string, string>> = {
  timeout: "JRA から時間内に応答がありませんでした",
  network: "JRA に接続できませんでした",
  redirect: "JRA が別のページへ転送しました",
  "too-large": "ページが想定より大きく、読み込みを止めました",
  "param-error": "JRA が取得に使う符号(パラメータ)を受け付けませんでした",
  "shape-mismatch": "ページの形が想定と違い、読み取れませんでした",
  "race-mismatch": "ページの日付・場・レース番号が、取りに行ったレースと合いませんでした",
  "no-venues": "開催の選択に、対象の日の開催が見つかりませんでした",
  "save-failed": "読めた出馬表を保存できませんでした",
  "time-limit": "取得の時間(15:00)までに取りに行けませんでした",
  other: "想定外の失敗が起きました",
};

const UNPUBLISHED_HINT = "まだ公開されていない可能性もあります。";

/**
 * 日本語の説明(語は括弧で添える)。「まだ公開されていない可能性もあります」は、`no-venues` と、レースの選択・詳細の `shape-mismatch` にだけ付ける
 * (開催の選択の `shape-mismatch` は、ページに開催の入口が 1 件も無い = 形の変化なので付けない)。断定はしない。
 */
export function describeJraFailure(word: string, step: JraFailureStep): string {
  const w = sanitizeJraFailureWord(word);
  const base = HTTP_WORD.test(w) ? `JRA がエラー(HTTP ${w.slice(5)})を返しました` : (FIXED_TEXT[w] ?? FIXED_TEXT["other"]!);
  const hint = w === "no-venues" || (w === "shape-mismatch" && (step === "races" || step === "race")) ? UNPUBLISHED_HINT : "";
  return `${base}(${w})。${hint}`;
}

/**
 * 通知の材料を積む口(通知の表の `putReady`。送るのは `NotifyStage`)。**webhook が無効なら渡さない(undefined)**: 段は何も積まない(前夜の試しは、JRA にも出ない)。
 * 同じキーの 2 回目は何もしない(1 日に高々 1 通)。キーは前夜の試し `jra-entries-probe`、朝の本番の取得 `jra-entries-morning`。
 */
export interface JraFailureNotifier {
  putReady(key: "jra-entries-probe" | "jra-entries-morning", payloadJson: string, nowMs: number): void;
}
