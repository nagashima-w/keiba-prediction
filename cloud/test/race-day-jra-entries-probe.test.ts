import { afterEach, describe, expect, it } from "vitest";

import type { JraEntriesFetcher, JraPageFailure } from "../src/jra-entries-fetch";
import type { JraEntriesFacts } from "../src/race-day-jra-entries";
import { JRA_ENTRIES_PROBE_VENUE } from "../src/race-day-jra-entries";
import {
  JRA_PROBE_MAX_ATTEMPTS,
  JRA_PROBE_META_STATE,
  JRA_PROBE_NOTIFY_KEY,
  JRA_PROBE_RETRY_MS,
  JRA_PROBE_START_BEFORE_MS,
  JraEntriesProbeStage,
} from "../src/race-day-jra-entries-probe";
import { fakeCname, fakeFetcher, fakeStore, world, type FakeStore, type World, type Trace } from "./jra-entries-fakes";
import { openNodeSql, type NodeSql } from "./node-sql";
import { installFetchTrap } from "./fetch-trap";

/**
 * Issue #874: 開催日の前夜の試し読み(`JraEntriesProbeStage`)の単体。翌日の出馬表を 1 レース分だけ(開催の選択 → レースの選択 → 詳細の 3 本)取り、読めなければ Discord の材料を積む。
 * 取得口・保存先・通知は偽。**実際の JRA には一切アクセスしない**。ストレージは `node:sqlite`。保存(saveRaces)は呼ばない。
 */

installFetchTrap();

const DATE = "20261219"; // 土曜
const jst = (s: string): number => Date.parse(`${s}+09:00`);
const AT_2100 = jst("2026-12-18T21:00:00");
const AT_MIDNIGHT = jst("2026-12-19T00:00:00");
const MIN = 60_000;

const opened: NodeSql[] = [];
afterEach(() => {
  for (const sql of opened.splice(0)) sql.close();
});

const GOOD_FACTS: JraEntriesFacts = { kaisaiDate: DATE, planFinalized: true, centralListed: true, venueCodes: ["06", "09"] };

interface Put {
  key: string;
  payload: string;
  at: number;
}
interface Harness {
  stage: JraEntriesProbeStage;
  sql: NodeSql;
  store: FakeStore;
  clock: { now: number };
  warns: string[];
  puts: Put[];
  w: World;
  trace: Trace;
  atFetch: { state: string | null }[];
}

function harness(
  options: { facts?: Partial<JraEntriesFacts>; now?: number; world?: World; noFetcher?: boolean; noStore?: boolean; noNotify?: boolean; putThrows?: boolean; openThrows?: boolean } = {},
): Harness {
  const sql = openNodeSql();
  opened.push(sql);
  sql.exec("CREATE TABLE IF NOT EXISTS race_day_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const store = fakeStore();
  const w = options.world ?? world({ "06": 12, "09": 12 });
  w.throwOnOpen = options.openThrows === true;
  const { fetcher: inner, trace } = fakeFetcher(w);
  const clock = { now: options.now ?? AT_2100 };
  const atFetch: Harness["atFetch"] = [];
  const state = (): string | null => (sql.exec("SELECT value FROM race_day_meta WHERE key = ?", JRA_PROBE_META_STATE).toArray() as { value: string }[])[0]?.value ?? null;
  const fetcher: JraEntriesFetcher = {
    open() {
      atFetch.push({ state: state() });
      return inner.open();
    },
  };
  const warns: string[] = [];
  const puts: Put[] = [];
  const stage = new JraEntriesProbeStage({
    sql,
    now: () => clock.now,
    fetcher: options.noFetcher === true ? undefined : fetcher,
    store: options.noStore === true ? undefined : store,
    notify:
      options.noNotify === true
        ? undefined
        : {
            putReady: (key, payload, at) => {
              if (options.putThrows === true) throw new Error("通知の表に書けない");
              puts.push({ key, payload, at });
            },
          },
    onWarn: (m) => warns.push(m),
    facts: () => ({ ...GOOD_FACTS, ...options.facts }),
  });
  return { stage, sql, store, clock, warns, puts, w, trace, atFetch };
}

const stateOf = (h: Harness): { attempts: number; nextAt: number; done: boolean } => JSON.parse((h.sql.exec("SELECT value FROM race_day_meta WHERE key = ?", JRA_PROBE_META_STATE).toArray() as { value: string }[])[0]!.value);

describe("定数", () => {
  it("窓は開催日の前日 21:00 から 00:00 まで・最大 3 回・20 分間隔・試し専用の場コードは 99", () => {
    expect(JRA_PROBE_START_BEFORE_MS).toBe(3 * 60 * MIN);
    expect(JRA_PROBE_MAX_ATTEMPTS).toBe(3);
    expect(JRA_PROBE_RETRY_MS).toBe(20 * MIN);
    expect(JRA_ENTRIES_PROBE_VENUE).toBe("99");
    expect(JRA_PROBE_NOTIFY_KEY).toBe("jra-entries-probe");
  });
});

describe("期限(dueAtMs)と runnable", () => {
  it("窓の前は、21:00 が期限(アラームの候補)。まだ runnable でない。21:00 で runnable", () => {
    const h = harness({ now: jst("2026-12-18T20:59:59") });
    expect(h.stage.dueAtMs()).toBe(AT_2100);
    expect(h.stage.runnable()).toBe(false);
    h.clock.now = AT_2100;
    expect(h.stage.runnable()).toBe(true);
  });
  it("00:00 以降は動かない(確定が遅れた夜は試さない。朝の通知に任せる)", () => {
    const h = harness({ now: AT_MIDNIGHT });
    expect(h.stage.dueAtMs()).toBeNull();
    expect(h.stage.runnable()).toBe(false);
  });
  const none: { name: string; options: Parameters<typeof harness>[0] }[] = [
    { name: "計画が確定していない", options: { facts: { planFinalized: false } } },
    { name: "中央の一覧が無い(地方だけの日)", options: { facts: { centralListed: false } } },
    { name: "開催日が未確定", options: { facts: { kaisaiDate: null } } },
    { name: "取得口が無い", options: { noFetcher: true } },
    { name: "保存先(試しの記録の先)が無い", options: { noStore: true } },
    { name: "通知が無効(webhook なし)。試す意味が無いので JRA にも出ない", options: { noNotify: true } },
  ];
  for (const c of none) {
    it(`${c.name} → null で、runnable でもなく、run は何もしない`, async () => {
      const h = harness(c.options);
      expect(h.stage.dueAtMs()).toBeNull();
      expect(h.stage.runnable()).toBe(false);
      expect((await h.stage.run()).result).toBe("retry");
      expect(h.trace.calls).toEqual([]);
      expect(h.store.claims).toEqual([]);
    });
  }
});

describe("成功(読めた)", () => {
  it("3 本だけ(開催の選択 → 計画の先頭の場のレースの選択 → その R1 の詳細)。保存はしない。通知も積まない。D1 に場コード 99 の試行を残す", async () => {
    const h = harness({ facts: { venueCodes: ["09"] } });
    const outcome = await h.stage.run();
    expect(outcome).toEqual({ kind: "ran", raceId: DATE, mode: "jra-entries-probe", step: "probe", result: "ok" });
    expect(h.trace.calls).toEqual([`venues:${DATE}`, "races:09", `race:${fakeCname(DATE, "09", 1)}`]);
    expect(h.trace.calls).toHaveLength(3);
    expect(h.store.saves).toEqual([]);
    expect(h.puts).toEqual([]);
    expect(h.store.claims).toEqual([{ venue: JRA_ENTRIES_PROBE_VENUE, attempt: 1 }]);
    expect(h.store.finishes).toHaveLength(1);
    expect(h.store.finishes[0]).toMatchObject({ venue: "99", attempt: 1, finish: { result: "ok", requests: 3, complete: true } });
  });
  it("済んだら、以後は期限なし・動かない(同じ夜に二度試さない)", async () => {
    const h = harness();
    await h.stage.run();
    expect(h.stage.dueAtMs()).toBeNull();
    h.clock.now += 25 * MIN;
    expect((await h.stage.run()).result).toBe("retry");
    expect(h.trace.calls).toHaveLength(3);
  });
  it("計画の場が空なら、開催の選択の先頭の場を使う", async () => {
    const h = harness({ facts: { venueCodes: [] } });
    await h.stage.run();
    expect(h.trace.calls[1]).toBe("races:06");
  });
  it("JRA に出る前に、試行の回数が DO に書かれている(落ちても同じ試行を撃ち直さない)", async () => {
    const h = harness();
    await h.stage.run();
    expect(h.atFetch).toHaveLength(1);
    expect(JSON.parse(h.atFetch[0]!.state!).attempts).toBe(1);
  });
});

describe("失敗: 構造的(すぐ知らせて止める)", () => {
  const cases: { name: string; setup: (w: World) => void; step: string; word: string; calls: number }[] = [
    { name: "開催の選択 shape-mismatch", setup: (w) => w.failVenueList.push("shape-mismatch"), step: "開催の選択", word: "shape-mismatch", calls: 1 },
    { name: "開催の選択 http-404", setup: (w) => w.failVenueList.push("http-404"), step: "開催の選択", word: "http-404", calls: 1 },
    { name: "開催の選択 too-large", setup: (w) => w.failVenueList.push("too-large"), step: "開催の選択", word: "too-large", calls: 1 },
    { name: "レースの選択 shape-mismatch", setup: (w) => w.failRaceList.set("06", ["shape-mismatch"]), step: "レースの選択", word: "shape-mismatch", calls: 2 },
    { name: "レースの選択 param-error", setup: (w) => w.failRaceList.set("06", ["param-error"]), step: "レースの選択", word: "param-error", calls: 2 },
    { name: "詳細 race-mismatch(#872 の事故の型)", setup: (w) => w.failRace.set(fakeCname(DATE, "06", 1), ["race-mismatch"]), step: "出馬表の詳細", word: "race-mismatch", calls: 3 },
    { name: "詳細 shape-mismatch", setup: (w) => w.failRace.set(fakeCname(DATE, "06", 1), ["shape-mismatch"]), step: "出馬表の詳細", word: "shape-mismatch", calls: 3 },
    { name: "詳細 param-error", setup: (w) => w.failRace.set(fakeCname(DATE, "06", 1), ["param-error"]), step: "出馬表の詳細", word: "param-error", calls: 3 },
  ];
  for (const c of cases) {
    it(`${c.name} → 取り直さずに通知を 1 通積み、止まる`, async () => {
      const h = harness({ facts: { venueCodes: ["06"] } });
      c.setup(h.w);
      const outcome = await h.stage.run();
      expect(outcome.result).toBe("failed");
      expect(h.trace.calls).toHaveLength(c.calls);
      expect(h.puts).toHaveLength(1);
      expect(h.puts[0]!.key).toBe("jra-entries-probe");
      expect(h.puts[0]!.payload).toContain(c.step);
      expect(h.puts[0]!.payload).toContain(`(${c.word})`);
      expect(h.puts[0]!.payload.includes("中山")).toBe(c.calls > 1); // 開催の選択の失敗は、まだ場が決まっていない
      expect(h.stage.dueAtMs()).toBeNull();
      expect(h.store.finishes[0]!.finish).toMatchObject({ result: c.word, complete: false });
      h.clock.now += 30 * MIN;
      await h.stage.run();
      expect(h.trace.calls).toHaveLength(c.calls); // 二度と動かない
      expect(h.puts).toHaveLength(1);
    });
  }
  it("取得口を開くところで例外(想定外)は other として、構造的に扱う。例外の文面・URL は通知にも警告にも出ない", async () => {
    const h = harness({ openThrows: true });
    expect((await h.stage.run()).result).toBe("failed");
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("(other)");
    expect(JSON.stringify([h.puts, h.warns])).not.toContain("secret");
  });
});

describe("失敗: 一時的(20 分間隔・最大 3 回で取り直してから知らせる)", () => {
  const transient: { name: string; set: (w: World) => void }[] = [
    { name: "timeout", set: (w) => w.failVenueList.push("timeout", "timeout", "timeout") },
    { name: "network", set: (w) => w.failVenueList.push("network", "network", "network") },
    { name: "redirect", set: (w) => w.failVenueList.push("redirect", "redirect", "redirect") },
    { name: "http-503", set: (w) => w.failVenueList.push("http-503", "http-503", "http-503") },
    { name: "no-venues(開催の選択に翌日の開催が無い)", set: (w) => { w.venues = {}; } },
  ];
  for (const c of transient) {
    it(`${c.name}: 1・2 回目は通知せず 20 分後に取り直し、3 回目で使い切って 1 通だけ積む`, async () => {
      const h = harness({ facts: { venueCodes: [] } });
      c.set(h.w);
      const first = await h.stage.run();
      expect(first.result).toBe("failed");
      expect(h.puts).toEqual([]);
      expect(h.stage.dueAtMs()).toBe(AT_2100 + JRA_PROBE_RETRY_MS);
      expect(h.stage.runnable()).toBe(false); // 20 分は待つ
      h.clock.now = AT_2100 + JRA_PROBE_RETRY_MS;
      expect((await h.stage.run()).result).toBe("failed");
      expect(h.puts).toEqual([]);
      expect(stateOf(h).attempts).toBe(2);
      h.clock.now = AT_2100 + 2 * JRA_PROBE_RETRY_MS;
      expect((await h.stage.run()).result).toBe("failed");
      expect(h.puts).toHaveLength(1);
      expect(h.puts[0]!.payload).toContain(c.name.split("(")[0]!);
      expect(stateOf(h).attempts).toBe(3);
      expect(h.stage.dueAtMs()).toBeNull();
      expect(h.store.claims.map((x) => x.attempt)).toEqual([1, 2, 3]);
      h.clock.now = AT_2100 + 3 * JRA_PROBE_RETRY_MS;
      await h.stage.run();
      expect(h.puts).toHaveLength(1); // 4 回目は無い・二重の通知も無い
      expect(h.store.claims).toHaveLength(3);
    });
  }
  it("取り直して読めたら、通知なしで終わる(前の失敗は知らせない)", async () => {
    const h = harness();
    h.w.failVenueList.push("timeout");
    await h.stage.run();
    h.clock.now = AT_2100 + JRA_PROBE_RETRY_MS;
    expect((await h.stage.run()).result).toBe("ok");
    expect(h.puts).toEqual([]);
    expect(h.stage.dueAtMs()).toBeNull();
    expect(h.store.finishes.map((f) => f.finish.result)).toEqual(["timeout", "ok"]);
  });
  it("取り直しが窓の外(00:00 以降)になるなら、使い切るのを待たず、その時点で知らせる", async () => {
    const h = harness({ now: AT_MIDNIGHT - 10 * MIN });
    h.w.failVenueList.push("timeout");
    await h.stage.run();
    expect(h.puts).toHaveLength(1);
    expect(h.stage.dueAtMs()).toBeNull();
  });
  it("一時的な失敗のあとに構造的な失敗になったら、その時点で知らせる(最後の失敗の語)", async () => {
    const h = harness({ facts: { venueCodes: ["06"] } });
    h.w.failVenueList.push("timeout");
    await h.stage.run();
    h.clock.now = AT_2100 + JRA_PROBE_RETRY_MS;
    h.w.failRace.set(fakeCname(DATE, "06", 1), ["race-mismatch"]);
    await h.stage.run();
    expect(h.puts).toHaveLength(1);
    expect(h.puts[0]!.payload).toContain("(race-mismatch)");
  });
});

describe("場の選び方", () => {
  it("計画の場と開催の選択の交わりの先頭。交わりが無ければ no-venues(一時的)として取り直す", async () => {
    const h = harness({ facts: { venueCodes: ["05"] } });
    const outcome = await h.stage.run();
    expect(outcome.result).toBe("failed");
    expect(h.trace.calls).toEqual([`venues:${DATE}`]);
    expect(h.puts).toEqual([]);
    expect(stateOf(h).attempts).toBe(1);
  });
  it("計画の場コードに試し専用の 99 が混ざっても、場としては数えない", async () => {
    const h = harness({ facts: { venueCodes: ["99"] }, world: world({ "99": 12, "06": 12 }) });
    await h.stage.run();
    expect(h.trace.calls).toEqual([`venues:${DATE}`]);
  });
});

describe("D1・DO の障害と二重の試し", () => {
  it("試みの記録(claim)が失敗したら JRA に出ない。試行を 1 回使い、20 分後に取り直す。使い切っても JRA の失敗ではないので通知は積まない(警告だけ)", async () => {
    const h = harness();
    h.store.failClaim = 3;
    for (let i = 0; i < 3; i++) {
      h.clock.now = AT_2100 + i * JRA_PROBE_RETRY_MS;
      expect((await h.stage.run()).result).toBe("retry");
    }
    expect(h.trace.calls).toEqual([]);
    expect(h.puts).toEqual([]);
    expect(h.warns).toHaveLength(3);
    expect(JSON.stringify(h.warns)).not.toContain("secret");
    expect(h.stage.dueAtMs()).toBeNull();
  });
  it("claim が exists(その試みは既に行った)なら JRA に出ず、試行を使う", async () => {
    const h = harness();
    h.store.claimed.add(`${DATE}:99:1`);
    expect((await h.stage.run()).result).toBe("failed");
    expect(h.trace.calls).toEqual([]);
    expect(stateOf(h).attempts).toBe(1);
    expect(h.puts).toEqual([]);
  });
  it("claim が done(前回に読めた記録が D1 にある。DO のストレージが消えた後など)なら、JRA に出ず、終わった扱い", async () => {
    const h = harness();
    h.store.doneVenues.add("99");
    expect((await h.stage.run()).result).toBe("ok");
    expect(h.trace.calls).toEqual([]);
    expect(h.stage.dueAtMs()).toBeNull();
  });
  it("実行中の二重の run は、JRA に出ない", async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.stage.run(), h.stage.run()]);
    expect([a.result, b.result].sort()).toEqual(["ok", "retry"]);
    expect(h.trace.calls).toHaveLength(3);
  });
  it("通知の表に書けなくても run は投げない(警告だけ)", async () => {
    const h = harness({ putThrows: true });
    h.w.failVenueList.push("shape-mismatch");
    await expect(h.stage.run()).resolves.toMatchObject({ result: "failed" });
    expect(h.warns.length).toBeGreaterThan(0);
  });
  it("結果の記録(finish)が失敗しても、通知は積まれる", async () => {
    const h = harness();
    h.store.failFinish = true;
    h.w.failVenueList.push("shape-mismatch");
    await h.stage.run();
    expect(h.puts).toHaveLength(1);
  });
});

describe("保存先を呼ばない(前夜の試しは何も保存しない)", () => {
  it("どの結果でも saveRaces は 1 回も呼ばれない", async () => {
    for (const mode of ["ok", "shape", "race"] as const) {
      const h = harness({ facts: { venueCodes: ["06"] } });
      if (mode === "shape") h.w.failVenueList.push("shape-mismatch");
      if (mode === "race") h.w.failRace.set(fakeCname(DATE, "06", 1), ["race-mismatch" as JraPageFailure]);
      await h.stage.run();
      expect(h.trace.calls.length, mode).toBeGreaterThan(0); // 前提: JRA(偽)には出ている
      expect(h.store.saves, mode).toEqual([]);
    }
  });
});
