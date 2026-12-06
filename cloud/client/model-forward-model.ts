/**
 * 新モデルの前向きの記録(Issue #827)の表示モデル。取得の状態と応答から、画面に出す文字列までを作る純関数。DOM に触れない。
 *
 * **画面の言葉は「記述」「点推定」「信頼系列」だけ**。判定の言葉(「有意」「効い」「勝て」「優位」「合格」「勝ち越し」など)は出さない
 * (`test/client-model-forward.test.ts` が、どの状態の描画にも出ないことを固定する)。
 *  - 回収率 R: 比(1.0 = 100%)を % の小数 1 桁。信頼系列の下限は 0 未満もあり得て、切り詰めずにそのまま出す。
 *  - ΔLL5: 単位なしの小数 3 桁。
 *  - 信頼系列が無い(`ci` が null)ときは、区間が無いことが分かる文にする(開催日数が足りないなら、あと何日の条件も)。値が null は「—」。
 *  - 一覧(Issue #831): 日付の新しい順に日でまとめ、日の中を競馬場(race_id の場コード 5〜6 桁目の昇順。発走は当てにならないので使わない)でまとめ、場の中は R の昇順。
 *    最新の日(表示するレースのある日の中で最新)だけ開く。初期は買い目(bets)が 1 件以上のレースだけ(A)。見出しの小計は、その日・その場の**全レース**から出す(A の切り替えに依らない)。
 *    理由の文字列は相手から来るので、表示は文字列の子(textContent)だけで、HTML としては扱わない。
 */
import type { ApiFailure } from "./api";
import { buildHash } from "./route";
import type { ForwardData, ForwardInterval, ForwardRace, ForwardRaceState, ForwardSummary, ForwardUnavailableReason } from "./api-model-forward";

export type ForwardLoadState = { readonly kind: "loading" } | { readonly kind: "error"; readonly message: string } | { readonly kind: "ready"; readonly data: ForwardData };

export const FORWARD_HEADING = "新モデルの前向きの記録";
export const FORWARD_NOTE = "この節の数は、新モデルの側で集計した記録をそのまま出したもので、成績の良し悪しを判定するものではありません。探索の側の記録と食い違うときは、探索の側の記録を正しい値とします。";

/** 取得の失敗の固定の文言(サーバの文面は含めない)。 */
export function forwardFailureMessage(_failure: ApiFailure): string {
  return "新モデルの記録を取得できませんでした。少し待ってから、ページを再読み込みしてください。(上の検証の表示には影響しません)";
}

const UNAVAILABLE_LABELS: Readonly<Record<ForwardUnavailableReason, string>> = {
  no_binding: "この環境では、新モデルの記録の取得先につながっていません",
  timeout: "応答が時間内に返りませんでした",
  http: "新モデル側が正常な応答を返しませんでした",
  bad_shape: "応答の形式が想定と違いました",
  error: "通信に失敗しました",
};

const STATE_LABELS: Readonly<Record<Exclude<ForwardRaceState, "settled">, string>> = {
  pending: "払戻待ち",
  excluded: "集計から除いた",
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

/** 一覧の 1 行(レース 1 件)。 */
export interface ForwardRaceRow {
  readonly raceId: string;
  /** レース画面へのリンク(`buildHash`。新モデルの記録は中央のレースだけ)。 */
  readonly href: string;
  readonly venue: string;
  readonly number: string;
  /** リンクの文字。レース名、無ければ「競馬場 R」、それも無ければ「—」。 */
  readonly label: string;
  readonly start: string;
  readonly state: string;
  readonly reason: string;
  readonly bets: string;
  readonly stake: string;
  readonly ret: string;
}

export interface ForwardVenueGroup {
  /** 開閉の鍵(`v:<日付>:<場コード>`)。 */
  readonly key: string;
  readonly venue: string;
  readonly open: boolean;
  readonly subtotal: string;
  readonly rows: readonly ForwardRaceRow[];
}

export interface ForwardDayGroup {
  /** 開閉の鍵(`d:<日付>`)。 */
  readonly key: string;
  readonly date: string;
  readonly open: boolean;
  readonly subtotal: string;
  readonly venues: readonly ForwardVenueGroup[];
}

/** 一覧の画面の状態(メモリだけ。Issue #831)。`toggled` は、初期の開閉から反転させた鍵。 */
export interface ForwardUi {
  readonly showAll: boolean;
  readonly toggled: ReadonlySet<string>;
}
export const DEFAULT_FORWARD_UI: ForwardUi = { showAll: false, toggled: new Set() };

export type ForwardRacesView =
  | { readonly kind: "hidden" }
  | { readonly kind: "unavailable"; readonly text: string }
  | { readonly kind: "empty"; readonly text: string }
  | {
      readonly kind: "groups";
      readonly showAll: boolean;
      /** 切り替えのボタンの文言(全表示でないときは全件数つき)。 */
      readonly toggleLabel: string;
      /** 表示するレースが 0 件のときの 1 行。それ以外は null。 */
      readonly emptyNote: string | null;
      readonly days: readonly ForwardDayGroup[];
    };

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
        ? `信頼系列は、開催日数が ${daysShort.need} 日に届いてから出ます(いま ${daysShort.now} 日)`
        : "信頼系列はまだ出せません";
  return { label, point, interval };
}

function countRows(counts: Readonly<Record<string, number>>): ForwardRow[] {
  return Object.entries(counts).map(([reason, n]) => ({ label: reason, value: `${n} 件` }));
}

const dash = "—";

/** 新モデルが結果待ち(awaiting_result)の理由で言い分ける 2 つの語(それ以外の理由・null は「結果待ち」)。 */
const REASON_UNREAD = "結果の読み込み待ち";
const REASON_NO_RESULT = "結果が無い";

/** 状態の語。結果待ちだけ、新モデルの理由で「結果の読み込み待ち」「結果なし(数えない)」「結果待ち」に分ける。 */
function stateLabel(r: ForwardRace): string {
  if (r.state === "settled") return r.hit === true ? "的中" : "外れ";
  if (r.state === "awaiting_result") return r.reason === REASON_UNREAD ? "結果の読み込み待ち" : r.reason === REASON_NO_RESULT ? "結果なし(数えない)" : STATE_LABELS.awaiting_result;
  return STATE_LABELS[r.state];
}

function raceRow(r: ForwardRace): ForwardRaceRow {
  const state = stateLabel(r);
  const venue = r.venue_name ?? dash;
  const number = r.race_number === null ? dash : String(r.race_number);
  const fallback = r.venue_name !== null && r.race_number !== null ? `${r.venue_name} ${r.race_number}R` : r.venue_name ?? (r.race_number !== null ? `${r.race_number}R` : dash);
  return {
    raceId: r.race_id,
    href: buildHash({ date: r.date.replace(/-/g, ""), venue: "central", race: r.race_id }),
    venue,
    number,
    label: r.race_name ?? fallback,
    start: r.start === "" ? dash : r.start,
    state,
    // 結果待ちの理由は状態の語に反映し(`stateLabel`)、理由の欄は「—」にする(ほかの状態は理由を出す)。
    reason: r.state === "awaiting_result" ? dash : (r.reason ?? ""),
    bets: r.bets.length === 0 ? dash : r.bets.join(", "),
    stake: r.stake === null ? dash : yen(r.stake),
    ret: r.ret === null ? dash : yen(r.ret),
  };
}

/** 小計の文。買ったレース = bets が 1 件以上。賭け金・払戻は null を数えない(数えるものが無ければ「—」)。読み込み待ちは、状態が awaiting_result のうち理由が「結果が無い」でないものの数。 */
function subtotalText(races: readonly ForwardRace[]): string {
  const bought = races.filter((r) => r.bets.length >= 1).length;
  const sum = (pick: (r: ForwardRace) => number | null): string => {
    const vals = races.map(pick).filter((v): v is number => v !== null);
    return vals.length === 0 ? dash : yen(vals.reduce((a, b) => a + b, 0));
  };
  const waiting = races.filter((r) => r.state === "awaiting_result" && r.reason !== REASON_NO_RESULT).length;
  return `買ったレース ${bought} / 賭け金 ${sum((r) => r.stake)} / 払戻 ${sum((r) => r.ret)} / 読み込み待ち ${waiting}`;
}

const venueCode = (raceId: string): string => raceId.slice(4, 6);

function groupRaces(all: readonly ForwardRace[], ui: ForwardUi): Extract<ForwardRacesView, { kind: "groups" }> {
  const shown = ui.showAll ? all : all.filter((r) => r.bets.length >= 1);
  const dates = [...new Set(shown.map((r) => r.date))].sort().reverse();
  const flip = (key: string, initial: boolean): boolean => (ui.toggled.has(key) ? !initial : initial);
  const days: ForwardDayGroup[] = dates.map((date, i) => {
    const codes = [...new Set(shown.filter((r) => r.date === date).map((r) => venueCode(r.race_id)))].sort();
    const venues: ForwardVenueGroup[] = codes.map((code) => {
      const key = `v:${date}:${code}`;
      const rows = shown.filter((r) => r.date === date && venueCode(r.race_id) === code).sort((a, b) => (a.race_number ?? 0) - (b.race_number ?? 0) || (a.race_id < b.race_id ? -1 : 1));
      const everyRace = all.filter((r) => r.date === date && venueCode(r.race_id) === code);
      return { key, venue: rows[0]!.venue_name ?? dash, open: flip(key, true), subtotal: subtotalText(everyRace), rows: rows.map(raceRow) };
    });
    const key = `d:${date}`;
    return { key, date, open: flip(key, i === 0), subtotal: subtotalText(all.filter((r) => r.date === date)), venues };
  });
  return {
    kind: "groups",
    showAll: ui.showAll,
    toggleLabel: ui.showAll ? "買い目のあるレースだけ表示" : `全レースを表示(${all.length} レース)`,
    emptyNote: shown.length === 0 ? "買い目のあるレースはまだありません。" : null,
    days,
  };
}

function summaryParts(s: ForwardSummary): Pick<ForwardView, "period" | "rows" | "metrics" | "breakdowns" | "unreadNotice"> {
  const period = s.last_date === null ? `${s.since} から(数えたレースはまだありません)` : `${s.since} 〜 ${s.last_date}`;
  const short = s.days < s.ci_from_days ? { need: s.ci_from_days, now: s.days } : null;
  const breakdowns = [
    { heading: "払戻待ち", rows: countRows(s.pending) },
    { heading: "集計から除いた", rows: countRows(s.excluded) },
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
    unreadNotice: s.unread > 0 ? `結果の読み込みが途中です(${s.unread} レース)。画面を開き直すと続きを読み込みます。` : null,
  };
}

const EMPTY_PARTS = { period: null, rows: [], metrics: [], breakdowns: [], unreadNotice: null } as const;

export function buildForwardView(load: ForwardLoadState, ui: ForwardUi = DEFAULT_FORWARD_UI): ForwardView {
  const base = { heading: FORWARD_HEADING, note: FORWARD_NOTE, ...EMPTY_PARTS, races: { kind: "hidden" } as ForwardRacesView };
  if (load.kind === "loading") return { ...base, state: "loading", message: "新モデルの記録を読み込み中…" };
  if (load.kind === "error") return { ...base, state: "error", message: load.message };
  const { summary, races } = load.data;
  if (summary.kind === "unavailable") return { ...base, state: "unavailable", message: `新モデルの記録を取得できませんでした(${UNAVAILABLE_LABELS[summary.reason]})。` };
  const racesView: ForwardRacesView =
    races.kind === "unavailable"
      ? { kind: "unavailable", text: `レースの一覧を取得できませんでした(${UNAVAILABLE_LABELS[races.reason]})。` }
      : races.data.length === 0
        ? { kind: "empty", text: "まだレースはありません。" }
        : groupRaces(races.data, ui);
  return { ...base, ...summaryParts(summary.data), state: "ready", message: null, races: racesView };
}
