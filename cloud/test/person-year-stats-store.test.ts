import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { JockeyResultsStore } from "../../packages/core/src/scraper/jockey-results-store";
import type { TrainerResultsStore } from "../../packages/core/src/scraper/trainer-results-store";
import { createPersonStatsStores, isPersonYearReadEnabled, personYearJockeyStore, personYearTrainerStore, type PersonYearDb } from "../src/person-year-stats-store";
import { D1JockeyResultsStore } from "../src/jockey-results-repository";
import { D1TrainerResultsStore } from "../src/trainer-results-repository";
import { INSERT_PERSON_YEAR_SEED_SQL, seedsFromFixtures, SHUTUBA_202603020211 } from "./person-year-fixtures";
import { runPreRace } from "./person-year-race-harness";
import { openMigratedDb } from "./sql-plan";

/**
 * Issue #729 段階 B: 中央の騎手・調教師の年度別成績を、netkeiba の集計ではなく自前の集計(`person_year`)から読む保存先。
 * D1 は migration を当てた `node:sqlite` を D1 の形に包んだもの(本物の D1 は *.integration.test.ts)。
 */

function asD1(db: DatabaseSync): PersonYearDb {
  return {
    prepare: (sql: string) => ({
      bind: (...binds: unknown[]) => ({
        all: async () => ({ results: db.prepare(sql).all(...(binds as never[])).map((r) => ({ ...(r as object) })) }),
      }),
    }),
  } as unknown as PersonYearDb;
}

function seed(db: DatabaseSync, kind: "jockey" | "trainer", id: string, year: number, starts: number, placed: number): void {
  db.prepare(INSERT_PERSON_YEAR_SEED_SQL).run(kind, id, year, starts, placed);
}

/** 呼び出しを記録する偽の netkeiba 側の保存先。 */
function fakeFallback() {
  const calls: unknown[][] = [];
  const hit = new Map([["X", { fetchedAtMs: 1, years: [] }]]);
  const store = {
    calls,
    hit,
    async loadMany(ids: readonly string[], kind: string) {
      calls.push(["load", ids, kind]);
      return hit;
    },
    async saveMany(kind: string, entries: readonly unknown[]) {
      calls.push(["save", kind, entries]);
    },
  };
  return store;
}

let db: DatabaseSync;
beforeEach(() => {
  db = openMigratedDb();
});

describe.each([
  ["騎手", "jockey", personYearJockeyStore as (d: PersonYearDb, f: never) => JockeyResultsStore | TrainerResultsStore],
  ["調教師", "trainer", personYearTrainerStore as (d: PersonYearDb, f: never) => JockeyResultsStore | TrainerResultsStore],
] as const)("%sの保存先", (_name, kind, make) => {
  const build = (fallback: ReturnType<typeof fakeFallback>) => make(asD1(db), fallback as never);

  it("中央は person_year を読み、年の新しい順で返す。netkeiba 側の保存先は読まない。別の種別の行は混ざらない", async () => {
    seed(db, kind, "01", 2025, 100, 30);
    seed(db, kind, "01", 2026, 50, 10);
    seed(db, kind === "jockey" ? "trainer" : "jockey", "01", 2024, 999, 999);
    const fallback = fakeFallback();
    const out = await build(fallback).loadMany(["01"], "central");
    expect(out.get("01")!.years).toEqual([
      { year: 2026, starts: 50, placed: 10 },
      { year: 2025, starts: 100, placed: 30 },
    ]);
    expect(fallback.calls).toEqual([]);
  });

  it("行が無い人は、空の年の一覧で返す(取得したが行が無い、と同じ扱い。netkeiba に出ない)", async () => {
    seed(db, kind, "01", 2025, 100, 30);
    const out = await build(fakeFallback()).loadMany(["01", "99"], "central");
    expect([...out.keys()].sort()).toEqual(["01", "99"]);
    expect(out.get("99")!.years).toEqual([]);
  });

  it("依頼した全員が 0 行なら、netkeiba 側の保存先を読んで返す(集計が空のときは切り替え前と同じ動き)", async () => {
    seed(db, kind, "01", 2025, 100, 30);
    const fallback = fakeFallback();
    const out = await build(fallback).loadMany(["98", "99"], "central");
    expect(out).toBe(fallback.hit);
    expect(fallback.calls).toEqual([["load", ["98", "99"], "central"]]);
  });

  it("取得日時は常に新しい扱い: 翌年のレースの 1 月 1 日より後で、現在時刻との差が鮮度の上限以内", async () => {
    seed(db, kind, "01", 2025, 100, 30);
    const at = (await build(fakeFallback()).loadMany(["01"], "central")).get("01")!.fetchedAtMs;
    expect(at).toBeGreaterThanOrEqual(Date.parse("2200-01-01T00:00:00Z"));
    expect(Date.now() - at).toBeLessThanOrEqual(0);
  });

  it("地方は netkeiba 側の保存先に任せる(person_year は読まない)", async () => {
    seed(db, kind, "01", 2025, 100, 30);
    const fallback = fakeFallback();
    const out = await build(fallback).loadMany(["01"], "nar");
    expect(out).toBe(fallback.hit);
    expect(fallback.calls).toEqual([["load", ["01"], "nar"]]);
  });

  it("保存は netkeiba 側の保存先に任せる(netkeiba に戻したときに書く)", async () => {
    const fallback = fakeFallback();
    await build(fallback).saveMany("central", [] as never);
    expect(fallback.calls).toEqual([["save", "central", []]]);
  });
});

describe("戻し用の var(PERSON_YEAR_READ_ENABLED)", () => {
  it('"1"(前後の空白は無視)だけが有効', () => {
    expect(isPersonYearReadEnabled("1")).toBe(true);
    expect(isPersonYearReadEnabled(" 1 ")).toBe(true);
    for (const v of [undefined, "", "0", "true", "11"]) expect(isPersonYearReadEnabled(v)).toBe(false);
  });

  it("有効でなければ、netkeiba の保存先をそのまま使う(従来の動き)。有効なら自前の集計に替わる", async () => {
    seed(db, "jockey", "01", 2025, 100, 30);
    seed(db, "trainer", "01", 2025, 100, 30);
    for (const off of [undefined, "0"]) {
      const s = createPersonStatsStores(asD1(db) as never, off);
      expect(s.jockeyStore).toBeInstanceOf(D1JockeyResultsStore);
      expect(s.trainerStore).toBeInstanceOf(D1TrainerResultsStore);
    }
    const on = createPersonStatsStores(asD1(db) as never, "1");
    expect((await on.jockeyStore.loadMany(["01"], "central")).get("01")!.years).toHaveLength(1);
    expect((await on.trainerStore.loadMany(["01"], "central")).get("01")!.years).toHaveLength(1);
  });
});

describe("createPersonStatsStores の地方は、D1 の netkeiba の表(jockey_results・trainer_results)を読む", () => {
  it.each([undefined, "1"])("var が %s でも、地方は D1 の保存ぶんを返す", async (flag) => {
    db.prepare("INSERT INTO jockey_results (jockey_id, kind, years_json, fetched_at) VALUES ('01', 'nar', '[[2025,10,3]]', 5)").run();
    db.prepare("INSERT INTO trainer_results (trainer_id, kind, years_json, fetched_at) VALUES ('02', 'nar', '[[2025,20,4]]', 6)").run();
    const s = createPersonStatsStores(asD1(db) as never, flag);
    expect((await s.jockeyStore.loadMany(["01"], "nar")).get("01")).toEqual({ fetchedAtMs: 5, years: [{ year: 2025, starts: 10, placed: 3 }] });
    expect((await s.trainerStore.loadMany(["02"], "nar")).get("02")).toEqual({ fetchedAtMs: 6, years: [{ year: 2025, starts: 20, placed: 4 }] });
  });
});

describe("発走前の分析(中央)で、自前の集計を使う", () => {
  const storesOn = () => {
    for (const s of seedsFromFixtures()) seed(db, s.personKind, s.personId, s.year, s.starts, s.placed);
    const fallback = { loadMany: async () => new Map(), saveMany: async () => undefined };
    return { jockeyStore: personYearJockeyStore(asD1(db), fallback), trainerStore: personYearTrainerStore(asD1(db), fallback) };
  };
  const statsUrls = (urls: string[]) => urls.filter((u) => u.includes("/jockey/result.html") || u.includes("/trainer/result.html"));

  it("jockey/result・trainer/result の取得が 0 本で、騎手成績・調教師成績の補正は掛かる", async () => {
    const without = await runPreRace({ jockeyStore: undefined, trainerStore: undefined });
    expect(statsUrls(without.urls).length).toBeGreaterThan(0); // 前提: 保存先が無ければ取りに行く
    const own = await runPreRace(storesOn());
    expect(statsUrls(own.urls)).toEqual([]);
    const applied = (name: string) => own.record.horses.filter((h) => (h.contributions as { biasName: string; applied: boolean }[]).some((c) => c.biasName === name && c.applied)).length;
    expect(applied("騎手成績")).toBe(SHUTUBA_202603020211.horses.length);
    // 調教師は窓(2024・2025年)に出走のある 3 人(01126・01092・01175)だけ。ほかのフィクスチャは 2026 年の行しか無い
    expect(applied("調教師成績")).toBe(3);
  });

  it("集計が空のときは netkeiba に戻る(取得する)", async () => {
    const fallback = { loadMany: async () => new Map(), saveMany: async () => undefined };
    const own = await runPreRace({ jockeyStore: personYearJockeyStore(asD1(db), fallback), trainerStore: personYearTrainerStore(asD1(db), fallback) });
    expect(statsUrls(own.urls).length).toBeGreaterThan(0);
  });
});
