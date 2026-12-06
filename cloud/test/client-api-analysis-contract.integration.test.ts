import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TIME_INDEX_NAME } from "../../packages/core/src/scorer/time-index";
import { buildRaceSnapshot } from "../../packages/core/src/analysis/analysis-export";
import type { AnalysisRecord } from "../../packages/core/src/ev/analysis-store-types.js";
import { fetchRaceStatus, type FetchLike } from "../client/api";
import { fetchAnalysis, fetchPastAnalyses } from "../client/api-analysis";
import { buildResultModel } from "../client/result";
import { D1AnalysisStore } from "../src/analysis-repository";
import { handle, type Env } from "../src/handler";
import type { Board, BoardRace, MorningPrior } from "../src/race-day-core";
import { contractCases } from "./fixtures-contract";
import { GOOD_ENV, localKeys, makeKey, NOW, signToken } from "./helpers";
import { openLocalBindings, type LocalBindings } from "./local-bindings";
import { scrapeFixtureRace } from "./pipeline-fixtures";

/**
 * Issue #185: 契約テスト。実際の `handle()` が返した本物の応答を、クライアントの取得関数(`fetchRaceStatus`・`fetchPastAnalyses`・`fetchAnalysis`)にそのまま通す。
 * サーバ側のキー名・形(snake_case/camelCase・null の扱い・配分の `fallbackReason`・`betUnit`)が変わると、クライアントが読めなくなる(`unexpected`)ことをここで検出する。
 * 分析の一覧・詳細は、ローカル(workerd)の本物の D1・R2 に保存した分析を読む。クライアントが組み立てた URL は、サーバの検証(400)を通ることも兼ねて確かめる。
 */

const ORIGIN = "https://cloud.invalid";
const DATE = "20260628";
const RACE_ID = "202603020211";

const NOT_CALLED = (): never => {
  throw new Error("呼ばれない想定");
};

async function connect(over: Partial<Env>): Promise<{ fetch: FetchLike; calls: string[] }> {
  const key = await makeKey("k1");
  const deps = { keys: () => localKeys(key), now: () => NOW, log: () => {} };
  const token = await signToken(key);
  const calls: string[] = [];
  const env: Env = {
    ...GOOD_ENV,
    NETKEIBA_GATE: { idFromName: NOT_CALLED, get: NOT_CALLED },
    DB: { prepare: NOT_CALLED, batch: NOT_CALLED } as unknown as Env["DB"],
    ANALYSIS_DETAIL: { get: NOT_CALLED, put: NOT_CALLED } as unknown as Env["ANALYSIS_DETAIL"],
    RACE_DAY: { idFromName: NOT_CALLED, get: NOT_CALLED },
    ...over,
  };
  const fetchLike: FetchLike = async (url, init) => {
    calls.push(url);
    const response = await handle(new Request(`${ORIGIN}${url}`, { method: init.method, headers: { "Cf-Access-Jwt-Assertion": token, "Sec-Fetch-Site": "same-origin" } }), env, {}, deps);
    return { status: response.status, json: () => response.json() };
  };
  return { fetch: fetchLike, calls };
}

function boardRace(raceId: string, over: Partial<BoardRace> = {}): BoardRace {
  return { raceId, mode: "morning", status: "queued", attempts: 0, error: null, queuedAt: 1000, updatedAt: 2000, computedAt: null, analysisId: null, detail: null, childrenOk: null, ...over };
}

describe("契約: GET /api/analyses/status?race_id= の本物の応答をクライアントが読める", () => {
  it("板の行と朝の prior(サーバが prior の高い順に並べて rank を付けたもの)を、値を保って読む。クライアントの URL はサーバの検証を通る", async () => {
    const board: Board = {
      kaisaiDate: DATE,
      races: [boardRace(RACE_ID, { mode: "morning", status: "done", computedAt: 5000 }), boardRace(RACE_ID, { mode: "pre_race", status: "done", analysisId: 7, detail: "stored", childrenOk: true })],
    };
    const prior = {
      computedAt: 5000,
      result: {
        raceName: "福島民報杯",
        venueName: "福島",
        date: "2026-06-28",
        rows: [
          { umaban: 1, horseName: "ブラボー", prior: 0.2 },
          { umaban: 3, horseName: "アルファ", prior: 0.5 },
        ],
      },
    } as unknown as MorningPrior;
    const { fetch, calls } = await connect({ RACE_DAY: { idFromName: (n: string) => n, get: () => ({ getBoard: async () => board, getMorningPrior: async () => prior }) } as unknown as Env["RACE_DAY"] });
    const result = await fetchRaceStatus(fetch, DATE, RACE_ID);
    expect(calls).toEqual([`/api/analyses/status?kaisai_date=${DATE}&race_id=${RACE_ID}`]);
    expect(result).toEqual({
      ok: true,
      rows: [
        { raceId: RACE_ID, mode: "morning", status: "done", attempts: 0, error: null, queuedAt: 1000, updatedAt: 2000, prior: true, analysisId: null },
        { raceId: RACE_ID, mode: "pre_race", status: "done", attempts: 0, error: null, queuedAt: 1000, updatedAt: 2000, prior: false, analysisId: 7 },
      ],
      prior: {
        raceName: "福島民報杯",
        venueName: "福島",
        date: "2026-06-28",
        computedAt: 5000,
        rows: [
          { rank: 1, umaban: 3, horseName: "アルファ", prior: 0.5 },
          { rank: 2, umaban: 1, horseName: "ブラボー", prior: 0.2 },
        ],
      },
    });
  });

  it("prior が無いレースは prior: null。DO の例外は server-error", async () => {
    const empty = await connect({ RACE_DAY: { idFromName: (n: string) => n, get: () => ({ getBoard: async () => ({ kaisaiDate: DATE, races: [] }), getMorningPrior: async () => null }) } as unknown as Env["RACE_DAY"] });
    expect(await fetchRaceStatus(empty.fetch, DATE, RACE_ID)).toEqual({ ok: true, rows: [], prior: null });
    const failing = await connect({
      RACE_DAY: {
        idFromName: (n: string) => n,
        get: () => ({
          getBoard: async () => {
            throw new Error("DO の失敗");
          },
        }),
      } as unknown as Env["RACE_DAY"],
    });
    expect(await fetchRaceStatus(failing.fetch, DATE, RACE_ID)).toEqual({ ok: false, error: { kind: "server-error" } });
  });
});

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

async function record(allocationOver: Record<string, unknown>, bets: AnalysisRecord["allocation"] extends infer A ? (A extends { bets: infer B } ? B : never) : never): Promise<AnalysisRecord> {
  const { race } = await scrapeFixtureRace();
  const meta = contractCases[0]!.record.allocation!.meta;
  return {
    raceId: RACE_ID,
    analyzedAt: "2026-06-28T05:00:00.000Z",
    kaisaiDate: DATE,
    promptVersion: null,
    rawResponse: null,
    raceSnapshot: JSON.parse(JSON.stringify(buildRaceSnapshot(race))),
    horses: race.horses.map((h) => ({ umaban: h.shutuba.umaban, prior: 0.1, adjustedProb: 0.1, placeOddsMin: 2, ev: 1.1, isPositive: true, contributions: null, mark: null, reason: null })),
    allocation: { meta: { ...meta, ...allocationOver }, bets },
  } as AnalysisRecord;
}

const realEnv = (): Partial<Env> => ({ DB: local.db as Env["DB"], ANALYSIS_DETAIL: local.r2 });

describe("契約: GET /api/analyses・GET /api/analyses/{id} の本物の応答(ローカルの D1・R2)をクライアントが読み、exe の表示関数まで通る", () => {
  it("過去の分析の一覧: クライアントの URL(race_id・kaisai_date・limit=20)がサーバの検証を通り、新しい順に読める", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const first = await store.saveAnalysis(await record({}, []));
    const second = await store.saveAnalysis({ ...(await record({}, [])), analyzedAt: "2026-06-28T06:00:00.000Z" });
    const { fetch, calls } = await connect(realEnv());
    const result = await fetchPastAnalyses(fetch, DATE, RACE_ID);
    expect(calls).toEqual([`/api/analyses?race_id=${RACE_ID}&kaisai_date=${DATE}&limit=20`]);
    expect(result).toEqual({
      ok: true,
      analyses: [
        { id: second.id, analyzedAt: "2026-06-28T06:00:00.000Z", evEstimated: false, model: null },
        { id: first.id, analyzedAt: "2026-06-28T05:00:00.000Z", evEstimated: false, model: null },
      ],
    });
    // 別のレース・別の日は混ざらない
    expect(await fetchPastAnalyses(fetch, "20260627", RACE_ID)).toEqual({ ok: true, analyses: [] });
  });

  it("分析の詳細: 馬名つきで読める。配分の見送り(cap-too-small)は、サーバが返した betUnit(100)と fallbackReason が exe の注記になる(キーが欠けると「単位額が記録されていません」・注記なしに落ちる)", async () => {
    const saved = await new D1AnalysisStore({ db: local.db, bucket: local.r2 }).saveAnalysis(
      await record({ route: "place-only", skipReasonCode: "cap-too-small", fallbackReason: "no-combo-candidates", betUnit: 100 }, []),
    );
    const { fetch, calls } = await connect(realEnv());
    const result = await fetchAnalysis(fetch, saved.id);
    expect(calls).toEqual([`/api/analyses/${saved.id}`]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.analysis.detail).toBe("present");
    expect(result.analysis.horses.every((h) => h.name !== null && h.name.length > 0)).toBe(true);
    expect(result.analysis.allocation).toMatchObject({ route: "place-only", skipReasonCode: "cap-too-small", fallbackReason: "no-combo-candidates", betUnit: 100 });
    const model = buildResultModel({ route: { date: DATE, venue: "central", race: null, analysis: saved.id, settings: false }, source: { kind: "ready", analysis: result.analysis } });
    expect(model.content!.allocation.kind).toBe("skip");
    expect(model.content!.allocation.notices).toEqual(["1レースの上限が100円未満のため配分できません", "組合せ券種にEVプラスの候補が無かったため複勝のみの配分になっています。"]);
  });

  it("llmNote(Issue #195): 理由つきで保存した分析は固定文言が読め、理由なし(過去の分析・問題なく効いた)は null で読める(null でも unexpected にならない)。モデルは理由と独立", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const note = "LLM の API キーが未登録のため、LLM を使わず統計のみで分析しました";
    const withNote = await store.saveAnalysis(await record({}, []), { llmNote: note });
    const partial = await store.saveAnalysis({ ...(await record({}, [])), analyzedAt: "2026-06-28T06:00:00.000Z", model: "claude-x" } as AnalysisRecord, { llmNote: "印の制約違反のため、印は付けていません(3着内率の補正は反映しています)" });
    const legacy = await store.saveAnalysis({ ...(await record({}, [])), analyzedAt: "2026-06-28T07:00:00.000Z" });
    const { fetch } = await connect(realEnv());
    const read = async (id: number) => {
      const result = await fetchAnalysis(fetch, id);
      expect(result.ok, "前提: 読める(llmNote が null でも想定外にならない)").toBe(true);
      return result.ok ? [result.analysis.model, result.analysis.llmNote] : [];
    };
    expect(await read(withNote.id)).toEqual([null, note]);
    expect(await read(partial.id)).toEqual(["claude-x", "印の制約違反のため、印は付けていません(3着内率の補正は反映しています)"]);
    expect(await read(legacy.id)).toEqual([null, null]);
  });

  it("強調材料・懸念事項・llmCalls(Issue #198): 本物の応答をクライアントが読み、画面用データまで通る。旧い分析([]・null)も読める。馬ごとに取り違えない", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const base = await record({}, []);
    const calls = [
      { ok: false, ms: 180_001, inputTokens: null, outputTokens: null, stopReason: null, model: null, replayed: false, error: "種別=timeout" },
      { ok: true, ms: 41_234, inputTokens: 15_001, outputTokens: 6_020, stopReason: "end_turn", model: "claude-sonnet-5-5", replayed: false, error: null },
    ];
    const withPoints = await store.saveAnalysis(
      {
        ...base,
        model: "claude-sonnet-5-5",
        horses: base.horses.map((h, i) => (i === 0 ? { ...h, highlights: ["追い切り好時計", "内枠有利"], concerns: ["距離延長"] } : i === 1 ? { ...h, highlights: [], concerns: ["外枠"] } : h)),
      } as AnalysisRecord,
      { llmNote: null, llmCalls: calls },
    );
    const legacy = await store.saveAnalysis({ ...base, analyzedAt: "2026-06-28T06:00:00.000Z" });
    const { fetch } = await connect(realEnv());

    const a = await fetchAnalysis(fetch, withPoints.id);
    expect(a.ok, "前提: 読める(サーバのキー名・形がクライアントの検査を通る)").toBe(true);
    if (!a.ok) return;
    expect(a.analysis.horses.length, "前提: 3頭以上(0頭目・1頭目・それ以外を区別できる)").toBeGreaterThanOrEqual(3);
    expect(a.analysis.horses.map((h) => [h.highlights, h.concerns]).slice(0, 3)).toEqual([
      [["追い切り好時計", "内枠有利"], ["距離延長"]],
      [[], ["外枠"]],
      [[], []],
    ]);
    expect(a.analysis.llmCalls).toEqual(calls);
    const model = buildResultModel({ route: { date: DATE, venue: "central", race: null, analysis: withPoints.id, settings: false }, source: { kind: "ready", analysis: a.analysis } });
    expect(model.content!.horses.slice(0, 2).map((h) => [h.highlights, h.concerns])).toEqual([
      [["追い切り好時計", "内枠有利"], ["距離延長"]],
      [[], ["外枠"]],
    ]);
    expect(model.content!.llmUsage).toEqual({ summary: "LLM の呼び出し: 2回・3分41秒・入力 15,001・出力(思考を含む) 6,020 トークン", warnings: ["失敗した呼び出しが 1 回ありました"] });

    const old = await fetchAnalysis(fetch, legacy.id);
    expect(old.ok, "前提: 項目なし・記録なしの旧い分析も読める").toBe(true);
    expect(old.ok && old.analysis.horses.every((h) => h.highlights.length === 0 && h.concerns.length === 0)).toBe(true);
    expect(old.ok && old.analysis.llmCalls).toBeNull();
  });

  it("タイム指数の行(Issue #359): R2 に保存した寄与度から、本物の応答がサーバの文言を運び、クライアントが読み、カードの画面用データまで届く。値のない馬は『—』、古い分析(要素なし)は全馬 null", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const base = await record({}, []);
    const ti = (targetRate: number | null) => [{ biasName: TIME_INDEX_NAME, applied: targetRate !== null, reason: "r", weight: 0.12, correction: 0, sampleCount: 3, targetRate, overallRate: 1 }];
    // 馬0=+1.5, 馬1=+3.0, 馬2=値なし, 以降は要素なし(null と同じ扱い)
    const withIndex = await store.saveAnalysis({ ...base, horses: base.horses.map((h, i) => (i === 0 ? { ...h, contributions: ti(1.5) } : i === 1 ? { ...h, contributions: ti(3.0) } : i === 2 ? { ...h, contributions: ti(null) } : h)) } as AnalysisRecord);
    const legacy = await store.saveAnalysis({ ...base, analyzedAt: "2026-06-28T06:00:00.000Z" });
    const { fetch } = await connect(realEnv());
    const route = (id: number) => ({ date: DATE, venue: "central" as const, race: null, analysis: id, settings: false });

    const a = await fetchAnalysis(fetch, withIndex.id);
    expect(a.ok, "前提: 読める").toBe(true);
    if (!a.ok) return;
    expect(a.analysis.detail).toBe("present");
    expect(a.analysis.horses.length, "前提: 3頭以上").toBeGreaterThanOrEqual(4);
    expect(a.analysis.horses.slice(0, 4).map((h) => h.timeIndexLine)).toEqual(["タイム指数 +1.5(レース内 2位)", "タイム指数 +3.0(レース内 1位)", "タイム指数 —", "タイム指数 —"]);
    expect(a.analysis.timeIndexNote).toContain("1000m あたり何秒速いか");
    const model = buildResultModel({ route: route(withIndex.id), source: { kind: "ready", analysis: a.analysis } });
    expect(model.content!.horses.slice(0, 2).map((h) => h.timeIndexLine)).toEqual(["タイム指数 +1.5(レース内 2位)", "タイム指数 +3.0(レース内 1位)"]);
    expect(model.content!.timeIndexNote).toBe(a.analysis.timeIndexNote);

    const old = await fetchAnalysis(fetch, legacy.id);
    expect(old.ok, "前提: 要素なしの旧い分析も読める").toBe(true);
    expect(old.ok && old.analysis.horses.every((h) => h.timeIndexLine === null)).toBe(true);
    expect(old.ok && old.analysis.horses.length).toBeGreaterThan(0);
    expect(old.ok && old.analysis.timeIndexNote).toBeNull();
  });

  it("単勝の想定・実際のオッズ(Issue #247): 本物の応答をクライアントが読み、カードの画面用データまで通る。実際は保存したスナップショットの winOdds、想定は adjustedProb から。旧い分析(詳細あり・勝率の推定が可能な入力)でも読める", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const { race } = await scrapeFixtureRace();
    const base = await record({}, []);
    // 16頭の補正後の3着内率(順位に応じて 0.5 から 0.025 刻みで下げる。Σ>3 でも固定馬が出ない)
    const horses = base.horses.map((h, i) => ({ ...h, prior: 0.5 - i * 0.025, adjustedProb: 0.5 - i * 0.025 }));
    const saved = await store.saveAnalysis({ ...base, horses } as AnalysisRecord);
    const { fetch } = await connect(realEnv());
    const result = await fetchAnalysis(fetch, saved.id);
    expect(result.ok, "前提: 読める(サーバのキー名・形がクライアントの検査を通る)").toBe(true);
    if (!result.ok) return;
    expect(result.analysis.horses).toHaveLength(16);
    expect(result.analysis.race.oddsStatus).toBe(race.odds.oddsStatus);
    // Issue #250: 実物の出馬表(G3)から取ったグレードが、本物の応答 → クライアントの検査を通って、結果画面の見出しまで届く
    expect(race.race.grade, "前提: 出馬表のパースでグレードが取れている").toBe("G3");
    expect(result.analysis.race.grade).toBe("G3");
    expect(buildResultModel({ route: { date: DATE, venue: "central", race: null, analysis: saved.id, settings: false }, source: { kind: "ready", analysis: result.analysis } }).content!.title).toBe(`福島11R ${race.race.raceName}(G3)`);
    const expectedActual = race.horses.map((h) => race.odds.win[h.shutuba.umaban]?.odds ?? null);
    expect(expectedActual.filter((o) => o !== null).length, "前提: 実際のオッズが取れている馬がいる").toBeGreaterThan(8);
    expect(result.analysis.horses.map((h) => h.winOdds)).toEqual(expectedActual.map((o) => (o !== null && o >= 1 ? o : null)));
    expect(result.analysis.horses.every((h) => h.fairWinOdds !== null && h.winProb !== null)).toBe(true);
    const winProbSum = result.analysis.horses.reduce((s, h) => s + h.winProb!, 0);
    expect(winProbSum).toBeCloseTo(1, 9);
    // 3着内率の高い馬ほど想定は低い(単調)。均等(16.0 倍/0.8÷(1/16))に潰れていない
    const fairs = result.analysis.horses.map((h) => h.fairWinOdds!);
    expect(fairs[0]!).toBeLessThan(fairs[15]!);
    expect(fairs[0]!).toBeLessThan(0.8 * 16 - 1);
    const model = buildResultModel({ route: { date: DATE, venue: "central", race: null, analysis: saved.id, settings: false }, source: { kind: "ready", analysis: result.analysis } });
    const cards = model.content!.horses;
    expect(cards[0]!.winOdds.fair).toMatch(/^\d+\.\d倍$|^1000倍超$/);
    expect(cards.every((c) => c.winOdds.fair !== "-")).toBe(true);
    expect(model.content!.winOddsNote).not.toBeNull();
  });

  it("複勝の想定・実際の下限と上限(Issue #253): 本物の応答をクライアントが読み、カードの画面用データまで通る。下限・上限は保存したスナップショットの値、想定は adjustedProb の3着内率から(16頭は top3)", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const { race } = await scrapeFixtureRace();
    const base = await record({}, []);
    const horses = base.horses.map((h, i) => ({ ...h, prior: 0.5 - i * 0.025, adjustedProb: 0.5 - i * 0.025 }));
    const saved = await store.saveAnalysis({ ...base, horses } as AnalysisRecord);
    const { fetch } = await connect(realEnv());
    const result = await fetchAnalysis(fetch, saved.id);
    expect(result.ok, "前提: 読める(サーバのキー名・形がクライアントの検査を通る)").toBe(true);
    if (!result.ok) return;
    expect(result.analysis.race.placeBasis).toBe("top3");
    const valid = (v: number | null | undefined): number | null => (v != null && v >= 1 ? v : null);
    expect(result.analysis.horses.map((h) => h.actualPlaceOddsMin)).toEqual(race.horses.map((h) => valid(race.odds.place[h.shutuba.umaban]?.oddsMin)));
    expect(result.analysis.horses.map((h) => h.actualPlaceOddsMax)).toEqual(race.horses.map((h) => valid(race.odds.place[h.shutuba.umaban]?.oddsMax)));
    expect(result.analysis.horses.filter((h) => h.actualPlaceOddsMax !== null).length, "前提: 上限が取れている馬がいる").toBeGreaterThan(8);
    // 想定 = 0.8 ÷ 3着内率(3着内率の高い馬ほど低い)
    expect(result.analysis.horses.map((h) => h.fairPlaceOdds)).toEqual(horses.map((h) => 0.8 / h.adjustedProb));
    const model = buildResultModel({ route: { date: DATE, venue: "central", race: null, analysis: saved.id, settings: false }, source: { kind: "ready", analysis: result.analysis } });
    const cards = model.content!.horses;
    expect(cards[0]!.placeOdds.heading).toBe("複勝");
    expect(cards[0]!.placeOdds.fair).toBe("1.6倍");
    expect(cards.every((c) => c.placeOdds.fair !== "-")).toBe(true);
    expect(cards.filter((c) => /^\d+\.\d〜\d+\.\d倍$/.test(c.placeOdds.actual)).length, "前提: 幅つきの実際が出ている").toBeGreaterThan(8);
    expect(model.content!.placeOddsNote).not.toBeNull();
  });

  it("スタート直後の位置(Issue #311): 本物の応答をクライアントが読む。earlyPos は保存したスナップショットの値(馬ごと)。コースの回り(turn)は Issue #375 で廃止したので、読んだ race にも無い", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const { race } = await scrapeFixtureRace();
    const base = await record({}, []);
    const saved = await store.saveAnalysis(base);
    const { fetch } = await connect(realEnv());
    const result = await fetchAnalysis(fetch, saved.id);
    expect(result.ok, "前提: 読める(サーバのキー名・形がクライアントの検査を通る)").toBe(true);
    if (!result.ok) return;
    const written = buildRaceSnapshot(race).horses.map((h) => h.earlyPos ?? null);
    expect(written.filter((v) => v !== null).length, "前提: 通過順位から earlyPos が計算された馬がいる").toBeGreaterThan(0);
    expect(new Set(written.filter((v) => v !== null)).size, "前提: 値が馬ごとに違う(取り違えを検出できる)").toBeGreaterThan(1);
    expect(result.analysis.horses.map((h) => h.earlyPos)).toEqual(written);
    expect(Object.prototype.hasOwnProperty.call(result.analysis.race, "turn")).toBe(false);
  });

  it("脚質・想定ペース(Issue #314): 本物の応答をクライアントが読む。legStyle は保存したスナップショットの値(馬ごと)、race.pace は逃げ馬の頭数から(プロンプトの展開想定と同じ判定)", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const { race } = await scrapeFixtureRace();
    const saved = await store.saveAnalysis(await record({}, []));
    const { fetch } = await connect(realEnv());
    const result = await fetchAnalysis(fetch, saved.id);
    expect(result.ok, "前提: 読める").toBe(true);
    if (!result.ok) return;
    const written = buildRaceSnapshot(race).horses.map((h) => h.legStyle ?? null);
    expect(written.filter((v) => v !== null).length, "前提: 脚質が計算された馬がいる").toBeGreaterThan(0);
    expect(new Set(written.filter((v) => v !== null)).size, "前提: 脚質が馬ごとに違う(取り違えを検出できる)").toBeGreaterThan(1);
    expect(result.analysis.horses.map((h) => h.legStyle)).toEqual(written);
    const runners = written.filter((v) => v === "逃げ").length;
    expect(result.analysis.race.pace).toBe(runners === 0 ? "スロー" : runners === 1 ? "平均" : "ハイ");
  });

  it("配分あり(買い目)と、記録が無い分析(allocation: null)", async () => {
    const store = new D1AnalysisStore({ db: local.db, bucket: local.r2 });
    const withBets = await store.saveAnalysis(
      await record({ route: "mixed", skipReasonCode: null, fallbackReason: null }, [
        { betType: "place", comboKey: "01", stake: 300, odds: 1.8, ev: 1.2 },
        { betType: "wide", comboKey: "0102", stake: 200, odds: 5.5, ev: 1.3 },
      ]),
    );
    const { allocation: _drop, ...noAllocation } = await record({}, []);
    const without = await store.saveAnalysis(noAllocation as AnalysisRecord);
    const { fetch } = await connect(realEnv());
    const a = await fetchAnalysis(fetch, withBets.id);
    expect(a.ok && a.analysis.allocation?.bets).toEqual([
      { betType: "place", comboKey: "01", stake: 300, odds: 1.8, ev: 1.2 },
      { betType: "wide", comboKey: "0102", stake: 200, odds: 5.5, ev: 1.3 },
    ]);
    const b = await fetchAnalysis(fetch, without.id);
    expect(b.ok && b.analysis.allocation).toBeNull();
  });

  it("無い id は not-found(404)。D1 の失敗は server-error", async () => {
    const { fetch } = await connect(realEnv());
    expect(await fetchAnalysis(fetch, 424242)).toEqual({ ok: false, error: { kind: "not-found" } });
    const failing = await connect({
      DB: {
        prepare: () => ({ bind: () => ({}) }),
        batch: async () => {
          throw new Error("D1_ERROR: 秘密");
        },
      } as unknown as Env["DB"],
    });
    expect(await fetchAnalysis(failing.fetch, 1)).toEqual({ ok: false, error: { kind: "server-error" } });
  });
});
