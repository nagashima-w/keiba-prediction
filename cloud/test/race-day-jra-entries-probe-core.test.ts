import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import type { GateResult } from "../src/gate-core";
import type { GateLike } from "../src/gate-fetch";
import { nextAlarmAt, RaceDayCore, type AlarmInputs, type AnalysisSink, type StepOutcome } from "../src/race-day-core";
import { fakeCname } from "./jra-entries-fakes";
import type { DiscordNotifier } from "../src/notify-send";
import { DEFAULT_CLOUD_SETTINGS } from "../src/settings";
import { fakeFetcher, fakeStore, world, type FakeStore, type World, type Trace } from "./jra-entries-fakes";
import { openNodeSql, type NodeSql } from "./node-sql";
import { installFetchTrap } from "./fetch-trap";

/**
 * Issue #874: 日単位の DO(`RaceDayCore`)の中の、JRA の出馬表の前夜の試し読みと、失敗の通知の配線。
 * 前夜 21:00 の計画(中央の一覧あり)→ 同じ夜のうちに 3 本だけ試す(保存しない)→ 読めなければ Discord の通知(NotifyStage が 1 通)→ 翌朝 07:00 に本番の取得。
 * ゲート・取得口・保存先は偽(実 netkeiba にも JRA にも触れない)。ストレージは `node:sqlite`。
 */

installFetchTrap();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixture = (name: string): string => readFileSync(path.join(ROOT, "fixtures", name), "utf-8");
const DATE = "20261012";
const jst = (s: string): number => Date.parse(`${s}+09:00`);
const T_2100 = jst("2026-10-11T21:00:00");
const AT_0700 = jst("2026-10-12T07:00:00");
const AT_0900 = jst("2026-10-12T09:00:00");
const AT_MIDNIGHT = jst("2026-10-12T00:00:00");
const CENTRAL_HTML = fixture("race_list_sub_20260927.html");
const NAR_HTML = fixture("synthetic_nar_race_list_sub_20260927_jpn3.html");

const bytes = (text: string): ArrayBuffer => {
  const view = new TextEncoder().encode(text);
  const copy = new Uint8Array(view.length);
  copy.set(view);
  return copy.buffer;
};
const ok = (text: string): GateResult => ({ kind: "response", status: 200, contentType: "text/html; charset=UTF-8", body: bytes(text), queuedMs: 0, elapsedMs: 1 });
const blocked = (): GateResult => ({ kind: "refused", reason: "blocked", message: "ブレーカーが開いています", blockedUntil: 1, retryAfterMs: 1 });

/** 事前分析の取得は、このテストの主題ではないので失敗にする。`retryable` なら再試行待ちになる失敗(ネットワークの失敗)、そうでなければ即座に確定する失敗(ブレーカー)。 */
function fakeGate(retryable = false): GateLike {
  return {
    async fetchRaw(url): Promise<GateResult> {
      await Promise.resolve();
      if (url.startsWith("https://race.netkeiba.com/top/race_list_sub")) return ok(CENTRAL_HTML);
      if (url.startsWith("https://nar.netkeiba.com/top/race_list_sub")) return ok(NAR_HTML);
      return retryable ? { kind: "refused", reason: "network-error", message: "接続できません" } : blocked();
    },
  };
}

const unusedSink: AnalysisSink = {
  save: async () => {
    throw new Error("保存先は使わない");
  },
  findByAnalyzedAt: async () => {
    throw new Error("保存先は使わない");
  },
  findRecentByRace: async () => {
    throw new Error("保存先は使わない");
  },
  countChildren: async () => {
    throw new Error("保存先は使わない");
  },
};

interface Harness {
  readonly sent: unknown[];
  core: RaceDayCore;
  readonly sql: NodeSql;
  readonly clock: { now: number };
  readonly alarm: { at: number | null };
  readonly store: FakeStore;
  readonly w: World;
  readonly trace: Trace;
  readonly warns: string[];
  readonly infos: string[];
}

const opened: NodeSql[] = [];
afterEach(() => {
  for (const sql of opened.splice(0)) sql.close();
});

function harness(options: { withJra?: boolean; retryableGate?: boolean; webhook?: boolean } = {}): Harness {
  const sql = openNodeSql();
  opened.push(sql);
  // 見本の日(2026-10-12)の計画の中央の場コードは 06・09(一覧のフィクスチャの race_id から)。
  const w = world({ "06": 12, "09": 12 });
  const { fetcher, trace } = fakeFetcher(w);
  const base = { sql, clock: { now: T_2100 }, alarm: { at: null as number | null }, store: fakeStore(), w, trace, warns: [] as string[], infos: [] as string[] };
  const sent: unknown[] = [];
  const notifier: DiscordNotifier = {
    send: async (payload) => {
      sent.push(payload);
    },
  };
  const core = new RaceDayCore({
    sql,
    now: () => base.clock.now,
    gate: fakeGate(options.retryableGate === true),
    setAlarm: (at) => {
      base.alarm.at = at;
    },
    onWarn: (m) => base.warns.push(m),
    onInfo: (m) => base.infos.push(m),
    ...(options.webhook === false ? {} : { notifier }),
    sink: unusedSink,
    loadSettings: async () => DEFAULT_CLOUD_SETTINGS,
    ...(options.withJra === false ? {} : { fetchJraEntries: fetcher, jraEntriesStore: base.store }),
  });
  return { ...base, core, sent };
}

const label = (o: StepOutcome): string => (o.kind === "idle" ? "idle" : `${o.raceId}:${o.mode}:${o.step}:${o.result}`);

async function tick(h: Harness): Promise<string> {
  const at = h.alarm.at;
  if (at === null) throw new Error("アラームが無い");
  h.clock.now = Math.max(h.clock.now, at);
  h.alarm.at = null;
  return label(await h.core.runNextStep());
}

const meta = (h: Harness, key: string): string | null => (h.sql.exec("SELECT value FROM race_day_meta WHERE key = ?", key).toArray() as { value: string }[])[0]?.value ?? null;

/** 前夜 21:00 の計画を確定まで進める(アラームが 23:59 までのもの)。 */
async function plan2100(h: Harness): Promise<void> {
  expect(await h.core.requestPlan({ kaisaiDate: DATE })).toEqual({ accepted: true });
  let n = 0;
  while (h.alarm.at !== null && h.alarm.at <= jst("2026-10-11T23:59:00")) {
    if (n++ > 200) throw new Error("計画が終わらない");
    await tick(h);
  }
}


describe("前夜の試し読み(計画の確定のあと、同じ夜のうちに)", () => {
  it("読めた夜: 3 本だけ(開催の選択 → 先頭の場のレースの選択 → R1 の詳細)。保存せず、通知の行も作らず、D1 には場コード 99 の試行だけ。次のアラームは翌朝 07:00", async () => {
    const h = harness();
    await plan2100(h);
    expect(h.trace.calls).toEqual([`venues:${DATE}`, "races:06", `race:${fakeCname(DATE, "06", 1)}`]);
    expect(h.store.saves).toEqual([]);
    expect(h.store.claims).toEqual([{ venue: "99", attempt: 1 }]);
    expect(h.store.finishes.map((f) => f.finish.result)).toEqual(["ok"]);
    expect(jraSent(h)).toEqual([]);
    expect(notifyRows(h).filter((r) => r.kind === "jra-entries-failure")).toEqual([]);
    expect(h.alarm.at).toBe(AT_0700);
  });

  it("詳細が race-mismatch(#872 の型)の夜: 取り直さず、同じ夜のうちに Discord に 1 通(日本語の説明と語)。2 通目は無い。朝の取得はそのあと独立に動く", async () => {
    const h = harness();
    h.w.failRace.set(fakeCname(DATE, "06", 1), ["race-mismatch"]);
    await plan2100(h);
    expect(jraSent(h)).toHaveLength(1);
    const text = JSON.stringify(jraSent(h)[0]);
    expect(text).toContain("試し読みできませんでした");
    expect(text).toContain("(race-mismatch)");
    expect(text).not.toMatch(/https?:/);
    expect(notifyRows(h).filter((r) => r.kind === "jra-entries-failure")).toEqual([{ key: "jra-entries-probe", kind: "jra-entries-failure", state: "sent" }]);
    expect(h.trace.calls).toHaveLength(3); // 前夜に取り直さない
    h.clock.now = AT_0700;
    h.alarm.at = AT_0700;
    for (let i = 0; i < 20 && h.alarm.at !== null && h.alarm.at < AT_0900; i++) await tick(h);
    expect(h.store.saves.length).toBeGreaterThan(0); // 朝の本番は動く(前夜の失敗に引きずられない)
    expect(jraSent(h)).toHaveLength(1); // 朝は全部読めたので、追加の通知は無い
  });

  it("webhook が無効なら、前夜は JRA に 1 回も出ず、通知の行も作らない。次のアラームは翌朝 07:00", async () => {
    const h = harness({ webhook: false });
    await plan2100(h);
    expect(h.trace.calls).toEqual([]);
    expect(h.store.claims).toEqual([]);
    expect(notifyRows(h).filter((r) => r.kind === "jra-entries-failure")).toEqual([]);
    expect(h.alarm.at).toBe(AT_0700);
  });

  it("確定が 00:00 を過ぎた夜は試さない(00:00 のあとの起床は JRA に出ない)", async () => {
    const h = harness();
    expect(await h.core.requestPlan({ kaisaiDate: DATE })).toEqual({ accepted: true });
    h.clock.now = AT_MIDNIGHT + 60_000;
    for (let i = 0; i < 40 && h.alarm.at !== null && h.alarm.at < AT_0700; i++) await tick(h);
    expect(h.trace.calls).toEqual([]);
  });

  it("タスク(事前分析)があるあいだは動かない(最も低い優先度)", async () => {
    const h = harness({ retryableGate: true });
    expect(await h.core.requestPlan({ kaisaiDate: DATE })).toEqual({ accepted: true });
    const labels: string[] = [];
    for (let i = 0; i < 80 && h.alarm.at !== null && h.alarm.at <= jst("2026-10-11T23:59:00"); i++) {
      const before = h.trace.calls.length;
      const l = await tick(h);
      labels.push(l);
      if (h.trace.calls.length > before) {
        const queued = (h.sql.exec("SELECT COUNT(*) AS n FROM race_day_tasks WHERE status IN ('queued','fetched')").toArray() as { n: number }[])[0]!.n;
        expect(queued, l).toBe(0); // JRA に出た起床の時点で、タスクは残っていない
      }
    }
    expect(h.trace.calls.length).toBeGreaterThan(0); // 前提: 最後には試している
    expect(labels.some((l) => l.includes(":pre_race:") || l.includes(":morning:"))).toBe(true); // 前提: タスクの起床を実際に通った
  });
});

describe("朝の取得の失敗の通知の配線(全場が race-mismatch)", () => {
  it("段が終わった時点で Discord に 1 通。場ごとの語が載り、2 通目は無い", async () => {
    const h = harness();
    await plan2100(h);
    expect(jraSent(h)).toEqual([]);
    for (const venue of ["06", "09"]) {
      for (let r = 1; r <= 12; r++) h.w.failRace.set(fakeCname(DATE, venue, r), ["race-mismatch", "race-mismatch", "race-mismatch"]);
    }
    h.clock.now = AT_0700;
    h.alarm.at = AT_0700;
    for (let i = 0; i < 40 && h.alarm.at !== null && h.alarm.at < AT_0900; i++) await tick(h);
    expect(jraSent(h)).toHaveLength(1);
    const text = JSON.stringify(jraSent(h)[0]);
    expect(text).toContain("取得できませんでした");
    expect(text).toContain("中山");
    expect(text).toContain("阪神");
    expect(text).toContain("(race-mismatch)");
    expect(notifyRows(h).filter((r) => r.kind === "jra-entries-failure").map((r) => r.key)).toEqual(["jra-entries-morning"]);
  });
});

describe("nextAlarmAt: jraProbeAtMs", () => {
  const base: AlarmInputs = { nowMs: 1000, retryDelayMs: 60_000, immediateWork: false, retryWork: false, planNextTryAtMs: null, planNextDueMs: null, purgeDueMs: null };
  it("未来の期限はそのまま候補、過去は now、null・省略は候補なし", () => {
    expect(nextAlarmAt({ ...base, jraProbeAtMs: 5000 })).toBe(5000);
    expect(nextAlarmAt({ ...base, jraProbeAtMs: 10 })).toBe(1000);
    expect(nextAlarmAt({ ...base, jraProbeAtMs: null })).toBeNull();
    expect(nextAlarmAt(base)).toBeNull();
    expect(nextAlarmAt({ ...base, jraProbeAtMs: 5000, jraEntriesAtMs: 3000 })).toBe(3000);
  });
});

/** 送った通知のうち、JRA の出馬表の失敗の通知だけ(事前分析のまとめなどは除く)。 */
const jraSent = (h: Harness): unknown[] => h.sent.filter((p) => JSON.stringify(p).includes("JRA の出馬表を"));

const notifyRows = (h: Harness): { key: string; kind: string; state: string }[] =>
  h.sql.exec("SELECT key, kind, state FROM race_day_notify ORDER BY key").toArray() as { key: string; kind: string; state: string }[];
