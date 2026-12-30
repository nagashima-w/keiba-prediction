/**
 * 地方の発走 10 分前・5 分前の単勝・複勝の全頭のオッズの記録(Issue #919。中央〈#732〉の地方版)の、定数と DO の表。型と SQL だけ。手順は `race-day-nar-odds-snapshot-stage.ts`。
 *
 * ## DO の表 `race_day_nar_odds_snap`
 * 主キー (race_id, lead_min)。`lead_min` は 10 か 5。`state`: `pending` → `done`(D1 に保存した)| `abandoned`(保存を諦めた)。結果(`payload_json`)は保存の前に書く(保存の再試行で取り直さない)。
 * 中央の表(`race_day_odds_snap`)とは別にする(中央の段が地方の行を JRA の取得に流さないため)。
 */
import { oddsSnapshotDueMs, type OddsSnapshotState } from "./race-day-odds-snapshot";
import type { SqlLike } from "./sql-like";

/**
 * 当日ファイルの取得の最小の間隔。公式の説明書は当日ファイルを 2 分に 1 回までとする。最後の取得時刻は送信の直前の `now` で記録するため、120 秒ちょうどだと実際の送信の間隔がわずかに下回りうるので 5 秒の余裕を持たせる。
 * 1 本に全場・全レースが入るので、全体で 1 つの間隔。
 */
export const NAR_ODDS_FETCH_INTERVAL_MS = 125_000;
export const NAR_ODDS_SNAPSHOT_LEAD_MINS = [10, 5] as const;
export type NarOddsLeadMin = (typeof NAR_ODDS_SNAPSHOT_LEAD_MINS)[number];
/** `race_day_meta` に持つ、最後に取りに行った時刻の鍵。 */
export const NAR_ODDS_LAST_FETCH_KEY = "nar_odds_last_fetch_ms";

export interface NarOddsTaskRow {
  readonly race_id: string;
  readonly lead_min: NarOddsLeadMin;
  readonly kaisai_date: string;
  readonly start_ms: number;
  readonly due_ms: number;
  readonly state: OddsSnapshotState;
  readonly attempts: number;
  readonly save_attempts: number;
  readonly next_try_at: number | null;
  readonly payload_json: string | null;
}

export class NarOddsSnapshotStore {
  constructor(private readonly sql: SqlLike) {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS race_day_nar_odds_snap (
         race_id TEXT NOT NULL, lead_min INTEGER NOT NULL, kaisai_date TEXT NOT NULL, start_ms INTEGER NOT NULL, due_ms INTEGER NOT NULL, state TEXT NOT NULL,
         attempts INTEGER NOT NULL DEFAULT 0, save_attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER, payload_json TEXT,
         PRIMARY KEY (race_id, lead_min))`,
    );
  }

  /** 10 分前・5 分前の行を積む。発走を過ぎていれば積まない(false)。既にある行は変えない。 */
  register(reg: { readonly raceId: string; readonly kaisaiDate: string; readonly startMs: number; readonly now: number }): boolean {
    if (reg.startMs <= reg.now) {
      return false;
    }
    for (const leadMin of NAR_ODDS_SNAPSHOT_LEAD_MINS) {
      this.sql.exec(
        "INSERT INTO race_day_nar_odds_snap (race_id, lead_min, kaisai_date, start_ms, due_ms, state) VALUES (?, ?, ?, ?, ?, 'pending') ON CONFLICT(race_id, lead_min) DO NOTHING",
        reg.raceId,
        leadMin,
        reg.kaisaiDate,
        reg.startMs,
        oddsSnapshotDueMs(leadMin, reg.startMs, reg.kaisaiDate),
      );
    }
    return true;
  }

  /** 起こす時刻が来ている pending の行(5 分前を先に。同じなら時刻・レース ID の順)。 */
  dueRows(now: number): NarOddsTaskRow[] {
    return this.sql
      .exec("SELECT * FROM race_day_nar_odds_snap WHERE state = 'pending' AND COALESCE(next_try_at, due_ms) <= ? ORDER BY lead_min, COALESCE(next_try_at, due_ms), race_id", now)
      .toArray() as NarOddsTaskRow[];
  }

  /**
   * アラームの候補(pending が無ければ null)。取得が要る行(結果がまだ無い)は「行の時刻と、次に取れる時刻 `fetchableAtMs` の遅いほう」、結果があって保存を待つ行はその時刻のまま。
   * 間隔を待つ間に「今」を返し続けないようにするため。
   */
  nextAtMs(fetchableAtMs: number): number | null {
    const rows = this.sql
      .exec("SELECT MIN(CASE WHEN payload_json IS NULL THEN MAX(COALESCE(next_try_at, due_ms), ?) ELSE COALESCE(next_try_at, due_ms) END) AS t FROM race_day_nar_odds_snap WHERE state = 'pending'", fetchableAtMs)
      .toArray() as { t: number | null }[];
    return rows[0]?.t ?? null;
  }

  setResult(raceId: string, leadMin: NarOddsLeadMin, attempts: number, payloadJson: string): void {
    this.sql.exec("UPDATE race_day_nar_odds_snap SET attempts = ?, payload_json = ?, next_try_at = NULL WHERE race_id = ? AND lead_min = ?", attempts, payloadJson, raceId, leadMin);
  }

  markFetchRetry(raceId: string, leadMin: NarOddsLeadMin, attempts: number, nextTryAt: number): void {
    this.sql.exec("UPDATE race_day_nar_odds_snap SET attempts = ?, next_try_at = ? WHERE race_id = ? AND lead_min = ?", attempts, nextTryAt, raceId, leadMin);
  }

  markSaveRetry(raceId: string, leadMin: NarOddsLeadMin, saveAttempts: number, nextTryAt: number): void {
    this.sql.exec("UPDATE race_day_nar_odds_snap SET save_attempts = ?, next_try_at = ? WHERE race_id = ? AND lead_min = ?", saveAttempts, nextTryAt, raceId, leadMin);
  }

  markDone(raceId: string, leadMin: NarOddsLeadMin): void {
    this.sql.exec("UPDATE race_day_nar_odds_snap SET state = 'done', next_try_at = NULL WHERE race_id = ? AND lead_min = ?", raceId, leadMin);
  }

  markAbandoned(raceId: string, leadMin: NarOddsLeadMin, saveAttempts: number): void {
    this.sql.exec("UPDATE race_day_nar_odds_snap SET state = 'abandoned', save_attempts = ?, next_try_at = NULL WHERE race_id = ? AND lead_min = ?", saveAttempts, raceId, leadMin);
  }

  /** 行の全部(テスト・診断用)。 */
  rows(): NarOddsTaskRow[] {
    return this.sql.exec("SELECT * FROM race_day_nar_odds_snap ORDER BY race_id, lead_min DESC").toArray() as NarOddsTaskRow[];
  }
}
