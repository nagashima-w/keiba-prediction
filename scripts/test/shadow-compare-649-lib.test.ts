/**
 * #649 段階 4(並走の記録の比較)の道具のうち、純粋な部分のテスト。対象は `scripts/shadow-compare-649/lib.ts`。
 * データはすべて作り物。本番の抽出(D1)は読まない。
 */

import { describe, expect, it } from "vitest";
import { estimateFairWinOdds } from "../../packages/core/src/ev/win-odds-estimate.js";
import { computePlackettLuceMarginals, fitPlackettLuceStrengths } from "../../packages/core/src/ev/plackett-luce-strength.js";
import { SHADOW_COEF_NODDS, SHADOW_COEF_ODDS, SHADOW_MODEL_NODDS, SHADOW_MODEL_ODDS } from "../../packages/core/src/ev/stat-shadow-coef.js";
import { pairedRaceBootstrap } from "../stat-model-649/lib.js";
import {
  BOOTSTRAP_ITERATIONS,
  BOOTSTRAP_SEED,
  EXPECTED_COUNTS,
  MODEL_NODDS,
  MODEL_ODDS,
  checkCounts,
  evaluate,
  formatReport,
  isImproved,
  isNotWorse,
  isPreStart,
  judge,
  parseD1Output,
  predictRace,
  runComparison,
  selectRaces,
  type Counts,
  type ExtractRow,
  type Objective,
} from "../shadow-compare-649/lib.js";

const sum = (xs: readonly number[]): number => xs.reduce((s, v) => s + v, 0);

/** 1 頭分の作り物の行。 */
function row(over: Partial<ExtractRow> = {}): ExtractRow {
  return {
    race_id: "202605050901",
    race_date: "2026-11-08",
    analysis_id: 1,
    analyzed_at: "2026-11-08T00:15:00.000Z",
    start_time: "09:45",
    umaban: 1,
    adjusted_prob: 0.5,
    market_q: 1 / 6,
    odds_win: 0.2,
    odds_top2: 0.4,
    odds_top3: 0.5,
    noodds_win: 0.1,
    noodds_top2: 0.3,
    noodds_top3: 0.45,
    finish_position: 1,
    scratched: 0,
    ...over,
  };
}

const Q6 = [0.4, 0.25, 0.15, 0.1, 0.06, 0.04];
const P6 = [0.8, 0.7, 0.55, 0.4, 0.3, 0.35];

/** 6 頭の 1 レース。着順は馬番の順。 */
function race6(over: Partial<ExtractRow> = {}, per: (umaban: number) => Partial<ExtractRow> = () => ({})): ExtractRow[] {
  return Q6.map((q, i) =>
    row({ umaban: i + 1, market_q: q, adjusted_prob: P6[i]!, finish_position: i + 1, ...over, ...per(i + 1) }),
  );
}

describe("モデル名", () => {
  it("オッズ入り・オッズなしの名前は、並走の登録(stat-shadow-coef)のもの", () => {
    expect(MODEL_ODDS).toBe(SHADOW_MODEL_ODDS);
    expect(MODEL_NODDS).toBe(SHADOW_MODEL_NODDS);
    expect(MODEL_ODDS).toBe("lr649-odds-2026-11-07");
    expect(MODEL_NODDS).toBe("lr649-noodds-2026-11-07");
  });

  it("登録の係数で、オッズ入りの版だけが市場の確率(m_logit)を入力に持つ", () => {
    expect(SHADOW_COEF_ODDS.features).toContain("m_logit");
    expect(SHADOW_COEF_NODDS.features).not.toContain("m_logit");
  });
});

describe("判定の関数(境界を含む)", () => {
  it.each([
    { name: "区間の上限が 0 より小さく、平均が -0.0005 より小さい", meanDiff: -0.001, ciHigh: -0.0001, want: true },
    { name: "区間の上限がちょうど 0 は改善でない", meanDiff: -0.001, ciHigh: 0, want: false },
    { name: "区間の上限が 0 より大きいのは改善でない", meanDiff: -0.001, ciHigh: 0.0001, want: false },
    { name: "平均の差がちょうど -0.0005 は改善でない", meanDiff: -0.0005, ciHigh: -0.0001, want: false },
    { name: "平均の差が -0.0005 をわずかに下回れば改善", meanDiff: -0.000500001, ciHigh: -0.0001, want: true },
    { name: "平均の差が -0.0005 より大きいのは改善でない", meanDiff: -0.0004, ciHigh: -0.0001, want: false },
  ])("改善: $name", ({ meanDiff, ciHigh, want }) => {
    expect(isImproved({ meanDiff, ciLow: -1, ciHigh })).toBe(want);
  });

  it.each([
    { name: "下限が負", ciLow: -0.001, want: true },
    { name: "下限がちょうど +0.0005 は悪化でない", ciLow: 0.0005, want: true },
    { name: "下限が +0.0005 を超えると悪化", ciLow: 0.000500001, want: false },
  ])("悪化でない: $name", ({ ciLow, want }) => {
    expect(isNotWorse({ meanDiff: 0, ciLow, ciHigh: 1 })).toBe(want);
  });

  const good = { meanDiff: -0.01, ciLow: -0.02, ciHigh: -0.005 };
  const flat = { meanDiff: 0, ciLow: -0.01, ciHigh: 0.01 };
  const bad = { meanDiff: 0.01, ciLow: 0.005, ciHigh: 0.02 };
  const all = <T>(v: T): Record<Objective, T> => ({ win: v, top2: v, top3: v });

  it.each([
    { name: "すべて改善", iv: all(good), iii: all(good), want: [true, true, true] },
    { name: "(iv) は top3 だけ改善でない", iv: { ...all(good), top3: flat }, iii: all(good), want: [false, true, true] },
    { name: "(iii) は top2 だけ悪化", iv: all(good), iii: { ...all(good), top2: bad }, want: [true, false, true] },
    { name: "(iii) は勝率が改善でない(悪化でもない)", iv: all(good), iii: { ...all(good), win: flat }, want: [true, true, false] },
    { name: "(iii) は勝率だけ改善", iv: all(flat), iii: { ...all(flat), win: good }, want: [false, true, true] },
    { name: "(iii) は勝率が悪化", iv: all(good), iii: { ...all(good), win: bad }, want: [true, false, false] },
  ])("判断 1〜3: $name", ({ iv, iii, want }) => {
    const j = judge({ noOddsVsCurrent: iv, oddsVsMarket: iii });
    expect([j.direct, j.marketLevel, j.useForBets]).toEqual(want);
  });
});

describe("発走前の判定", () => {
  it.each([
    { name: "発走の前(JST に直して比べる)", at: "2026-11-08T00:44:59.999Z", want: true },
    { name: "発走と同じ時刻は前でない", at: "2026-11-08T00:45:00.000Z", want: false },
    { name: "発走の後", at: "2026-11-08T00:50:00.000Z", want: false },
  ])("$name", ({ at, want }) => {
    expect(isPreStart(at, "2026-11-08", "09:45")).toBe(want);
  });

  it("発走時刻が読めなければ止める(黙って落とさない)", () => {
    expect(() => isPreStart("2026-11-08T00:00:00Z", "2026-11-08", "?")).toThrow(/発走時刻/);
  });
});

describe("分析の選び方(発走前の最後の分析)", () => {
  it("同じレースに分析が 2 件あれば、発走前の最後のものだけを使う。発走後の分析は使わない", () => {
    const rows = [
      ...race6({ analysis_id: 10, analyzed_at: "2026-11-08T00:10:00.000Z" }),
      ...race6({ analysis_id: 11, analyzed_at: "2026-11-08T00:20:00.000Z" }),
      ...race6({ analysis_id: 12, analyzed_at: "2026-11-08T01:00:00.000Z" }),
    ];
    const s = selectRaces(rows);
    expect(s.races).toHaveLength(1);
    expect(s.races[0]!.analysisId).toBe(11);
    expect(s.races[0]!.horses).toHaveLength(6);
    expect(s.counts).toEqual({ races: 1, candidateAnalyses: 3, multiAnalysisRaces: 1, horseRows: 6, scratched: 0, noFinish: 0 });
  });

  it("分析の時刻が同じなら id の大きい方", () => {
    const s = selectRaces([...race6({ analysis_id: 21 }), ...race6({ analysis_id: 20 })]);
    expect(s.races[0]!.analysisId).toBe(21);
  });

  it("着順が 1 頭も分からないレースは対象にしない", () => {
    const s = selectRaces([...race6(), ...race6({ race_id: "x", analysis_id: 2, finish_position: null })]);
    expect(s.races.map((r) => r.raceId)).toEqual(["202605050901"]);
  });

  it("取消と中止・失格の頭数を数える", () => {
    const s = selectRaces(
      race6({}, (u) => (u === 5 ? { scratched: 1, finish_position: null } : u === 6 ? { finish_position: null } : {})),
    );
    expect(s.counts).toMatchObject({ horseRows: 6, scratched: 1, noFinish: 1 });
  });

  it.each([
    { name: "着順の行が無い", over: { scratched: null }, message: /race_results/ },
    { name: "市場の確率が無い", over: { market_q: null }, message: /market_q/ },
    { name: "補正後の確率が無い", over: { adjusted_prob: null }, message: /adjusted_prob/ },
    { name: "オッズ入りの確率が無い", over: { odds_top2: null }, message: /odds_top2/ },
    { name: "オッズなしの確率が無い", over: { noodds_win: null }, message: /noodds_win/ },
  ])("使う分析の行に欠けがあれば止める: $name", ({ over, message }) => {
    expect(() => selectRaces(race6({}, (u) => (u === 2 ? (over as Partial<ExtractRow>) : {})))).toThrow(message);
  });

  it("同じ馬番が 2 行あれば止める", () => {
    expect(() => selectRaces([...race6(), row({ umaban: 1 })])).toThrow(/馬番/);
  });
});

describe("件数の照合", () => {
  const ok: Counts = { races: 420, candidateAnalyses: 421, multiAnalysisRaces: 1, horseRows: 5835, scratched: 10, noFinish: 17 };

  it("事前に数えた件数を固定する", () => {
    expect(EXPECTED_COUNTS).toEqual(ok);
    expect(() => checkCounts(ok, EXPECTED_COUNTS)).not.toThrow();
  });

  it.each(Object.keys(ok) as (keyof Counts)[])("%s が違えば止める", (key) => {
    expect(() => checkCounts({ ...ok, [key]: ok[key] + 1 }, EXPECTED_COUNTS)).toThrow(new RegExp(key));
  });

  it("件数が違う抽出では、指標を計算せずに止める", () => {
    const text = `true\n[]\n${JSON.stringify(race6())}\n`;
    expect(() => runComparison(text)).toThrow(/件数/);
  });
});

describe("件数が合うときの通し", () => {
  it("作り物の 420 レース(件数は事前の確かめと同じ)で、最後まで流れて報告を返す", () => {
    const rows: ExtractRow[] = [];
    for (let k = 0; k < 420; k++) {
      const n = k < 375 ? 14 : 13;
      const analyses = k === 400 ? [1000, 1001] : [k + 1];
      for (const analysisId of analyses) {
        for (let u = 1; u <= n; u++) {
          const scratched = u === n && k < 10 ? 1 : 0;
          const noFinish = u === n && k >= 10 && k < 27;
          rows.push(
            row({
              race_id: `r${k}`,
              analysis_id: analysisId,
              umaban: u,
              adjusted_prob: 3 / n,
              market_q: 1 / n,
              finish_position: scratched === 1 || noFinish ? null : u,
              scratched,
            }),
          );
        }
      }
    }
    const report = runComparison(`true\n[]\n${JSON.stringify(rows)}\n`);
    expect(report).toContain("レース 420、損失に数えた頭数 5825");
    expect(report).toContain("判断 3");
  });
});

describe("D1 の応答の読み込み", () => {
  it("success・errors・results の 3 行を読む", () => {
    expect(parseD1Output(`true\n[]\n${JSON.stringify([row()])}\n`)).toEqual([row()]);
  });

  it.each([
    { name: "失敗した応答", text: 'false\n[{"message":"x"}]\nnull\n' },
    { name: "results が配列でない", text: "true\n[]\nnull\n" },
    { name: "空の結果", text: "true\n[]\n[]\n" },
  ])("$name は止める", ({ text }) => {
    expect(() => parseD1Output(text)).toThrow();
  });
});

describe("4 方式の確率", () => {
  const preds = () => predictRace(selectRaces(race6()).races[0]!);

  it("(ii) 市場: 勝率は q そのまま、2着内率・3着内率は q を Plackett–Luce に入れた値(総当たりと一致)", () => {
    const brute = (k: number): number[] => {
      const out = Q6.map(() => 0);
      const walk = (order: number[], p: number, rest: number): void => {
        if (order.length === k) {
          order.forEach((i) => (out[i]! += p));
          return;
        }
        Q6.forEach((q, i) => {
          if (!order.includes(i)) walk([...order, i], (p * q) / rest, rest - q);
        });
      };
      walk([], 1, 1);
      return out;
    };
    const m = preds().market;
    expect(m.win).toEqual(Q6);
    const t2 = brute(2);
    const t3 = brute(3);
    expect(t2[0]).toBeGreaterThan(Q6[0]!);
    m.top2.forEach((v, i) => expect(v).toBeCloseTo(t2[i]!, 10));
    m.top3.forEach((v, i) => expect(v).toBeCloseTo(t3[i]!, 10));
  });

  it("(i) 現行: 勝率は画面の換算と同じ、2着内率は同じ θ の上位 2 の確率、3着内率は保存値そのまま", () => {
    const c = preds().current;
    const screen = estimateFairWinOdds(P6.map((p, i) => ({ umaban: i + 1, placeProb: p })));
    c.win.forEach((v, i) => expect(v).toBe(screen[i]!.winProb));
    const fit = fitPlackettLuceStrengths(P6.map((p, i) => ({ umaban: i + 1, placeProb: p })), 3);
    if (!fit.ok) throw new Error("前提が崩れた");
    const top2 = computePlackettLuceMarginals(fit.theta, 2);
    c.top2.forEach((v, i) => expect(v).toBeCloseTo(top2[i]!, 8));
    expect(sum(c.top2)).toBeCloseTo(2, 8);
    expect(c.top3).toEqual(P6);
    expect(sum(P6)).toBeCloseTo(3.1, 8);
  });

  it("(iii)(iv) は記録の値で、オッズ入りとオッズなしを取り違えない", () => {
    const p = preds();
    expect(p.odds).toMatchObject({ win: Array(6).fill(0.2), top2: Array(6).fill(0.4), top3: Array(6).fill(0.5) });
    expect(p.noOdds).toMatchObject({ win: Array(6).fill(0.1), top2: Array(6).fill(0.3), top3: Array(6).fill(0.45) });
  });
});

describe("指標", () => {
  const logloss = (p: number, y: number): number => (y === 1 ? -Math.log(p) : -Math.log(1 - p));

  it("取消の馬は確率の計算には入れたまま、損失からだけ落とす。中止・失格は着外", () => {
    const rows = race6({}, (u) => (u === 5 ? { scratched: 1, finish_position: null } : u === 6 ? { finish_position: null } : {}));
    const r = evaluate(selectRaces(rows).races);
    expect(r.horses).toBe(5);
    // (iii) 勝率 0.2: 1 着の馬 1 頭と、ほか 4 頭(中止・失格を含む)の外れ。
    expect(r.logLoss.odds.win).toBeCloseTo((logloss(0.2, 1) + 4 * logloss(0.2, 0)) / 5, 12);
    // (ii) は取消の馬も含む q のまま(割り戻さない)。
    const want = [0, 1, 2, 3, 5].reduce((s, i) => s + logloss(Q6[i]!, i === 0 ? 1 : 0), 0) / 5;
    expect(r.logLoss.market.win).toBeCloseTo(want, 12);
  });

  it("同着は着順の値をそのまま正解にする(3 着同着は 3着内が 4 頭)", () => {
    const rows = race6({}, (u) => (u === 4 ? { finish_position: 3 } : {}));
    const r = evaluate(selectRaces(rows).races);
    expect(r.logLoss.odds.top3).toBeCloseTo((4 * logloss(0.5, 1) + 2 * logloss(0.5, 0)) / 6, 12);
    expect(r.logLoss.odds.top2).toBeCloseTo((2 * logloss(0.4, 1) + 4 * logloss(0.4, 0)) / 6, 12);
  });

  it("差は (iv)−(i) と (iii)−(ii) で、シード 649・1,000 回の pairedRaceBootstrap と一致する", () => {
    expect(BOOTSTRAP_SEED).toBe(649);
    expect(BOOTSTRAP_ITERATIONS).toBe(1000);
    // レースごとに確率を変えて、区間が幅を持つようにする。
    const rows = [0, 1, 2, 3].flatMap((k) =>
      race6({ race_id: `r${k}`, analysis_id: k + 1 }, (u) => ({ odds_win: 0.1 + 0.15 * k * (u === 1 ? 1 : 0.1) })),
    );
    const races = selectRaces(rows).races;
    const r = evaluate(races);
    const pairs = races.map((race) => {
      const p = predictRace(race);
      const y = [1, 0, 0, 0, 0, 0];
      return {
        a: sum(p.odds.win.map((v, i) => logloss(v, y[i]!))),
        b: sum(p.market.win.map((v, i) => logloss(v, y[i]!))),
        n: 6,
      };
    });
    const want = pairedRaceBootstrap(pairs, 1000, 649);
    expect(want.ciHigh).toBeGreaterThan(want.ciLow);
    expect(r.diffs.oddsVsMarket.win.meanDiff).toBeCloseTo(want.meanDiff, 12);
    expect(r.diffs.oddsVsMarket.win.ciLow).toBeCloseTo(want.ciLow, 12);
    expect(r.diffs.oddsVsMarket.win.ciHigh).toBeCloseTo(want.ciHigh, 12);
    expect(r.diffs.oddsVsMarket.win.meanDiff).toBeCloseTo(r.logLoss.odds.win - r.logLoss.market.win, 12);
    expect(r.diffs.noOddsVsCurrent.top2.meanDiff).toBeCloseTo(r.logLoss.noOdds.top2 - r.logLoss.current.top2, 12);
  });

  it("出力は、4 方式の対数損失・2 組の差と区間・判断 1〜3 だけを持つ", () => {
    const text = formatReport(evaluate(selectRaces(race6()).races));
    for (const s of ["(i) 現行", "(ii) 市場", "(iii) オッズ入り", "(iv) オッズなし", "(iv)−(i)", "(iii)−(ii)", "判断 1", "判断 2", "判断 3"]) {
      expect(text).toContain(s);
    }
    expect(text).not.toContain("(iii)−(i)");
  });
});
