/**
 * 新モデルの前向きの記録(Issue #827)の表示モデル。取得の状態と応答から、画面に出す文字列までを作る純関数。DOM に触れない。
 *
 * **画面の言葉は「記述」「点推定」「信頼系列」だけ**。判定の言葉(「有意」「効い」「勝て」「優位」「合格」「勝ち越し」など)は出さない
 * (`test/client-model-forward.test.ts` が、どの状態の描画にも出ないことを固定する)。
 *  - 回収率 R: 比(1.0 = 100%)を % の小数 1 桁。信頼系列の下限は 0 未満もあり得て、切り詰めずにそのまま出す。
 *  - ΔLL5: 単位なしの小数 3 桁。
 *  - 信頼系列が無い(`ci` が null)ときは、区間が無いことが分かる文にする(開催日数が足りないなら、あと何日の条件も)。値が null は「—」。
 *  - 一覧は日付・発走の降順(発走が空の行は、同じ日の最後)。理由の文字列は相手から来るので、表示は文字列の子(textContent)だけで、HTML としては扱わない。
 */
import type { ApiFailure } from "./api";
import type { ForwardData, ForwardInterval, ForwardRace, ForwardRaceState, ForwardSummary, ForwardUnavailableReason } from "./api-model-forward";

export type ForwardLoadState = { readonly kind: "loading" } | { readonly kind: "error"; readonly message: string } | { readonly kind: "ready"; readonly data: ForwardData };

export const FORWARD_HEADING = "新モデルの前向きの記録";
export const FORWARD_NOTE = "記述です。累計は新モデルの Worker が数えた値で、探索側の記録と食い違うときは探索側が正です。";

/** 取得の失敗の固定の文言(サーバの文面は含めない)。 */
export function forwardFailureMessage(_failure: ApiFailure): string {
  return "新モデルの記録を取得できませんでした。少し待ってから、ページを再読み込みしてください。(上の検証の表示には影響しません)";
}

const UNAVAILABLE_LABELS: Readonly<Record<ForwardUnavailableReason, string>> = {
  no_binding: "この構成では新モデルの Worker につながっていません",
  timeout: "時間切れでした",
  http: "相手が正常な応答を返しませんでした",
  bad_shape: "応答の形が想定と違いました",
  error: "通信に失敗しました",
};

const STATE_LABELS: Readonly<Record<Exclude<ForwardRaceState, "settled">, string>> = {
  pending: "払戻待ち",
  excluded: "除いた",
  dropped: "数えなかった",
  awaiting_result: "結果待ち",
};

export interface ForwardRow {
  readonly label: string;
  readonly value: string;
}

export interface ForwardMetric {
  readonly label: string;
  readonly point: string;
  readonly interval: string;
}

export interface ForwardRaceRow {
  readonly raceId: string;
  readonly date: string;
  readonly start: string;
  readonly state: string;
  readonly reason: string;
  readonly bets: string;
  readonly stake: string;
  readonly ret: string;
}

export type ForwardRacesView =
  | { readonly kind: "hidden" }
  | { readonly kind: "unavailable"; readonly text: string }
  | { readonly kind: "empty"; readonly text: string }
  | { readonly kind: "rows"; readonly rows: readonly ForwardRaceRow[] };

export interface ForwardView {
  readonly heading: string;
  readonly state: "loading" | "error" | "unavailable" | "ready";
  /** 取得中・失敗・読めないときの文。 */
  readonly message: string | null;
  readonly period: string | null;
  readonly rows: readonly ForwardRow[];
  readonly metrics: readonly ForwardMetric[];
  readonly breakdowns: readonly { readonly heading: string; readonly rows: readonly ForwardRow[] }[];
  readonly unreadNotice: string | null;
  readonly races: ForwardRacesView;
  readonly note: string;
}

const yen = (n: number): string => `${n.toLocaleString("en-US")}円`;

/** 小数の固定桁。丸めて 0 になる負の値の「-0.0」は「0.0」にする。 */
function fixed(v: number, digits: number): string {
  const s = v.toFixed(digits);
  return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
}

const percent = (v: number): string => `${fixed(v * 100, 1)}%`;
const levelText = (level: number): string => `${fixed(level * 100, 1).replace(/\.0$/, "")}%`;

function metric(label: string, value: number | null, ci: ForwardInterval | null, level: number, daysShort: { readonly need: number; readonly now: number } | null, fmt: (v: number) => string): ForwardMetric {
  const point = value === null ? "—" : fmt(value);
  const interval =
    ci !== null
      ? `信頼系列(${levelText(level)}): [${fmt(ci[0])}, ${fmt(ci[1])}]`
      : daysShort !== null
        ? `信頼系列は開催日が ${daysShort.need} 日に届いてから出ます(いま ${daysShort.now} 日)`
        : "信頼系列はまだ出せません";
  return { label, point, interval };
}

function countRows(counts: Readonly<Record<string, number>>): ForwardRow[] {
  return Object.entries(counts).map(([reason, n]) => ({ label: reason, value: `${n} 件` }));
}

function raceRow(r: ForwardRace): ForwardRaceRow {
  const state = r.state === "settled" ? (r.hit === true ? "的中" : "外れ") : STATE_LABELS[r.state];
  return {
    raceId: r.race_id,
    date: r.date,
    start: r.start === "" ? "—" : r.start,
    state,
    reason: r.reason ?? "",
    bets: r.bets.length === 0 ? "—" : r.bets.join(", "),
    stake: r.stake === null ? "—" : yen(r.stake),
    ret: r.ret === null ? "—" : yen(r.ret),
  };
}

/** 日付・発走の降順。発走が空の行は同じ日の最後。同じなら race_id の降順。 */
function compareRaces(a: ForwardRace, b: ForwardRace): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  if (a.start !== b.start) {
    if (a.start === "") return 1;
    if (b.start === "") return -1;
    return a.start < b.start ? 1 : -1;
  }
  return a.race_id < b.race_id ? 1 : a.race_id > b.race_id ? -1 : 0;
}

function summaryParts(s: ForwardSummary): Pick<ForwardView, "period" | "rows" | "metrics" | "breakdowns" | "unreadNotice"> {
  const period = s.last_date === null ? `${s.since} から(数えたレースはまだありません)` : `${s.since} 〜 ${s.last_date}`;
  const short = s.days < s.ci_from_days ? { need: s.ci_from_days, now: s.days } : null;
  const breakdowns = [
    { heading: "払戻待ち", rows: countRows(s.pending) },
    { heading: "除いた", rows: countRows(s.excluded) },
    { heading: "数えなかった", rows: countRows(s.dropped) },
  ].filter((b) => b.rows.length > 0);
  return {
    period,
    rows: [
      { label: "数えたレース / 目標", value: `${s.usable} / ${s.n_target}` },
      { label: "開催日数", value: `${s.days} 日` },
      { label: "買ったレース", value: `${s.races_bet}` },
      { label: "点数", value: `${s.bets}` },
      { label: "賭け金", value: yen(s.stake) },
      { label: "払戻", value: yen(s.ret) },
    ],
    metrics: [
      metric("回収率(点推定)", s.R.value, s.R.ci, s.R.level, short, percent),
      metric("ΔLL5(点推定)", s.dLL5.value, s.dLL5.ci, s.dLL5.level, short, (v) => fixed(v, 3)),
    ],
    breakdowns,
    unreadNotice: s.unread > 0 ? `結果の読み込みが途中です(${s.unread} レース)。開き直すと進みます` : null,
  };
}

const EMPTY_PARTS = { period: null, rows: [], metrics: [], breakdowns: [], unreadNotice: null } as const;

export function buildForwardView(load: ForwardLoadState): ForwardView {
  const base = { heading: FORWARD_HEADING, note: FORWARD_NOTE, ...EMPTY_PARTS, races: { kind: "hidden" } as ForwardRacesView };
  if (load.kind === "loading") return { ...base, state: "loading", message: "新モデルの記録を読み込み中…" };
  if (load.kind === "error") return { ...base, state: "error", message: load.message };
  const { summary, races } = load.data;
  if (summary.kind === "unavailable") return { ...base, state: "unavailable", message: `新モデルの記録は読めません(${UNAVAILABLE_LABELS[summary.reason]})。` };
  const racesView: ForwardRacesView =
    races.kind === "unavailable"
      ? { kind: "unavailable", text: `レースの一覧は読めませんでした(${UNAVAILABLE_LABELS[races.reason]})。` }
      : races.data.length === 0
        ? { kind: "empty", text: "まだレースはありません。" }
        : { kind: "rows", rows: [...races.data].sort(compareRaces).map(raceRow) };
  return { ...base, ...summaryParts(summary.data), state: "ready", message: null, races: racesView };
}
