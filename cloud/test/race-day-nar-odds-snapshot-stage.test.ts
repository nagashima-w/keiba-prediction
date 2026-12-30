import { afterEach, describe, expect, it } from "vitest";

import type { NarOddsFetcher, NarOddsFetchResult } from "../src/nar-odds-fetch";
import { parseOddsSnapshotPayload, type OddsSnapshotPayload } from "../src/race-day-odds-snapshot";
import { NarOddsSnapshotStore, NAR_ODDS_FETCH_INTERVAL_MS } from "../src/race-day-nar-odds-snapshot";
import { NarOddsSnapshotStage } from "../src/race-day-nar-odds-snapshot-stage";
import { openNodeSql, type NodeSql } from "./node-sql";
import { narCsv, zipOf } from "./nar-odds-zip";

/**
 * Issue #919: 地方の発走 10 分前・5 分前の単勝・複勝の記録の段。取得口・保存先は偽、ストレージは `node:sqlite`、時計は手で進める。
 */
const DATE = "20261230";
const jst = (time: string): number => Date.parse(`2026-12-30T${time}:00+09:00`);
const R1 = "202636123001"; // 水沢 1R
const R2 = "202644123002"; // 大井 2R
const rowsOf = (venue: string, race: number): string[] => [`${venue},${DATE},${race},単勝,1,,,2.0,,1`, `${venue},${DATE},${race},複勝,1,,,1.1,1.5,1`, `${venue},${DATE},${race},単勝,2,,,4.0,,2`, `${venue},${DATE},${race},複勝,2,,,1.4,2.0,2`];
const FILE_SEC = 1798603577; // 2026-12-30 13:06:17 JST
const okZip = (rows: string[] = [...rowsOf("水沢", 1), ...rowsOf("大井", 2)]): NarOddsFetchResult => ({ ok: true, bytes: zipOf("20261230_odds.csv", narCsv(rows)), fileEpochSec: FILE_SEC });

const opened: NodeSql[] = [];
afterEach(() => {
  for (const sql of opened.splice(0)) sql.close();
});

function harness() {
  const sql = openNodeSql();
  opened.push(sql);
  const h = {
    clock: { now: jst("09:00") },
    saved: [] as OddsSnapshotPayload[][],
    fetches: [] as number[],
    lastFetch: null as number | null,
    lastFetchAtFetchStart: [] as (number | null)[],
    warnings: [] as string[],
    result: (): NarOddsFetchResult => okZip(),
    saveFails: 0,
    store: new NarOddsSnapshotStore(sql),
    stage: undefined as unknown as NarOddsSnapshotStage,
    sql,
  };
  const fetcher: NarOddsFetcher = {
    async fetch() {
      h.fetches.push(h.clock.now);
      h.lastFetchAtFetchStart.push(h.lastFetch);
      return h.result();
    },
  };
  h.stage = new NarOddsSnapshotStage({
    store: h.store,
    now: () => h.clock.now,
    onWarn: (m) => h.warnings.push(m),
    fetcher,
    sink: {
      async saveMany(payloads) {
        if (h.saveFails > 0) {
          h.saveFails -= 1;
          throw new Error("D1 失敗");
        }
        h.saved.push([...payloads]);
      },
    },
    lastFetch: { get: () => h.lastFetch, set: (ms) => void (h.lastFetch = ms) },
    colo: () => "NRT",
  });
  return h;
}
type H = ReturnType<typeof harness>;
const register = (h: H, raceId: string, time: string): boolean => h.stage.register(raceId, DATE, jst(time));
const states = (h: H) => h.store.rows().map((r) => [r.race_id, r.lead_min, r.state]);
/** アラームの候補の時刻まで時計を進めながら、候補が無くなるまで(多くとも 20 回)ステップを回す。 */
async function drain(h: H, from: number): Promise<void> {
  h.clock.now = from;
  for (let i = 0; i < 20 && h.stage.nextAtMs() !== null; i += 1) {
    h.clock.now = Math.max(h.clock.now, h.stage.nextAtMs()!);
    await h.stage.runStep();
  }
}

describe("予定を積む", () => {
  it("10 分前と 5 分前だけを積む。発走を過ぎていれば積まない。二度目は変えない", () => {
    const h = harness();
    expect(register(h, R1, "10:00")).toBe(true);
    expect(register(h, R1, "11:00")).toBe(true);
    expect(h.store.rows().map((r) => [r.lead_min, r.due_ms, r.start_ms])).toEqual([
      [10, jst("09:50"), jst("10:00")],
      [5, jst("09:55"), jst("10:00")],
    ]);
    h.clock.now = jst("10:00");
    expect(register(h, R2, "10:00")).toBe(false);
    expect(h.store.rows()).toHaveLength(2);
  });
});

describe("1 本の取得でまとめて埋める", () => {
  it("同じ時刻に来た行をまとめて 1 本で取り、1 回の保存で書く。時刻が来ていない行は埋めない。ファイル名の時刻を official_datetime に残す", async () => {
    const h = harness();
    register(h, R1, "10:00"); // 10 分前 09:50、5 分前 09:55
    register(h, R2, "10:05"); // 10 分前 09:55
    register(h, "202644123003", "10:30");
    h.clock.now = jst("09:50");
    await h.stage.runStep();
    h.clock.now = jst("09:55");
    const outcome = await h.stage.runStep();
    expect(outcome).toMatchObject({ kind: "ran", mode: "nar-odds-snapshot", result: "ok" });
    expect(h.fetches).toEqual([jst("09:50"), jst("09:55")]);
    expect(h.saved[1]!.map((p) => [p.raceId, p.leadMin, p.status])).toEqual([
      [R1, 5, "ok"],
      [R2, 10, "ok"],
    ]);
    expect(h.saved[1]![0]).toMatchObject({
      horses: [
        [1, 2, 1, 1.1, 1.5, null],
        [2, 4, 2, 1.4, 2, null],
      ],
      officialDatetime: "2026-12-30 13:06:17",
      oddsStatus: null,
      combos: null,
      takenAtMs: jst("09:55"),
      dueMs: jst("09:55"),
      startMs: jst("10:00"),
      attempts: 1,
    });
    for (const p of h.saved.flat()) expect(parseOddsSnapshotPayload(JSON.stringify(p))).not.toBeNull();
    expect(states(h).filter((s) => s[2] === "pending")).toEqual([[R2, 5, "pending"], ["202644123003", 10, "pending"], ["202644123003", 5, "pending"]]);
  });
});

describe("2 分に 1 回の間隔", () => {
  it("取りに行く前に最後の取得時刻を書く", async () => {
    const h = harness();
    register(h, R1, "10:00");
    h.clock.now = jst("09:50");
    await h.stage.runStep();
    expect(h.lastFetchAtFetchStart).toEqual([jst("09:50")]);
  });
  it("前の取得から 125 秒未満なら取らずに pending のまま(2 分に余裕を持たせる)。アラームの候補は、行の時刻ではなく前の取得 + 125 秒で、「今」にならない", async () => {
    const h = harness();
    register(h, R1, "10:00");
    register(h, R2, "10:01");
    h.clock.now = jst("09:50");
    await h.stage.runStep();
    h.clock.now = jst("09:51"); // R2 の 10 分前(09:51)が来た。前の取得から 60 秒
    expect(h.stage.runnable()).toBe(false);
    expect(h.stage.nextAtMs()).toBe(jst("09:50") + NAR_ODDS_FETCH_INTERVAL_MS);
    expect(h.stage.nextAtMs()!).toBeGreaterThan(h.clock.now);
    await h.stage.runStep();
    expect(h.fetches).toHaveLength(1);
    expect(states(h).find((s) => s[0] === R2 && s[1] === 10)![2]).toBe("pending");
    h.clock.now = jst("09:52"); // ちょうど 120 秒ではまだ取らない
    expect(h.stage.runnable()).toBe(false);
    h.clock.now = jst("09:52") + 5_000;
    expect(h.stage.runnable()).toBe(true);
    await h.stage.runStep();
    expect(h.fetches).toEqual([jst("09:50"), jst("09:52") + 5_000]);
    expect(NAR_ODDS_FETCH_INTERVAL_MS).toBe(125_000);
  });
  it("行の時刻のほうが後なら、アラームの候補は行の時刻", async () => {
    const h = harness();
    register(h, R1, "10:00");
    register(h, R2, "11:00");
    h.clock.now = jst("09:50");
    await h.stage.runStep();
    h.clock.now = jst("09:55");
    await h.stage.runStep();
    expect(h.stage.nextAtMs()).toBe(jst("10:50"));
  });
});

describe("失敗と打ち切り", () => {
  it("取得の失敗は 125 秒おきに再試行し、5 分前の行は発走まで、10 分前の行は 5 分前の時刻までで failed にする(詳細は最後の試行)", async () => {
    const h = harness();
    register(h, R1, "10:00");
    h.result = () => ({ ok: false, kind: "http", http: 503 });
    await drain(h, jst("09:50"));
    expect(h.fetches).toEqual([jst("09:50"), jst("09:52") + 5_000, jst("09:54") + 10_000, jst("09:56") + 15_000, jst("09:58") + 20_000]);
    const done = h.saved.flat();
    expect(done.map((p) => [p.leadMin, p.status, p.reason, p.attempts])).toEqual([
      [10, "failed", "fetch-failed", 3],
      [5, "failed", "fetch-failed", 2],
    ]);
    expect(done[1]!.failDetail).toBe('{"p":"nar","k":"http","h":503,"c":"NRT"}');
  });
  it("再試行は 4 回まで: 時間の余裕があっても 5 回目は取らない(本番の間隔と打ち切りでは 3 回までなので、発走時刻だけを後ろにずらして確かめる)", async () => {
    const h = harness();
    register(h, R1, "10:30");
    h.sql.exec("UPDATE race_day_nar_odds_snap SET start_ms = ? WHERE lead_min = 5", jst("11:30"));
    h.sql.exec("DELETE FROM race_day_nar_odds_snap WHERE lead_min = 10");
    h.result = () => ({ ok: false, kind: "timeout", http: null });
    await drain(h, jst("10:25"));
    expect(h.fetches).toHaveLength(4);
    expect(h.saved.flat()).toMatchObject([{ leadMin: 5, status: "failed", attempts: 4 }]);
  });
  it("時刻が過ぎていれば取りに行かず too-late(skipped)", async () => {
    const h = harness();
    register(h, R1, "10:00");
    h.clock.now = jst("10:00");
    await h.stage.runStep();
    expect(h.fetches).toEqual([]);
    expect(h.saved.flat().map((p) => [p.leadMin, p.status, p.reason])).toEqual([
      [5, "skipped", "too-late"],
      [10, "skipped", "too-late"],
    ]);
  });
  it("10 分前が 5 分前の時刻にずれ込んだら、10 分前は too-late で、5 分前は 1 本で取る", async () => {
    const h = harness();
    register(h, R1, "10:00");
    h.clock.now = jst("09:55");
    await h.stage.runStep();
    expect(h.saved.flat().map((p) => [p.leadMin, p.status]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [5, "ok"],
      [10, "skipped"],
    ]);
    expect(h.fetches).toHaveLength(1);
  });
  it("ファイルにそのレースが無ければ 125 秒おきに再試行し、尽きたら failed(k は not-listed)。ほかのレースは ok", async () => {
    const h = harness();
    register(h, R1, "10:00");
    register(h, R2, "10:00");
    h.result = () => okZip(rowsOf("水沢", 1));
    await drain(h, jst("09:50"));
    const done = h.saved.flat();
    expect(done.filter((p) => p.raceId === R1).map((p) => p.status)).toEqual(["ok", "ok"]);
    const missing = done.filter((p) => p.raceId === R2);
    expect(missing.map((p) => [p.leadMin, p.status, p.reason])).toEqual([
      [10, "failed", "fetch-failed"],
      [5, "failed", "fetch-failed"],
    ]);
    expect(missing[0]!.failDetail).toBe('{"p":"nar","k":"not-listed","c":"NRT"}');
  });
  it("ZIP が壊れていれば bad-zip で再試行し、次の回で取れれば ok", async () => {
    const h = harness();
    register(h, R1, "10:00");
    let n = 0;
    h.result = () => (n++ === 0 ? { ok: true, bytes: new TextEncoder().encode("<html>"), fileEpochSec: null } : okZip());
    h.clock.now = jst("09:50");
    expect(await h.stage.runStep()).toMatchObject({ result: "retry" });
    h.clock.now = jst("09:52") + 5_000;
    await h.stage.runStep();
    expect(h.saved.flat()).toMatchObject([{ leadMin: 10, status: "ok", attempts: 2 }]);
  });
  it("保存に失敗したら 20 秒後に保存だけをやり直し、取り直さない。3 回で諦める", async () => {
    const h = harness();
    register(h, R1, "10:00");
    h.saveFails = 99;
    h.clock.now = jst("09:50");
    await h.stage.runStep();
    expect(h.stage.nextAtMs()).toBe(jst("09:50") + 20_000);
    h.clock.now += 20_000;
    expect(h.stage.runnable(), "保存のやり直しは、取得の間隔を待たない").toBe(true);
    await h.stage.runStep();
    h.clock.now += 20_000;
    await h.stage.runStep();
    expect(h.fetches).toHaveLength(1);
    expect(states(h).find((s) => s[1] === 10)![2]).toBe("abandoned");
    expect(h.warnings.some((w) => w.includes("保存を諦めました"))).toBe(true);
  });
});
