/**
 * #649 段階 4(並走の記録の比較)の純粋な部分。比べ方は事前登録(Issue #649 の 11/16 のコメント)と
 * `docs/investigations/shadow-compare-649/preregistration-addendum.md` に従う。取得はしない(入力は `extract.sql` の結果の JSON)。
 */

import { PLACKETT_LUCE_MODEL } from "../../packages/core/src/ev/plackett-luce-model.js";
import { computePlackettLuceMarginals } from "../../packages/core/src/ev/plackett-luce-strength.js";
import { SHADOW_MODEL_NODDS, SHADOW_MODEL_ODDS } from "../../packages/core/src/ev/stat-shadow-coef.js";
import {
  aggregateTopFinishProbabilities,
  estimateWinProbabilities,
  WIN_PROB_TOP_FINISH_COUNT,
} from "../../packages/core/src/ev/win-odds-estimate.js";
import { logLoss, pairedRaceBootstrap, type BootstrapResult, type RaceLossPair } from "../stat-model-649/lib.js";

/** 比べる 2 つのモデルの名前(`extract.sql` の文字列と同じことはテストが固定する)。 */
export const MODEL_ODDS = SHADOW_MODEL_ODDS;
export const MODEL_NODDS = SHADOW_MODEL_NODDS;

export const BOOTSTRAP_ITERATIONS = 1000;
export const BOOTSTRAP_SEED = 649;

export type Objective = "win" | "top2" | "top3";
const OBJECTIVES: readonly Objective[] = ["win", "top2", "top3"];
const PLACES: Record<Objective, number> = { win: 1, top2: 2, top3: 3 };

export type Method = "current" | "market" | "odds" | "noOdds";
const METHODS: readonly Method[] = ["current", "market", "odds", "noOdds"];
const METHOD_LABELS: Record<Method, string> = {
  current: "(i) 現行",
  market: "(ii) 市場",
  odds: "(iii) オッズ入り",
  noOdds: "(iv) オッズなし",
};

/** `extract.sql` の 1 行(分析 × 馬)。 */
export interface ExtractRow {
  readonly race_id: string;
  readonly race_date: string;
  readonly analysis_id: number;
  readonly analyzed_at: string;
  readonly start_time: string | null;
  readonly umaban: number;
  readonly adjusted_prob: number | null;
  readonly market_q: number | null;
  readonly odds_win: number | null;
  readonly odds_top2: number | null;
  readonly odds_top3: number | null;
  readonly noodds_win: number | null;
  readonly noodds_top2: number | null;
  readonly noodds_top3: number | null;
  readonly finish_position: number | null;
  readonly scratched: number | null;
}

const REQUIRED = [
  "adjusted_prob",
  "market_q",
  "odds_win",
  "odds_top2",
  "odds_top3",
  "noodds_win",
  "noodds_top2",
  "noodds_top3",
] as const;

/** 欠けが無いことを確かめた行。 */
export type Horse = ExtractRow & { readonly [K in (typeof REQUIRED)[number]]: number };

export interface Race {
  readonly raceId: string;
  readonly analysisId: number;
  /** 分析の時点の全頭(分析の後に取り消された馬も含む)。 */
  readonly horses: readonly Horse[];
}

export interface Counts {
  readonly races: number;
  /** 抽出に含まれる分析の数(選ぶ前)。 */
  readonly candidateAnalyses: number;
  /** 分析が 2 件以上あるレースの数。 */
  readonly multiAnalysisRaces: number;
  readonly horseRows: number;
  /** 分析の後に取り消された(除外された)馬。 */
  readonly scratched: number;
  /** 中止・失格(取消でなく着順が無い)。 */
  readonly noFinish: number;
}

/** 結果を見る前に数えた件数(2026-12-22)。違えば計算しない。 */
export const EXPECTED_COUNTS: Counts = {
  races: 420,
  candidateAnalyses: 421,
  multiAnalysisRaces: 1,
  horseRows: 5835,
  scratched: 10,
  noFinish: 17,
};

/** 分析が発走より前か。`analyzed_at` は ISO(UTC)、`race_date`・`start_time` は JST。同じ時刻は前でない。 */
export function isPreStart(analyzedAt: string, raceDate: string, startTime: string | null): boolean {
  const start = Date.parse(`${raceDate}T${startTime}:00+09:00`);
  const at = Date.parse(analyzedAt);
  if (startTime === null || !/^\d\d:\d\d$/.test(startTime) || Number.isNaN(start) || Number.isNaN(at)) {
    throw new Error(`発走時刻か分析の時刻が読めません: ${analyzedAt} / ${raceDate} ${startTime}`);
  }
  return at < start;
}

function toHorse(r: ExtractRow): Horse {
  for (const key of REQUIRED) {
    if (typeof r[key] !== "number" || !Number.isFinite(r[key])) {
      throw new Error(`${key} が欠けています: race ${r.race_id} 分析 ${r.analysis_id} 馬番 ${r.umaban}`);
    }
  }
  if (r.scratched === null) {
    throw new Error(`race_results の行がありません: race ${r.race_id} 馬番 ${r.umaban}`);
  }
  return r as Horse;
}

function groupBy<K, V>(items: readonly V[], key: (v: V) => K): Map<K, V[]> {
  const map = new Map<K, V[]>();
  for (const item of items) {
    const list = map.get(key(item));
    if (list === undefined) map.set(key(item), [item]);
    else list.push(item);
  }
  return map;
}

/** レースごとに、発走前の最後の分析(同じ時刻なら id の大きい方)を選ぶ。着順が 1 頭も分からないレースは除く。 */
export function selectRaces(rows: readonly ExtractRow[]): { races: Race[]; counts: Counts } {
  const races: Race[] = [];
  let multiAnalysisRaces = 0;
  for (const [raceId, raceRows] of groupBy(rows, (r) => r.race_id)) {
    const analyses = [...groupBy(raceRows, (r) => r.analysis_id).values()];
    if (analyses.length > 1) multiAnalysisRaces++;
    const last = analyses
      .map((list) => list[0]!)
      .filter((r) => isPreStart(r.analyzed_at, r.race_date, r.start_time))
      .sort((a, b) => Date.parse(b.analyzed_at) - Date.parse(a.analyzed_at) || b.analysis_id - a.analysis_id)[0];
    if (last === undefined) continue;
    const chosen = raceRows.filter((r) => r.analysis_id === last.analysis_id);
    if (chosen.every((r) => r.finish_position === null)) continue;
    if (new Set(chosen.map((r) => r.umaban)).size !== chosen.length) {
      throw new Error(`同じ馬番の行が重なっています: race ${raceId}`);
    }
    races.push({ raceId, analysisId: last.analysis_id, horses: chosen.map(toHorse) });
  }
  const horses = races.flatMap((r) => r.horses);
  return {
    races,
    counts: {
      races: races.length,
      candidateAnalyses: new Set(rows.map((r) => r.analysis_id)).size,
      multiAnalysisRaces,
      horseRows: horses.length,
      scratched: horses.filter((h) => h.scratched === 1).length,
      noFinish: horses.filter((h) => h.scratched !== 1 && h.finish_position === null).length,
    },
  };
}

export function checkCounts(actual: Counts, expected: Counts): void {
  const wrong = (Object.keys(expected) as (keyof Counts)[])
    .filter((k) => actual[k] !== expected[k])
    .map((k) => `${k}: 期待 ${expected[k]}、実際 ${actual[k]}`);
  if (wrong.length > 0) {
    throw new Error(`件数が事前の確かめと違うので、計算しません。${wrong.join(" / ")}`);
  }
}

/** `d1q.sh` の出力(success・errors・results の 3 行)を読む。 */
export function parseD1Output(text: string): ExtractRow[] {
  const [success, , results] = text.split("\n");
  if (success !== "true" || results === undefined) {
    throw new Error("D1 の応答が成功していません(success の行が true でない)");
  }
  const rows: unknown = JSON.parse(results);
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("D1 の応答に行がありません");
  }
  return rows as ExtractRow[];
}

export type Probs = Record<Objective, readonly number[]>;

/** (i) 保存した 3着内率と、`win-odds-estimate.ts` のやり方で換算した勝率・2着内率。 */
function currentProbs(horses: readonly Horse[]): Probs {
  const input = horses.map((h) => ({ umaban: h.umaban, placeProb: h.adjusted_prob }));
  const win = estimateWinProbabilities(input);
  const ordered = PLACKETT_LUCE_MODEL.buildOrderedDistribution(input, WIN_PROB_TOP_FINISH_COUNT);
  if (win === null || ordered === null) {
    throw new Error("現行の換算ができないレースがあります");
  }
  const top2 = aggregateTopFinishProbabilities(ordered, 2);
  return {
    win: horses.map((h) => win.get(h.umaban)!),
    top2: horses.map((h) => top2.get(h.umaban) ?? 0),
    top3: horses.map((h) => h.adjusted_prob),
  };
}

/** 4 方式の確率(分析の時点の全頭ぶん。取消の馬も含めたまま)。 */
export function predictRace(race: Race): Record<Method, Probs> {
  const hs = race.horses;
  const q = hs.map((h) => h.market_q);
  return {
    current: currentProbs(hs),
    market: { win: q, top2: computePlackettLuceMarginals(q, 2), top3: computePlackettLuceMarginals(q, 3) },
    odds: { win: hs.map((h) => h.odds_win), top2: hs.map((h) => h.odds_top2), top3: hs.map((h) => h.odds_top3) },
    noOdds: { win: hs.map((h) => h.noodds_win), top2: hs.map((h) => h.noodds_top2), top3: hs.map((h) => h.noodds_top3) },
  };
}

export interface Judgement {
  /** 判断 1: (iv) が (i) に 3 目的すべてで改善。 */
  readonly direct: boolean;
  /** 判断 2: (iii) が (ii) に 3 目的すべてで悪化でない。 */
  readonly marketLevel: boolean;
  /** 判断 3: (iii) が (ii) に勝率で改善。 */
  readonly useForBets: boolean;
}

export interface Diffs {
  /** (iv) − (i)。 */
  readonly noOddsVsCurrent: Record<Objective, BootstrapResult | Interval>;
  /** (iii) − (ii)。 */
  readonly oddsVsMarket: Record<Objective, BootstrapResult | Interval>;
}

export type Interval = Pick<BootstrapResult, "meanDiff" | "ciLow" | "ciHigh">;

export const isImproved = (d: Interval): boolean => d.ciHigh < 0 && d.meanDiff < -0.0005;
export const isNotWorse = (d: Interval): boolean => d.ciLow <= 0.0005;

export function judge(diffs: Diffs): Judgement {
  return {
    direct: OBJECTIVES.every((o) => isImproved(diffs.noOddsVsCurrent[o])),
    marketLevel: OBJECTIVES.every((o) => isNotWorse(diffs.oddsVsMarket[o])),
    useForBets: isImproved(diffs.oddsVsMarket.win),
  };
}

export interface Evaluation {
  readonly races: number;
  /** 損失に数えた頭数(取消の馬を除く)。 */
  readonly horses: number;
  readonly logLoss: Record<Method, Record<Objective, number>>;
  readonly diffs: Diffs;
  readonly judgement: Judgement;
}

const byObjective = <T>(f: (o: Objective) => T): Record<Objective, T> => ({ win: f("win"), top2: f("top2"), top3: f("top3") });

/** 取消の馬の行を落とし、着順が `<= 1/2/3` を正解にして(着順なしは着外)、レース単位の損失の合計を作る。 */
export function evaluate(races: readonly Race[]): Evaluation {
  const perRace = races.map((race) => {
    const preds = predictRace(race);
    const kept = race.horses.map((h, i) => ({ h, i })).filter((x) => x.h.scratched !== 1);
    const loss = (m: Method, o: Objective): number =>
      kept.length *
      logLoss(
        kept.map((x) => preds[m][o][x.i]!),
        kept.map((x) => (x.h.finish_position !== null && x.h.finish_position <= PLACES[o] ? 1 : 0)),
      );
    return { n: kept.length, loss: { current: byObjective((o) => loss("current", o)), market: byObjective((o) => loss("market", o)), odds: byObjective((o) => loss("odds", o)), noOdds: byObjective((o) => loss("noOdds", o)) } };
  });
  const horses = perRace.reduce((s, r) => s + r.n, 0);
  const total = (m: Method, o: Objective): number => perRace.reduce((s, r) => s + r.loss[m][o], 0) / horses;
  const diff = (a: Method, b: Method, o: Objective): BootstrapResult => {
    const pairs: RaceLossPair[] = perRace.map((r) => ({ a: r.loss[a][o], b: r.loss[b][o], n: r.n }));
    return pairedRaceBootstrap(pairs, BOOTSTRAP_ITERATIONS, BOOTSTRAP_SEED);
  };
  const diffs: Diffs = {
    noOddsVsCurrent: byObjective((o) => diff("noOdds", "current", o)),
    oddsVsMarket: byObjective((o) => diff("odds", "market", o)),
  };
  return {
    races: races.length,
    horses,
    logLoss: {
      current: byObjective((o) => total("current", o)),
      market: byObjective((o) => total("market", o)),
      odds: byObjective((o) => total("odds", o)),
      noOdds: byObjective((o) => total("noOdds", o)),
    },
    diffs,
    judgement: judge(diffs),
  };
}

const NAMES: Record<Objective, string> = { win: "勝率", top2: "2着内率", top3: "3着内率" };
const f6 = (x: number): string => `${x >= 0 ? "+" : ""}${x.toFixed(6)}`;

export function formatReport(e: Evaluation): string {
  const yes = (b: boolean): string => (b ? "成り立つ" : "成り立たない");
  const lines = [
    `レース ${e.races}、損失に数えた頭数 ${e.horses}(ブートストラップ ${BOOTSTRAP_ITERATIONS} 回、シード ${BOOTSTRAP_SEED})`,
    "",
    "| 方式 | 勝率 | 2着内率 | 3着内率 |",
    "|---|---|---|---|",
    ...METHODS.map((m) => `| ${METHOD_LABELS[m]} | ${OBJECTIVES.map((o) => e.logLoss[m][o].toFixed(6)).join(" | ")} |`),
    "",
    "| 差(負なら前者が良い) | 目的 | 平均の差 | 95% 区間の下限 | 上限 |",
    "|---|---|---|---|---|",
  ];
  for (const [label, d] of [
    ["(iv)−(i)", e.diffs.noOddsVsCurrent],
    ["(iii)−(ii)", e.diffs.oddsVsMarket],
  ] as const) {
    for (const o of OBJECTIVES) {
      lines.push(`| ${label} | ${NAMES[o]} | ${f6(d[o].meanDiff)} | ${f6(d[o].ciLow)} | ${f6(d[o].ciHigh)} |`);
    }
  }
  lines.push(
    "",
    `判断 1(直接 > 換算): ${yes(e.judgement.direct)}`,
    `判断 2(市場並み): ${yes(e.judgement.marketLevel)}`,
    `判断 3(買い目に使ってよい): ${yes(e.judgement.useForBets)}`,
  );
  return lines.join("\n");
}

/** `d1q.sh` の出力から報告の文まで。件数が事前の確かめと違えば、指標を計算せずに止める。 */
export function runComparison(text: string): string {
  const { races, counts } = selectRaces(parseD1Output(text));
  checkCounts(counts, EXPECTED_COUNTS);
  return formatReport(evaluate(races));
}
