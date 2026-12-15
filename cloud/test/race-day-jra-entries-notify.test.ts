import { afterEach, describe, expect, it } from "vitest";

import { JRA_ENTRIES_LAST_JST, JRA_ENTRIES_MAX_ATTEMPTS, JRA_ENTRIES_META_STATE, JRA_ENTRIES_PROBE_VENUE, JraEntriesStage, type JraEntriesFacts } from "../src/race-day-jra-entries";
import type { JraPageFailure } from "../src/jra-entries-fetch";
import { fakeCname, fakeFetcher, fakeStore, world, type FakeStore, type World, type Trace } from "./jra-entries-fakes";
import { openNodeSql, type NodeSql } from "./node-sql";
import { installFetchTrap } from "./fetch-trap";

/**
 * Issue #874: 朝の本番の出馬表の取得(`JraEntriesStage`)が、取りきれなかったときの Discord の通知の材料(1 日に高々 1 通)。
 * 知らせる時点は「段が終わるとき」(全部の場が済むか、試行を使い切るか)か「これ以上取り直せないとき」(次の取り直しが 15:00 以降)。取得口・保存先・通知は偽。実際の JRA には出ない。
 */

installFetchTrap();

const DATE = "20261219";
const jst = (s: string): number => Date.parse(`${s}+09:00`);
const AT_0700 = jst("2026-12-19T07:00:00");
const MIN = 60_000;

const opened: NodeSql[] = [];
afterEach(() => {
  for (const sql of opened.splice(0)) sql.close();
});

const GOOD_FACTS: JraEntriesFacts = { kaisaiDate: DATE, planFinalized: true, centralListed: true, venueCodes: ["06", "09", "05"] };

interface Put {
  key: string;
  payload: string;
}
interface Harness {
  stage: JraEntriesStage;
  sql: NodeSql;
  store: FakeStore;
  clock: { now: number };
  w: World;
  trace: Trace;
  puts: Put[];
  warns: string[];
}

function harness(options: { now?: number; world?: World; facts?: Partial<JraEntriesFacts>; noNotify?: boolean; putThrows?: boolean; sql?: NodeSql } = {}): Harness {
  const sql = options.sql ?? openNodeSql();
  if (options.sql === undefined) opened.push(sql);
  sql.exec("CREATE TABLE IF NOT EXISTS race_day_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const store = fakeStore();
  const w = options.world ?? world({ "05": 12, "06": 12, "09": 12 });
  const { fetcher, trace } = fakeFetcher(w);
  const clock = { now: options.now ?? AT_0700 };
  const puts: Put[] = [];
  const warns: string[] = [];
  const stage = new JraEntriesStage({
    sql,
    now: () => clock.now,
    fetcher,
    store,
    notify:
      options.noNotify === true
        ? undefined
        : {
            putReady: (key, payload) => {
              if (options.putThrows === true) throw new Error("通知の表に書けない");
              puts.push({ key, payload });
            },
          },
    onWarn: (m) => warns.push(m),
    facts: () => ({ ...GOOD_FACTS, ...options.facts }),
  });
  return { stage, sql, store, clock, w, trace, puts, warns };
}

/** 動ける間、時計を期限まで進めて 1 ステップずつ実行する。 */
async function runAll(h: Harness, limit = 40): Promise<number> {
  let steps = 0;
  for (let i = 0; i < limit; i++) {
    const due = h.stage.dueAtMs();
    if (due === null) break;
    h.clock.now = Math.max(h.clock.now, due);
    if (!h.stage.runnable()) break;
    await h.stage.run();
    steps += 1;
  }
  return steps;
}

/** どのレースも `word` で失敗させる(試行の上限の回数ぶん)。 */
function failAllRaces(w: World, word: JraPageFailure, venues: readonly string[]): void {
  for (const v of venues) {
    for (let r = 1; r <= (w.venues[v] ?? 0); r++) {
      w.failRace.set(fakeCname(DATE, v, r), Array.from({ length: JRA_ENTRIES_MAX_ATTEMPTS }, () => word));
    }
  }
}

describe("今回の事故の型: 全場が race-mismatch(3 回ずつ)", () => {
  it("段が終わるまで通知は積まず、終わった時点で 1 通だけ積む。場ごとの語・取り残しのレース数が載る", async () => {
    const h = harness();
    failAllRaces(h.w, "race-mismatch", ["05", "06", "09"]);
    // 開催の選択 + 3 場 × 3 回 = 10 ステップのうち、最後の 1 つ前までは積まれない。
    let steps = 0;
    let putsBeforeLast = -1;
    for (let i = 0; i < 40; i++) {
      const due = h.stage.dueAtMs();
      if (due === null) break;
      h.clock.now = Math.max(h.clock.now, due);
      putsBeforeLast = h.puts.length;
      await h.stage.run();
      steps += 1;
    }
    expect(steps).toBe(10);
    expect(putsBeforeLast).toBe(0); // 最後のステップの直前まで 0 通
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.key).toBe("jra-entries-morning");
    const payload = h.puts[0]!.payload;
    for (const name of ["東京", "中山", "阪神"]) {
      expect(payload, name).toContain(name);
    }
    expect(payload).toContain("(race-mismatch)");
    expect(payload).toContain("取り残し 12 レース");
    expect(payload).toContain("出馬表の詳細");
    expect(payload).not.toMatch(/https?:/);
    expect(h.stage.dueAtMs()).toBeNull();
  });
  it("終わったあとに run しても、2 通目は積まれない(1 日 1 通)", async () => {
    const h = harness();
    failAllRaces(h.w, "race-mismatch", ["05", "06", "09"]);
    await runAll(h);
    h.clock.now += 60 * MIN;
    await h.stage.run();
    expect(h.puts).toHaveLength(1);
  });
});

describe("通知を積まない・積む条件", () => {
  it("全部読めた日は積まない", async () => {
    const h = harness();
    await runAll(h);
    expect(h.puts).toEqual([]);
  });
  it("途中で失敗しても、取り直して全部読めたら積まない", async () => {
    const h = harness();
    h.w.failRace.set(fakeCname(DATE, "06", 3), ["race-mismatch"]);
    await runAll(h);
    expect(h.puts).toEqual([]);
  });
  it("1 場だけ使い切った日は、その場だけを載せる(読めた場は載せない)", async () => {
    const h = harness();
    failAllRaces(h.w, "shape-mismatch", ["09"]);
    await runAll(h);
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("阪神");
    expect(h.puts[0]!.payload).not.toContain("中山");
    expect(h.puts[0]!.payload).toContain("(shape-mismatch)");
  });
  it("一部のレースだけ取れた場も、取り残しの数つきで載る", async () => {
    const h = harness();
    for (const r of [4, 5]) h.w.failRace.set(fakeCname(DATE, "06", r), Array.from({ length: 3 }, () => "race-mismatch" as JraPageFailure));
    await runAll(h);
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("取り残し 2 レース");
  });
  it("開催の選択を試行の上限まで読めなかった日は、場なし(全体)の項目で積む", async () => {
    const h = harness();
    h.w.failVenueList.push("http-503", "http-503", "http-503");
    await runAll(h);
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("全体");
    expect(h.puts[0]!.payload).toContain("開催の選択");
    expect(h.puts[0]!.payload).toContain("(http-503)");
  });
  it("レースの選択を読めなかった場は、レースの選択の失敗として載る(まだ公開されていない可能性の添え書きつき)", async () => {
    const h = harness({ world: world({ "06": 12 }), facts: { venueCodes: ["06"] } });
    h.w.failRaceList.set("06", ["shape-mismatch", "shape-mismatch", "shape-mismatch", "shape-mismatch"]);
    await runAll(h);
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("レースの選択");
    expect(h.puts[0]!.payload).toContain("まだ公開されていない可能性もあります");
  });
});

describe("想定外の例外で使い切った場は other(想定外の失敗)と出る。time-limit は本当に着手できなかった場だけ", () => {
  it("開催の選択の回が毎回、想定外の例外 → 全体の項目が (other)。time-limit は出ない", async () => {
    const h = harness();
    h.w.throwOnOpen = true;
    await runAll(h);
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("(other)");
    expect(h.puts[0]!.payload).toContain("想定外の失敗");
    expect(h.puts[0]!.payload).not.toContain("time-limit");
    expect(h.puts[0]!.payload).not.toContain("15:00");
  });
  it("場ごとの回が毎回、想定外の例外 → どの場も (other)。time-limit は出ない", async () => {
    const h = harness();
    await runAll(h, 1); // 開催の選択だけは読めた
    h.w.throwOnOpen = true;
    await runAll(h);
    expect(h.puts).toHaveLength(1);
    for (const name of ["東京", "中山", "阪神"]) expect(h.puts[0]!.payload).toContain(name); // 前提: 3 場とも載っている
    expect(h.puts[0]!.payload.split("(other)").length - 1).toBe(3);
    expect(h.puts[0]!.payload).not.toContain("time-limit");
  });
  it("対照: 本当に 15:00 までに着手できなかった場は time-limit のまま", async () => {
    const h = harness({ now: jst("2026-12-19T14:55:00") });
    failAllRaces(h.w, "race-mismatch", ["05"]);
    await h.stage.run();
    await runAll(h, 1);
    expect(h.puts[0]!.payload).toContain("(time-limit)");
    expect(h.puts[0]!.payload).toContain("(race-mismatch)");
  });
});

describe("取得の時間(15:00)", () => {
  it("次の取り直しが 15:00 以降になる失敗は、その時点で知らせる(使い切るのを待たない)。着手できなかった場は time-limit として載る", async () => {
    const h = harness({ now: jst("2026-12-19T14:55:00") });
    failAllRaces(h.w, "race-mismatch", ["05"]);
    expect(JRA_ENTRIES_LAST_JST).toBe("15:00");
    await h.stage.run(); // 開催の選択
    await runAll(h, 1); // 05 の 1 回目: 失敗 → 次は 10 分後 = 15:05
    expect(h.stage.dueAtMs()).toBeNull();
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("(race-mismatch)");
    expect(h.puts[0]!.payload).toContain("(time-limit)"); // 06・09 は着手できなかった
  });
});

describe("朝の段は前夜の試しの場コード 99 を場として数えない", () => {
  it("D1 に 99 の記録(前夜の試し)があっても、朝の段はそれを場にも取り残しにも使わず、通知にも載せない", async () => {
    const h = harness();
    h.store.claimed.add(`${DATE}:${JRA_ENTRIES_PROBE_VENUE}:1`);
    h.store.doneVenues.add(JRA_ENTRIES_PROBE_VENUE);
    failAllRaces(h.w, "race-mismatch", ["05", "06", "09"]);
    await runAll(h);
    expect(h.store.claims.map((c) => c.venue).filter((v) => v === "99")).toEqual([]);
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).not.toContain("場コード99");
    const state = JSON.parse((h.sql.exec("SELECT value FROM race_day_meta WHERE key = ?", JRA_ENTRIES_META_STATE).toArray() as { value: string }[])[0]!.value) as { venues: { code: string }[] };
    expect(state.venues.map((v) => v.code)).toEqual(["05", "06", "09"]);
  });
  it("開催の選択に 99 が出ても(計画の場が空のとき)、場として取りに行かない", async () => {
    const h = harness({ world: world({ "06": 12, "99": 12 }), facts: { venueCodes: [] } });
    await runAll(h);
    expect(h.trace.calls.some((c) => c === "races:99")).toBe(false);
    expect(h.trace.calls.some((c) => c.includes("99") && c.startsWith("race:") && c.slice(9, 11) === "99")).toBe(false);
  });
});

describe("通知が無効・書けない", () => {
  it("notify なし(webhook なし)なら、何も積まず、取得は今までどおり動く", async () => {
    const h = harness({ noNotify: true });
    failAllRaces(h.w, "race-mismatch", ["05", "06", "09"]);
    await runAll(h);
    expect(h.puts).toEqual([]);
    expect(h.stage.dueAtMs()).toBeNull();
  });
  it("通知の表に書けなくても run は投げず、警告を出して終わる", async () => {
    const h = harness({ putThrows: true });
    failAllRaces(h.w, "race-mismatch", ["05", "06", "09"]);
    await runAll(h);
    expect(h.warns.some((m) => m.includes("通知の材料を積めませんでした"))).toBe(true);
    expect(h.stage.dueAtMs()).toBeNull();
  });
});

describe("保存した状態の互換", () => {
  it("失敗の語を持たない古い状態(#874 より前の JSON)を読んでも、続きが動く", async () => {
    const h = harness();
    const old = { discoveryAttempts: 1, discoveryLimit: 3, discovered: true, rediscovered: false, venues: [{ code: "06", drl: `pw01drl00062026050220261219/BB`, races: [fakeCname(DATE, "06", 1)], attempts: 0, done: false }] };
    h.sql.exec("INSERT INTO race_day_meta (key, value) VALUES (?, ?)", JRA_ENTRIES_META_STATE, JSON.stringify(old));
    await runAll(h);
    expect(h.trace.calls).toEqual([`race:${fakeCname(DATE, "06", 1)}`]);
    expect(h.puts).toEqual([]);
  });
});
