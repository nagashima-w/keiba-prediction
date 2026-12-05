/**
 * 新モデルの前向きの記録の読み取り(Issue #827。`GET /api/model-forward`)。別の Worker(`env.MODEL`)の `GET /model/f720/summary` と
 * `GET /model/f720/races?from=&to=` を並行に 1 回ずつ取り、画面に要る項目だけに狭めて返す。
 *
 *  - **応答を信用しない**: `format` の文字列・必須の項目の型・state ごとの null の約束を検査し、外れたら、その口を「読めない」(`bad_shape`)にする。推測で値を埋めない。
 *    races は 1 件でも崩れていれば一覧ごと「読めない」(部分だけ出すと、累計と食い違って見えるため)。summary と races は独立(片方が読めなくても、もう片方は出す)。
 *  - **失敗は固定の種類名だけ**({@link ForwardUnavailableReason})。例外の文面・相手の `message` は返さない。
 *  - R・ΔLL5 の値と信頼区間は丸めず、切り詰めずに出す(区間の下限は 0 未満もあり得る)。
 *  - `loadModelForward` は、こちらの D1・R2 には触れない純ロジック。`Fetcher`・時刻は注入する。
 *  - レースの競馬場・R・レース名(Issue #831)は別の関数 {@link attachRaceNames} で付ける。名前を引く処理は注入する(D1 に触れるのはそちら側)。
 *    引く処理が失敗しても節は壊さず、名前だけ null にする。上流の応答の検査(1 件崩れたら一覧ごと bad_shape)は変えない。
 */
import { venueNameFromRaceId } from "../../packages/core/src/analysis/venue-codes";
import { MODEL_BASE_URL } from "./model-hook";

/** 相手の口ごとの時間切れ(ミリ秒)。相手は呼ぶたびに結果の頁を読むので、画面の確率の読み取り(2 秒)より長くとる。 */
export const MODEL_FORWARD_TIMEOUT_MS = 5000;
/** 記録の始まり(summary の `since` と同じ。races の `from`)。 */
export const MODEL_FORWARD_FROM = "2026-11-26";

export const SUMMARY_FORMAT = "f720-summary/1";
export const RACES_FORMAT = "f720-races/1";

/** 読めない理由(固定の種類名)。 */
export type ForwardUnavailableReason = "no_binding" | "timeout" | "http" | "bad_shape" | "error";
export type ForwardUnavailable = { readonly kind: "unavailable"; readonly reason: ForwardUnavailableReason };

export type ForwardInterval = readonly [number, number];

export interface ForwardSummary {
  readonly since: string;
  readonly deadline: string;
  readonly first_date: string | null;
  readonly last_date: string | null;
  readonly n_target: number;
  readonly usable: number;
  readonly days: number;
  readonly races_bet: number;
  readonly bets: number;
  readonly stake: number;
  readonly ret: number;
  readonly R: { readonly value: number | null; readonly ci: ForwardInterval | null; readonly level: number };
  readonly dLL5: { readonly value: number | null; readonly n: number; readonly ci: ForwardInterval | null; readonly level: number };
  readonly ci_from_days: number;
  readonly pending: Readonly<Record<string, number>>;
  readonly excluded: Readonly<Record<string, number>>;
  readonly dropped: Readonly<Record<string, number>>;
  readonly unread: number;
}

export const RACE_STATES = ["settled", "pending", "excluded", "dropped", "awaiting_result"] as const;
export type ForwardRaceState = (typeof RACE_STATES)[number];

/** 上流(新モデルの Worker)が返すレース 1 件(画面に要る項目だけ)。 */
export interface ForwardRaceBase {
  readonly race_id: string;
  readonly date: string;
  readonly start: string;
  readonly state: ForwardRaceState;
  readonly reason: string | null;
  readonly bets: readonly number[];
  readonly stake: number | null;
  readonly ret: number | null;
  readonly hit: boolean | null;
}

/** 画面へ返すレース 1 件。上流の項目に、競馬場・R・レース名(取れなければ null。Issue #831)を足したもの。 */
export interface ForwardRace extends ForwardRaceBase {
  readonly venue_name: string | null;
  readonly race_number: number | null;
  readonly race_name: string | null;
}

export type ForwardPart<T> = { readonly kind: "ok"; readonly data: T } | ForwardUnavailable;
/** `loadModelForward` の結果(上流の応答だけ。名前はまだ付いていない)。 */
export interface ModelForwardLoaded {
  readonly ok: true;
  readonly summary: ForwardPart<ForwardSummary>;
  readonly races: ForwardPart<readonly ForwardRaceBase[]>;
}
/** `GET /api/model-forward` の本体(名前を付けたあと)。 */
export interface ModelForwardBody {
  readonly ok: true;
  readonly summary: ForwardPart<ForwardSummary>;
  readonly races: ForwardPart<readonly ForwardRace[]>;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const START_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const RACE_ID_RE = /^\d{12}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isDate = (v: unknown): v is string => typeof v === "string" && DATE_RE.test(v);
const numOrNull = (v: unknown): v is number | null => v === null || isNum(v);

function readInterval(v: unknown): ForwardInterval | null | undefined {
  if (v === null) return null;
  if (Array.isArray(v) && v.length === 2 && isNum(v[0]) && isNum(v[1])) return [v[0], v[1]];
  return undefined;
}

function readCounts(v: unknown): Record<string, number> | null {
  if (!isRecord(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) {
    if (!isCount(n)) return null;
    out[k] = n;
  }
  return out;
}

/** summary の応答を検査し、画面に要る項目だけに狭める。崩れていれば null。 */
export function readForwardSummary(raw: unknown): ForwardSummary | null {
  if (!isRecord(raw) || raw["format"] !== SUMMARY_FORMAT) return null;
  const { since, deadline, first_date, last_date, n_target, usable, days, races_bet, bets, stake, ret, ci_from_days, unread } = raw;
  if (!isDate(since) || !isDate(deadline)) return null;
  if (!(first_date === null || isDate(first_date)) || !(last_date === null || isDate(last_date))) return null;
  if (![n_target, usable, days, races_bet, bets, stake, ret, ci_from_days, unread].every(isCount)) return null;
  const R = raw["R"];
  const dLL5 = raw["dLL5"];
  if (!isRecord(R) || !isRecord(dLL5)) return null;
  const rCi = readInterval(R["ci"]);
  const dCi = readInterval(dLL5["ci"]);
  if (rCi === undefined || dCi === undefined) return null;
  if (!numOrNull(R["value"]) || !isNum(R["level"]) || !numOrNull(dLL5["value"]) || !isCount(dLL5["n"]) || !isNum(dLL5["level"])) return null;
  const pending = readCounts(raw["pending"]);
  const excluded = readCounts(raw["excluded"]);
  const dropped = readCounts(raw["dropped"]);
  if (pending === null || excluded === null || dropped === null) return null;
  return {
    since, deadline, first_date, last_date,
    n_target: n_target as number, usable: usable as number, days: days as number, races_bet: races_bet as number, bets: bets as number, stake: stake as number, ret: ret as number,
    R: { value: R["value"], ci: rCi, level: R["level"] },
    dLL5: { value: dLL5["value"], n: dLL5["n"], ci: dCi, level: dLL5["level"] },
    ci_from_days: ci_from_days as number,
    pending, excluded, dropped,
    unread: unread as number,
  };
}

function readRace(raw: unknown): ForwardRaceBase | null {
  if (!isRecord(raw)) return null;
  const { race_id, date, start, state, reason, bets, stake, ret, hit } = raw;
  if (typeof race_id !== "string" || !RACE_ID_RE.test(race_id) || !isDate(date)) return null;
  if (typeof start !== "string" || !(start === "" || START_RE.test(start))) return null;
  if (typeof state !== "string" || !(RACE_STATES as readonly string[]).includes(state)) return null;
  if (!(reason === null || typeof reason === "string")) return null;
  if (!Array.isArray(bets)) return null;
  for (let i = 0; i < bets.length; i++) {
    const b = bets[i];
    if (typeof b !== "number" || !Number.isInteger(b) || b < 1 || (i > 0 && b <= (bets[i - 1] as number))) return null;
  }
  if (state === "settled") {
    if (!isCount(stake) || !isCount(ret) || typeof hit !== "boolean") return null;
  } else if (stake !== null || ret !== null || hit !== null) {
    return null;
  }
  return { race_id, date, start, state: state as ForwardRaceState, reason, bets: bets as number[], stake: stake as number | null, ret: ret as number | null, hit: hit as boolean | null };
}

/** races の応答を検査する。1 件でも崩れていれば null(部分だけは返さない)。 */
export function readForwardRaces(raw: unknown): ForwardRaceBase[] | null {
  if (!isRecord(raw) || raw["format"] !== RACES_FORMAT || !Array.isArray(raw["races"])) return null;
  const out: ForwardRaceBase[] = [];
  for (const r of raw["races"]) {
    const one = readRace(r);
    if (one === null) return null;
    out.push(one);
  }
  return out;
}

/** 今日(JST)の日付(YYYY-MM-DD)。 */
export function jstDateOf(now: Date): string {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 時間切れ(`AbortSignal.timeout` は `TimeoutError`、取り消しは `AbortError`)。DOMException が Error を継がない実行環境も考えて、name だけを見る。 */
function isTimeoutError(e: unknown): boolean {
  const name = typeof e === "object" && e !== null ? (e as { name?: unknown }).name : undefined;
  return name === "TimeoutError" || name === "AbortError";
}

async function getPart<T>(model: Fetcher, path: string, read: (raw: unknown) => T | null): Promise<ForwardPart<T>> {
  try {
    const res = await model.fetch(`${MODEL_BASE_URL}${path}`, { method: "GET", signal: AbortSignal.timeout(MODEL_FORWARD_TIMEOUT_MS) });
    if (res.status !== 200) return { kind: "unavailable", reason: "http" };
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      return { kind: "unavailable", reason: "bad_shape" };
    }
    const data = read(raw);
    return data === null ? { kind: "unavailable", reason: "bad_shape" } : { kind: "ok", data };
  } catch (e) {
    return { kind: "unavailable", reason: isTimeoutError(e) ? "timeout" : "error" };
  }
}

/** summary と races を並行に 1 回ずつ取って、画面向けの本体を作る。MODEL が無い構成は、どちらも `no_binding`。 */
export async function loadModelForward(model: Fetcher | undefined, now: Date): Promise<ModelForwardLoaded> {
  if (model === undefined) {
    const none: ForwardUnavailable = { kind: "unavailable", reason: "no_binding" };
    return { ok: true, summary: none, races: none };
  }
  const [summary, races] = await Promise.all([
    getPart(model, "/model/f720/summary", readForwardSummary),
    getPart(model, `/model/f720/races?from=${MODEL_FORWARD_FROM}&to=${jstDateOf(now)}`, readForwardRaces),
  ]);
  return { ok: true, summary, races };
}

/** race_id(12 桁)から競馬場名と R を求める(Issue #831)。不正な id・未知の場コードでも throw せず、求められない側を null にする。R は末尾 2 桁(1〜99)。 */
export function raceLabelParts(raceId: string): { readonly venue_name: string | null; readonly race_number: number | null } {
  if (!RACE_ID_RE.test(raceId)) return { venue_name: null, race_number: null };
  let venue: string | null = null;
  try {
    venue = venueNameFromRaceId(raceId);
  } catch {
    venue = null;
  }
  const n = Number(raceId.slice(10, 12));
  return { venue_name: venue, race_number: n >= 1 ? n : null };
}

/** race_id の配列から、レース名の Map を引く処理(D1 の読み取りを注入する)。 */
export type RaceNameLookup = (raceIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;

/**
 * 一覧の各レースに競馬場・R・レース名を付ける(Issue #831)。一覧が読めない・空のときは引かない。重複を除いた race_id で、引く処理を 1 回だけ呼ぶ。
 * 引く処理が throw したら全レースの名前を null にする(節は壊さない)。summary はそのまま返す。
 */
export async function attachRaceNames(loaded: ModelForwardLoaded, lookup: RaceNameLookup): Promise<ModelForwardBody> {
  if (loaded.races.kind !== "ok") return { ok: true, summary: loaded.summary, races: loaded.races };
  const rows = loaded.races.data;
  let names: ReadonlyMap<string, string> = new Map();
  if (rows.length > 0) {
    try {
      names = await lookup([...new Set(rows.map((r) => r.race_id))]);
    } catch {
      names = new Map();
    }
  }
  const data: ForwardRace[] = rows.map((r) => ({ ...r, ...raceLabelParts(r.race_id), race_name: names.get(r.race_id) ?? null }));
  return { ok: true, summary: loaded.summary, races: { kind: "ok", data } };
}
