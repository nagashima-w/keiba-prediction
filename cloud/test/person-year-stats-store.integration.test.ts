import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { personYearJockeyStore, personYearTrainerStore, SELECT_PERSON_YEARS_SQL } from "../src/person-year-stats-store";
import { D1JockeyResultsStore } from "../src/jockey-results-repository";
import { D1TrainerResultsStore } from "../src/trainer-results-repository";
import { openLocalBindings, type LocalBindings } from "./local-bindings";
import { INSERT_PERSON_YEAR_SEED_SQL, seedsFromFixtures } from "./person-year-fixtures";
import { runPreRace } from "./person-year-race-harness";

/** Issue #729 段階 B: 本物の D1(workerd)で、`person_year` の読み取り行数と、netkeiba 由来の値と同じ値なら prior が一致することを固定する。 */

let local: LocalBindings;
beforeAll(async () => {
  local = await openLocalBindings();
}, 180_000);
afterAll(async () => {
  await local?.dispose();
});
beforeEach(async () => {
  await local.reset();
});

const insert = (kind: string, id: string, year: number, starts: number, placed: number) => local.db.prepare(INSERT_PERSON_YEAR_SEED_SQL).bind(kind, id, year, starts, placed);

describe("person_year の読み取り", () => {
  it("読む行は、依頼した人の行だけ(ほかの人の行・別の種別の行は読まない)", async () => {
    await local.db.batch([
      insert("jockey", "01", 2025, 10, 3),
      insert("jockey", "01", 2026, 10, 3),
      ...Array.from({ length: 80 }, (_, i) => insert("jockey", `z${i}`, 2025, 1, 0)),
      insert("trainer", "01", 2025, 10, 3),
    ]);
    const r = await local.db.prepare(SELECT_PERSON_YEARS_SQL).bind("jockey", JSON.stringify(["01", "99"])).all();
    expect(r.results).toHaveLength(2);
    // json_each の 2 行と person_year の 2 行程度。全走査なら 80 行を超える
    expect(r.meta.rows_read).toBeLessThanOrEqual(8);
  });
});

describe("発走前の分析の prior", () => {
  it("netkeiba のページから取った場合と、同じ値を person_year から読んだ場合で、prior と寄与度が一致する", async () => {
    // 騎手と調教師の取得は 1 回の取得で合わせて呼び出し 40 本までなので、1 回目だけでは調教師が一部しか取れない。2 回目は D1 の保存ぶんを読み、残りを取る
    const netkeibaStores = { jockeyStore: new D1JockeyResultsStore({ db: local.db }), trainerStore: new D1TrainerResultsStore({ db: local.db }) };
    const first = await runPreRace(netkeibaStores);
    const fromNetkeiba = await runPreRace(netkeibaStores);
    const saved = await local.db.prepare("SELECT (SELECT COUNT(*) FROM jockey_results) AS j, (SELECT COUNT(*) FROM trainer_results) AS t").first<{ j: number; t: number }>();
    expect(saved).toEqual({ j: 16, t: 16 }); // 前提: netkeiba 側は全員ぶんがそろっている
    await local.reset();
    await local.db.batch(seedsFromFixtures().map((s) => insert(s.personKind, s.personId, s.year, s.starts, s.placed)));
    const own = await runPreRace({
      jockeyStore: personYearJockeyStore(local.db, new D1JockeyResultsStore({ db: local.db })),
      trainerStore: personYearTrainerStore(local.db, new D1TrainerResultsStore({ db: local.db })),
    });
    expect(own.urls.filter((u) => u.includes("/result.html?id="))).toEqual([]);
    const view = (rec: typeof own.record) => rec.horses.map((h) => ({ umaban: h.umaban, prior: h.prior, contributions: h.contributions }));
    expect(view(own.record)).toEqual(view(fromNetkeiba.record));
    expect(first.urls.some((u) => u.includes("/jockey/result.html"))).toBe(true); // 前提: netkeiba 側は取得している
  });
});
