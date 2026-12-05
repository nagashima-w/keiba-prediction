import { describe, expect, it } from "vitest";
import { failureMessage, fetchRaceStatus, parseRaceStatusResponse, type ApiFailure, type FetchLike } from "../client/api";
import { fetchAnalysis, fetchPastAnalyses, fetchRaceStatusWithModel, parseAnalysisResponse, parsePastAnalysesResponse, parseRaceModelBlock } from "../client/api-analysis";

/**
 * Issue #185: レース画面・結果画面の API 応答のパーサと取得関数(`status?race_id=`・`GET /api/analyses`・`GET /api/analyses/{id}`)。純関数・偽の fetch。
 * パーサは応答を信用しない(型違い・キーの欠落は「想定外の応答」。一部だけを黙って落とさない)。サーバの文面は画面に出さない。
 * 応答の形のドリフトは client-api-analysis-contract.integration.test.ts(実際の handle() の応答を通す)が検出する。
 */

const BOARD_ROW = { race_id: "202603020211", mode: "morning", status: "done", attempts: 1, error: null, queued_at: 1000, updated_at: 2000, prior: true, analysis_id: null, detail: null, children_ok: null };
const PRIOR = {
  race_name: "福島民報杯",
  venue_name: "福島",
  date: "2026-06-28",
  computed_at: 5000,
  rows: [
    { rank: 1, umaban: 3, horse_name: "アルファ", prior: 0.52 },
    { rank: 2, umaban: 1, horse_name: null, prior: 0.31 },
  ],
};

describe("parseRaceStatusResponse(status?race_id=)", () => {
  it("板の行と朝の prior(順位つき)を、値を保って camelCase に写す。prior が null なら null", () => {
    const result = parseRaceStatusResponse(200, { ok: true, kaisai_date: "20260628", races: [BOARD_ROW], prior: PRIOR });
    expect(result).toEqual({
      ok: true,
      rows: [{ raceId: "202603020211", mode: "morning", status: "done", attempts: 1, error: null, queuedAt: 1000, updatedAt: 2000, prior: true, analysisId: null }],
      prior: {
        raceName: "福島民報杯",
        venueName: "福島",
        date: "2026-06-28",
        computedAt: 5000,
        rows: [
          { rank: 1, umaban: 3, horseName: "アルファ", prior: 0.52 },
          { rank: 2, umaban: 1, horseName: null, prior: 0.31 },
        ],
      },
    });
    const none = parseRaceStatusResponse(200, { ok: true, races: [], prior: null });
    expect(none).toEqual({ ok: true, rows: [], prior: null });
  });

  it("prior のレース名・場名・日付が null でも読める(R2 でなく DO に保存された JSON は検証されていない)", () => {
    const result = parseRaceStatusResponse(200, { ok: true, races: [], prior: { ...PRIOR, race_name: null, venue_name: null, date: null } });
    expect(result.ok && result.prior !== null && [result.prior.raceName, result.prior.venueName, result.prior.date]).toEqual([null, null, null]);
  });

  const malformed: readonly [string, unknown][] = [
    ["prior のキーが無い(race_id 付きの応答は必ず prior を持つ)", { ok: true, races: [] }],
    ["prior が配列", { ok: true, races: [], prior: [] }],
    ["prior.rows が無い", { ok: true, races: [], prior: { ...PRIOR, rows: undefined } }],
    ["prior の行の umaban が文字列", { ok: true, races: [], prior: { ...PRIOR, rows: [{ rank: 1, umaban: "3", horse_name: "a", prior: 0.5 }] } }],
    ["prior の行の prior が null", { ok: true, races: [], prior: { ...PRIOR, rows: [{ rank: 1, umaban: 3, horse_name: "a", prior: null }] } }],
    ["prior の行の rank が無い", { ok: true, races: [], prior: { ...PRIOR, rows: [{ umaban: 3, horse_name: "a", prior: 0.5 }] } }],
    ["2 行目だけ不正(1 行目だけを黙って返さない)", { ok: true, races: [], prior: { ...PRIOR, rows: [PRIOR.rows[0], { rank: 2, umaban: 1, horse_name: 5, prior: 0.3 }] } }],
    ["computed_at が文字列", { ok: true, races: [], prior: { ...PRIOR, computed_at: "5000" } }],
    ["板の行が不正", { ok: true, races: [{ ...BOARD_ROW, mode: "evening" }], prior: null }],
  ];
  for (const [name, body] of malformed) {
    it(`想定外の形(${name})は unexpected`, () => {
      expect(parseRaceStatusResponse(200, body)).toEqual({ ok: false, error: { kind: "unexpected", httpStatus: 200 } });
    });
  }

  it("エラー応答は固定の種類に分類する(400・403・503)。サーバの文面は持ち込まない", () => {
    expect(parseRaceStatusResponse(400, { ok: false, error: { type: "bad-request", message: "秘密<script>" } })).toEqual({ ok: false, error: { kind: "bad-request" } });
    expect(parseRaceStatusResponse(403, undefined)).toEqual({ ok: false, error: { kind: "forbidden" } });
    expect(parseRaceStatusResponse(503, { ok: false, error: { type: "race-day-error" } })).toEqual({ ok: false, error: { kind: "server-error" } });
  });
});

describe("fetchRaceStatus", () => {
  it("race_id と開催日つきの URL を GET(同じオリジンの資格情報)で呼ぶ。通信失敗は network", async () => {
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetchLike: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return { status: 200, json: async () => ({ ok: true, races: [], prior: null }) };
    };
    expect(await fetchRaceStatus(fetchLike, "20260628", "202603020211")).toEqual({ ok: true, rows: [], prior: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/analyses/status?kaisai_date=20260628&race_id=202603020211");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.credentials).toBe("same-origin");
    const failing: FetchLike = async () => {
      throw new TypeError("Failed to fetch: 秘密の文面");
    };
    expect(await fetchRaceStatus(failing, "20260628", "202603020211")).toEqual({ ok: false, error: { kind: "network" } });
  });
});

const SUMMARY = { id: 9, raceId: "202603020211", analyzedAt: "2026-06-28T05:00:00.000Z", kaisaiDate: "20260628", evEstimated: false, model: null, promptVersion: null, horses: [], hasDetail: true };

describe("parsePastAnalysesResponse(GET /api/analyses)", () => {
  it("要約の一覧を、サーバの並び(新しい順)のまま、必要な項目だけに写す。余計なキー(追加指示など)は持ち込まない", () => {
    const result = parsePastAnalysesResponse(200, {
      ok: true,
      analyses: [
        { ...SUMMARY, id: 9, additionalInstruction: "秘密の追加指示" },
        { ...SUMMARY, id: 4, analyzedAt: "2026-06-27T23:30:00.000Z", evEstimated: true, model: "claude-x" },
      ],
    });
    expect(result).toEqual({
      ok: true,
      analyses: [
        { id: 9, analyzedAt: "2026-06-28T05:00:00.000Z", evEstimated: false, model: null },
        { id: 4, analyzedAt: "2026-06-27T23:30:00.000Z", evEstimated: true, model: "claude-x" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("秘密");
  });

  it("空の一覧は成功の空配列", () => {
    expect(parsePastAnalysesResponse(200, { ok: true, analyses: [] })).toEqual({ ok: true, analyses: [] });
  });

  const malformed: readonly [string, unknown][] = [
    ["analyses が無い", { ok: true }],
    ["id が文字列", { ok: true, analyses: [{ ...SUMMARY, id: "9" }] }],
    ["id が 0", { ok: true, analyses: [{ ...SUMMARY, id: 0 }] }],
    ["id が小数", { ok: true, analyses: [{ ...SUMMARY, id: 1.5 }] }],
    ["analyzedAt が数値", { ok: true, analyses: [{ ...SUMMARY, analyzedAt: 5 }] }],
    ["evEstimated が文字列", { ok: true, analyses: [{ ...SUMMARY, evEstimated: "false" }] }],
    ["model が数値", { ok: true, analyses: [{ ...SUMMARY, model: 5 }] }],
    ["2 件目だけ不正", { ok: true, analyses: [SUMMARY, { ...SUMMARY, id: null }] }],
  ];
  for (const [name, body] of malformed) {
    it(`想定外の形(${name})は unexpected`, () => {
      expect(parsePastAnalysesResponse(200, body)).toEqual({ ok: false, error: { kind: "unexpected", httpStatus: 200 } });
    });
  }

  it("400・403・503 の分類。503 は d1-error でも server-error", () => {
    expect(parsePastAnalysesResponse(400, { ok: false })).toEqual({ ok: false, error: { kind: "bad-request" } });
    expect(parsePastAnalysesResponse(403, undefined)).toEqual({ ok: false, error: { kind: "forbidden" } });
    expect(parsePastAnalysesResponse(503, { ok: false, error: { type: "d1-error" } })).toEqual({ ok: false, error: { kind: "server-error" } });
  });
});

describe("fetchPastAnalyses", () => {
  it("race_id・kaisai_date・limit(20)つきの URL を GET で呼ぶ(サーバの検証が許すキーだけ)", async () => {
    const urls: string[] = [];
    const fetchLike: FetchLike = async (url) => {
      urls.push(url);
      return { status: 200, json: async () => ({ ok: true, analyses: [] }) };
    };
    expect(await fetchPastAnalyses(fetchLike, "20260628", "202603020211")).toEqual({ ok: true, analyses: [] });
    expect(urls).toEqual(["/api/analyses?race_id=202603020211&kaisai_date=20260628&limit=20"]);
  });
});

const ALLOCATION = {
  route: "mixed",
  skipReasonCode: null,
  unavailableReason: null,
  fallbackReason: "no-combo-candidates",
  betUnit: 100,
  bankroll: 10000,
  perRaceCap: 3000,
  kellyFraction: 0.25,
  evThreshold: 1.1,
  includeComboOdds: true,
  includeWide: true,
  includeTrio: false,
  includeQuinella: null,
  includeExacta: true,
  includeTrifecta: false,
  includeBracketQuinella: null,
  maxWinBets: 2,
  maxPlaceBets: null,
  oddsStatus: "result",
  bets: [
    { betType: "place", comboKey: "01", stake: 300, odds: 1.8, ev: 1.2 },
    { betType: "wide", comboKey: "0102", stake: 200, odds: null, ev: null },
  ],
};
const HORSE = { umaban: 1, name: "アルファ", prior: 0.2, adjustedProb: 0.18, placeOddsMin: 1.8, ev: 1.05, isPositive: true, mark: "◎", markFrom: null, reason: "根拠", highlights: ["追い切り好時計", "内枠有利"], concerns: ["距離延長"], winProb: 0.12, fairWinOdds: 6.7, winOdds: 8.4, fairPlaceOdds: 2.1, actualPlaceOddsMin: 1.5, actualPlaceOddsMax: 2.3, earlyPos: 0.25, latePos: 0.6, legStyle: "差し" as const, timeIndexLine: null, marketEdge: null, modelProb: null, modelEv: null, modelAux: null, modelBuyState: "pending" as const };
const RACE = { venueName: "福島", raceNumber: 11, raceName: "テストステークス", startTime: "15:45", courseType: "芝", distance: 1800, weather: "晴", trackCondition: "良", oddsStatus: "result", placeBasis: "top3" };
const ANALYSIS = { id: 7, raceId: "202603020211", analyzedAt: "2026-06-28T05:00:00.000Z", kaisaiDate: "20260628", evEstimated: false, model: null, promptVersion: null, llmNote: null, llmCalls: null, race: RACE, horses: [HORSE], allocation: ALLOCATION, detail: "present" };
const wrap = (analysis: unknown) => ({ ok: true, analysis });

describe("parseAnalysisResponse(GET /api/analyses/{id})", () => {
  it("分析を読む。配分は exe の表示関数(StoredAllocationView)の形にそのまま写す(fallbackReason・betUnit・null の券種を保つ)", () => {
    const result = parseAnalysisResponse(200, wrap(ANALYSIS));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.analysis).toMatchObject({
      id: 7,
      raceId: "202603020211",
      analyzedAt: "2026-06-28T05:00:00.000Z",
      kaisaiDate: "20260628",
      evEstimated: false,
      model: null,
      llmNote: null,
      detail: "present",
      race: { venueName: "福島", raceNumber: 11, raceName: "テストステークス", oddsStatus: "result" },
    });
    expect(result.analysis.horses).toEqual([HORSE]);
    expect(result.analysis.allocation).toEqual(ALLOCATION);
  });

  it("llmNote(Issue #195): 固定文言はそのまま読む。null(問題なく効いた・LLM を使わない旧い分析)も読める。モデルの有無とは独立に保つ", () => {
    const note = "LLM の API キーが未登録のため、LLM を使わず統計のみで分析しました";
    const read = (over: Record<string, unknown>) => {
      const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, ...over }));
      expect(result.ok, "前提: 読める").toBe(true);
      return result.ok ? [result.analysis.model, result.analysis.llmNote] : [];
    };
    expect(read({ model: null, llmNote: note })).toEqual([null, note]);
    expect(read({ model: "claude-x", llmNote: note })).toEqual(["claude-x", note]);
    expect(read({ model: null, llmNote: null })).toEqual([null, null]);
    expect(read({ model: "claude-x", llmNote: null })).toEqual(["claude-x", null]);
  });

  describe("強調材料・懸念事項(Issue #198)", () => {
    const readHorse = (over: Record<string, unknown>) => parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [{ ...HORSE, ...over }] }));
    const UNEXPECTED = { ok: false, error: { kind: "unexpected", httpStatus: 200 } };

    it("highlights・concerns は、文字列の配列をそのまま(順序・内容を保って)読む。空配列も読める。片方だけ空でも取り違えない", () => {
      expect(HORSE.highlights, "前提: 2つの配列の中身が違う(取り違えを検出できる)").not.toEqual(HORSE.concerns);
      const result = readHorse({ highlights: ["強い", "展開向く", "斤量減"], concerns: [] });
      expect(result.ok && result.analysis.horses[0]!.highlights).toEqual(["強い", "展開向く", "斤量減"]);
      expect(result.ok && result.analysis.horses[0]!.concerns).toEqual([]);
      const swapped = readHorse({ highlights: [], concerns: ["弱い"] });
      expect(swapped.ok && [swapped.analysis.horses[0]!.highlights, swapped.analysis.horses[0]!.concerns]).toEqual([[], ["弱い"]]);
    });

    it("項目の中身は加工しない(空文字・引用符・タグ風の文字列も、そのまま文字列として読む。表示側がテキストにする)", () => {
      const tricky = ["", "<img src=x onerror=alert(1)>", '引用"符"', "改行\nと😀"];
      const result = readHorse({ highlights: tricky, concerns: tricky });
      expect(result.ok && result.analysis.horses[0]!.highlights).toEqual(tricky);
      expect(result.ok && result.analysis.horses[0]!.concerns).toEqual(tricky);
    });

    const bad: readonly [string, unknown][] = [
      ["null", null],
      ["文字列", "追い切り好時計"],
      ["数値", 3],
      ["オブジェクト", { 0: "a" }],
      ["数値の要素が混じる", ["a", 1]],
      ["null の要素が混じる", ["a", null]],
      ["配列の要素が混じる", ["a", ["b"]]],
      ["オブジェクトの要素が混じる", [{ text: "a" }]],
    ];
    for (const key of ["highlights", "concerns"] as const) {
      it(`${key} が欠けたら unexpected(サーバがキーを足し忘れた・名前を変えた)。同じ入力でキーがあれば読める`, () => {
        expect(readHorse({ [key]: ["a"] }).ok, "前提: キーがあれば読める").toBe(true);
        expect(readHorse({ [key]: undefined })).toEqual(UNEXPECTED);
      });
      for (const [name, value] of bad) {
        it(`${key} が ${name} なら unexpected(黙って空にしない)`, () => {
          expect(readHorse({ [key]: value })).toEqual(UNEXPECTED);
        });
      }
    }

    it("2頭目だけ不正でも unexpected(1頭目だけを黙って返さない)", () => {
      const body = wrap({ ...ANALYSIS, horses: [HORSE, { ...HORSE, umaban: 2, concerns: "x" }] });
      expect(parseAnalysisResponse(200, body)).toEqual(UNEXPECTED);
      expect(parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [HORSE, { ...HORSE, umaban: 2 }] })).ok, "前提: 2頭目が正常なら読める").toBe(true);
    });
  });

  describe("複勝の想定・実際の下限と上限・想定の基準(Issue #253)", () => {
    const readHorse = (over: Record<string, unknown>) => parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [{ ...HORSE, ...over }] }));
    const readRace = (over: Record<string, unknown>) => parseAnalysisResponse(200, wrap({ ...ANALYSIS, race: { ...RACE, ...over } }));
    const UNEXPECTED = { ok: false, error: { kind: "unexpected", httpStatus: 200 } };

    it("fairPlaceOdds・actualPlaceOddsMin・actualPlaceOddsMax は値を保って読む(3つの値が違うので取り違えを検出できる)。race.placeBasis も読む", () => {
      expect(new Set([HORSE.fairPlaceOdds, HORSE.actualPlaceOddsMin, HORSE.actualPlaceOddsMax]).size, "前提: 3つの値が違う").toBe(3);
      const result = parseAnalysisResponse(200, wrap(ANALYSIS));
      expect(result.ok && [result.analysis.horses[0]!.fairPlaceOdds, result.analysis.horses[0]!.actualPlaceOddsMin, result.analysis.horses[0]!.actualPlaceOddsMax]).toEqual([2.1, 1.5, 2.3]);
      expect(result.ok && result.analysis.race.placeBasis).toBe("top3");
    });

    it("3つとも null(判定不能・詳細なし・過去の分析で上限なし)でも読める。想定が 1.0 倍未満の値(0.9)も丸めずに保つ", () => {
      const nulls = readHorse({ fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null });
      expect(nulls.ok && [nulls.analysis.horses[0]!.fairPlaceOdds, nulls.analysis.horses[0]!.actualPlaceOddsMin, nulls.analysis.horses[0]!.actualPlaceOddsMax]).toEqual([null, null, null]);
      const noMax = readHorse({ actualPlaceOddsMax: null });
      expect(noMax.ok && [noMax.analysis.horses[0]!.actualPlaceOddsMin, noMax.analysis.horses[0]!.actualPlaceOddsMax]).toEqual([1.5, null]);
      const under = readHorse({ fairPlaceOdds: 0.9 });
      expect(under.ok && under.analysis.horses[0]!.fairPlaceOdds).toBe(0.9);
    });

    for (const key of ["fairPlaceOdds", "actualPlaceOddsMin", "actualPlaceOddsMax"] as const) {
      it(`${key} が欠けたら unexpected(サーバがキーを足し忘れた・名前を変えた)。同じ入力でキーがあれば読める`, () => {
        expect(readHorse({ [key]: 1.5 }).ok, "前提: キーがあれば読める").toBe(true);
        expect(readHorse({ [key]: undefined })).toEqual(UNEXPECTED);
      });
      for (const [name, value] of [["文字列", "2.0"], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["真偽値", true], ["オブジェクト", {}]] as const) {
        it(`${key} が ${name} なら unexpected(黙って null にしない)`, () => {
          expect(readHorse({ [key]: value })).toEqual(UNEXPECTED);
        });
      }
    }

    it("race.placeBasis: top3・top2・null を読む。キーが欠けた・それ以外の値(文字列・数・真偽値)は unexpected(黙って null にしない)", () => {
      for (const basis of ["top3", "top2", null]) {
        const result = readRace({ placeBasis: basis });
        expect(result.ok && result.analysis.race.placeBasis, String(basis)).toBe(basis);
      }
      expect(readRace({ placeBasis: undefined })).toEqual(UNEXPECTED);
      for (const bad of ["top4", "TOP3", "", 3, true, {}]) {
        expect(readRace({ placeBasis: bad }), String(bad)).toEqual(UNEXPECTED);
      }
    });
  });

  describe("単勝の勝率・想定オッズ・実際のオッズ・オッズの状態(Issue #247)", () => {
    const readHorse = (over: Record<string, unknown>) => parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [{ ...HORSE, ...over }] }));
    const UNEXPECTED = { ok: false, error: { kind: "unexpected", httpStatus: 200 } };

    it("winProb・fairWinOdds・winOdds は値を保って読む(3つの値が違うので取り違えを検出できる)。race.oddsStatus も読む", () => {
      expect(new Set([HORSE.winProb, HORSE.fairWinOdds, HORSE.winOdds]).size, "前提: 3つの値が違う").toBe(3);
      const result = parseAnalysisResponse(200, wrap(ANALYSIS));
      expect(result.ok && [result.analysis.horses[0]!.winProb, result.analysis.horses[0]!.fairWinOdds, result.analysis.horses[0]!.winOdds]).toEqual([0.12, 6.7, 8.4]);
      expect(result.ok && result.analysis.race.oddsStatus).toBe("result");
    });

    it("3つとも null(判定不能・詳細なし)でも読める。勝率 0 は 0 のまま(null に潰さない)。oddsStatus が null(詳細なし)も読める", () => {
      const nulls = readHorse({ winProb: null, fairWinOdds: null, winOdds: null });
      expect(nulls.ok && [nulls.analysis.horses[0]!.winProb, nulls.analysis.horses[0]!.fairWinOdds, nulls.analysis.horses[0]!.winOdds]).toEqual([null, null, null]);
      const zero = readHorse({ winProb: 0, fairWinOdds: null });
      expect(zero.ok && zero.analysis.horses[0]!.winProb).toBe(0);
      const noStatus = parseAnalysisResponse(200, wrap({ ...ANALYSIS, race: { ...RACE, oddsStatus: null } }));
      expect(noStatus.ok && noStatus.analysis.race.oddsStatus).toBeNull();
    });

    for (const key of ["winProb", "fairWinOdds", "winOdds"] as const) {
      it(`${key} が欠けたら unexpected(サーバがキーを足し忘れた・名前を変えた)。同じ入力でキーがあれば読める`, () => {
        expect(readHorse({ [key]: 1.5 }).ok, "前提: キーがあれば読める").toBe(true);
        expect(readHorse({ [key]: undefined })).toEqual(UNEXPECTED);
      });
      for (const [name, value] of [["文字列", "8.5"], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["真偽値", true], ["オブジェクト", {}]] as const) {
        it(`${key} が ${name} なら unexpected(黙って null にしない)`, () => {
          expect(readHorse({ [key]: value })).toEqual(UNEXPECTED);
        });
      }
    }

    it("Issue #250 race.grade: 文字列はそのまま・null は null・キー無し(古いサーバの応答)は null で読む。文字列でも null でもなければ unexpected", () => {
      const read = (race: unknown) => {
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, race }));
        return result.ok ? result.analysis.race.grade : "unexpected";
      };
      expect(read({ ...RACE, grade: "G3" })).toBe("G3");
      expect(read({ ...RACE, grade: "J・G1" })).toBe("J・G1");
      expect(read({ ...RACE, grade: null })).toBeNull();
      // 前提: RACE 自体は grade のキーを持たない(キー無しの読みを検証している)
      expect("grade" in RACE).toBe(false);
      expect(read(RACE)).toBeNull();
      expect(read({ ...RACE, grade: 3 })).toBe("unexpected");
      expect(read({ ...RACE, grade: { a: 1 } })).toBe("unexpected");
    });

    it("Issue #546 race.startTime(発走時刻): 文字列は値を保って読む・null は null・キー無し(古いサーバの応答)は null。文字列でも null でもなければ unexpected", () => {
      const read = (race: unknown) => {
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, race }));
        return result.ok ? result.analysis.race.startTime : "unexpected";
      };
      // 前提: RACE 自体は startTime を "15:45" で持つ(読んだ値が入力の値であること)。キー無しは、そのキーを消した race で読む。
      expect(RACE.startTime).toBe("15:45");
      expect(read(RACE)).toBe("15:45");
      expect(read({ ...RACE, startTime: "09:05" })).toBe("09:05");
      expect(read({ ...RACE, startTime: null })).toBeNull();
      const { startTime: _dropped, ...withoutKey } = RACE;
      expect("startTime" in withoutKey).toBe(false);
      expect(read(withoutKey)).toBeNull();
      expect(read({ ...RACE, startTime: 1545 })).toBe("unexpected");
      expect(read({ ...RACE, startTime: { a: 1 } })).toBe("unexpected");
    });

    it("Issue #311 earlyPos: 数は値を保って読む・null は null・キー無し(古いサーバの応答)は null。数でも null でもなければ unexpected", () => {
      const read = (over: Record<string, unknown>, drop = false) => {
        const horse: Record<string, unknown> = { ...HORSE, ...over };
        if (drop) delete horse["earlyPos"];
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [horse] }));
        return result.ok ? result.analysis.horses[0]!.earlyPos : "unexpected";
      };
      expect(read({})).toBe(0.25); // HORSE の値(前提: 0 でも null でもない)
      expect(read({ earlyPos: 0 })).toBe(0);
      expect(read({ earlyPos: null })).toBeNull();
      expect(read({}, true)).toBeNull();
      expect(read({ earlyPos: "0.2" })).toBe("unexpected");
      expect(read({ earlyPos: {} })).toBe("unexpected");
    });

    it("Issue #363 latePos: 数は値を保って読む・null は null・キー無し(古いサーバの応答)は null。数でも null でもなければ unexpected", () => {
      const read = (over: Record<string, unknown>, drop = false) => {
        const horse: Record<string, unknown> = { ...HORSE, ...over };
        if (drop) delete horse["latePos"];
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [horse] }));
        return result.ok ? result.analysis.horses[0]!.latePos : "unexpected";
      };
      expect(read({})).toBe(0.6); // HORSE の値(前提: 0 でも null でも earlyPos と同じ値でもない)
      expect(read({ latePos: 0.9 })).toBe(0.9);
      expect(read({ latePos: null })).toBeNull();
      expect(read({}, true)).toBeNull();
      expect(read({ latePos: "0.2" })).toBe("unexpected");
      expect(read({ latePos: {} })).toBe("unexpected");
    });

    it("Issue #317 markFrom: 補修前の印の語彙(6種の印・なし・不明)は読む。キー無し(古いサーバの応答)・null・語彙の外は null(補助の表示なので応答全体は失敗させない。LLM の生の文字列は画面に持ち込まない)", () => {
      const read = (over: Record<string, unknown>, drop = false) => {
        const horse: Record<string, unknown> = { ...HORSE, ...over };
        if (drop) delete horse["markFrom"];
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [horse] }));
        return result.ok ? result.analysis.horses[0]!.markFrom : "unexpected";
      };
      for (const v of ["◎", "〇", "▲", "△", "☆", "注", "なし", "不明"]) expect(read({ markFrom: v }), v).toBe(v);
      expect(read({ markFrom: null })).toBeNull();
      expect(read({}, true)).toBeNull();
      expect(read({ markFrom: "◇" })).toBeNull(); // 語彙の外
      expect(read({ markFrom: "<script>" })).toBeNull();
      expect(read({ markFrom: 3 })).toBeNull();
    });

    it("Issue #359 timeIndexLine: サーバが組み立てた文字列はそのまま読む。キー無し(古いサーバの応答)・null・文字列以外は null(補助の表示なので応答全体は失敗させない)", () => {
      const read = (over: Record<string, unknown>, drop = false) => {
        const horse: Record<string, unknown> = { ...HORSE, ...over };
        if (drop) delete horse["timeIndexLine"];
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [horse] }));
        return result.ok ? result.analysis.horses[0]!.timeIndexLine : "unexpected";
      };
      expect(read({ timeIndexLine: "タイム指数 +1.2(レース内 2位)" })).toBe("タイム指数 +1.2(レース内 2位)");
      expect(read({ timeIndexLine: "タイム指数 —" })).toBe("タイム指数 —");
      expect(read({ timeIndexLine: null })).toBeNull();
      expect(read({}, true)).toBeNull();
      expect(read({ timeIndexLine: 1.2 })).toBeNull();
      expect(read({ timeIndexLine: { text: "x" } })).toBeNull();
      expect(read({ timeIndexLine: ["x"] })).toBeNull();
    });

    it("Issue #643 marketEdge: 名前・指標・件数を読む。値と件数は有限の数か null。キー無し(古いサーバの応答)・形が不正・件数が負は null(補助の表示なので応答全体は失敗させない。部分的に読み替えない)", () => {
      const read = (over: Record<string, unknown>, drop = false) => {
        const horse: Record<string, unknown> = { ...HORSE, ...over };
        if (drop) delete horse["marketEdge"];
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [horse] }));
        return result.ok ? result.analysis.horses[0]!.marketEdge : "unexpected";
      };
      const person = (name: unknown, edge: unknown, n: unknown) => ({ name, edge, n });
      const good = { jockey: person("騎手A", 0.03, 312), trainer: person(null, null, null) };
      expect(read({ marketEdge: good })).toEqual(good);
      expect(read({ marketEdge: null })).toBeNull();
      expect(read({}, true)).toBeNull();
      expect(read({ marketEdge: "x" })).toBeNull();
      expect(read({ marketEdge: { jockey: person("a", 0.1, 5) } }), "調教師が無い").toBeNull();
      expect(read({ marketEdge: { ...good, jockey: person(1, 0.1, 5) } }), "名前が文字列でない").toBeNull();
      expect(read({ marketEdge: { ...good, jockey: person("a", "0.1", 5) } }), "値が文字列").toBeNull();
      expect(read({ marketEdge: { ...good, jockey: person("a", Number.NaN, 5) } }), "値が非有限").toBeNull();
      expect(read({ marketEdge: { ...good, jockey: person("a", 0.1, -1) } }), "件数が負").toBeNull();
      expect(read({ marketEdge: { ...good, jockey: person("a", 0.1, 1.5) } }), "件数が整数でない").toBeNull();
      expect(read({ marketEdge: { ...good, jockey: person("a", 0.1, null) } }), "値だけあって件数が無い").toBeNull();
      expect(read({ marketEdge: { ...good, jockey: person("a", null, 5) } }), "件数だけあって値が無い").toBeNull();
    });

    it("Issue #643 marketEdgeNote: 文字列はそのまま読む。キー無し(古いサーバの応答)・null・空文字・文字列以外は null(応答全体は失敗させない)", () => {
      const read = (value: unknown, drop = false) => {
        const analysis: Record<string, unknown> = { ...ANALYSIS, marketEdgeNote: value };
        if (drop) delete analysis["marketEdgeNote"];
        const result = parseAnalysisResponse(200, wrap(analysis));
        return result.ok ? result.analysis.marketEdgeNote : "unexpected";
      };
      expect(read("参考の注記")).toBe("参考の注記");
      expect(read(null)).toBeNull();
      expect(read(undefined, true)).toBeNull();
      expect(read("")).toBeNull();
      expect(read(3)).toBeNull();
      expect(read({ text: "x" })).toBeNull();
    });

    it("Issue #359 timeIndexNote: 文字列はそのまま読む。キー無し(古いサーバの応答)・null・文字列以外は null(応答全体は失敗させない)", () => {
      const read = (value: unknown, drop = false) => {
        const analysis: Record<string, unknown> = { ...ANALYSIS, timeIndexNote: value };
        if (drop) delete analysis["timeIndexNote"];
        const result = parseAnalysisResponse(200, wrap(analysis));
        return result.ok ? result.analysis.timeIndexNote : "unexpected";
      };
      expect(read("タイム指数: 説明")).toBe("タイム指数: 説明");
      expect(read(null)).toBeNull();
      expect(read(undefined, true)).toBeNull();
      expect(read(3)).toBeNull();
      expect(read({})).toBeNull();
    });

    it("Issue #314 legStyle: 4 値は読む。キー無し(古いサーバの応答)・null・不正な値は null(補助の演出なので応答全体は失敗させない)", () => {
      const read = (over: Record<string, unknown>, drop = false) => {
        const horse: Record<string, unknown> = { ...HORSE, ...over };
        if (drop) delete horse["legStyle"];
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [horse] }));
        return result.ok ? result.analysis.horses[0]!.legStyle : "unexpected";
      };
      for (const style of ["逃げ", "先行", "差し", "追込"]) {
        expect(read({ legStyle: style })).toBe(style);
      }
      expect(read({ legStyle: null })).toBeNull();
      expect(read({}, true)).toBeNull();
      expect(read({ legStyle: "まくり" })).toBeNull();
      expect(read({ legStyle: 3 })).toBeNull();
      expect(read({ legStyle: {} })).toBeNull();
    });

    it("Issue #314 race.pace: スロー・平均・ハイ・不明を読む。キー無し(古いサーバの応答)・不正な値は「不明」(応答全体は失敗させない)", () => {
      const read = (race: unknown) => {
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, race }));
        return result.ok ? result.analysis.race.pace : "unexpected";
      };
      for (const pace of ["スロー", "平均", "ハイ", "不明"]) {
        expect(read({ ...RACE, pace })).toBe(pace);
      }
      expect("pace" in RACE, "前提: RACE は pace のキーを持たない").toBe(false);
      expect(read(RACE)).toBe("不明");
      expect(read({ ...RACE, pace: "超ハイ" })).toBe("不明");
      expect(read({ ...RACE, pace: null })).toBe("不明");
      expect(read({ ...RACE, pace: 1 })).toBe("不明");
    });

    it("Issue #311 race.distance: 数は値を保って読む・null は null・キー無し(古いサーバの応答)は null。数でも null でもなければ unexpected", () => {
      const read = (race: unknown) => {
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, race }));
        return result.ok ? result.analysis.race.distance : "unexpected";
      };
      expect(read(RACE)).toBe(1800); // 前提: RACE は距離 1800 を持つ
      expect(read({ ...RACE, distance: null })).toBeNull();
      const { distance: _drop, ...noDistance } = RACE;
      expect(read(noDistance)).toBeNull();
      expect(read({ ...RACE, distance: "1800" })).toBe("unexpected");
    });

    it("Issue #375 race.turn: 読まない(使い道がなくなったため削除)。キーがあっても(新旧どちらのサーバ)、値が不正でも、応答を拒否せず、結果の race は turn を持たない", () => {
      const read = (race: unknown) => {
        const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, race }));
        return result.ok ? result.analysis.race : "unexpected";
      };
      const noTurn = read(RACE);
      expect(noTurn, "前提: RACE は読める").not.toBe("unexpected");
      for (const turn of ["left", "right", "up", null, 1]) {
        const race = read({ ...RACE, turn });
        expect(race, String(turn)).not.toBe("unexpected");
        expect(race, String(turn)).toEqual(noTurn);
        expect(Object.prototype.hasOwnProperty.call(race, "turn"), String(turn)).toBe(false);
      }
    });

    it("race.oddsStatus が欠けたら unexpected。文字列でも null でもなければ unexpected", () => {
      const { oddsStatus: _drop, ...noKey } = RACE;
      expect(parseAnalysisResponse(200, wrap({ ...ANALYSIS, race: noKey }))).toEqual(UNEXPECTED);
      expect(parseAnalysisResponse(200, wrap({ ...ANALYSIS, race: { ...RACE, oddsStatus: 3 } }))).toEqual(UNEXPECTED);
      expect(parseAnalysisResponse(200, wrap({ ...ANALYSIS, race: { ...RACE, oddsStatus: "yoso" } })).ok, "前提: 文字列なら読める").toBe(true);
    });
  });

  describe("llmCalls(Issue #198)", () => {
    const CALL = { ok: true, ms: 41_234, inputTokens: 15_001, outputTokens: 6_020, stopReason: "end_turn", model: "claude-sonnet-5-5", replayed: false, error: null };
    const FAILED_CALL = { ok: false, ms: 180_001, inputTokens: null, outputTokens: null, stopReason: null, model: null, replayed: false, error: "種別=timeout" };
    const readCalls = (llmCalls: unknown) => parseAnalysisResponse(200, wrap({ ...ANALYSIS, llmCalls }));
    const UNEXPECTED = { ok: false, error: { kind: "unexpected", httpStatus: 200 } };

    it("null は null(LLM を呼ばなかった・旧い分析)。配列は、順序を保って全要素をそのまま読む(成功・失敗・再生)", () => {
      const nul = readCalls(null);
      expect(nul.ok && nul.analysis.llmCalls).toBeNull();
      const calls = [FAILED_CALL, CALL, { ...CALL, replayed: true, ms: null, inputTokens: null, outputTokens: null }];
      const result = readCalls(calls);
      expect(result.ok && result.analysis.llmCalls).toEqual(calls);
    });

    it("空配列は受け付ける(読めて、空配列のまま。サーバは空配列を返さないが、想定外にはしない)", () => {
      const result = readCalls([]);
      expect(result.ok).toBe(true);
      expect(result.ok && result.analysis.llmCalls).toEqual([]);
    });

    it("llmCalls のキーが欠けたら unexpected(サーバがキーを足し忘れた・名前を変えた)。null があれば読める", () => {
      expect(readCalls(null).ok, "前提: null なら読める").toBe(true);
      expect(readCalls(undefined)).toEqual(UNEXPECTED);
    });

    it("要素の余計なキーは持ち込まない(許可したキーだけを写す)", () => {
      const result = readCalls([{ ...CALL, secret: "x" }]);
      expect(result.ok && result.analysis.llmCalls).toEqual([CALL]);
    });

    const badTop: readonly [string, unknown][] = [
      ["文字列", "[]"],
      ["オブジェクト", { 0: CALL }],
      ["数値", 1],
      ["要素が null", [CALL, null]],
      ["要素が配列", [CALL, []]],
      ["要素が文字列", ["x"]],
    ];
    for (const [name, value] of badTop) {
      it(`llmCalls が ${name} なら unexpected`, () => {
        expect(readCalls(value)).toEqual(UNEXPECTED);
      });
    }

    // 要素の各キー: 欠落・型違いは、どれも全体を unexpected にする(2件目だけ不正でも、1件目だけを黙って返さない)
    const badKeys: readonly [string, unknown][] = [
      ["ok", "true"],
      ["ok", undefined],
      ["ok", null],
      ["ms", "41"],
      ["ms", undefined],
      ["ms", Number.NaN],
      ["ms", Number.POSITIVE_INFINITY],
      ["inputTokens", "1"],
      ["inputTokens", undefined],
      ["outputTokens", "1"],
      ["outputTokens", undefined],
      ["outputTokens", Number.NaN],
      ["stopReason", 3],
      ["stopReason", undefined],
      ["model", 3],
      ["model", undefined],
      ["replayed", 1],
      ["replayed", undefined],
      ["replayed", null],
      ["error", 3],
      ["error", undefined],
    ];
    for (const [key, value] of badKeys) {
      it(`2件目の ${key} が ${value === undefined ? "欠落" : JSON.stringify(value) ?? String(value)} なら unexpected(1件目だけを黙って返さない)`, () => {
        const broken = { ...CALL, [key]: value };
        expect(readCalls([CALL, CALL]).ok, "前提: 正常な2件なら読める").toBe(true);
        expect(readCalls([CALL, broken])).toEqual(UNEXPECTED);
      });
    }
  });

  it("配分なし(null)・馬の null(名前・オッズ・EV・印)・detail の 3 値を保つ", () => {
    const horse = { ...HORSE, name: null, placeOddsMin: null, ev: null, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null };
    for (const detail of ["present", "missing", "none"] as const) {
      const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, allocation: null, horses: [horse], detail }));
      expect(result.ok && result.analysis.detail).toBe(detail);
      expect(result.ok && result.analysis.allocation).toBeNull();
      expect(result.ok && result.analysis.horses[0]).toEqual(horse);
    }
  });

  it("race の場名・R・レース名が null でも読める。kaisaiDate が null でも読める", () => {
    const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, kaisaiDate: null, race: { ...RACE, venueName: null, raceNumber: null, raceName: null } }));
    expect(result.ok && [result.analysis.kaisaiDate, result.analysis.race.venueName, result.analysis.race.raceNumber, result.analysis.race.raceName]).toEqual([null, null, null, null]);
  });

  // 配分のキーが 1 つ欠けても(サーバがキーを足し忘れる・名前を変える)、exe の表示関数に undefined を渡さない: unexpected にする
  const allocationKeys = Object.keys(ALLOCATION);
  for (const key of allocationKeys) {
    it(`配分のキー ${key} が欠けたら unexpected(undefined を表示関数に渡さない)`, () => {
      const { [key]: _drop, ...rest } = ALLOCATION as Record<string, unknown>;
      expect(parseAnalysisResponse(200, wrap({ ...ANALYSIS, allocation: rest }))).toEqual({ ok: false, error: { kind: "unexpected", httpStatus: 200 } });
    });
  }

  it("点数の上限(Issue #578): 整数・0・null を読み、そのまま写す。文字列・真偽値は unexpected(ケリー係数などの数値の項目と同じ扱い)", () => {
    for (const [win, place] of [[3, 0], [0, null], [null, 5]] as const) {
      const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, allocation: { ...ALLOCATION, maxWinBets: win, maxPlaceBets: place } }));
      expect(result.ok && [result.analysis.allocation?.maxWinBets, result.analysis.allocation?.maxPlaceBets]).toEqual([win, place]);
    }
    for (const bad of ["2", true, {}]) {
      for (const key of ["maxWinBets", "maxPlaceBets"]) {
        expect(parseAnalysisResponse(200, wrap({ ...ANALYSIS, allocation: { ...ALLOCATION, [key]: bad } })), `${key}=${JSON.stringify(bad)}`).toEqual({ ok: false, error: { kind: "unexpected", httpStatus: 200 } });
      }
    }
  });

  const malformed: readonly [string, unknown][] = [
    ["analysis が無い", { ok: true }],
    ["ok が false", { ok: false, analysis: ANALYSIS }],
    ["id が文字列", wrap({ ...ANALYSIS, id: "7" })],
    ["detail が未知", wrap({ ...ANALYSIS, detail: "stored" })],
    ["evEstimated が無い", wrap({ ...ANALYSIS, evEstimated: undefined })],
    ["model が数値", wrap({ ...ANALYSIS, model: 5 })],
    ["llmNote が無い(サーバがキーを足し忘れた・名前を変えた)", wrap({ ...ANALYSIS, llmNote: undefined })],
    ["llmNote が数値", wrap({ ...ANALYSIS, llmNote: 5 })],
    ["horses が配列でない", wrap({ ...ANALYSIS, horses: {} })],
    ["馬の umaban が文字列", wrap({ ...ANALYSIS, horses: [{ ...HORSE, umaban: "1" }] })],
    ["馬の prior が null", wrap({ ...ANALYSIS, horses: [{ ...HORSE, prior: null }] })],
    ["馬の isPositive が数値", wrap({ ...ANALYSIS, horses: [{ ...HORSE, isPositive: 1 }] })],
    ["馬の mark が数値", wrap({ ...ANALYSIS, horses: [{ ...HORSE, mark: 1 }] })],
    ["2 頭目だけ不正(1 頭だけを黙って返さない)", wrap({ ...ANALYSIS, horses: [HORSE, { ...HORSE, name: 5 }] })],
    ["配分の betUnit が文字列", wrap({ ...ANALYSIS, allocation: { ...ALLOCATION, betUnit: "100" } })],
    ["配分の bets の stake が文字列", wrap({ ...ANALYSIS, allocation: { ...ALLOCATION, bets: [{ ...ALLOCATION.bets[0], stake: "300" }] } })],
    ["配分の bets が配分の 2 行目だけ不正", wrap({ ...ANALYSIS, allocation: { ...ALLOCATION, bets: [ALLOCATION.bets[0], { ...ALLOCATION.bets[1], comboKey: null }] } })],
    ["配分の include が文字列", wrap({ ...ANALYSIS, allocation: { ...ALLOCATION, includeWide: "true" } })],
    ["race が無い", wrap({ ...ANALYSIS, race: undefined })],
  ];
  for (const [name, body] of malformed) {
    it(`想定外の形(${name})は unexpected`, () => {
      expect(parseAnalysisResponse(200, body)).toEqual({ ok: false, error: { kind: "unexpected", httpStatus: 200 } });
    });
  }

  it("未知の route 文字列は読める(表示関数が「判定不能」に倒す。クライアントで落とさない)", () => {
    const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, allocation: { ...ALLOCATION, route: "future-route" } }));
    expect(result.ok && result.analysis.allocation?.route).toBe("future-route");
  });

  it("404 は not-found、400・403・503 は固定の分類。サーバの文面は持ち込まない", () => {
    expect(parseAnalysisResponse(404, { ok: false, error: { type: "not-found" } })).toEqual({ ok: false, error: { kind: "not-found" } });
    expect(parseAnalysisResponse(404, undefined)).toEqual({ ok: false, error: { kind: "not-found" } });
    expect(parseAnalysisResponse(400, { ok: false, error: { type: "bad-request", message: "秘密<script>" } })).toEqual({ ok: false, error: { kind: "bad-request" } });
    expect(parseAnalysisResponse(403, undefined)).toEqual({ ok: false, error: { kind: "forbidden" } });
    expect(parseAnalysisResponse(503, { ok: false, error: { type: "d1-error" } })).toEqual({ ok: false, error: { kind: "server-error" } });
    expect(parseAnalysisResponse(500, undefined)).toEqual({ ok: false, error: { kind: "unexpected", httpStatus: 500 } });
  });
});

describe("fetchAnalysis", () => {
  it("/api/analyses/{id} を GET で 1 回呼ぶ。通信失敗は network", async () => {
    const urls: string[] = [];
    const fetchLike: FetchLike = async (url) => {
      urls.push(url);
      return { status: 200, json: async () => wrap(ANALYSIS) };
    };
    const result = await fetchAnalysis(fetchLike, 7);
    expect(result.ok).toBe(true);
    expect(urls).toEqual(["/api/analyses/7"]);
    expect(
      await fetchAnalysis(async () => {
        throw new Error("x");
      }, 7),
    ).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("failureMessage: not-found", () => {
  it("not-found の固定の文言があり、他の種類と区別できる", () => {
    const failures: ApiFailure[] = [{ kind: "not-found" }, { kind: "forbidden" }, { kind: "bad-request" }, { kind: "server-error" }, { kind: "network" }];
    const messages = failures.map(failureMessage);
    expect(new Set(messages).size).toBe(failures.length);
    expect(failureMessage({ kind: "not-found" })).toContain("見つかりません");
  });
});

describe("別の Worker が計算した確率の列(Issue #796)のパース", () => {
  const readHorse = (over: Record<string, unknown>, drop: string[] = []) => {
    const horse: Record<string, unknown> = { ...HORSE, ...over };
    for (const k of drop) delete horse[k];
    const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [horse] }));
    return result.ok ? result.analysis.horses[0]! : null;
  };
  it("modelProb・modelEv: 有限の数はそのまま。キー無し(MODEL が無い構成・古いサーバ)・null・数以外・非有限は null(応答全体は失敗させない)", () => {
    expect(readHorse({ modelProb: 0.25, modelEv: 2 })).toMatchObject({ modelProb: 0.25, modelEv: 2 });
    expect(readHorse({ modelProb: 0, modelEv: 0 })).toMatchObject({ modelProb: 0, modelEv: 0 });
    expect(readHorse({})).toMatchObject({ modelProb: null, modelEv: null });
    expect(readHorse({ modelProb: null, modelEv: null })).toMatchObject({ modelProb: null, modelEv: null });
    expect(readHorse({ modelProb: "0.2", modelEv: Number.NaN })).toMatchObject({ modelProb: null, modelEv: null });
    expect(readHorse({ modelProb: { p: 1 }, modelEv: Number.POSITIVE_INFINITY })).toMatchObject({ modelProb: null, modelEv: null });
  });
  it("modelNote: 文字列はそのまま読む。キー無し・null・空文字・文字列以外は null", () => {
    const read = (value: unknown, drop = false) => {
      const analysis: Record<string, unknown> = { ...ANALYSIS, modelNote: value };
      if (drop) delete analysis["modelNote"];
      const result = parseAnalysisResponse(200, wrap(analysis));
      return result.ok ? result.analysis.modelNote : "unexpected";
    };
    expect(read("注記")).toBe("注記");
    expect(read(undefined, true)).toBeNull();
    expect(read(null)).toBeNull();
    expect(read("")).toBeNull();
    expect(read(3)).toBeNull();
  });
});

describe("暫定の確率・補助の符号(Issue #800)のパース", () => {
  const readHorse = (over: Record<string, unknown>) => {
    const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [{ ...HORSE, ...over }] }));
    return result.ok ? result.analysis.horses[0]! : null;
  };
  const readStage = (value: unknown, drop = false) => {
    const analysis: Record<string, unknown> = { ...ANALYSIS, modelStage: value };
    if (drop) delete analysis["modelStage"];
    const result = parseAnalysisResponse(200, wrap(analysis));
    return result.ok ? result.analysis.modelStage : "unexpected";
  };
  it("modelAux: value(有限の数)・rank・of(正の整数で rank ≤ of)が揃うものだけ読む。キー無し・null・崩れたものは null", () => {
    expect(readHorse({ modelAux: { value: 0.42, rank: 2, of: 16 } })).toMatchObject({ modelAux: { value: 0.42, rank: 2, of: 16 } });
    expect(readHorse({ modelAux: { value: -0.15, rank: 14, of: 16 } })).toMatchObject({ modelAux: { value: -0.15, rank: 14, of: 16 } });
    expect(readHorse({})).toMatchObject({ modelAux: null });
    expect(readHorse({ modelAux: null })).toMatchObject({ modelAux: null });
    const bad: unknown[] = [
      "+", 1, [], { value: "1", rank: 1, of: 1 }, { value: Number.NaN, rank: 1, of: 1 }, { value: 0.1, rank: 0, of: 1 }, { value: 0.1, rank: 1.5, of: 2 },
      { value: 0.1, rank: 3, of: 2 }, { value: 0.1, rank: 1, of: 0 }, { value: 0.1, rank: 1 }, { rank: 1, of: 1 }, { value: 0.1, rank: "1", of: 1 },
    ];
    for (const v of bad) {
      expect(readHorse({ modelAux: v })).toMatchObject({ modelAux: null });
    }
  });
  it("modelStage: final・preday・provisional だけを読む。キー無し・null・ほかの値は null", () => {
    for (const v of ["final", "preday", "provisional"]) expect(readStage(v)).toBe(v);
    expect(readStage(undefined, true)).toBeNull();
    expect(readStage(null)).toBeNull();
    for (const v of ["weird", "", 1, "<b>x</b>", "toString"]) expect(readStage(v)).toBeNull();
  });
});

describe("コースの参考情報(Issue #802)のパース", () => {
  const FIT = { runs: 5, wins: 1, top3: 2, best: 1 };
  const COURSE = { name: "東京 芝1600", similarShape: [{ name: "中山 芝2000", s: 0.5 }], similarResults: [{ name: "阪神 ダ1800", s: 0.25, n: 12 }] };
  const readHorse = (over: Record<string, unknown>) => {
    const result = parseAnalysisResponse(200, wrap({ ...ANALYSIS, horses: [{ ...HORSE, ...over }] }));
    return result.ok ? result.analysis.horses[0]! : null;
  };
  const readCourse = (value: unknown, drop = false) => {
    const analysis: Record<string, unknown> = { ...ANALYSIS, course: value };
    if (drop) delete analysis["course"];
    const result = parseAnalysisResponse(200, wrap(analysis));
    return result.ok ? result.analysis : null;
  };

  it("欄が無い応答(今の版)では、course・courseFit のキーを増やさない(応答全体は成功のまま)", () => {
    const a = readCourse(undefined, true)!;
    expect(a).not.toBeNull();
    expect(a).not.toHaveProperty("course");
    expect(a.horses[0]).not.toHaveProperty("courseFit");
  });

  it("course: 正しい形はそのまま読む", () => {
    expect(readCourse(COURSE)!.course).toEqual(COURSE);
  });

  it.each([
    ["null", null],
    ["配列", []],
    ["名前が空", { ...COURSE, name: "" }],
    ["名前が数", { ...COURSE, name: 3 }],
  ])("course が崩れていれば、course だけ無し(応答全体は失敗させない): %s", (_label, value) => {
    const a = readCourse(value)!;
    expect(a).not.toBeNull();
    expect(a).not.toHaveProperty("course");
  });

  it.each([
    ["s が範囲外", { similarShape: [{ name: "x", s: 1.5 }] }],
    ["名前が数", { similarShape: [{ name: 1, s: 0.5 }] }],
    ["配列でない", { similarShape: "x" }],
    ["n が小数", { similarResults: [{ name: "x", s: 0.5, n: 1.5 }] }],
    ["n が負", { similarResults: [{ name: "x", s: 0.5, n: -1 }] }],
    ["n が無い", { similarResults: [{ name: "x", s: 0.5 }] }],
    ["1 件でも崩れていれば全体", { similarShape: [{ name: "x", s: 0.5 }, { name: "y", s: -1 }] }],
  ])("似たコースの配列が崩れていれば、その配列だけ null: %s", (_label, over) => {
    const a = readCourse({ ...COURSE, ...over })!;
    expect(a.course!.name).toBe("東京 芝1600");
    const key = Object.keys(over)[0] as "similarShape" | "similarResults";
    expect(a.course![key]).toBeNull();
  });

  it("s の 0 と 1、n の 0 は通る。7 件目以降は先頭 5 件", () => {
    const edge = { ...COURSE, similarShape: [{ name: "a", s: 0 }, { name: "b", s: 1 }], similarResults: [{ name: "c", s: 0, n: 0 }] };
    expect(readCourse(edge)!.course).toEqual(edge);
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `n${i}`, s: 0.5 }));
    expect(readCourse({ ...COURSE, similarShape: six })!.course!.similarShape).toHaveLength(5);
  });

  it("courseFit: 正しい形はそのまま読む。runs 0 と best null の境界も通る", () => {
    const fit = { same: FIT, similar: { runs: 0, wins: 0, top3: 0, best: null }, unknownRing: 2 };
    expect(readHorse({ courseFit: fit })!.courseFit).toEqual(fit);
  });

  it.each([
    ["null", null],
    ["unknownRing が負", { same: FIT, similar: FIT, unknownRing: -1 }],
    ["unknownRing が無い", { same: FIT, similar: FIT }],
    ["wins > top3", { same: { runs: 5, wins: 3, top3: 2, best: 1 }, similar: FIT, unknownRing: 0 }],
    ["top3 > runs", { same: FIT, similar: { runs: 1, wins: 0, top3: 2, best: 1 }, unknownRing: 0 }],
    ["runs 0 に best", { same: { runs: 0, wins: 0, top3: 0, best: 1 }, similar: FIT, unknownRing: 0 }],
    ["best が 0", { same: { ...FIT, best: 0 }, similar: FIT, unknownRing: 0 }],
    ["runs が小数", { same: { ...FIT, runs: 1.5 }, similar: FIT, unknownRing: 0 }],
  ])("courseFit が崩れていれば、その馬の欄だけ無し(馬・応答は残す): %s", (_label, value) => {
    const h = readHorse({ courseFit: value })!;
    expect(h).not.toBeNull();
    expect(h.umaban).toBe(1);
    expect(h).not.toHaveProperty("courseFit");
  });
});

describe("#806 parseRaceModelBlock(status?race_id= の model)", () => {
  const FIT = { same: { runs: 2, wins: 1, top3: 2, best: 1 }, similar: { runs: 0, wins: 0, top3: 0, best: null }, unknownRing: 0 };
  const GOOD = {
    status: "ok",
    stage: "preday",
    note: "別の Worker の暫定の確率(前日の計算)。",
    horses: [
      { umaban: 1, prob: 0.25, ev: 2, aux: { value: 0.3, rank: 1, of: 2 }, courseFit: FIT },
      { umaban: 2, prob: 0.5, ev: null, aux: null },
    ],
    course: { name: "東京 芝1600", similarShape: [{ name: "中山 芝2000", s: 0.5 }], similarResults: [{ name: "阪神 ダ1800", s: 0.25, n: 12 }] },
  };

  it("正しい塊は、値を保って読む(courseFit・course は任意)", () => {
    const m = parseRaceModelBlock({ ok: true, model: GOOD });
    expect(m).not.toBeNull();
    expect(m!.status).toBe("ok");
    expect(m!.stage).toBe("preday");
    expect(m!.horses).toHaveLength(2);
    expect(m!.horses[0]).toEqual({ umaban: 1, prob: 0.25, ev: 2, aux: { value: 0.3, rank: 1, of: 2 }, buyState: "pending", courseFit: FIT });
    expect(m!.horses[1]).toEqual({ umaban: 2, prob: 0.5, ev: null, aux: null, buyState: "pending" });
    expect(m!.course).toEqual(GOOD.course);
    const bare = parseRaceModelBlock({ model: { status: "ok", stage: "final", note: "n", horses: [{ umaban: 3, prob: 0.1, ev: null, aux: null }] } });
    expect(bare).toEqual({ status: "ok", stage: "final", note: "n", horses: [{ umaban: 3, prob: 0.1, ev: null, aux: null, buyState: "pending" }] });
  });

  it("計算なしは、注記だけ(馬は空)", () => {
    expect(parseRaceModelBlock({ model: { status: "none", stage: null, note: "計算なし(理由不明)", horses: [] } })).toEqual({ status: "none", stage: null, note: "計算なし(理由不明)", horses: [] });
  });

  it("model のキーが無い・null・オブジェクトでない本文は null(何も出さない)", () => {
    expect(parseRaceModelBlock({ ok: true })).toBeNull();
    expect(parseRaceModelBlock({ model: null })).toBeNull();
    expect(parseRaceModelBlock(undefined)).toBeNull();
    expect(parseRaceModelBlock("x")).toBeNull();
  });

  it.each([
    ["status が不明", { ...GOOD, status: "maybe" }],
    ["stage が不明", { ...GOOD, stage: "later" }],
    ["note が空", { ...GOOD, note: "" }],
    ["note が文字列でない", { ...GOOD, note: 1 }],
    ["horses が配列でない", { ...GOOD, horses: "x" }],
    ["none なのに馬がある", { ...GOOD, status: "none", stage: null }],
    ["ok なのに馬が空", { ...GOOD, horses: [] }],
    ["umaban が小数", { ...GOOD, horses: [{ umaban: 1.5, prob: 0.2, ev: null, aux: null }] }],
    ["umaban が重複", { ...GOOD, horses: [{ umaban: 1, prob: 0.2, ev: null, aux: null }, { umaban: 1, prob: 0.3, ev: null, aux: null }] }],
    ["prob が 1 を超える", { ...GOOD, horses: [{ umaban: 1, prob: 1.1, ev: null, aux: null }] }],
    ["prob が文字列", { ...GOOD, horses: [{ umaban: 1, prob: "0.2", ev: null, aux: null }] }],
    ["ev が文字列", { ...GOOD, horses: [{ umaban: 1, prob: 0.2, ev: "2", aux: null }] }],
    ["aux の順位が頭数を超える", { ...GOOD, horses: [{ umaban: 1, prob: 0.2, ev: null, aux: { value: 0.1, rank: 3, of: 2 } }] }],
    ["一部の馬だけ不正(正しい馬があっても全体を捨てる)", { ...GOOD, horses: [GOOD.horses[0], { umaban: 2, prob: 2, ev: null, aux: null }] }],
  ])("不正(%s)は塊ごと null。一部だけを黙って出さない", (_name, model) => {
    expect(parseRaceModelBlock({ model })).toBeNull();
  });

  it("崩れた courseFit は、その馬の欄だけ落とす。崩れた course は course だけ落とす(確率の表は残す)", () => {
    const m = parseRaceModelBlock({ model: { ...GOOD, horses: [{ ...GOOD.horses[0], courseFit: { same: 1 } }, GOOD.horses[1]], course: { name: "" } } });
    expect(m).not.toBeNull();
    expect(m!.horses[0]!.courseFit).toBeUndefined();
    expect(m!.horses[0]!.prob).toBe(0.25);
    expect(m!.course).toBeUndefined();
  });
});

describe("#806 fetchRaceStatusWithModel", () => {
  const reply = (body: unknown, status = 200): FetchLike => async () => ({ status, json: async () => body });

  it("fetchRaceStatus と同じ URL・同じ結果に、model を足す。model が無ければキーを足さない", async () => {
    const calls: string[] = [];
    const fetchLike: FetchLike = async (url) => {
      calls.push(url);
      return { status: 200, json: async () => ({ ok: true, races: [], prior: null, model: { status: "none", stage: null, note: "n", horses: [] } }) };
    };
    const got = await fetchRaceStatusWithModel(fetchLike, "20260628", "202603020211");
    expect(calls).toEqual(["/api/analyses/status?kaisai_date=20260628&race_id=202603020211"]);
    expect(got).toEqual({ ok: true, rows: [], prior: null, model: { status: "none", stage: null, note: "n", horses: [] } });
    expect(await fetchRaceStatusWithModel(reply({ ok: true, races: [], prior: null }), "20260628", "202603020211")).toEqual({ ok: true, rows: [], prior: null });
  });

  it("model だけが壊れていても、板と prior は読む(想定外の応答にしない)。板が壊れていれば unexpected・通信失敗は network", async () => {
    expect(await fetchRaceStatusWithModel(reply({ ok: true, races: [], prior: null, model: { status: "zzz" } }), "20260628", "202603020211")).toEqual({ ok: true, rows: [], prior: null });
    expect(await fetchRaceStatusWithModel(reply({ ok: true, races: [] }), "20260628", "202603020211")).toEqual({ ok: false, error: { kind: "unexpected", httpStatus: 200 } });
    const failing: FetchLike = async () => {
      throw new TypeError("x");
    };
    expect(await fetchRaceStatusWithModel(failing, "20260628", "202603020211")).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("#830 買いの判定の読み取り(modelBuyState・buyState)", () => {
  const readHorse = (over: Record<string, unknown>) => parseAnalysisResponse(200, { ok: true, analysis: { ...ANALYSIS, horses: [{ ...HORSE, ...over }] } });
  const horseOf = (over: Record<string, unknown>) => {
    const r = readHorse(over);
    if (!r.ok) throw new Error("読めない");
    return r.analysis.horses[0]!;
  };

  it("AC2: 分析の馬: modelBuyState は buy・skip・pending をそのまま読む", () => {
    for (const v of ["buy", "skip", "pending"]) expect(horseOf({ modelBuyState: v }).modelBuyState).toBe(v);
  });

  it("AC2: 分析の馬: 語彙外(旧形式の true・false・文字列・数値・null)と無しは pending。馬の行も確率も落とさない", () => {
    for (const v of [true, false, "true", "BUY", 1, null, ["buy"], {}]) {
      const h = horseOf({ modelBuyState: v, modelProb: 0.2 });
      expect(h.modelBuyState, String(v)).toBe("pending");
      expect(h.modelProb).toBe(0.2);
    }
    expect(horseOf({}).modelBuyState).toBe("pending");
  });

  it("分析の馬: buy_reason・ev_win などの外のキーは引き継がない", () => {
    const h = horseOf({ modelBuyState: "buy", buy_reason: "<b>x</b>", ev_win: 9.9 });
    expect(JSON.stringify(h)).not.toContain("<b>x</b>");
    expect(JSON.stringify(h)).not.toContain("9.9");
  });

  it("AC2: 状態の応答の model: 馬の buyState の 3 語はそのまま。語彙外・旧形式・無しは pending で、塊全体は捨てない", () => {
    const m = parseRaceModelBlock({ model: { status: "ok", stage: "final", note: "n", horses: [
      { umaban: 1, prob: 0.1, ev: null, aux: null, buyState: "buy" },
      { umaban: 2, prob: 0.1, ev: null, aux: null, buyState: "skip" },
      { umaban: 3, prob: 0.1, ev: null, aux: null, buyState: "pending" },
      { umaban: 4, prob: 0.1, ev: null, aux: null, buyState: "true" },
      { umaban: 5, prob: 0.1, ev: null, aux: null, buyState: 1 },
      { umaban: 6, prob: 0.1, ev: null, aux: null, buy: true },
      { umaban: 7, prob: 0.1, ev: null, aux: null },
    ] } });
    expect(m).not.toBeNull();
    expect(m!.horses.map((h) => h.buyState)).toEqual(["buy", "skip", "pending", "pending", "pending", "pending", "pending"]);
  });
});
