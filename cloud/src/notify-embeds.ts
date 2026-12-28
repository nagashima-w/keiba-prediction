/**
 * Discord の通知の embed を組み立てる(Issue #205〈#166-D〉)。**純関数**: DO・SQL・時計・送信を持たない。
 *
 *  - 分析の完了: core の `buildAnalysisEmbed` を流用する({@link buildAnalysisNotificationEmbed})。材料は、計算ステップの保存と同じ同期区間で、保存する `AnalysisRecord` から作る
 *    (馬名・コース・距離は `record.raceSnapshot` にある。D1 の要約には馬名もコースも無い。R2 に頼ると、R2 が使えないときに通知が劣化する)。LLM が効かなかったときは、固定の理由文を末尾に足す。
 *  - 失敗(赤)・手動スキップ(灰色): 理由ごとの**固定文だけ**を載せる(タスクのエラー文の生の値は載せない)。
 *  - 事前分析のまとめ: 中央は場ごとの field、地方は「地方 交流重賞」と「地方(事前分析済み)」の field。**上限(AC-D4)は {@link fitEmbed} が最後に保証する**。
 *  - 出馬表の見出しを読めなかったレースの通知(Issue #522): 件数と例を 1 つ({@link buildHeaderUnreadEmbed})。
 *
 * `fields` は core の `DiscordEmbed` に無い(title・description・color だけ)ので、ここで {@link CloudEmbed} として拡張する(core には触らない)。
 * `sendDiscordNotification` は `JSON.stringify` するだけなので、そのまま通る。
 *
 * **外から来た文字列の無害化(Issue #301)**: netkeiba 由来の会場名・レース名・馬名は、載せる前に `escapeDiscordMarkdown` を掛ける(マスクドリンクや書式が描画されないように)。
 * 掛けるのは**この層の組み立て**で、保存する材料・web 側には掛けない。core の `buildAnalysisEmbed` に渡す値は**生のまま**(core が自分で掛ける。二重に掛けない)。
 * こちらが書く固定文(失敗の理由・LLM の注記・ラベル)は対象外。
 */
import { buildAnalysisEmbed, truncate, type DiscordEmbed, type EmbedHorse, type EmbedRaceInfo } from "../../packages/core/src/notify/discord";
import { dropDanglingBackslash, escapeDiscordMarkdown } from "../../packages/core/src/notify/discord-escape";
import type { MarkRepairReport } from "@keiba/core/llm";
import { formatMarkRepair, MARK_REPAIRED_BADGE } from "../../packages/core/src/view/format";
import type { AnalysisAllocationMetaRecord, AnalysisAllocationRecord, AnalysisBetRecord, AnalysisRecord } from "../../packages/core/src/ev/analysis-store-types";
import type { SkipReasonCode } from "../../packages/core/src/ev/combo-bet-allocation";
import { isUsableOdds } from "../../packages/core/src/ev/allocation-primitives";
import { estimateFairWinOdds } from "../../packages/core/src/ev/win-odds-estimate";
import { parseComboOddsKey } from "../../packages/core/src/scraper/combo-odds-key";
import { isJpnGrade } from "../../packages/core/src/scraper/jpn-grade";
import { VENUE_BY_TRACK_CODE, venueNameFromRaceId } from "../../packages/core/src/analysis/venue-codes";
import { describeJraFailure, JRA_FAILURE_STEP_LABEL, type JraFailureStep } from "./jra-entries-failure";
import { formatYen } from "../../packages/core/src/view/verify-format";
import { isRecord } from "../../packages/core/src/common/guards";
import { markRank, PREDICTION_MARKS } from "../../packages/core/src/common/prediction-marks";
import { nameWithGrade } from "../client/grade";
import { kaisaiDateWeekday } from "./auto-run-plan";
import type { HeaderItem, HeaderUnreadSummary } from "./header-unread";
import { DISCORD_COLORS } from "./palette";
import { buildPlaceOddsLine } from "./place-odds-format";
import { estimatePlaceOddsForRace } from "./place-odds-view";
import { ACTUAL_HIGHER_MARK, buildWinOddsLine } from "./win-odds-format";
import type { AutoFailReason, AutoRunOutcome } from "./auto-run-result";
import type { PlanFailureReasons } from "./plan-failure";
import type { PlanProgress } from "./race-day-core";
import type { ArchiveNotice } from "./race-archive-fetch-core";
import type { RunsNotice } from "./race-archive-runs-core";
import { jstHm, jstIsoDate } from "../../packages/core/src/common/jst";

export interface EmbedField {
  readonly name: string;
  readonly value: string;
  readonly inline?: boolean;
}

/** core の `DiscordEmbed` に `fields` を足したもの。 */
export interface CloudEmbed extends DiscordEmbed {
  readonly fields?: readonly EmbedField[];
  /**
   * タイトルのリンク先(Issue #230。分析画面)。**文字数の上限の対象外**で、{@link fitEmbed} の切り詰めでも落ちない(description の末尾に書くと、収まらないときに失われる)。
   * 材料(`payload_json`)には入れず、**送信の直前に**足す(サイトの URL を DO の状態に残さない・secret を後から登録しても未送信分に反映される)。
   */
  readonly url?: string;
}

/** Discord の embed の上限(文字数。UTF-16 の `.length` で数える。コードポイントより保守側)。 */
export const EMBED_LIMITS = { title: 256, description: 4096, fieldName: 256, fieldValue: 1024, fields: 25, total: 6000 } as const;

// 帯の色は palette.ts(Issue #239。カラーユニバーサルデザイン)。
const COLOR_GREEN = DISCORD_COLORS.ok;
const COLOR_GRAY = DISCORD_COLORS.none;
const COLOR_RED = DISCORD_COLORS.fail;
const COLOR_ORANGE = DISCORD_COLORS.warn;

// ---- 上限を守る ----

/** UTF-16 の長さが max 以内になるように切る。切ったら末尾を「…」にする。サロゲートペアと、escape の対(バックスラッシュ + 記号。Issue #301)を割らない。 */
function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  if (max <= 0) {
    return "";
  }
  let head = text.slice(0, max - 1);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    head = head.slice(0, -1); // 前半だけのサロゲートを残さない
  }
  return `${dropDanglingBackslash(head)}…`;
}

/** 行の並びを maxLen 以内の value にする。収まらなければ、末尾の行から落として最後に「…ほか N 件」を付ける(N = 落とした行の数)。 */
function fitLines(lines: readonly string[], maxLen: number): string {
  const full = lines.join("\n");
  if (full.length <= maxLen) {
    return full;
  }
  const n = lines.length;
  if (n <= 1) {
    return cut(full, maxLen); // 1 行しかないものは、行を落とせない(中身を切る)
  }
  for (let kept = n - 1; kept >= 0; kept -= 1) {
    const marker = `…ほか ${n - kept} 件`;
    const value = kept === 0 ? marker : `${lines.slice(0, kept).join("\n")}\n${marker}`;
    if (value.length <= maxLen) {
      return value;
    }
  }
  return cut(`…ほか ${n} 件`, maxLen);
}

/**
 * embed を Discord の上限に収める(AC-D4)。収まる入力は変えない。
 *  1. title 256・description 4096・field 25 個・field の name 256・value 1024 に収める(value は行単位で落として「…ほか N 件」)。
 *  2. embed 全体が 6000 を超えるときは、**末尾の field から**縮める(各 field は「…ほか N 件」だけまで縮められる)。
 *  3. それでも超えるなら description を切り、最後は末尾の field を落とす。
 */
export function fitEmbed(embed: CloudEmbed): CloudEmbed {
  const title = embed.title === undefined ? undefined : cut(embed.title, EMBED_LIMITS.title);
  let description = embed.description === undefined ? undefined : cut(embed.description, EMBED_LIMITS.description);
  const fields = (embed.fields ?? []).slice(0, EMBED_LIMITS.fields).map((f) => {
    const lines = f.value.split("\n");
    return { name: cut(f.name, EMBED_LIMITS.fieldName), inline: f.inline, lines, value: fitLines(lines, EMBED_LIMITS.fieldValue) };
  });
  const total = (): number =>
    (title?.length ?? 0) + (description?.length ?? 0) + fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  // 2. 末尾の field から縮める。
  for (let i = fields.length - 1; i >= 0 && total() > EMBED_LIMITS.total; i -= 1) {
    const f = fields[i]!;
    const excess = total() - EMBED_LIMITS.total;
    const minimal = `…ほか ${f.lines.length} 件`.length;
    f.value = fitLines(f.lines, Math.max(minimal, f.value.length - excess));
  }
  // 3. description を切る → 末尾の field を落とす。
  if (total() > EMBED_LIMITS.total && description !== undefined) {
    const excess = total() - EMBED_LIMITS.total;
    description = cut(description, Math.max(0, description.length - excess));
    if (description === "") {
      description = undefined;
    }
  }
  while (total() > EMBED_LIMITS.total && fields.length > 0) {
    fields.pop();
  }
  const out: { title?: string; url?: string; description?: string; color?: number; fields?: EmbedField[] } = {};
  if (title !== undefined) out.title = title;
  if (embed.url !== undefined) out.url = embed.url;
  if (description !== undefined) out.description = description;
  if (embed.color !== undefined) out.color = embed.color;
  if (embed.fields !== undefined) {
    out.fields = fields.map((f) => (f.inline === undefined ? { name: f.name, value: f.value } : { name: f.name, value: f.value, inline: f.inline }));
  }
  return out;
}

// ---- レースの見出し ----

/** 通知の見出しに使うレースの情報(計画の行から)。 */
export interface RaceLabel {
  readonly raceId: string;
  readonly venueName: string | null;
  readonly raceNumber: number | null;
  readonly raceName: string | null;
  readonly startTime: string | null;
  /** グレード(Issue #250。計画の行の `grade`。重賞だけがタイトルに出る〈`client/grade.ts`〉)。省略は null と同じ。 */
  readonly grade?: string | null;
}

function venueOf(label: Pick<RaceLabel, "raceId" | "venueName">): string {
  return label.venueName ?? venueNameFromRaceId(label.raceId);
}

/** 「会場 NR レース名(グレード)」(無い部分は省く。グレードは重賞だけ。Issue #250)。 */
export function raceTitle(label: RaceLabel): string {
  // 会場名・レース名は netkeiba 由来(Issue #301: escape する。切り詰めはその後)。
  const parts = [escapeDiscordMarkdown(venueOf(label))];
  if (label.raceNumber !== null) parts.push(`${label.raceNumber}R`);
  if (label.raceName !== null && label.raceName !== "") parts.push(escapeDiscordMarkdown(nameWithGrade(label.raceName, label.grade)));
  return cut(parts.join(" "), EMBED_LIMITS.title);
}

// ---- 失敗・手動スキップ ----

const FAILURE_TEXTS: Readonly<Record<AutoFailReason | "unknown", string>> = {
  started: "発走済みのため、自動の分析を実行できませんでした",
  blocked: "netkeiba への取得が制限されている(ブレーカーが開いている)ため、自動の分析を実行できませんでした",
  "fetch-exhausted": "データの取得に繰り返し失敗したため、自動の分析を実行できませんでした",
  "compute-exhausted": "分析の計算・保存に繰り返し失敗したため、自動の分析を実行できませんでした",
  unknown: "原因を特定できない失敗のため、自動の分析を実行できませんでした",
};

/** 失敗の理由ごとの固定文(タスクのエラー文の生の値は載せない)。 */
export function failureText(reason: AutoFailReason | "unknown"): string {
  return FAILURE_TEXTS[reason];
}

/** 上限(1日のタスク数)で自動の分析を行わなかったときの固定文。 */
export const CAP_TEXT = "1日に受け付けられるレース数の上限に達したため、自動の分析を行いませんでした";
/** 発走時刻が分からないレースの固定文。 */
export const NO_START_TIME_TEXT = "発走時刻が分からないため、自動の分析を行いませんでした";
/** 手動の分析があるときの固定文(灰色の通知)。 */
export const MANUAL_SKIP_TEXT = "手動の分析があるため、自動の分析は行いませんでした";

/**
 * 赤い通知の本文(固定文)を、結果から決める。failed は理由ごと、昇格の時点のスキップは理由ごと(started・cap・no-start-time)。それ以外(通知しない結果)は「原因を特定できない」の固定文。
 * タスクのエラー文の生の値(`message`)は使わない。
 */
export function notificationText(outcome: AutoRunOutcome): string {
  if (outcome.kind === "failed") {
    return failureText(outcome.reason);
  }
  if (outcome.kind === "skipped") {
    if (outcome.reason === "started") return failureText("started");
    if (outcome.reason === "cap") return CAP_TEXT;
    if (outcome.reason === "no-start-time") return NO_START_TIME_TEXT;
  }
  return failureText("unknown");
}

function startLine(label: RaceLabel): string[] {
  return label.startTime === null ? [] : [`発走 ${label.startTime}`, ""];
}

/** 失敗の通知(赤)。 */
export function buildFailureEmbed(label: RaceLabel, text: string): CloudEmbed {
  return fitEmbed({ title: raceTitle(label), description: [...startLine(label), text].join("\n"), color: COLOR_RED });
}

/** 手動の分析があるため自動の分析を行わなかった通知(灰色)。 */
export function buildManualSkipEmbed(label: RaceLabel): CloudEmbed {
  return fitEmbed({ title: raceTitle(label), description: [...startLine(label), MANUAL_SKIP_TEXT].join("\n"), color: COLOR_GRAY });
}

/** 分析の embed の材料を組み立てられなかったときの代わり(分析は保存されている。画面で確認してもらう)。 */
export function buildMinimalAnalysisEmbed(label: RaceLabel): CloudEmbed {
  return fitEmbed({
    title: raceTitle(label),
    description: [...startLine(label), "分析が完了しました。詳細は画面で確認してください。", "(通知の詳細を組み立てられませんでした)"].join("\n"),
    color: COLOR_GRAY,
  });
}

// ---- 印の付いた馬・買い目の field(Issue #230)----

/**
 * 印の並び順。**core の `PREDICTION_MARKS`**(◎〇▲△☆注。「〇」は U+3007)そのもの(Issue #397・R-5 で、ここに持っていた配列を共通部品 `common/prediction-marks.ts` に寄せた)。
 * web の画面(`cloud/client/result.ts` の `KNOWN_MARK_ORDER`)も同じ配列で、`test/notify-embeds.test.ts` が値を固定する(core の parse-response をここに引き込まない)。
 */
export const MARK_ORDER: readonly string[] = PREDICTION_MARKS;

/** 馬名の上限(core の embed の馬の行と同じ 32 コードポイント)。 */
const MARK_NAME_MAX = 32;

const NO_MARKS_TEXT = "印の付いた馬はありません";

/**
 * 印の field の末尾に1行だけ足す説明(想定の部分が1頭でもあるとき。Issue #247・#253)。目安であること・払戻率の仮定・複勝の的中率の基準・EV との違い。
 * web の説明文(`WIN_ODDS_NOTE`・`PLACE_ODDS_NOTE`)の短縮で、単勝と複勝の両方を1行に収める。
 */
export const ODDS_FIELD_NOTE = "※想定は払戻率80%(地方も80%と仮定)÷推定した的中率の目安(単勝は勝率、複勝は3着内率。5〜7頭は2着内率)。複勝の↑は実際の下限と比較。実際が想定を上回ってもEV>1とは限りません";

/** 印の馬の行に添える単勝・複勝の想定・実際の材料(Issue #247・#253)。 */
interface OddsInfo {
  /** 馬番 → 想定単勝オッズ(配分と同じ関数。判定不能・勝率0は null)。 */
  readonly fair: ReadonlyMap<number, number | null>;
  /** 馬番 → 分析時点の実際の単勝オッズ(`isUsableOdds` の基準。欠損・不正は無し)。 */
  readonly actual: ReadonlyMap<number, number | null>;
  /** 分析時点のオッズの状態(ラベルの出し分け)。 */
  readonly oddsStatus: string;
  /** 想定複勝オッズの基準(top3=3着内率・top2=2着内率〈5〜7頭〉・null=出さない〈4頭以下〉)。 */
  readonly placeBasis: "top3" | "top2" | null;
  /** 馬番 → 想定複勝オッズ(判定不能・的中率0は null)。 */
  readonly fairPlace: ReadonlyMap<number, number | null>;
  /** 馬番 → 分析時点の実際の複勝オッズの下限(欠損・不正は無し)。 */
  readonly placeMin: ReadonlyMap<number, number | null>;
  /** 馬番 → 分析時点の実際の複勝オッズの上限(欠損・不正・上限を保存する前の過去の分析は無し)。 */
  readonly placeMax: ReadonlyMap<number, number | null>;
}

/**
 * 印を補修した馬の「元の印→今の印」(Issue #317。馬番 → 文字列)。補修した(repaired:true)記録のうち、**現在の印が記録の補修後の印と一致する馬だけ**
 * (保存する record の印と食い違う馬に「直」を付けると、表示が事実と違うため)。記録なし・聞き直しで解消した(repaired:false)は空。
 */
function repairsOf(record: AnalysisRecord, markRepair: MarkRepairReport | null): ReadonlyMap<number, string> {
  const out = new Map<number, string>();
  if (markRepair === null || !markRepair.repaired) return out;
  const current = new Map(record.horses.map((h) => [h.umaban, h.mark]));
  for (const c of markRepair.changes) {
    if (current.has(c.umaban) && current.get(c.umaban) === c.to) out.set(c.umaban, formatMarkRepair(c.from, c.to));
  }
  return out;
}

/**
 * 印の付いた馬の field。印の順 → 馬番の昇順(web の結果画面の一覧と同じ)。印の無い馬(null・空白だけ)は載せない。
 * 行には単勝・複勝の想定・実際を添える(Issue #247・#253): `◎ 3番 馬名 単勝 想定8.5倍/実際12.3倍 ↑想定より高い 複勝 想定1.5倍/実際1.6〜2.3倍 ↑想定より高い`。
 *  - 単勝: 想定も実際も無い馬は『単勝』の部分を足さない。複勝: 基準が無い(4頭以下)・想定も実際の下限も無い馬は『複勝』の部分を足さない
 *  - 複勝は出走5〜7頭のとき見出しが『複勝(2着まで)』。『↑想定より高い』は、単勝は実際のオッズ、複勝は実際の**下限**が想定より高いとき(丸めた値どうし)
 * 印を補修した馬(Issue #317)には、馬名の直後に「直 元の印→今の印」を足す(`MARK_REPAIRED_BADGE`・`formatMarkRepair`。固定の語彙だけ)。
 * どちらかの部分を足したときは、末尾に説明の1行(収まらないときは、既存の行の切り詰めで末尾=説明から落ちる)。
 */
function buildMarksField(record: AnalysisRecord, names: ReadonlyMap<number, string | null>, odds: OddsInfo, repairs: ReadonlyMap<number, string>): EmbedField {
  const marked = record.horses
    .flatMap((h) => (h.mark === null || h.mark.trim() === "" ? [] : [{ umaban: h.umaban, mark: h.mark as string }]))
    .sort((a, b) => markRank(a.mark) - markRank(b.mark) || a.umaban - b.umaban);
  if (marked.length === 0) {
    return { name: "印", value: NO_MARKS_TEXT };
  }
  let withOdds = 0;
  const lines = marked.map((h) => {
    const name = names.get(h.umaban);
    const base = name === null || name === undefined || name === "" ? `${h.mark} ${h.umaban}番` : `${h.mark} ${h.umaban}番 ${escapeDiscordMarkdown(truncate(name, MARK_NAME_MAX))}`;
    const repair = repairs.get(h.umaban);
    const head = repair === undefined ? base : `${base} ${MARK_REPAIRED_BADGE} ${repair}`;
    const parts: string[] = [];
    const fair = odds.fair.get(h.umaban) ?? null;
    const actual = odds.actual.get(h.umaban) ?? null;
    if (fair !== null || actual !== null) {
      const line = buildWinOddsLine(fair, actual, odds.oddsStatus);
      parts.push(`単勝 想定${line.fair}/${line.actualLabel}${line.actual}${line.higher ? ` ${ACTUAL_HIGHER_MARK}` : ""}`);
    }
    const fairPlace = odds.fairPlace.get(h.umaban) ?? null;
    const placeMin = odds.placeMin.get(h.umaban) ?? null;
    if (odds.placeBasis !== null && (fairPlace !== null || placeMin !== null)) {
      const line = buildPlaceOddsLine(fairPlace, placeMin, odds.placeMax.get(h.umaban) ?? null, odds.oddsStatus, odds.placeBasis);
      parts.push(`${line.heading} 想定${line.fair}/${line.actualLabel}${line.actual}${line.higher ? ` ${ACTUAL_HIGHER_MARK}` : ""}`);
    }
    if (parts.length === 0) {
      return head;
    }
    withOdds += 1;
    return `${head} ${parts.join(" ")}`;
  });
  return { name: "印", value: [...lines, ...(withOdds > 0 ? [ODDS_FIELD_NOTE] : [])].join("\n") };
}

/** 配分の状態(core の `buildAllocationProposalView`(`view/allocation-proposal-view.ts`)の `kind` と同じ分類。パリティは `test/notify-allocation-parity.test.ts`)。 */
export type AllocationKind = "no-record" | "unset" | "yoso" | "unavailable" | "invalid" | "skip" | "allocated" | "indeterminate";

export function allocationKindOf(allocation: AnalysisAllocationRecord | undefined): AllocationKind {
  if (allocation === undefined) return "no-record";
  switch (allocation.meta.route) {
    case "unset":
      return "unset";
    case "yoso":
      return "yoso";
    case "unavailable":
      return "unavailable";
    case "invalid":
      return "invalid";
    case "place-only":
    case "mixed":
      if (allocation.meta.skipReasonCode !== null) return "skip";
      return allocation.bets.length === 0 ? "indeterminate" : "allocated";
    default:
      return "indeterminate";
  }
}

/** 未設定(unset)の内訳。core の注記の選び方(`view/allocation-proposal-view.ts` の `unsetNotices`)と同じ: 総資金・上限が 0 以下か。 */
export function unsetKindOf(meta: Pick<AnalysisAllocationMetaRecord, "bankroll" | "perRaceCap">): "both" | "bankroll" | "cap" | "indeterminate" {
  const bankrollUnset = meta.bankroll <= 0;
  const capUnset = meta.perRaceCap <= 0;
  return bankrollUnset && capUnset ? "both" : bankrollUnset ? "bankroll" : capUnset ? "cap" : "indeterminate";
}

const UNSET_TEXTS = {
  both: "総資金と1レースの上限が未設定のため、配分の提案は出ていません",
  bankroll: "総資金が未設定のため、配分の提案は出ていません",
  cap: "1レースの上限が未設定のため、配分の提案は出ていません",
  indeterminate: "配分の提案は出ていません(未設定の状態を判定できません)",
} as const;

/** 見送りの理由(core の `SkipReasonCode` の 7 分類。`Record` なので、分類が増えると型検査が落ちる)。文は core の見送りの文言の短縮。 */
const SKIP_REASON_TEXTS: Readonly<Record<SkipReasonCode, string>> = {
  "bankroll-unset": "総資金が未設定です",
  "cap-unset": "1レースの上限が未設定です",
  "cap-too-small": "1レースの上限が最小賭け金単位を下回ります",
  "kelly-zero": "ケリー係数が0です",
  "below-min-hit-prob": "EVプラスの買い目は的中確率が下限に満たず、見送りです",
  "no-candidates": "EVプラスの買い目がありません",
  "no-edge": "妙味が小さく、賭ける価値のある配分が見つかりませんでした",
};

function skipText(code: string | null): string {
  const reason = code === null ? undefined : (SKIP_REASON_TEXTS as Readonly<Record<string, string | undefined>>)[code];
  return reason === undefined ? "見送り(買い目はありません)" : `見送り(${reason})`;
}

/** 券種のラベル(core の `betTypeLabel`〈`view/allocation-proposal-view.ts`〉と同じ。8 券種。未知はそのまま)。 */
const BET_TYPE_LABELS: Readonly<Record<string, string>> = {
  place: "複勝",
  win: "単勝",
  wide: "ワイド",
  quinella: "馬連",
  bracketQuinella: "枠連",
  exacta: "馬単",
  trio: "3連複",
  trifecta: "3連単",
};

/** 券種の表示順(同額のときの並び。core の `BET_TYPE_ORDER`〈`view/allocation-proposal-view.ts`〉と同じ。未知は末尾)。 */
const BET_TYPE_ORDER: Readonly<Record<string, number>> = { place: 0, win: 1, wide: 2, quinella: 3, bracketQuinella: 4, exacta: 5, trio: 6, trifecta: 7 };

/** 組合せの表記(core の `comboLabelOf`・`formatComboBetLabel`〈`view/allocation-proposal-view.ts`・`view/bet-allocation-view.ts`〉と同じ)。読めない comboKey はそのまま。 */
function comboLabelOf(comboKey: string, betType: string): string {
  const numbers = parseComboOddsKey(comboKey);
  if (numbers === null) return comboKey;
  if (betType === "exacta" || betType === "trifecta") return numbers.join("→");
  if (betType === "bracketQuinella") return `枠${numbers.join("-")}`;
  return numbers.length === 1 ? `${numbers[0]}番` : numbers.join("-");
}

export interface AllocationBetRow {
  readonly betTypeLabel: string;
  readonly comboLabel: string;
  readonly stake: number;
  /** 「1,000円」(core の `formatYen`〈`packages/core/src/view/verify-format.ts`〉と同じ)。 */
  readonly stakeText: string;
}

/** 買い目の行。**金額の大きい順**(同額は券種の表示順 → comboKey の昇順)。web の画面は券種順だが、Discord は収まらないときに末尾から落とすので、大きい金額を先に出す。 */
export function allocationBetRows(bets: readonly AnalysisBetRecord[]): AllocationBetRow[] {
  const rank = (betType: string): number => BET_TYPE_ORDER[betType] ?? 99;
  return [...bets]
    .sort((a, b) => b.stake - a.stake || rank(a.betType) - rank(b.betType) || (a.betType < b.betType ? -1 : a.betType > b.betType ? 1 : 0) || (a.comboKey < b.comboKey ? -1 : a.comboKey > b.comboKey ? 1 : 0))
    .map((b) => ({ betTypeLabel: BET_TYPE_LABELS[b.betType] ?? b.betType, comboLabel: comboLabelOf(b.comboKey, b.betType), stake: b.stake, stakeText: formatYen(b.stake) }));
}

/** 買い目の field。配分があれば name に点数と合計(行が落ちても合計は欠けない)、無ければ状態ごとの固定文。 */
function buildAllocationField(allocation: AnalysisAllocationRecord | undefined): EmbedField {
  const kind = allocationKindOf(allocation);
  switch (kind) {
    case "allocated": {
      const rows = allocationBetRows(allocation!.bets);
      const total = rows.reduce((sum, r) => sum + r.stake, 0);
      return { name: `買い目(${rows.length}点・合計${formatYen(total)})`, value: rows.map((r) => `${r.betTypeLabel} ${r.comboLabel} ${r.stakeText}`).join("\n") };
    }
    case "unset":
      return { name: "買い目", value: UNSET_TEXTS[unsetKindOf(allocation!.meta)] };
    case "yoso":
      return { name: "買い目", value: "オッズが未発売のため、配分の提案は出ていません" };
    case "unavailable":
      return { name: "買い目", value: "複勝が配分の対象外のため、配分の提案は出ていません" };
    case "invalid":
      return { name: "買い目", value: "配分の計算でエラーが起きたため、配分の提案は出ていません" };
    case "skip":
      return { name: "買い目", value: skipText(allocation!.meta.skipReasonCode) };
    case "no-record":
      return { name: "買い目", value: "配分の記録がありません" };
    case "indeterminate":
      return { name: "買い目", value: "配分の状態を判定できません" };
  }
}

// ---- 分析の完了 ----

const ODDS_STATUSES: readonly string[] = ["result", "middle", "yoso"];

interface SnapshotView {
  readonly raceName: string | null;
  /** スナップショットのグレード(Issue #250。過去の分析・文字列でないときは null)。 */
  readonly grade: string | null;
  readonly courseType: string;
  readonly distance: number;
  readonly oddsStatus: EmbedRaceInfo["oddsStatus"];
  readonly names: ReadonlyMap<number, string | null>;
  /** 馬番 → 分析時点の実際の単勝オッズ(Issue #247。欠損・不正〈有限でない・1.0 未満〉は null)。 */
  readonly winOdds: ReadonlyMap<number, number | null>;
  /** 馬番 → 分析時点の実際の複勝オッズの下限(Issue #253。欠損・不正は null)。 */
  readonly placeMin: ReadonlyMap<number, number | null>;
  /** 馬番 → 分析時点の実際の複勝オッズの上限(Issue #253。欠損・不正・上限を保存する前の過去の分析は null)。 */
  readonly placeMax: ReadonlyMap<number, number | null>;
}

/** `record.raceSnapshot`(型は unknown。`buildRaceSnapshot` の実物)から、embed に要る部分だけを読む。想定の形でなければ投げる(呼び出し側が最小の embed に代える)。 */
function readSnapshot(raw: unknown): SnapshotView {
  if (!isRecord(raw) || !isRecord(raw["race"]) || !Array.isArray(raw["horses"])) {
    throw new Error("レース情報のスナップショットが想定の形ではありません");
  }
  const race = raw["race"];
  const distance = race["distance"];
  const oddsStatus = race["oddsStatus"];
  if (typeof race["courseType"] !== "string" || typeof distance !== "number" || !Number.isFinite(distance) || typeof oddsStatus !== "string" || !ODDS_STATUSES.includes(oddsStatus)) {
    throw new Error("レース情報のスナップショットのコース・距離・オッズ状態が想定の形ではありません");
  }
  const names = new Map<number, string | null>();
  const winOdds = new Map<number, number | null>();
  const placeMin = new Map<number, number | null>();
  const placeMax = new Map<number, number | null>();
  const usable = (value: unknown): number | null => (typeof value === "number" && isUsableOdds(value) ? value : null);
  for (const horse of raw["horses"] as unknown[]) {
    if (isRecord(horse) && typeof horse["umaban"] === "number") {
      names.set(horse["umaban"], typeof horse["name"] === "string" ? horse["name"] : null);
      const odds = horse["winOdds"];
      winOdds.set(horse["umaban"], typeof odds === "number" && isUsableOdds(odds) ? odds : null);
      placeMin.set(horse["umaban"], usable(horse["placeOddsMin"]));
      placeMax.set(horse["umaban"], usable(horse["placeOddsMax"]));
    }
  }
  return {
    raceName: typeof race["raceName"] === "string" ? race["raceName"] : null,
    grade: typeof race["grade"] === "string" ? race["grade"] : null,
    courseType: race["courseType"],
    distance,
    oddsStatus: oddsStatus as EmbedRaceInfo["oddsStatus"],
    names,
    winOdds,
    placeMin,
    placeMax,
  };
}

function slashDate(kaisaiDate: string | null | undefined): string {
  return typeof kaisaiDate === "string" && /^\d{8}$/.test(kaisaiDate) ? `${kaisaiDate.slice(0, 4)}/${kaisaiDate.slice(4, 6)}/${kaisaiDate.slice(6, 8)}` : "日付不明";
}

/**
 * 開催日の見出し「2026/10/11(日)」(Issue #249)。事前分析の通知は前日の夜に届くので、どの日の分か分かるよう曜日を付ける。
 * 形が不正・実在しない日付は「日付不明」(曜日を捏造しない)。
 */
export function slashDateWithWeekday(kaisaiDate: string | null | undefined): string {
  const weekday = typeof kaisaiDate === "string" ? kaisaiDateWeekday(kaisaiDate) : null;
  return weekday === null ? "日付不明" : `${slashDate(kaisaiDate)}(${weekday})`;
}

/**
 * 23 時の再実行で、翌日の事前分析を日単位の DO へ依頼できなかったときの固定文(Issue #249。利用者の決定)。`scheduled.ts` が送る(DO に届かない状況なので、DO の状態からは作れない)。
 * 固定文と日付だけで、URL・例外の文面は含まない。色(失敗色)に頼らず、文字(【失敗】)でも伝える。
 */
export function buildPlanRequestFailedEmbed(kaisaiDate: string): CloudEmbed {
  const label = slashDateWithWeekday(kaisaiDate);
  return fitEmbed({
    title: `事前分析の失敗 ${label}`,
    description: `【失敗】23 時の再実行で、翌日(${label}開催分)の事前分析を依頼できませんでした。画面から手動で実行してください。`,
    color: COLOR_RED,
  });
}

/** JST の `MM/DD HH:mm`(通知の時刻の表示)。 */
function jstMonthDayTime(ms: number): string {
  return `${jstIsoDate(ms).slice(5).replace("-", "/")} ${jstHm(ms)}`;
}

const ARCHIVE_STAGE_LABEL = { calendar: "カレンダー", list: "一覧", result: "結果ページ" } as const;

/**
 * 過去の結果の毎晩の取得(Issue #554。`race-archive-fetch-core.ts`)が止まったときの通知。**固定文と数だけ**で、URL・例外の文面・ページの本文は含まない。
 * 色だけに頼らず、文字(【停止】【一時停止】)でも伝える。分類の文字列(失敗の分類)は英数字とハイフンだけに絞って載せる(外から来る文字を通さない)。
 * 再開の方法は管理者の口(`POST /api/race-archive/resume`)をパスだけで示す(サイトの URL は DO の状態に持たない)。
 */
export function buildArchiveNoticeEmbed(notice: ArchiveNotice): CloudEmbed {
  const embed = buildArchiveNoticeEmbedBody(notice);
  if (notice.scope === "oikiri") {
    // 追い切りの取得(Issue #731)の通知: 題を「追い切りの取得」にし、取っているページの呼び名と、再開の口を追い切り用のパスにする。
    return fitEmbed({
      ...embed,
      title: (embed.title ?? "").replace("過去の結果の取得", "過去のレースの追い切りの取得"),
      ...(embed.description === undefined ? {} : { description: embed.description.replaceAll("/api/race-archive/resume", "/api/race-archive/oikiri/resume").replaceAll("結果ページ", "追い切りのページ") }),
    });
  }
  if (notice.scope !== "nar") {
    return embed;
  }
  // 地方の交流重賞の取得(Issue #635)の通知: 題に「地方(交流重賞)」を足し、再開の口を地方用のパスにする。
  return fitEmbed({
    ...embed,
    title: (embed.title ?? "").replace("過去の結果の取得", "地方(交流重賞)の過去の結果の取得"),
    ...(embed.description === undefined ? {} : { description: embed.description.replaceAll("/api/race-archive/resume", "/api/race-archive/nar/resume") }),
  });
}

function buildArchiveNoticeEmbedBody(notice: ArchiveNotice): CloudEmbed {
  switch (notice.kind) {
    case "refused": {
      const stage = ARCHIVE_STAGE_LABEL[notice.stage];
      const resume =
        notice.willAutoResume && notice.resumeAt !== null
          ? `その晩はこれ以上取りません。${jstMonthDayTime(notice.resumeAt)}(次の晩)に、1 度だけ自動で再開します。`
          : "自動で再開したあとにまた止められたため、手で再開するまで動かしません。再開するには、管理者の画面または API で POST /api/race-archive/resume を呼んでください。";
      return fitEmbed({
        title: "過去の結果の取得を止めました",
        description: `【停止】netkeiba にアクセスを制限された可能性があります(HTTP ${notice.httpStatus}。${stage}の取得。${jstMonthDayTime(notice.at)})。\n${resume}`,
        color: COLOR_RED,
        fields: [
          { name: "今夜の保存", value: `${notice.nightSaved} レース`, inline: true },
          { name: "累計の保存", value: `${notice.totalDone} レース`, inline: true },
        ],
      });
    }
    case "capacity": {
      const size =
        notice.dbSizeBytes === null ? "D1 の大きさを読めません(安全のため止めました)" : `D1 の大きさが上限を超えています(${Math.round(notice.dbSizeBytes / 1_000_000)} MB)`;
      return fitEmbed({
        title: "過去の結果の取得を止めました",
        description: `【停止】${size}。${jstMonthDayTime(notice.at)}。手で再開するまで動かしません。容量を確かめてから、POST /api/race-archive/resume で再開してください。`,
        color: COLOR_RED,
        fields: [{ name: "累計の保存", value: `${notice.totalDone} レース`, inline: true }],
      });
    }
    case "r2-fence":
      return fitEmbed({
        title: "過去の結果の取得を止めました",
        description: `【停止】R2 の操作回数の柵に達しました(${jstMonthDayTime(notice.at)})。${jstMonthDayTime(notice.resumeAt)}(次の晩)に自動で再開します。`,
        color: COLOR_ORANGE,
      });
    case "rows-budget":
      return fitEmbed({
        title: "過去の結果の取得を止めました",
        description: `【停止】今夜の読み取り行数の予算を超えました(${notice.rowsRead.toLocaleString("en-US")} 行 / 予算 ${notice.limit.toLocaleString("en-US")} 行。${jstMonthDayTime(notice.at)})。${jstMonthDayTime(notice.resumeAt)}(次の晩)に自動で再開します。毎晩止まるときは、全走査が戻っていないか確かめてください。`,
        color: COLOR_ORANGE,
      });
    case "failures": {
      const cls = notice.lastClass.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
      return fitEmbed({
        title: "過去の結果の取得を一時停止しました",
        description: `【一時停止】失敗が連続 ${notice.count} 件になったため、一時停止しました(最後の分類: ${cls}。${jstMonthDayTime(notice.at)})。アクセスを制限されたのではなく、netkeiba 側の不調などの可能性があります。${jstMonthDayTime(notice.resumeAt)} に自動で再開します。同じ晩の 2 回目以降の一時停止は知らせません。`,
        color: COLOR_ORANGE,
      });
    }
  }
}

/**
 * 過去の結果の毎晩の変換(Issue #590。`race-archive-runs-core.ts`)が止まったときの通知。**固定文と数だけ**で、例外の文面・ページの本文は含まない。
 * 色だけに頼らず、文字(【停止】【一時停止】)でも伝える。再開は自動(次の晩に確かめ直す)なので、手での再開の案内は書かない。
 */
export function buildArchiveRunsNoticeEmbed(notice: RunsNotice): CloudEmbed {
  switch (notice.kind) {
    case "failures":
      return fitEmbed({
        title: "過去の結果の変換を一時停止しました",
        description: `【一時停止】変換の失敗が連続 ${notice.count} 回になったため、今夜は止めました(${jstMonthDayTime(notice.at)})。${jstMonthDayTime(notice.resumeAt)}(次の晩)から自動で再開します。`,
        color: COLOR_ORANGE,
      });
    case "capacity": {
      const size = notice.dbSizeBytes === null ? "D1 の大きさを読めません(安全のため止めました)" : `D1 の大きさが上限を超えています(${Math.round(notice.dbSizeBytes / 1_000_000)} MB)`;
      return fitEmbed({
        title: "過去の結果の変換を止めました",
        description: `【停止】${size}。${jstMonthDayTime(notice.at)}。毎晩の最初に大きさを読み直し、上限を下回れば自動で再開します。`,
        color: COLOR_RED,
      });
    }
    case "r2-fence":
      return fitEmbed({
        title: "過去の結果の変換を止めました",
        description: `【停止】R2 の操作回数の柵に達しました(${jstMonthDayTime(notice.at)})。${jstMonthDayTime(notice.resumeAt)}(次の晩)に確かめ直し、解けていれば自動で再開します。`,
        color: COLOR_ORANGE,
      });
  }
}

/**
 * 分析の完了の embed(AC-D1。狙い目あり=緑・なし=灰色)。core の `buildAnalysisEmbed` を流用し、LLM が効かなかった(または一部だけ)ときは、固定の理由文(`outcome.note`)を末尾に足す。
 * @throws `record.raceSnapshot` が想定の形でないとき(呼び出し側は {@link buildMinimalAnalysisEmbed} に代える。分析は止めない)
 */
export function buildAnalysisNotificationEmbed(record: AnalysisRecord, outcome: { readonly effective: boolean; readonly note: string | null; readonly markRepair?: MarkRepairReport | null }, label: RaceLabel): CloudEmbed {
  const snapshot = readSnapshot(record.raceSnapshot);
  const raceInfo: EmbedRaceInfo = {
    raceName: snapshot.raceName ?? label.raceName ?? "",
    date: slashDate(record.kaisaiDate),
    venueName: venueOf(label),
    courseType: snapshot.courseType,
    distance: snapshot.distance,
    llmUsed: outcome.effective,
    oddsStatus: snapshot.oddsStatus,
  };
  const horses: EmbedHorse[] = record.horses.map((h) => ({
    umaban: h.umaban,
    horseName: snapshot.names.get(h.umaban) ?? `${h.umaban}番`,
    adjustedProb: h.adjustedProb,
    placeOddsMin: h.placeOddsMin,
    ev: h.ev,
    isPositive: h.isPositive,
    mark: h.mark,
    evEstimated: record.evEstimated === true,
  }));
  const base = buildAnalysisEmbed(raceInfo, horses);
  const body = outcome.note === null ? base.description : `${base.description ?? ""}\nLLM補正の注記: ${outcome.note}`;
  // 発走時刻(Issue #236)は、失敗・手動スキップ・最小の通知と同じ書き方(`startLine`)で、description の先頭に置く(先頭なので、収まらないときの切り詰めで失われない)。時刻が無ければ何も足さない。
  const description = body === undefined ? undefined : [...startLine(label), body].join("\n");
  // 印の付いた馬 → 買い目の順(収まらないときは末尾の買い目から縮める)。EV プラスの馬の行(description)は core のまま残す。
  // 印の馬の行に単勝の想定(配分と同じ関数。補正後の3着内率から)と実際(スナップショットの winOdds)を添える(Issue #247)。
  // 続けて複勝の想定(出走頭数で3着内率・2着内率を切り替える `estimatePlaceOddsForRace`)と実際の下限〜上限(スナップショットの placeOddsMin・placeOddsMax)を添える(Issue #253)。
  const fair = new Map(estimateFairWinOdds(record.horses.map((h) => ({ umaban: h.umaban, placeProb: h.adjustedProb }))).map((e) => [e.umaban, e.fairWinOdds]));
  const placeOdds = estimatePlaceOddsForRace(record.horses);
  const fields: EmbedField[] = [
    buildMarksField(record, snapshot.names, {
      fair,
      actual: snapshot.winOdds,
      oddsStatus: snapshot.oddsStatus,
      placeBasis: placeOdds.basis,
      fairPlace: placeOdds.byUmaban,
      placeMin: snapshot.placeMin,
      placeMax: snapshot.placeMax,
    }, repairsOf(record, outcome.markRepair ?? null)),
    buildAllocationField(record.allocation),
  ];
  // タイトルは失敗・手動スキップ・最小の通知と同じ関数で作る(Issue #230。「会場 NR レース名」)。core のタイトルは番号を持たない(core は変えない)。
  // 番号は計画の行(`label.raceNumber`)から。無ければ番号なしの今の形(「会場 レース名」)になる。レース名は、スナップショットにあればそれを優先する(従来どおり)。
  // グレードは、スナップショット(分析時に取れた値)を優先し、無ければ計画の行から(Issue #250)。
  const title = raceTitle({ ...label, raceName: snapshot.raceName ?? label.raceName, grade: snapshot.grade ?? label.grade });
  // 帯の色は cloud 側で決める(Issue #239。カラーユニバーサルデザイン)。core の `buildAnalysisEmbed` も色を返すが、その定数は旧 exe の Discord と共有していたもので、ここでは使わない(旧 exe は対象外だった。#287 で削除)。
  // 条件は core と同じ「EV プラスの馬がいるか」(`record.horses` を `EmbedHorse` に 1:1 で写しており、isPositive をそのまま渡している)。
  const color = record.horses.some((h) => h.isPositive) ? COLOR_GREEN : COLOR_GRAY;
  return fitEmbed({ ...base, title, color, ...(description === undefined ? {} : { description }), fields });
}

// ---- 事前分析のまとめ ----

type PlanRow = PlanProgress["rows"][number];
type PlanVenueState = PlanProgress["venues"][number];

const SKIP_LABELS = { "no-start-time": "時刻不明", started: "発走済み", "too-late": "間に合わない", cap: "上限超過", manual: "手動の分析あり" } as const;
/** description の「スキップ:」の内訳の並び(上限超過は失敗に数えるので、ここには入れない)。 */
const SKIP_BREAKDOWN_ORDER = ["started", "no-start-time", "too-late", "manual"] as const;
const LIST_FAILURE_LABELS: Readonly<Record<string, string>> = { blocked: "取得制限中", busy: "混雑", failed: "取得エラー" };
/** 行に出すレース名の上限(コードポイント)。 */
const RACE_NAME_MAX = 20;

function listFailureText(venue: PlanVenueState): string {
  return `一覧を取得できませんでした(${LIST_FAILURE_LABELS[venue.reason ?? ""] ?? "取得エラー"})`;
}

function rowStatus(row: PlanRow): "ok" | "failed" | "incomplete" | "skipped" {
  if (row.state === "skipped") {
    return "skipped";
  }
  return row.morning === "done" ? "ok" : row.morning === "failed" ? "failed" : "incomplete";
}

function rowTag(row: PlanRow): string {
  if (row.state === "skipped") {
    return `スキップ(${row.skipReason === null ? "理由不明" : SKIP_LABELS[row.skipReason]})`;
  }
  const status = rowStatus(row);
  return status === "ok" ? "事前分析OK" : status === "failed" ? "事前分析失敗" : "未完了";
}

function rowLine(row: PlanRow, withVenue: boolean): string {
  const venue = withVenue ? `${escapeDiscordMarkdown(row.venueName ?? venueNameFromRaceId(row.raceId))} ` : "";
  const number = row.raceNumber === null ? "?" : String(row.raceNumber);
  return `${venue}${number}R ${escapeDiscordMarkdown(truncate(row.raceName ?? "", RACE_NAME_MAX))} ${row.startTime ?? "--:--"} ${rowTag(row)}`;
}

const byRaceNumber = (a: PlanRow, b: PlanRow): number => (a.raceNumber ?? 99) - (b.raceNumber ?? 99) || a.raceId.localeCompare(b.raceId);

export interface SummaryInput {
  /** 開催日(YYYYMMDD)。 */
  readonly kaisaiDate: string;
  readonly progress: PlanProgress;
}

/**
 * 事前分析のまとめ(AC-D3・AC-D5)。中央は場ごとの field、地方は「地方 交流重賞」と「地方(事前分析済み)」の 2 つの field。一覧の取得に失敗した会場は、description と field に出す。
 * **地方の交流重賞の判定は、自動実行の対象の判定〈`selectAutoRunTargets` の `filterJpnOnlyEntries`〉と同じ関数 `isJpnGrade`**(計画の行の `grade` が Jpn1〜3 か国際 G1〜G3)。
 * 計画に載る地方は、交流重賞のほかに、事前分析が完了した地方の普通のレース(Issue #566)もある。後者は「地方(事前分析済み)」に出す(行があるときだけ。Issue #568)。
 * 準備の成否は morning タスクの状態(done=事前分析OK・failed=事前分析失敗・それ以外=未完了)。上限超過(cap)のスキップは失敗として数える。
 * 長さの保証は {@link fitEmbed}。
 */
export function buildSummaryEmbed(input: SummaryInput): CloudEmbed {
  const { progress } = input;
  const central = progress.rows.filter((r) => r.venue === "central");
  const narRows = progress.rows.filter((r) => r.venue === "nar");
  const jpnRows = narRows.filter((r) => isJpnGrade(r.grade ?? undefined));
  const otherNarRows = narRows.filter((r) => !isJpnGrade(r.grade ?? undefined));
  let ok = 0;
  let failed = 0;
  let incomplete = 0;
  let cap = 0;
  const skipCounts: Record<string, number> = {};
  for (const row of progress.rows) {
    const status = rowStatus(row);
    if (status === "ok") ok += 1;
    else if (status === "failed") failed += 1;
    else if (status === "incomplete") incomplete += 1;
    else if (row.skipReason === "cap") {
      failed += 1;
      cap += 1;
    } else {
      skipCounts[row.skipReason ?? "unknown"] = (skipCounts[row.skipReason ?? "unknown"] ?? 0) + 1;
    }
  }
  const failedVenues = progress.venues.filter((v) => v.state === "failed");
  const venueLabel = (v: PlanVenueState): string => (v.venue === "central" ? "中央" : "地方");

  const lines = [
    `対象 ${progress.rows.length} 件(中央 ${central.length}・地方 ${narRows.length}〈うち交流重賞 ${jpnRows.length}〉)`,
    `事前分析OK ${ok} / 失敗 ${failed}${cap > 0 ? `(うち上限超過 ${cap})` : ""} / 未完了 ${incomplete}`,
  ];
  const skipParts = SKIP_BREAKDOWN_ORDER.filter((reason) => (skipCounts[reason] ?? 0) > 0).map((reason) => `${SKIP_LABELS[reason]} ${skipCounts[reason]}`);
  if (skipParts.length > 0) {
    lines.push(`スキップ: ${skipParts.join("・")}`);
  }
  if (incomplete > 0) {
    lines.push(`※ 未完了 ${incomplete} 件のまま送信しています`);
  }
  for (const v of failedVenues) {
    lines.push(`⚠ ${venueLabel(v)}の${listFailureText(v)}`);
  }
  if (progress.offsetMinutes !== null) {
    lines.push(`発走の ${progress.offsetMinutes} 分前に自動で分析します${progress.offsetSource === "default-fallback" ? "(設定を読めなかったため、既定値で計画しました)" : ""}`);
  }

  const fields: EmbedField[] = [];
  // 中央: 場ごと。
  const byVenue = new Map<string, PlanRow[]>();
  for (const row of central) {
    const name = row.venueName ?? venueNameFromRaceId(row.raceId);
    byVenue.set(name, [...(byVenue.get(name) ?? []), row]); // field の名前に出すときに escape する(キーは生のまま。同じ会場を束ねるため)
  }
  for (const [name, rows] of byVenue) {
    fields.push({ name: escapeDiscordMarkdown(name), value: [...rows].sort(byRaceNumber).map((r) => rowLine(r, false)).join("\n") });
  }
  const centralVenue = progress.venues.find((v) => v.venue === "central");
  if (central.length === 0 && centralVenue !== undefined) {
    fields.push({ name: "中央", value: centralVenue.state === "failed" ? listFailureText(centralVenue) : "一覧が空でした(0件)" });
  }
  // 地方: 交流重賞。
  const narVenue = progress.venues.find((v) => v.venue === "nar");
  if (narVenue !== undefined || jpnRows.length > 0) {
    let value: string;
    if (jpnRows.length > 0) {
      value = [...jpnRows].sort(byRaceNumber).map((r) => rowLine(r, true)).join("\n");
    } else if (narVenue?.state === "failed") {
      value = listFailureText(narVenue);
    } else if (narVenue?.listed === 0) {
      value = "一覧が空でした(0件)";
    } else if (narVenue?.listed !== null && narVenue?.listed !== undefined) {
      value = `交流重賞はありません(一覧 ${narVenue.listed} 件)`;
    } else {
      value = "対象はありません";
    }
    fields.push({ name: "地方 交流重賞", value });
  }
  // 地方: 交流重賞以外(事前分析が完了して計画に載ったレース。Issue #566・#568)。行があるときだけ出す。
  if (otherNarRows.length > 0) {
    fields.push({ name: "地方(事前分析済み)", value: [...otherNarRows].sort(byRaceNumber).map((r) => rowLine(r, true)).join("\n") });
  }

  const color = failedVenues.length > 0 || (ok === 0 && failed > 0) ? COLOR_RED : failed > 0 || incomplete > 0 ? COLOR_ORANGE : COLOR_GREEN;
  return fitEmbed({ title: `事前分析 ${slashDateWithWeekday(input.kaisaiDate)} 開催分`, description: lines.join("\n"), color, fields });
}

// ---- 23 時の再実行後も事前分析が失敗しているときの通知(Issue #249)----

export interface PlanFailureInput {
  /** 開催日(YYYYMMDD。翌日の開催日)。 */
  readonly kaisaiDate: string;
  readonly progress: PlanProgress;
  /** {@link judgePlanRescue} が返した理由(判定の時点の件数)。 */
  readonly reasons: PlanFailureReasons;
}

/**
 * 23 時の再実行の後も、翌日の事前分析に失敗が残っているときの通知(日単位の DO が、判定の時点で材料を作る)。**色(失敗色)に頼らず、文字(【失敗】・⚠・件数)で伝える。**
 * 会場の失敗(F2)・計画が確定していない(F1)・上限超過(cap)のスキップがあれば、そのレースは自動では分析されないので「手動で実行してください」、それらが無く事前分析の失敗・未完了だけ(F3・F4)なら「発走前の分析は予定どおり行われます」。
 * 失敗・未完了のレースは fields に出す(成功・スキップは出さない)。長さの保証は {@link fitEmbed}。
 */
export function buildPlanFailureEmbed(input: PlanFailureInput): CloudEmbed {
  const { progress, reasons } = input;
  const label = slashDateWithWeekday(input.kaisaiDate);
  const lines = [`【失敗】23 時の再実行後も、事前分析が完了していません(対象: ${label}開催分)`];
  if (reasons.planNotFinal) {
    lines.push("⚠ 計画が確定していません");
  }
  for (const failure of reasons.venueFailures) {
    const state = progress.venues.find((v) => v.venue === failure.venue);
    lines.push(`⚠ ${failure.venue === "central" ? "中央" : "地方"}の${listFailureText(state ?? { venue: failure.venue, state: "failed", attempts: 0, reason: failure.reason, listed: null, targeted: null })}`);
  }
  const failedTotal = reasons.morningFailed + reasons.capSkipped;
  if (failedTotal > 0 || reasons.morningIncomplete > 0) {
    lines.push(`事前分析: 失敗 ${failedTotal} 件${reasons.capSkipped > 0 ? `(うち上限超過 ${reasons.capSkipped})` : ""} / 未完了 ${reasons.morningIncomplete} 件`);
  }
  // 影響の文は事実に合わせる: 会場の失敗・計画の未確定 → その会場のレースは自動では分析されない / 上限超過(cap)のスキップ → そのレースは分析されない / どちらでもなければ予定どおり。
  const venueLost = reasons.planNotFinal || reasons.venueFailures.length > 0;
  if (venueLost) {
    lines.push("一覧を取得できなかった会場のレースは、自動では分析されません。画面から手動で実行してください。");
  }
  if (reasons.capSkipped > 0) {
    lines.push("上限超過でスキップされたレースは、自動では分析されません。画面から手動で実行してください。");
  }
  if (!venueLost && reasons.capSkipped === 0) {
    lines.push("発走前の分析は予定どおり行われます。");
  }

  // 失敗(上限超過を含む)・未完了のレース。中央は場名つき、地方も場名つき(rowLine の withVenue)。
  const problem = progress.rows.filter((r) => rowStatus(r) === "failed" || rowStatus(r) === "incomplete" || (r.state === "skipped" && r.skipReason === "cap"));
  const fields: EmbedField[] = [];
  if (problem.length > 0) {
    fields.push({ name: "失敗・未完了のレース", value: [...problem].sort(byRaceNumber).map((r) => rowLine(r, true)).join("\n") });
  }
  return fitEmbed({ title: `事前分析の失敗 ${label}`, description: lines.join("\n"), color: COLOR_RED, fields });
}

/** {@link buildPlanFailureEmbed} を組み立てられなかったときの最小の通知(固定文と日付だけ)。通知の失敗が判定を止めないための代わり。 */
export function buildPlanFailureMinimalEmbed(kaisaiDate: string): CloudEmbed {
  const label = slashDateWithWeekday(kaisaiDate);
  return fitEmbed({ title: `事前分析の失敗 ${label}`, description: `【失敗】23 時の再実行後も、事前分析が完了していません(対象: ${label}開催分)。画面で確認してください。`, color: COLOR_RED });
}

// ---- 出馬表の見出しを読めなかったレースの通知(Issue #522)----

const HEADER_UNREAD_TITLE = "出馬表の見出しを読めませんでした";

export interface HeaderUnreadInput {
  /** 開催日(YYYYMMDD)。 */
  readonly kaisaiDate: string;
  /** 件数(`summarizeHeaderUnread`)。 */
  readonly summary: HeaderUnreadSummary;
  /** 例: 最初に見つかったレース。 */
  readonly example: { readonly label: RaceLabel; readonly items: readonly HeaderItem[] };
}

/**
 * 出馬表の見出しから馬場状態か芝の柵を読めなかった中央のレースがあったときの通知(日単位の DO が、送る時点の表から作る)。**色(橙)に頼らず、文字(【要確認】・件数)で伝える。**
 * 形の変化(Issue #521)と未発表は見分けられないので、両方の可能性を書く。影響の説明は、実際に読めなかった項目(件数が 1 以上)の分だけを出す(事実に合わせる)。
 * 例は 1 つ(最初に見つかったレース。会場名・レース名は netkeiba 由来なので `raceTitle` が無害化する)。長さの保証は {@link fitEmbed}。
 */
export function buildHeaderUnreadEmbed(input: HeaderUnreadInput): CloudEmbed {
  const { summary, example } = input;
  const lines = [
    `【要確認】本日の中央のレース ${summary.races} 件で、出馬表の見出しから馬場状態か芝の柵を読めませんでした。`,
    "netkeiba の表示の形が変わった可能性があります。馬場や柵の発表前など、未発表のときも同じように読めません。",
    `読めなかった項目: 馬場状態 ${summary.track} 件 / 柵(芝) ${summary.fence} 件 / 天候も読めなかったレース ${summary.weather} 件`,
  ];
  if (summary.track > 0) {
    lines.push("馬場状態を読めないと、道悪の補正がかからず、プロンプトの馬場の行が「不明」になります。");
  }
  if (summary.fence > 0) {
    lines.push("柵を読めないと、芝の柵の日数を数えられません。");
  }
  lines.push("この通知は 1 日に 1 回です。");
  const fields: EmbedField[] = [{ name: "例(最初に見つかったレース)", value: `${raceTitle(example.label)}: ${example.items.join("・")}` }];
  return fitEmbed({ title: `${HEADER_UNREAD_TITLE} ${slashDateWithWeekday(input.kaisaiDate)}`, description: lines.join("\n"), color: COLOR_ORANGE, fields });
}

/** {@link buildHeaderUnreadEmbed} を組み立てられなかったときの最小の通知(固定文と日付だけ)。 */
export function buildHeaderUnreadMinimalEmbed(kaisaiDate: string): CloudEmbed {
  return fitEmbed({
    title: `${HEADER_UNREAD_TITLE} ${slashDateWithWeekday(kaisaiDate)}`,
    description: "【要確認】出馬表の見出しから馬場状態か芝の柵を読めなかった中央のレースがあります。画面で確認してください。",
    color: COLOR_ORANGE,
  });
}

// ---- JRA の出馬表の取得の失敗の通知(Issue #874)----

/** 失敗した 1 か所。`venue` は JRA の場コード(2 桁。無ければ全体)、`left` は取り残したレース数(朝の段だけ)。 */
export interface JraEntriesFailureItem {
  readonly venue?: string;
  readonly step: JraFailureStep;
  readonly word: string;
  readonly left?: number;
}

export interface JraEntriesFailureInput {
  /** 取りに行く(行った)開催日(YYYYMMDD)。 */
  readonly kaisaiDate: string;
  /** `eve` = 開催日の前夜の試し読み / `morning` = 開催日の朝の本番の取得。 */
  readonly phase: "eve" | "morning";
  readonly items: readonly JraEntriesFailureItem[];
}

/**
 * JRA の出馬表を取れなかったときの通知(Issue #874)。前夜の試し読みと、朝の本番の取得が同じ部品を使う(見出しと冒頭の文だけが違う)。
 * **日本語の説明を主にして、内部の語は括弧で添える。** URL・例外の文面は載せない(語は {@link sanitizeJraFailureWord} を通る。場コードは 2 桁の数字だけ)。
 * 色(橙)に頼らず、文字(【要確認】)でも伝える。項目は 24 まで(超えた分は件数だけ)。長さの保証は {@link fitEmbed}。
 */
export function buildJraEntriesFailureEmbed(input: JraEntriesFailureInput): CloudEmbed {
  const label = slashDateWithWeekday(input.kaisaiDate);
  const eve = input.phase === "eve";
  const lines = eve
    ? [
        `【要確認】翌日(${label}開催分)の JRA の出馬表を、前夜のうちに 1 レース分だけ試しに取りましたが、読めませんでした。`,
        "このままだと、当日の朝の取得も失敗する可能性があります。",
      ]
    : [
        `【要確認】本日(${label}開催分)の JRA の出馬表を、取りきれませんでした(取り直しの回数を使い切るか、取得の時間が過ぎました)。`,
        "取れなかった場では、初めて出る馬の血統などが発走前に入らず、それを使う画面(新モデルの印)の材料が欠けることがあります。",
      ];
  lines.push("この通知は 1 日に 1 回です。");
  const shown = input.items.slice(0, 24);
  const fields: EmbedField[] = shown.map((item) => {
    const venueName = item.venue !== undefined && /^\d{2}$/.test(item.venue) ? (VENUE_BY_TRACK_CODE.get(item.venue) ?? `場コード${item.venue}`) : "全体";
    const left = item.left !== undefined && Number.isInteger(item.left) && item.left > 0 ? ` 取り残し ${item.left} レース。` : "";
    return { name: venueName, value: `${JRA_FAILURE_STEP_LABEL[item.step]}: ${describeJraFailure(item.word, item.step)}${left}` };
  });
  if (input.items.length > shown.length) {
    lines.push(`ほか ${input.items.length - shown.length} 件。`);
  }
  return fitEmbed({
    title: eve ? `JRA の出馬表を試し読みできませんでした ${label}` : `JRA の出馬表を取得できませんでした ${label}`,
    description: lines.join("\n"),
    color: COLOR_ORANGE,
    fields,
  });
}
