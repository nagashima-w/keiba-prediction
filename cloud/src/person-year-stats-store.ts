/**
 * 中央の分析が使う騎手・調教師の年度別成績を、netkeiba の集計ではなく自前の集計(D1 の `person_year`。Issue #729)から読む保存先(段階 B)。
 * core の {@link JockeyResultsStore}・{@link TrainerResultsStore} を満たすので、`scrapeRace` は変えない(依頼した人が保存先にあれば netkeiba に出ない)。
 *
 * ## 中央
 * 依頼した全員ぶんを返す。行が無い人は年の一覧が空(netkeiba の「取得したが行が無い」と同じ扱い)。
 * 取得日時は常に新しい扱い({@link ALWAYS_FRESH_MS}。鮮度の判定は騎手が 7 日以内、調教師がレースの年の 1 月 1 日以降で、現在時刻にすると翌年のレースの分析で調教師が古い扱いになる)。
 * **依頼した全員が 0 行なら netkeiba の保存先(`fallback`)を読んで返す**(切り替え前と同じ動き。集計が空のときに全員が黙って「データなし」になるのを防ぎ、貯めた `jockey_results`・`trainer_results` も使う。空の Map を返すと、保存先に無い扱いで取り直し、取得の上限で調教師がそろわない)。D1 の読みの失敗は投げる(`scrapeRace` は netkeiba の取得に回る)。
 * 前日までの結果だけが入る: `person_year` の元(`race_archive`)は今日より前の開催日だけ(過去の結果の取得)。過去日の分析は、年の窓に当年が入らない。
 * 集計は 2021 年以降だけ。2022 年以前のレースを後から分析すると、窓の 2020 年以前が欠ける。
 *
 * ## 地方
 * netkeiba の保存先(`fallback`)にそのまま任せる(自前の集計は中央だけ)。保存も同じ保存先へ(中央で netkeiba に戻したときの保存も)。
 */
import type { RaceIdVenueKind } from "../../packages/core/src/scraper/ids";
import type { JockeyResultsStore } from "../../packages/core/src/scraper/jockey-results-store";
import type { JockeyYearRecord } from "../../packages/core/src/scraper/parse-jockey-results";
import type { TrainerResultsStore } from "../../packages/core/src/scraper/trainer-results-store";
import { D1JockeyResultsStore, type JockeyResultsDb } from "./jockey-results-repository";
import { D1TrainerResultsStore } from "./trainer-results-repository";

/** D1 のうち使う部分。 */
export type PersonYearDb = JockeyResultsDb;

/** 保存先の取得日時として返す値(どの鮮度の判定でも新しいとされる値)。 */
export const ALWAYS_FRESH_MS = Number.MAX_SAFE_INTEGER;

/** 依頼した人の全部の年の行。束縛は (種別, ID の JSON 配列)。主キー (person_kind, person_id, year) の引き。並べ替えは呼び出し側で行う。 */
export const SELECT_PERSON_YEARS_SQL =
  "SELECT person_id AS personId, year, starts, placed FROM person_year WHERE person_kind = ? AND person_id IN (SELECT value FROM json_each(?))";

/** 自前の集計から読むかの設定(Worker の var `PERSON_YEAR_READ_ENABLED`)。**文字列 `"1"`(前後の空白は無視)だけ**が有効。 */
export function isPersonYearReadEnabled(value: string | undefined): boolean {
  return value?.trim() === "1";
}

type Stored = { readonly fetchedAtMs: number; readonly years: readonly JockeyYearRecord[] };

/** 依頼した人ごとの年度別成績(新しい年が先)。依頼があって全員が 0 行なら null(呼び出し側が netkeiba の保存先を読む)。 */
async function loadPersonYears(db: PersonYearDb, personKind: "jockey" | "trainer", ids: readonly string[]): Promise<ReadonlyMap<string, Stored> | null> {
  const out = new Map<string, Stored>();
  if (ids.length === 0) return out;
  const { results } = await db
    .prepare(SELECT_PERSON_YEARS_SQL)
    .bind(personKind, JSON.stringify(ids))
    .all<{ personId: string; year: number; starts: number; placed: number }>();
  if (results.length === 0) return null;
  const byId = new Map<string, JockeyYearRecord[]>(ids.map((id) => [id, []]));
  for (const r of results) byId.get(r.personId)?.push({ year: r.year, starts: r.starts, placed: r.placed });
  for (const [id, years] of byId) out.set(id, { fetchedAtMs: ALWAYS_FRESH_MS, years: years.sort((a, b) => b.year - a.year) });
  return out;
}

export function personYearJockeyStore(db: PersonYearDb, fallback: JockeyResultsStore): JockeyResultsStore {
  return {
    loadMany: async (ids, kind: RaceIdVenueKind) => (kind === "central" ? await loadPersonYears(db, "jockey", ids) : null) ?? fallback.loadMany(ids, kind),
    saveMany: (kind, entries) => fallback.saveMany(kind, entries),
  };
}

export function personYearTrainerStore(db: PersonYearDb, fallback: TrainerResultsStore): TrainerResultsStore {
  return {
    loadMany: async (ids, kind: RaceIdVenueKind) => (kind === "central" ? await loadPersonYears(db, "trainer", ids) : null) ?? fallback.loadMany(ids, kind),
    saveMany: (kind, entries) => fallback.saveMany(kind, entries),
  };
}

/** 開催日の DO が使う、騎手・調教師の保存先。var が有効でなければ netkeiba の保存先だけ(戻し用)。 */
export function createPersonStatsStores(db: PersonYearDb, enabledVar: string | undefined): { jockeyStore: JockeyResultsStore; trainerStore: TrainerResultsStore } {
  const jockeyStore = new D1JockeyResultsStore({ db });
  const trainerStore = new D1TrainerResultsStore({ db });
  if (!isPersonYearReadEnabled(enabledVar)) return { jockeyStore, trainerStore };
  return { jockeyStore: personYearJockeyStore(db, jockeyStore), trainerStore: personYearTrainerStore(db, trainerStore) };
}
