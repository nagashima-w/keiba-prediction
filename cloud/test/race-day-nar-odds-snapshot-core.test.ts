import { afterEach, describe, expect, it } from "vitest";

import type { GateResult } from "../src/gate-core";
import type { GateLike } from "../src/gate-fetch";
import type { JraOddsFetcher } from "../src/jra-odds-fetch";
import type { NarOddsFetcher } from "../src/nar-odds-fetch";
import { OddsSnapshotStore, type OddsSnapshotPayload } from "../src/race-day-odds-snapshot";
import { RaceDayCore, type AnalysisSink, type RaceDayDeps } from "../src/race-day-core";
import { DEFAULT_CLOUD_SETTINGS } from "../src/settings";
import { openNodeSql, type NodeSql } from "./node-sql";
import { narCsv, zipOf } from "./nar-odds-zip";

/**
 * Issue #919: 計画の確定が地方の全レース(ばんえいを除く)の 10 分前・5 分前を積み、時刻が来たら当日ファイル 1 本でまとめて記録する(DO の単位)。
 * ゲート・取得口・保存先は偽。
 */
const DATE = "20261230";
const jst = (time: string): number => Date.parse(`2026-12-30T${time}:00+09:00`);
const bytes = (text: string): ArrayBuffer => {
  const view = new TextEncoder().encode(text);
  const copy = new Uint8Array(view.length);
  copy.set(view);
  return copy.buffer;
};
const okRes = (text: string): GateResult => ({ kind: "response", status: 200, contentType: "text/html; charset=UTF-8", body: bytes(text), queuedMs: 0, elapsedMs: 1 });
const blocked = (): GateResult => ({ kind: "refused", reason: "blocked", message: "x", blockedUntil: 1, retryAfterMs: 1 });

interface Race {
  readonly id: string;
  readonly venue: string;
  readonly n: number;
  readonly time: string | null;
}
const listHtml = (races: readonly Race[]): string =>
  [...new Set(races.map((r) => r.venue))]
    .map((venue) => {
      const items = races
        .filter((r) => r.venue === venue)
        .map((r) => `<li class="RaceList_DataItem"><a href="../race/shutuba.html?race_id=${r.id}&rf=race_list"><div class="Race_Num"><span>${r.n}R</span></div><div class="RaceList_ItemContent"><div class="RaceList_ItemTitle"><span class="ItemTitle">${venue}${r.n}R</span></div><div class="RaceData">${r.time === null ? "<span></span>" : `<span>${r.time}</span>`}<span class="Dart">ダ1200m</span>10頭</div></div></a></li>`)
        .join("\n");
      return `<dl class="RaceList_DataList"><dt class="RaceList_DataHeader"><p class="RaceList_DataTitle"><small>1回</small> ${venue} <small>1日目</small></p></dt><dd class="RaceList_Data"><ul>${items}</ul></dd></dl>`;
    })
    .join("\n");

const MIZUSAWA: Race = { id: "202636123001", venue: "水沢", n: 1, time: "10:30" };
const OI: Race = { id: "202644123001", venue: "大井", n: 1, time: "10:30" };
const NO_TIME: Race = { id: "202636123002", venue: "水沢", n: 2, time: null };
const BANEI: Race = { id: "202665123001", venue: "帯広", n: 1, time: "10:30" };
const RACES = [MIZUSAWA, NO_TIME, OI, BANEI];

const unusedSink: AnalysisSink = {
  save: async () => {
    throw new Error("使わない");
  },
  findByAnalyzedAt: async () => {
    throw new Error("使わない");
  },
  findRecentByRace: async () => {
    throw new Error("使わない");
  },
  countChildren: async () => {
    throw new Error("使わない");
  },
};

const opened: NodeSql[] = [];
afterEach(() => {
  for (const sql of opened.splice(0)) sql.close();
});

function harness(overrides: { nar?: boolean; central?: boolean; races?: readonly Race[] } = {}) {
  const sql = openNodeSql();
  opened.push(sql);
  const clock = { now: jst("09:00") };
  const alarm: { at: number | null } = { at: null };
  const saved: OddsSnapshotPayload[] = [];
  const fetches: number[] = [];
  const narHtml = listHtml(overrides.races ?? RACES);
  const gate: GateLike = {
    async fetchRaw(url): Promise<GateResult> {
      await Promise.resolve();
      if (url.includes("//race.netkeiba.com/top/race_list_sub")) return okRes("");
      if (url.includes("//nar.netkeiba.com/top/race_list_sub")) return okRes(narHtml);
      return blocked();
    },
  };
  const narFetcher: NarOddsFetcher = {
    async fetch() {
      fetches.push(clock.now);
      return { ok: true, fileEpochSec: null, bytes: zipOf("a.csv", narCsv([`水沢,${DATE},1,単勝,1,,,2.0,,1`, `大井,${DATE},1,単勝,1,,,3.0,,1`])) };
    },
  };
  // 中央の取得は必ず失敗する(再試行待ちになるだけで、段が動いたかが分かればよい)。
  const jra: JraOddsFetcher = {
    open: () => ({
      requestCount: 0,
      listVenues: async () => {
        throw new Error("中央の取得は使えない");
      },
      listRaces: async () => {
        throw new Error("中央の取得は使えない");
      },
      fetchOdds: async () => {
        throw new Error("中央の取得は使えない");
      },
    }),
  };
  const deps: RaceDayDeps = {
    ...(overrides.central === true ? { fetchJraOdds: jra, oddsSnapshotSink: { save: async () => undefined } } : {}),
    sql,
    now: () => clock.now,
    gate,
    setAlarm: (at) => {
      alarm.at = at;
    },
    onWarn: () => undefined,
    sink: unusedSink,
    loadSettings: async () => DEFAULT_CLOUD_SETTINGS,
    ...(overrides.nar === false ? {} : { fetchNarOdds: narFetcher, narOddsSnapshotSink: { saveMany: async (p: readonly OddsSnapshotPayload[]) => void saved.push(...p) } }),
  };
  const core = new RaceDayCore(deps);
  const planThrough = async (): Promise<void> => {
    expect(await core.requestPlan({ kaisaiDate: DATE })).toMatchObject({ accepted: true });
    for (let i = 0; i < 3; i += 1) {
      clock.now = Math.max(clock.now, alarm.at ?? clock.now);
      alarm.at = null;
      await core.runNextStep();
    }
  };
  const rows = () => sql.exec("SELECT race_id, lead_min, due_ms, state FROM race_day_nar_odds_snap ORDER BY race_id, lead_min DESC").toArray() as { race_id: string; lead_min: number; due_ms: number; state: string }[];
  return { core, sql, clock, alarm, saved, fetches, planThrough, rows };
}

describe("計画の確定が地方の予定を積む", () => {
  it("交流重賞でない地方のレースも全部積む。発走時刻の無いレースとばんえいは積まない。計画の行とタスクは増えない", async () => {
    const h = harness();
    await h.planThrough();
    expect(h.rows().map((r) => [r.race_id, r.lead_min, r.due_ms])).toEqual([
      ["202636123001", 10, jst("10:20")],
      ["202636123001", 5, jst("10:25")],
      ["202644123001", 10, jst("10:20")],
      ["202644123001", 5, jst("10:25")],
    ]);
    expect(h.sql.exec("SELECT COUNT(*) AS n FROM race_day_plan").toArray()).toEqual([{ n: 0 }]);
    expect(h.sql.exec("SELECT COUNT(*) AS n FROM race_day_tasks").toArray()).toEqual([{ n: 0 }]);
  });
  it("取得口か保存先が無い構成(NAR_ODDS_ENABLED=0)では、表を作らない", async () => {
    const h = harness({ nar: false });
    await h.planThrough();
    expect(h.sql.exec("SELECT name FROM sqlite_master WHERE name = 'race_day_nar_odds_snap'").toArray()).toEqual([]);
  });
});

describe("時刻が来たら記録する", () => {
  it("アラームは予定の時刻に張られ、起きると当日ファイル 1 本で 2 レースを記録する", async () => {
    const h = harness();
    await h.planThrough();
    for (let i = 0; i < 10 && h.alarm.at !== null && h.alarm.at <= h.clock.now; i += 1) {
      h.alarm.at = null;
      await h.core.runNextStep();
    }
    expect(h.alarm.at).toBe(jst("10:20"));
    h.clock.now = jst("10:20");
    const outcome = await h.core.runNextStep();
    expect(outcome).toMatchObject({ kind: "ran", mode: "nar-odds-snapshot", result: "ok" });
    expect(h.fetches).toHaveLength(1);
    expect(h.saved.map((p) => [p.raceId, p.leadMin, p.status])).toEqual([
      ["202636123001", 10, "ok"],
      ["202644123001", 10, "ok"],
    ]);
    expect(h.alarm.at).toBe(jst("10:25"));
  });
  it("地方の間隔待ちの間は取得せず、アラームは前の取得の 125 秒後", async () => {
    const h = harness({ races: [MIZUSAWA, { ...OI, time: "10:31" }] });
    await h.planThrough();
    h.clock.now = jst("10:20");
    await h.core.runNextStep();
    h.clock.now = jst("10:21"); // 大井の 10 分前(10:21)。前の取得から 60 秒
    const outcome = await h.core.runNextStep();
    expect(outcome.kind).toBe("idle");
    expect(h.fetches).toHaveLength(1);
    expect(h.alarm.at).toBe(jst("10:22") + 5_000);
  });
  it("中央の記録の時刻と地方の記録の時刻が同じときは、中央の段が先に動く", async () => {
    const h = harness({ central: true, races: [MIZUSAWA] });
    await h.planThrough();
    expect(new OddsSnapshotStore(h.sql).register({ raceId: "202606040901", kaisaiDate: DATE, startMs: jst("10:30"), now: h.clock.now })).toBe(true);
    h.sql.exec("DELETE FROM race_day_odds_snap WHERE lead_min <> 10"); // 同じ時刻(10:20)の行だけを残す
    h.clock.now = jst("10:20");
    expect(await h.core.runNextStep()).toMatchObject({ mode: "odds-snapshot" });
    expect(h.fetches).toEqual([]);
    expect(await h.core.runNextStep()).toMatchObject({ mode: "nar-odds-snapshot" });
    expect(h.fetches).toHaveLength(1);
  });
});
