/**
 * 新モデルのレースの一覧に付けるレース名の読み取り(Issue #831)。本番の D1 の `analyses.race_name` を読むだけ。
 * 同じレースに分析が複数あるときは、`race_name` が NULL でない最新(分析日時の降順、同時刻は id の降順)の 1 件を使う。
 * 一覧の race_id は `json_each(?)` で 1 つの JSON に束縛し、索引 `idx_analyses_race_analyzed (race_id, analyzed_at)` を引く(`docs/db-sql-rules.md`)。
 */

/** 束縛: race_id の JSON 配列 1 つ。レースごとに 1 行。 */
export const SELECT_RACE_NAMES_SQL = `SELECT race_id, race_name FROM (
  SELECT race_id, race_name, ROW_NUMBER() OVER (PARTITION BY race_id ORDER BY analyzed_at DESC, id DESC) AS rn
  FROM analyses WHERE race_id IN (SELECT value FROM json_each(?)) AND race_name IS NOT NULL
) WHERE rn = 1`;

/** 読むのに要る D1 の最小の形(`env.DB` と、テストの偽物の両方が満たす)。 */
export interface RaceNameDb {
  prepare(sql: string): { bind(...values: unknown[]): { all<T = unknown>(): Promise<{ results?: T[] }> } };
}

/** race_id → レース名。文字列でない名前の行は捨てる。D1 の失敗は呼び出し側(`attachRaceNames`)が受ける。 */
export async function readRaceNames(db: RaceNameDb, raceIds: readonly string[]): Promise<Map<string, string>> {
  const { results } = await db.prepare(SELECT_RACE_NAMES_SQL).bind(JSON.stringify(raceIds)).all<{ race_id: unknown; race_name: unknown }>();
  const out = new Map<string, string>();
  for (const r of results ?? []) {
    if (typeof r.race_id === "string" && typeof r.race_name === "string") out.set(r.race_id, r.race_name);
  }
  return out;
}
