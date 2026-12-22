/**
 * #649 段階 4 の抽出の SQL(`scripts/shadow-compare-649/extract.sql`)のテスト。
 * 本番の D1 の代わりに、メモリ上の SQLite に作り物の行を入れて流す。
 */

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SHADOW_MODEL_NODDS, SHADOW_MODEL_ODDS } from "../../packages/core/src/ev/stat-shadow-coef.js";

const sql = readFileSync(new URL("../shadow-compare-649/extract.sql", import.meta.url), "utf8");

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE analyses (id INTEGER PRIMARY KEY, race_id TEXT, analyzed_at TEXT, start_time TEXT);
    CREATE TABLE race_archive (race_id TEXT PRIMARY KEY, kind TEXT, race_date TEXT);
    CREATE TABLE analysis_horses (analysis_id INTEGER, umaban INTEGER, adjusted_prob REAL);
    CREATE TABLE analysis_shadow_horses (analysis_id INTEGER, umaban INTEGER, market_q REAL);
    CREATE TABLE analysis_shadow_probs (analysis_id INTEGER, umaban INTEGER, model TEXT, win_prob REAL, top2_prob REAL, top3_prob REAL);
    CREATE TABLE race_results (race_id TEXT, umaban INTEGER, finish_position INTEGER, scratched INTEGER);
  `);
  let id = 0;
  const add = (raceId: string, kind: string, date: string, models: string[]): void => {
    id++;
    db.exec(`INSERT OR IGNORE INTO race_archive VALUES ('${raceId}','${kind}','${date}')`);
    db.exec(`INSERT INTO analyses VALUES (${id},'${raceId}','${date}T00:15:00.000Z','09:45')`);
    db.exec(`INSERT INTO analysis_horses VALUES (${id},1,0.55)`);
    db.exec(`INSERT INTO analysis_shadow_horses VALUES (${id},1,0.25)`);
    db.exec(`INSERT OR IGNORE INTO race_results VALUES ('${raceId}',1,2,0)`);
    for (const m of models) {
      const v = m === SHADOW_MODEL_ODDS ? "0.1,0.2,0.3" : m === SHADOW_MODEL_NODDS ? "0.6,0.7,0.8" : "0.9,0.9,0.9";
      db.exec(`INSERT INTO analysis_shadow_probs VALUES (${id},1,'${m}',${v})`);
    }
  };
  const both = [SHADOW_MODEL_ODDS, SHADOW_MODEL_NODDS];
  add("in-first", "central", "2026-11-08", both); // 1
  add("in-last", "central", "2026-12-19", [...both, "other-model"]); // 2
  add("before", "central", "2026-11-07", both); // 3
  add("after", "central", "2026-12-20", both); // 4
  add("nar", "nar", "2026-11-08", both); // 5
  add("odds-only", "central", "2026-11-08", [SHADOW_MODEL_ODDS]); // 6
  add("noodds-only", "central", "2026-11-08", [SHADOW_MODEL_NODDS]); // 7
  return db;
}

describe("抽出の SQL", () => {
  it("読み出しの 1 文で、先頭が WITH(読むだけの道具が受け付ける形)", () => {
    expect(sql.startsWith("WITH")).toBe(true);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b/i);
  });

  it("中央・11/8〜12/19・2 モデルがそろう分析だけを、1 頭 1 行で返す。オッズ入りとオッズなしを取り違えない", () => {
    const rows = database().prepare(sql).all();
    expect(rows.map((r) => r["race_id"])).toEqual(["in-first", "in-last"]);
    expect({ ...rows[0] }).toEqual({
      race_id: "in-first",
      race_date: "2026-11-08",
      analysis_id: 1,
      analyzed_at: "2026-11-08T00:15:00.000Z",
      start_time: "09:45",
      umaban: 1,
      adjusted_prob: 0.55,
      market_q: 0.25,
      odds_win: 0.1,
      odds_top2: 0.2,
      odds_top3: 0.3,
      noodds_win: 0.6,
      noodds_top2: 0.7,
      noodds_top3: 0.8,
      finish_position: 2,
      scratched: 0,
    });
  });
});
