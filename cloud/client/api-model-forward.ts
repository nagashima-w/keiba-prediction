/**
 * 新モデルの前向きの記録(`GET /api/model-forward`。Issue #827)の API 呼び出しと応答のパーサ。DOM に触れない純ロジックで、`fetch` は注入する。
 *
 * **応答を信用しない**: 読む項目の型を検査し、外れたら、その口(summary か races)だけを「読めない(`bad_shape`)」にする(推測で埋めない。一部の行だけを採らない)。
 * 全体の形が違う(`ok` が true でない・口の `kind` が語彙の外)ときは、応答全体を想定外にする。**サーバの文面は読まない**(失敗は固定の種類名だけ)。
 */
import { classify, getJson, isNum, isRecord, isStr, strOrNull, type ApiFailure, type FetchLike } from "./api";

/** 読めない理由(サーバと同じ固定の種類名)。 */
export const FORWARD_UNAVAILABLE_REASONS = ["no_binding", "timeout", "http", "bad_shape", "error"] as const;
export type ForwardUnavailableReason = (typeof FORWARD_UNAVAILABLE_REASONS)[number];
export type ForwardUnavailable = { readonly kind: "unavailable"; readonly reason: ForwardUnavailableReason };
export type ForwardPart<T> = { readonly kind: "ok"; readonly data: T } | ForwardUnavailable;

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

export const FORWARD_RACE_STATES = ["settled", "pending", "excluded", "dropped", "awaiting_result"] as const;
export type ForwardRaceState = (typeof FORWARD_RACE_STATES)[number];

export interface ForwardRace {
  readonly race_id: string;
  readonly date: string;
  readonly start: string;
  readonly state: ForwardRaceState;
  readonly reason: string | null;
  readonly bets: readonly number[];
  readonly stake: number | null;
  readonly ret: number | null;
  readonly hit: boolean | null;
  /** 競馬場名・R・レース名(Issue #831。サーバが付ける。取れなければ null)。 */
  readonly venue_name: string | null;
  readonly race_number: number | null;
  readonly race_name: string | null;
}

export interface ForwardData {
  readonly summary: ForwardPart<ForwardSummary>;
  readonly races: ForwardPart<readonly ForwardRace[]>;
}

export type ForwardResult = { readonly ok: true; readonly data: ForwardData } | { readonly ok: false; readonly error: ApiFailure };

const isCount = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && v >= 0;
const numOrNull = (v: unknown): v is number | null => v === null || isNum(v);
const isDate = (v: unknown): v is string => isStr(v) && /^\d{4}-\d{2}-\d{2}$/.test(v);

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

function readSummary(raw: unknown): ForwardSummary | null {
  if (!isRecord(raw)) return null;
  const { since, deadline, first_date, last_date, n_target, usable, days, races_bet, bets, stake, ret, ci_from_days, unread } = raw;
  if (!isDate(since) || !isDate(deadline) || !(first_date === null || isDate(first_date)) || !(last_date === null || isDate(last_date))) return null;
  if (![n_target, usable, days, races_bet, bets, stake, ret, ci_from_days, unread].every(isCount)) return null;
  const R = raw["R"];
  const d = raw["dLL5"];
  if (!isRecord(R) || !isRecord(d)) return null;
  const rCi = readInterval(R["ci"]);
  const dCi = readInterval(d["ci"]);
  if (rCi === undefined || dCi === undefined || !numOrNull(R["value"]) || !isNum(R["level"]) || !numOrNull(d["value"]) || !isCount(d["n"]) || !isNum(d["level"])) return null;
  const pending = readCounts(raw["pending"]);
  const excluded = readCounts(raw["excluded"]);
  const dropped = readCounts(raw["dropped"]);
  if (pending === null || excluded === null || dropped === null) return null;
  return {
    since, deadline, first_date, last_date,
    n_target: n_target as number, usable: usable as number, days: days as number, races_bet: races_bet as number, bets: bets as number, stake: stake as number, ret: ret as number,
    R: { value: R["value"], ci: rCi, level: R["level"] },
    dLL5: { value: d["value"], n: d["n"], ci: dCi, level: d["level"] },
    ci_from_days: ci_from_days as number,
    pending, excluded, dropped,
    unread: unread as number,
  };
}

function readRace(raw: unknown): ForwardRace | null {
  if (!isRecord(raw)) return null;
  const { race_id, date, start, state, reason, bets, stake, ret, hit, venue_name, race_number, race_name } = raw;
  if (!isStr(race_id) || !isDate(date) || !isStr(start) || !isStr(state) || !(FORWARD_RACE_STATES as readonly string[]).includes(state) || !strOrNull(reason)) return null;
  if (!Array.isArray(bets) || !bets.every((b) => isNum(b) && Number.isInteger(b))) return null;
  if (!(stake === null || isCount(stake)) || !(ret === null || isCount(ret)) || !(hit === null || typeof hit === "boolean")) return null;
  // state ごとの null の約束(サーバが検査済みだが、画面でも再検査する): 数えた(settled)は賭け金・払戻・的中が揃い、ほかは 3 つとも null。
  if (state === "settled" ? stake === null || ret === null || hit === null : stake !== null || ret !== null || hit !== null) return null;
  if (!strOrNull(venue_name) || !strOrNull(race_name) || !(race_number === null || (isNum(race_number) && Number.isInteger(race_number) && race_number >= 1))) return null;
  return { race_id, date, start, state: state as ForwardRaceState, reason, bets: bets as number[], stake, ret, hit, venue_name, race_number, race_name };
}

function readRaces(raw: unknown): ForwardRace[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ForwardRace[] = [];
  for (const r of raw) {
    const one = readRace(r);
    if (one === null) return null;
    out.push(one);
  }
  return out;
}

/** 口 1 つ分(`{kind:"ok", data}` か `{kind:"unavailable", reason}`)。形が違えば全体を想定外にするため undefined を返す。崩れた中身は bad_shape にする。 */
function readPart<T>(raw: unknown, read: (data: unknown) => T | null): ForwardPart<T> | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw["kind"] === "unavailable") {
    const reason = raw["reason"];
    return (FORWARD_UNAVAILABLE_REASONS as readonly unknown[]).includes(reason) ? { kind: "unavailable", reason: reason as ForwardUnavailableReason } : undefined;
  }
  if (raw["kind"] !== "ok") return undefined;
  const data = read(raw["data"]);
  return data === null ? { kind: "unavailable", reason: "bad_shape" } : { kind: "ok", data };
}

export function parseModelForwardResponse(status: number, body: unknown): ForwardResult {
  if (status !== 200) return { ok: false, error: classify(status, body) };
  if (isRecord(body) && body["ok"] === true) {
    const summary = readPart(body["summary"], readSummary);
    const races = readPart(body["races"], readRaces);
    if (summary !== undefined && races !== undefined) return { ok: true, data: { summary, races } };
  }
  return { ok: false, error: { kind: "unexpected", httpStatus: status } };
}

/** `GET /api/model-forward`(クエリなし)。例外は network(例外の文面は持ち込まない)。 */
export async function fetchModelForward(fetchLike: FetchLike): Promise<ForwardResult> {
  const got = await getJson(fetchLike, "/api/model-forward");
  return got === null ? { ok: false, error: { kind: "network" } } : parseModelForwardResponse(got.status, got.body);
}
