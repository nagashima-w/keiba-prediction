import { describe, expect, it } from "vitest";
import type { BoardRow, MorningPriorView, RaceRow } from "../client/api";
import type { AnalysisDetail, RaceModelBlock } from "../client/api-analysis";
import { buildRaceModel, latestAnalysisIdOf, runButtonLabel, type RaceModelInput, type RunUi } from "../client/race";
import { buildResultModel, NO_ALLOCATION_NOTE, UNSET_ALLOCATION_NOTE, UNSET_ALLOCATION_NOTE_VIEWER } from "../client/result";
import type { Route } from "../client/route";

/**
 * Issue #185: レース画面の表示用データ(純関数)。事前分析・発走前の 2 枚のカード(状態・失敗時のエラー文)・朝の prior の順位・過去の分析のリンク。
 * Issue #188: 発走前のカードに、最新の分析の結果(`card.result`)を最初から出す(旧「結果を見る」のリンクは廃止)。起動のボタン・失敗の注記は Issue #186(下の describe)。
 */

const RACE_ID = "202603020211";
const OTHER_RACE_ID = "202603020212";
const ROUTE: Route = { date: "20260628", venue: "central", race: RACE_ID, analysis: null, settings: false };

function row(raceId: string, mode: BoardRow["mode"], status: BoardRow["status"], over: Partial<BoardRow> = {}): BoardRow {
  return { raceId, mode, status, attempts: 0, error: null, queuedAt: 1, updatedAt: 2, prior: false, analysisId: null, ...over };
}

const PRIOR: MorningPriorView = {
  raceName: "福島民報杯",
  venueName: "福島",
  date: "2026-06-28",
  computedAt: 5000,
  rows: [
    { rank: 1, umaban: 3, horseName: "アルファ", prior: 0.523 },
    { rank: 2, umaban: 1, horseName: null, prior: 0.31 },
  ],
};

function input(over: Partial<RaceModelInput> = {}): RaceModelInput {
  return { route: ROUTE, status: { kind: "ready", rows: [], prior: null }, past: { kind: "ready", analyses: [] }, listRow: undefined, ...over };
}

function cards(model: ReturnType<typeof buildRaceModel>) {
  expect(model.cards, "前提: カードが出る状態").not.toBeNull();
  return model.cards!;
}

describe("カード(事前分析・発走前)の状態: (race_id, mode) で板の行を引く", () => {
  it("別のレース・別のモードの行を取り違えない(同じレースの 2 モード・別レースの行が混ざる板で、それぞれの状態になる)", () => {
    const model = buildRaceModel(
      input({
        status: {
          kind: "ready",
          rows: [
            row(OTHER_RACE_ID, "morning", "failed", { error: "別レースの失敗" }),
            row(RACE_ID, "morning", "done", { prior: true }),
            row(OTHER_RACE_ID, "pre_race", "done", { analysisId: 99 }),
            row(RACE_ID, "pre_race", "queued"),
          ],
          prior: null,
        },
      }),
    );
    const [morning, preRace] = cards(model);
    expect(morning!.title).toBe("事前分析");
    expect(morning!.badge).toEqual({ label: "完了", tone: "ok" });
    expect(morning!.error).toBeNull();
    expect(preRace!.title).toBe("発走前");
    expect(preRace!.badge).toEqual({ label: "待ち", tone: "wait" });
    expect(preRace!.result).toBeNull(); // queued なので結果は無い。別レースの analysis_id(99)を拾わない
  });

  it("行が無ければ「未実行」。2 枚のカードは常に morning → pre_race の順", () => {
    const [morning, preRace] = cards(buildRaceModel(input()));
    expect([morning!.mode, preRace!.mode]).toEqual(["morning", "pre_race"]);
    expect(morning!.badge.label).toBe("未実行");
    expect(preRace!.badge.label).toBe("未実行");
  });

  const states: readonly [BoardRow["status"], string][] = [
    ["queued", "待ち"],
    ["fetched", "取得済み"],
    ["done", "完了"],
    ["failed", "失敗"],
  ];
  for (const [status, label] of states) {
    it(`状態 ${status} は「${label}」(朝・発走前の両方)`, () => {
      const [morning, preRace] = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", status), row(RACE_ID, "pre_race", status)], prior: null } })));
      expect(morning!.badge.label).toBe(label);
      expect(preRace!.badge.label).toBe(label);
    });
  }

  it("失敗時だけエラー文(板の `error`)を出す。完了・待ちのときに error が残っていても出さない。長い文は 200 文字まで", () => {
    const failed = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", "failed", { error: "ソケット接続に失敗しました" })], prior: null } })))[0]!;
    expect(failed.error).toBe("ソケット接続に失敗しました");
    for (const status of ["queued", "fetched", "done"] as const) {
      const card = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", status, { error: "古い失敗の文面" })], prior: null } })))[0]!;
      expect(card.error, status).toBeNull();
    }
    const long = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "pre_race", "failed", { error: "あ".repeat(500) })], prior: null } })))[1]!;
    expect(long.error).toBe("あ".repeat(200));
    const empty = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "pre_race", "failed", { error: "" })], prior: null } })))[1]!;
    expect(empty.error).toBeNull(); // 空文字のエラー文は出さない
  });
});

const ANALYSIS: AnalysisDetail = {
  id: 12,
  raceId: RACE_ID,
  analyzedAt: "2026-06-28T05:00:00.000Z",
  kaisaiDate: "20260628",
  evEstimated: false,
  model: null,
  llmNote: null,
  llmCalls: null,
  race: { venueName: "福島", raceNumber: 11, raceName: "テストステークス", grade: null, oddsStatus: "result", placeBasis: "top3" },
  horses: [
    { umaban: 1, name: "アルファ", prior: 0.2, adjustedProb: 0.2, placeOddsMin: 1.8, ev: 1.2, isPositive: true, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
    { umaban: 2, name: "ブラボー", prior: 0.1, adjustedProb: 0.1, placeOddsMin: null, ev: null, isPositive: false, mark: "◎", reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
  ],
  allocation: null,
  detail: "present",
};

describe("最新の分析 id(`latestAnalysisIdOf`。取得するかどうか・カードに出すかどうかの唯一の判定。旧「結果を見る」の出す条件を引き継ぐ)", () => {
  it("そのレースの発走前が done で analysisId があれば、その id", () => {
    expect(latestAnalysisIdOf([row(RACE_ID, "pre_race", "done", { analysisId: 12 })], RACE_ID)).toBe(12);
  });

  it("完了でも analysisId が null なら null。完了以外(待ち・取得済み・失敗)で analysisId が残っていても null。朝の行の id は使わない。行が無ければ null", () => {
    expect(latestAnalysisIdOf([row(RACE_ID, "pre_race", "done", { analysisId: null })], RACE_ID)).toBeNull();
    for (const status of ["queued", "fetched", "failed"] as const) {
      expect(latestAnalysisIdOf([row(RACE_ID, "pre_race", status, { analysisId: 5 })], RACE_ID), status).toBeNull();
    }
    expect(latestAnalysisIdOf([row(RACE_ID, "morning", "done", { analysisId: 5, prior: true })], RACE_ID)).toBeNull();
    expect(latestAnalysisIdOf([], RACE_ID)).toBeNull();
  });

  it("別のレースの行の id を拾わない(2 レースが混ざる板で、自分のレースの id だけ)", () => {
    const rows = [row(OTHER_RACE_ID, "pre_race", "done", { analysisId: 99 }), row(RACE_ID, "pre_race", "done", { analysisId: 12 }), row(RACE_ID, "morning", "done", { analysisId: 77 })];
    expect(latestAnalysisIdOf(rows, RACE_ID)).toBe(12);
    expect(latestAnalysisIdOf(rows, OTHER_RACE_ID)).toBe(99);
    expect(latestAnalysisIdOf([row(OTHER_RACE_ID, "pre_race", "done", { analysisId: 99 })], RACE_ID)).toBeNull();
  });
});

describe("カードの結果(`card.result`。発走前のカードだけ。最新の分析があるときだけ)", () => {
  const doneRows = (id: number | null = 12): { kind: "ready"; rows: BoardRow[]; prior: null } => ({ kind: "ready", rows: [row(RACE_ID, "morning", "done", { prior: true, analysisId: 3 }), row(RACE_ID, "pre_race", "done", { analysisId: id })], prior: null });

  it("最新の分析が無ければ(未実行・実行中・失敗・id なし)null。朝のカードは常に null(朝の行に analysisId があっても)", () => {
    for (const status of ["queued", "fetched", "failed"] as const) {
      const [morning, preRace] = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", "done", { prior: true, analysisId: 3 }), row(RACE_ID, "pre_race", status, { analysisId: 12 })], prior: null }, result: { kind: "ready", analysis: ANALYSIS } })));
      expect(morning!.result, status).toBeNull();
      expect(preRace!.result, status).toBeNull();
    }
    const [morning, preRace] = cards(buildRaceModel(input({ status: doneRows(null), result: { kind: "ready", analysis: ANALYSIS } })));
    expect(morning!.result).toBeNull();
    expect(preRace!.result).toBeNull();
  });

  it("最新の分析があり、結果のソースがまだ無い・取得中なら loading。このとき画面は「読み込み中」(更新を無効にする)", () => {
    for (const result of [undefined, { kind: "loading" } as const]) {
      const model = buildRaceModel(input({ status: doneRows(), ...(result === undefined ? {} : { result }) }));
      expect(cards(model)[1]!.result).toEqual({ kind: "loading" });
      expect(model.loading).toBe(true);
    }
  });

  it("結果の取得に失敗したら、固定の文言(error)。サーバの文面は持たない。更新は押せる(loading でない)", () => {
    const model = buildRaceModel(input({ status: doneRows(), result: { kind: "error", message: "分析を取得できません" } }));
    expect(cards(model)[1]!.result).toEqual({ kind: "error", message: "分析を取得できません" });
    expect(model.loading).toBe(false);
  });

  it("取得できたら ready。内容は結果画面と同じ変換(`buildResultModel` の content)。既定は開(open: true)。date・raceId を持つ(開閉の引数)", () => {
    const model = buildRaceModel(input({ status: doneRows(), result: { kind: "ready", analysis: ANALYSIS } }));
    const result = cards(model)[1]!.result;
    expect(result?.kind).toBe("ready");
    if (result?.kind !== "ready") return;
    expect(result.open).toBe(true);
    expect([result.date, result.raceId]).toEqual(["20260628", RACE_ID]);
    const same = buildResultModel({ route: ROUTE, source: { kind: "ready", analysis: ANALYSIS } }).content;
    expect(same, "前提: 結果画面の内容が出る").not.toBeNull();
    expect(result.content).toEqual(same);
    expect(result.content.horses.map((x) => x.umaban)).toEqual([1, 2]);
    expect(result.content.horses[1]!.mark).toBe("◎");
    expect(result.content.allocation.notices).toEqual([NO_ALLOCATION_NOTE]);
    expect(model.loading).toBe(false);
  });

  it("結果(=馬ごとの評価の表)を持つのは発走前のカードだけ。結果が ready でも朝のカードは null(Issue #578-2: 画面に表の枠は 1 つ。`createMounter` はその前提でスクロールを戻す)", () => {
    const [morning, preRace] = cards(buildRaceModel(input({ status: doneRows(), result: { kind: "ready", analysis: ANALYSIS } })));
    expect(preRace!.result?.kind, "前提: 発走前のカードの結果は ready").toBe("ready");
    expect(morning!.result).toBeNull();
  });

  it("resultOpen: false なら open: false(内容は持つ)。開閉は取得を伴わない(content は同じ)", () => {
    const open = cards(buildRaceModel(input({ status: doneRows(), result: { kind: "ready", analysis: ANALYSIS } })))[1]!.result;
    const closed = cards(buildRaceModel(input({ status: doneRows(), result: { kind: "ready", analysis: ANALYSIS }, resultOpen: false })))[1]!.result;
    expect(open?.kind === "ready" && open.open).toBe(true);
    expect(closed?.kind).toBe("ready");
    if (closed?.kind !== "ready" || open?.kind !== "ready") return;
    expect(closed.open).toBe(false);
    expect(closed.content).toEqual(open.content);
  });

  it("状態の取得中・失敗(cards が null)なら、結果を取得中でも model.loading は状態の取得に従う(結果のカードは出ない)", () => {
    const model = buildRaceModel(input({ status: { kind: "error", message: "x" }, result: { kind: "loading" } }));
    expect(model.cards).toBeNull();
    expect(model.loading).toBe(false);
  });

  it("レース画面のモデルに「結果を見る」のリンク(resultHref)は無い", () => {
    const [, preRace] = cards(buildRaceModel(input({ status: doneRows(), result: { kind: "ready", analysis: ANALYSIS } })));
    expect(Object.keys(preRace!)).not.toContain("resultHref");
  });
});

describe("朝の prior の順位: 朝が完了していて prior があるときだけ", () => {
  const doneMorning = row(RACE_ID, "morning", "done", { prior: true });

  it("完了・prior ありなら、サーバの順位(rank)のまま、3着内率をパーセントで出す。馬名が無ければ null", () => {
    const [morning] = cards(buildRaceModel(input({ status: { kind: "ready", rows: [doneMorning], prior: PRIOR } })));
    expect(morning!.prior).toEqual([
      { rank: 1, umaban: 3, name: "アルファ", value: "52.3%" },
      { rank: 2, umaban: 1, name: null, value: "31.0%" },
    ]);
  });

  it("サーバが返した順を並べ替えない(クライアントで prior を再ソートしない)", () => {
    const reversed: MorningPriorView = { ...PRIOR, rows: [...PRIOR.rows].reverse() };
    const [morning] = cards(buildRaceModel(input({ status: { kind: "ready", rows: [doneMorning], prior: reversed } })));
    expect(morning!.prior!.map((p) => p.rank)).toEqual([2, 1]);
  });

  it("完了でない(待ち・取得済み・失敗)、板の prior フラグが false、prior 本体が null のどれでも出さない(失敗した再実行が、古い prior を新しい結果のように見せない)", () => {
    for (const status of ["queued", "fetched", "failed"] as const) {
      const card = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", status, { prior: true })], prior: PRIOR } })))[0]!;
      expect(card.prior, status).toBeNull();
    }
    const noFlag = cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", "done", { prior: false })], prior: PRIOR } })))[0]!;
    expect(noFlag.prior).toBeNull();
    const noBody = cards(buildRaceModel(input({ status: { kind: "ready", rows: [doneMorning], prior: null } })))[0]!;
    expect(noBody.prior).toBeNull();
  });

  it("発走前のカードには prior を出さない", () => {
    const [, preRace] = cards(buildRaceModel(input({ status: { kind: "ready", rows: [doneMorning, row(RACE_ID, "pre_race", "done", { prior: true })], prior: PRIOR } })));
    expect(preRace!.prior).toBeNull();
  });
});

describe("取得の状態(読み込み中・失敗)", () => {
  it("状態の取得中はカードを出さず(読み込み中)、失敗なら注記を出す(カードは出さない=「未実行」と誤読させない)", () => {
    const loading = buildRaceModel(input({ status: { kind: "loading" } }));
    expect(loading.cards).toBeNull();
    expect(loading.loading).toBe(true);
    expect(loading.statusNotice).toBeNull();
    const failed = buildRaceModel(input({ status: { kind: "error", message: "状態を取得できません" } }));
    expect(failed.cards).toBeNull();
    expect(failed.statusNotice).toBe("状態を取得できません");
    expect(failed.loading).toBe(false);
  });

  it("過去の分析の取得中・失敗でも、カードは出る(互いに独立)。過去の分析の取得中も読み込み中として「更新」を無効にする", () => {
    const pastLoading = buildRaceModel(input({ past: { kind: "loading" } }));
    expect(pastLoading.cards).not.toBeNull();
    expect(pastLoading.loading).toBe(true);
    const pastFailed = buildRaceModel(input({ past: { kind: "error", message: "一覧を取得できません" } }));
    expect(pastFailed.cards).not.toBeNull();
    expect(pastFailed.past).toEqual({ kind: "error", message: "一覧を取得できません" });
    expect(pastFailed.loading).toBe(false);
  });
});

describe("過去の分析の一覧(結果の画面へのリンク)", () => {
  it("サーバの並び(新しい順)のまま、JST の分析時刻を表示し、href は buildHash の結果(日付・区分・分析 id)", () => {
    const model = buildRaceModel(
      input({
        route: { ...ROUTE, venue: "nar" },
        past: {
          kind: "ready",
          analyses: [
            { id: 9, analyzedAt: "2026-06-28T05:00:00.000Z", evEstimated: false, model: null },
            { id: 4, analyzedAt: "2026-06-27T15:30:00.000Z", evEstimated: true, model: null },
          ],
        },
      }),
    );
    expect(model.past).toEqual({
      kind: "ready",
      items: [
        { id: 9, label: "2026-06-28 14:00", href: "#date=20260628&venue=nar&analysis=9" },
        { id: 4, label: "2026-06-28 00:30", href: "#date=20260628&venue=nar&analysis=4" },
      ],
    });
  });

  it("0 件は空の一覧(ready の空配列)", () => {
    expect(buildRaceModel(input()).past).toEqual({ kind: "ready", items: [] });
  });
});

describe("見出し・戻るリンク", () => {
  const listRow: RaceRow = { raceId: RACE_ID, venueName: "福島", raceNumber: 11, raceName: "福島民報杯", courseType: "芝", distance: 1800, entryCount: 16, grade: null, startTime: null };

  it("一覧の行があればそこから(場名・R・レース名)。無ければ朝の prior から。どちらも無ければレース ID", () => {
    expect(buildRaceModel(input({ listRow })).title).toBe("福島11R 福島民報杯");
    expect(buildRaceModel(input({ listRow: { ...listRow, venueName: null } })).title).toBe("11R 福島民報杯");
    expect(buildRaceModel(input({ status: { kind: "ready", rows: [], prior: PRIOR } })).title).toBe("福島11R 福島民報杯");
    expect(buildRaceModel(input({ status: { kind: "ready", rows: [], prior: { ...PRIOR, raceName: null, venueName: null } } })).title).toBe("11R");
    expect(buildRaceModel(input()).title).toBe(`レース ${RACE_ID}`);
    expect(buildRaceModel(input({ status: { kind: "loading" } })).title).toBe(`レース ${RACE_ID}`);
  });

  it("Issue #236: 一覧の行から作る見出しだけ、末尾に「 HH:MM発走」を付ける(時刻なしの行・prior・ID だけの経路では付けない)", () => {
    expect(buildRaceModel(input({ listRow: { ...listRow, startTime: "15:40" } })).title).toBe("福島11R 福島民報杯 15:40発走");
    expect(buildRaceModel(input({ listRow: { ...listRow, venueName: null, startTime: "09:05" } })).title).toBe("11R 福島民報杯 09:05発走");
    // 前提: 時刻なし(null)の一覧の行は従来のまま
    expect(buildRaceModel(input({ listRow })).title).toBe("福島11R 福島民報杯");
    // 一覧のキャッシュが無い経路(prior・ID だけ)は、時刻を持たないので出さない
    expect(buildRaceModel(input({ status: { kind: "ready", rows: [], prior: PRIOR } })).title).toBe("福島11R 福島民報杯");
    expect(buildRaceModel(input()).title).toBe(`レース ${RACE_ID}`);
  });

  it.each([
    ["中央の G3(発走時刻つき)", "G3", "15:45", "福島11R 福島民報杯(G3) 15:45発走"],
    ["障害の J・G1", "J・G1", null, "福島11R 福島民報杯(J・G1)"],
    ["地方の Jpn1", "Jpn1", "20:05", "福島11R 福島民報杯(Jpn1) 20:05発走"],
    ["OP は付けない", "OP", "15:45", "福島11R 福島民報杯 15:45発走"],
    ["L は付けない", "L", null, "福島11R 福島民報杯"],
    ["グレードなし(null)", null, "15:45", "福島11R 福島民報杯 15:45発走"],
  ] as const)("Issue #250: 一覧の行から作る見出しは、重賞だけレース名の直後に「(グレード)」を付ける — %s", (_name, grade, startTime, expected) => {
    expect(buildRaceModel(input({ listRow: { ...listRow, grade, startTime } })).title).toBe(expected);
  });

  it("Issue #250: 一覧のキャッシュが無い経路(prior・ID だけ)の見出しには、グレードを付けない(持っていない)", () => {
    // 前提: 同じ一覧の行ならグレードが付く
    expect(buildRaceModel(input({ listRow: { ...listRow, grade: "G3" } })).title).toBe("福島11R 福島民報杯(G3)");
    expect(buildRaceModel(input({ status: { kind: "ready", rows: [], prior: PRIOR } })).title).toBe("福島11R 福島民報杯");
  });

  it("一覧へ戻るリンクは、日付・区分を保つ(race を含めない)", () => {
    expect(buildRaceModel(input({ route: { ...ROUTE, date: "20261003", venue: "nar" } })).backHref).toBe("#date=20261003&venue=nar");
  });
});


/** Issue #186: 起動のボタン(D16 の文言)・起動の失敗・すでに実行中・prior の注記・追跡の注記。 */
describe("起動のボタン(文言・disabled・渡す値)", () => {
  type Status = BoardRow["status"] | undefined;
  const TABLE: readonly [BoardRow["mode"], Status, string, boolean][] = [
    // [モード, 板の状態, ボタンの文言, disabled]
    ["morning", undefined, "事前分析を実行", false],
    ["morning", "done", "事前分析をやり直す", false],
    ["morning", "failed", "再試行", false],
    ["morning", "queued", "待ち", true],
    ["morning", "fetched", "取得済み", true],
    ["pre_race", undefined, "発走前の分析を実行", false],
    ["pre_race", "done", "再実行(新しい分析として保存されます)", false],
    ["pre_race", "failed", "再試行", false],
    ["pre_race", "queued", "待ち", true],
    ["pre_race", "fetched", "取得済み", true],
  ];
  for (const [mode, status, label, disabled] of TABLE) {
    it(`${mode}・${status ?? "行なし"} → 「${label}」(disabled: ${disabled})`, () => {
      const rows = status === undefined ? [] : [row(RACE_ID, mode, status)];
      const card = cards(buildRaceModel(input({ status: { kind: "ready", rows, prior: null } }))).find((c) => c.mode === mode)!;
      expect(card.button!.label).toBe(label);
      expect(card.button!.disabled).toBe(disabled);
      expect(runButtonLabel(mode, status, false)).toBe(label);
    });
  }

  it("送信中は、板の状態によらず「送信中…」で disabled(二重押しを防ぐ)", () => {
    for (const status of [undefined, "done", "failed"] as const) {
      expect(runButtonLabel("morning", status, true)).toBe("送信中…");
      expect(runButtonLabel("pre_race", status, true)).toBe("送信中…");
    }
    const runs = new Map<BoardRow["mode"], RunUi>([["morning", { kind: "sending" }]]);
    const model = buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", "done", { prior: true })], prior: null }, runs }));
    const [morning, preRace] = cards(model);
    expect(morning!.button).toMatchObject({ label: "送信中…", disabled: true });
    expect(preRace!.button).toMatchObject({ label: "発走前の分析を実行", disabled: false }); // もう一方のモードは別
  });

  it("ボタンが起動に渡す値(開催日・レース・モード)は、画面のレースと開催日・そのカードのモード(取り違えない)", () => {
    const route: Route = { date: "20260629", venue: "nar", race: OTHER_RACE_ID, analysis: null, settings: false };
    const [morning, preRace] = cards(buildRaceModel(input({ route })));
    expect(morning!.button).toMatchObject({ date: "20260629", raceId: OTHER_RACE_ID, mode: "morning" });
    expect(preRace!.button).toMatchObject({ date: "20260629", raceId: OTHER_RACE_ID, mode: "pre_race" });
  });

  it("状態を取得できていない(cards が null)ときはボタンを出さない(「未実行」と誤読させて起動させない)", () => {
    expect(buildRaceModel(input({ status: { kind: "loading" } })).cards).toBeNull();
    expect(buildRaceModel(input({ status: { kind: "error", message: "x" } })).cards).toBeNull();
  });
});

describe("起動の失敗・すでに実行中・prior の注記・追跡の注記", () => {
  it("起動の失敗の文言は、そのカードだけに出る(もう一方のモードに出さない)。失敗しても、ボタンは押せる", () => {
    const runs = new Map<BoardRow["mode"], RunUi>([["pre_race", { kind: "error", message: "起動に失敗した" }]]);
    const [morning, preRace] = cards(buildRaceModel(input({ runs })));
    expect(preRace!.runError).toBe("起動に失敗した");
    expect(morning!.runError).toBeNull();
    expect(preRace!.button!.disabled).toBe(false);
  });

  it("「すでに実行中」の注記は、板の状態が実行中(queued・fetched)の間だけ出る。完了・失敗に変われば出さない", () => {
    const runs = new Map<BoardRow["mode"], RunUi>([["morning", { kind: "already" }]]);
    const withStatus = (status: BoardRow["status"]) => cards(buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", status)], prior: null }, runs })))[0]!.runInfo;
    expect(withStatus("queued")).toContain("すでに実行中");
    expect(withStatus("fetched")).toContain("すでに実行中");
    expect(withStatus("done")).toBeNull();
    expect(withStatus("failed")).toBeNull();
    expect(cards(buildRaceModel(input()))[0]!.runInfo).toBeNull(); // 何も押していない
  });

  it("prior の取り直しに失敗した注記は、朝のカードにだけ付く(カードの状態・prior の順位は残る)", () => {
    const model = buildRaceModel(input({ status: { kind: "ready", rows: [row(RACE_ID, "morning", "done", { prior: true })], prior: PRIOR, priorNotice: "順位を取得できませんでした" } }));
    const [morning, preRace] = cards(model);
    expect(morning!.priorNotice).toBe("順位を取得できませんでした");
    expect(preRace!.priorNotice).toBeNull();
    expect(morning!.badge).toEqual({ label: "完了", tone: "ok" });
    expect(morning!.prior).toHaveLength(2); // 古い順位が残る
    expect(cards(buildRaceModel(input()))[0]!.priorNotice).toBeNull();
  });

  it("追跡の停止の注記(tracking)は、渡した文言がそのまま出る。無ければ null", () => {
    expect(buildRaceModel(input({ tracking: "止めました" })).tracking).toBe("止めました");
    expect(buildRaceModel(input()).tracking).toBeNull();
  });
});

/**
 * Issue #191: 各カードに、何をするかの説明(1〜2行)を出す。文言は実際の挙動に合わせてある(#189 の着手前確認 §6)が、**ここでは文言を固定しない**(構造だけを見る)。
 * 説明は定数で、板の状態・prior・結果に依らず、カードがあれば必ずある。Issue 番号は画面に出さない。
 */
describe("カードの説明(Issue #191)", () => {
  const states: readonly [string, BoardRow[]][] = [
    ["未実行(板に行が無い)", []],
    ["実行中", [row(RACE_ID, "morning", "queued"), row(RACE_ID, "pre_race", "fetched")]],
    ["完了(朝の prior・発走前の分析あり)", [row(RACE_ID, "morning", "done", { prior: true }), row(RACE_ID, "pre_race", "done", { analysisId: 3 })]],
    ["失敗", [row(RACE_ID, "morning", "failed", { error: "x" }), row(RACE_ID, "pre_race", "failed", { error: "y" })]],
  ];

  for (const [name, rows] of states) {
    it(`${name}でも、事前分析・発走前の両方のカードに、空でない説明がある。2枚の説明は違う文`, () => {
      const [morning, preRace] = cards(buildRaceModel(input({ status: { kind: "ready", rows, prior: PRIOR } })));
      expect(morning!.mode).toBe("morning");
      expect(preRace!.mode).toBe("pre_race");
      expect(morning!.description.trim().length).toBeGreaterThan(0);
      expect(preRace!.description.trim().length).toBeGreaterThan(0);
      expect(morning!.description).not.toBe(preRace!.description);
    });
  }

  it("説明は1〜2行の短い文(各 20〜200 文字)で、Issue 番号(#数字)・改行を含まない", () => {
    const [morning, preRace] = cards(buildRaceModel(input()));
    for (const card of [morning!, preRace!]) {
      expect(card.description.length).toBeGreaterThanOrEqual(20);
      expect(card.description.length).toBeLessThanOrEqual(200);
      expect(card.description).not.toMatch(/#\d/);
      expect(card.description).not.toContain("\n");
    }
  });

  // 文言そのものは固定しない。ただし、次の「事実の印」は、モードごとに固有の語として固定する(取り違え・事実の削除で赤になる)。
  it("事前分析の説明は、戦績・騎手の成績・調教を取得すること(調教は中央のみ)に触れ、LLM には触れない。発走前の説明は、LLM(キーの有無での違い・補正・印と根拠・EV)と配分の条件(資金・上限)に触れ、戦績には触れない。「現在は LLM を使いません」とは言わない", () => {
    const [morning, preRace] = cards(buildRaceModel(input()));
    expect(morning!.mode).toBe("morning");
    expect(preRace!.mode).toBe("pre_race");
    for (const word of ["戦績", "騎手の成績", "調教", "中央のみ"]) {
      expect(morning!.description, `朝の説明に「${word}」`).toContain(word);
    }
    expect(morning!.description).not.toContain("LLM");
    for (const word of ["LLM", "キー", "補正", "印", "根拠", "統計のみ", "EV", "資金", "上限"]) {
      expect(preRace!.description, `発走前の説明に「${word}」`).toContain(word);
    }
    expect(preRace!.description).not.toMatch(/LLM を使いません|LLM は使いません|LLM は未対応|現在は/); // キーが登録されていれば LLM を使う(嘘にならない書き方)
    expect(preRace!.description).not.toContain("戦績");
    // cloud のプロンプトに何が入っているか(調教・コメント・展開・同日の傾向・重賞の傾向)は、この文で約束しない
    for (const word of ["調教", "コメント", "展開", "傾向"]) {
      expect(preRace!.description, `発走前の説明に「${word}」を書かない`).not.toContain(word);
    }
  });

  it("発走前の説明は短い(スマホで1〜2行。150 文字以下)", () => {
    expect([...cards(buildRaceModel(input()))[1]!.description].length).toBeLessThanOrEqual(150);
  });

  it("状態を取得できていない(cards が null)ときは、説明も出ない(カードが無いので)", () => {
    expect(buildRaceModel(input({ status: { kind: "loading" } })).cards).toBeNull();
  });
});

describe("Issue #238: 閲覧者(readOnly)のレース画面: 分析の実行ボタンを出さない(カードと状態は同じ)", () => {
  it("管理者(既定)のカードにはボタンがある。readOnly は 2 枚とも button が null で、ほかの項目は管理者と同じ", () => {
    const status = { kind: "ready" as const, rows: [row(RACE_ID, "morning", "done", { prior: true }), row(RACE_ID, "pre_race", "failed", { error: "失敗" })], prior: PRIOR };
    const admin = cards(buildRaceModel(input({ status })));
    expect(admin).toHaveLength(2);
    expect(admin.every((c) => c.button !== null)).toBe(true);
    const viewer = cards(buildRaceModel(input({ status, readOnly: true })));
    expect(viewer).toHaveLength(2);
    expect(viewer.every((c) => c.button === null)).toBe(true);
    expect(viewer.map(({ button: _b, ...rest }) => rest)).toEqual(admin.map(({ button: _b, ...rest }) => rest));
  });
});

describe("Issue #238: 閲覧者(readOnly)のレース画面のカードの結果: 配分の注記に設定への案内を出さない", () => {
  const unset = { ...ANALYSIS, allocation: { route: "unset", unavailableReason: null, fallbackReason: null, skipReasonCode: null, bankroll: 0, perRaceCap: 0, kellyFraction: 0.25, evThreshold: 1.1, includeComboOdds: false, includeWide: true, includeTrio: true, includeQuinella: null, includeExacta: null, includeTrifecta: null, includeBracketQuinella: null, betUnit: 100, oddsStatus: "result", bets: [] } } as unknown as AnalysisDetail;
  const rows = [row(RACE_ID, "morning", "done", { prior: true, analysisId: 3 }), row(RACE_ID, "pre_race", "done", { analysisId: 12 })];
  const notices = (readOnly: boolean): readonly string[] => {
    const model = buildRaceModel(input({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: unset }, ...(readOnly ? { readOnly: true } : {}) }));
    const result = cards(model).find((c) => c.mode === "pre_race")!.result;
    expect(result?.kind, "前提: 結果が出る状態").toBe("ready");
    if (result?.kind !== "ready") throw new Error("前提が崩れた");
    return result.content.allocation.notices;
  };

  it("管理者には「トップの「設定」から入れられます」、閲覧者には案内の無い文言", () => {
    expect(notices(false)).toEqual([UNSET_ALLOCATION_NOTE]);
    expect(notices(true)).toEqual([UNSET_ALLOCATION_NOTE_VIEWER]);
    expect(notices(false)).not.toEqual(notices(true));
  });
});

/**
 * Issue #312: 手動で分析するときの案内(`guide`)。発走前の分析は戦績などを取り直して prior を自前で計算し直すので、事前分析なしでも結果は同じ
 * (事前分析の prior は「事前分析」のカードの表示にだけ使う)。そこで、ボタンを押せる管理者にだけ「発走前だけで足りる」ことを短く書く。
 */
describe("手動で分析するときの案内(guide。Issue #312)", () => {
  it("カードが出る状態(管理者)では案内がある。発走前だけで足りること・事前分析の役割(朝の時点の統計モデルの見立て・キャッシュ)に触れる", () => {
    const guide = buildRaceModel(input()).guide;
    expect(guide).not.toBeNull();
    expect(guide).toContain("発走前");
    expect(guide).toContain("事前分析は不要");
    expect(guide).toContain("朝の時点の統計モデルの見立て");
    expect(guide).toContain("取得したデータを先に保存");
    expect(guide).not.toContain("キャッシュ");
    expect(guide!.length, "短く(スマホで数行)").toBeLessThan(150);
  });

  it("案内の全文(言い換えを素通りさせない。文言を変えるときはここも変える)", () => {
    expect(buildRaceModel(input()).guide).toBe(
      "手動で分析するときは、下の「発走前」だけを実行すれば足ります(事前分析は不要)。事前分析は、朝の時点の統計モデルの見立てを見るためと、取得したデータを先に保存しておいて発走前の分析を速くするためのものです。",
    );
  });

  it("起動のボタンを出さない閲覧者(readOnly)・状態を取得できていないとき(読み込み中・失敗)は案内を出さない", () => {
    expect(buildRaceModel(input({ readOnly: true })).guide).toBeNull();
    expect(buildRaceModel(input({ status: { kind: "loading" } })).guide).toBeNull();
    expect(buildRaceModel(input({ status: { kind: "error", message: "x" } })).guide).toBeNull();
    expect(buildRaceModel(input({ readOnly: false })).guide, "対照: 管理者なら出る").not.toBeNull();
  });
});

/** Issue #571: パンくずと前後のレース(同じ日・同じ競馬場。一覧のキャッシュ `siblings` から導く)。 */
describe("パンくずと前後のレース(Issue #571)", () => {
  /** RACE_ID(2026 03 02 02 11)と同じ日・同じ競馬場の R10〜R12 と、同じ日の別の競馬場の 1R。 */
  const listRow = (raceId: string, venueName: string | null = "福島"): RaceRow => ({ raceId, venueName, raceNumber: Number(raceId.slice(10)), raceName: `R${raceId.slice(10)}`, courseType: "芝", distance: 1800, entryCount: 16, grade: null, startTime: null });
  const SIBLINGS = ["202603020210", "202603020211", "202603020212", "202609020101"].map((id) => listRow(id));

  it("パンくずは「一覧 › 6/28(日) › 福島 › 11R」。一覧が無く(listRow なし)、状態も取れていなくても出る(競馬場の節だけ省く)", () => {
    const withRow = buildRaceModel(input({ listRow: listRow(RACE_ID) }));
    expect(withRow.breadcrumb.map((c) => c.label)).toEqual(["一覧", "6/28(日)", "福島", "11R"]);
    expect(withRow.breadcrumb[1]).toMatchObject({ href: "#date=20260628&venue=central" });
    const bare = buildRaceModel(input({ status: { kind: "loading" }, past: { kind: "loading" } }));
    expect(bare.breadcrumb.map((c) => c.label)).toEqual(["一覧", "6/28(日)", "11R"]);
  });

  it("競馬場名は一覧の行を優先し、無ければ prior の競馬場名。どちらも無い(null)ときは節を省く", () => {
    const both = buildRaceModel(input({ listRow: listRow(RACE_ID, "一覧の場"), status: { kind: "ready", rows: [], prior: { ...PRIOR, venueName: "priorの場" } } }));
    expect(both.breadcrumb.map((c) => c.label)).toContain("一覧の場");
    expect(both.breadcrumb.map((c) => c.label)).not.toContain("priorの場");
    const priorOnly = buildRaceModel(input({ status: { kind: "ready", rows: [], prior: { ...PRIOR, venueName: "priorの場" } } }));
    expect(priorOnly.breadcrumb.map((c) => c.label)).toEqual(["一覧", "6/28(日)", "priorの場", "11R"]);
    const rowNull = buildRaceModel(input({ listRow: listRow(RACE_ID, null), status: { kind: "ready", rows: [], prior: { ...PRIOR, venueName: "priorの場" } } }));
    expect(rowNull.breadcrumb.map((c) => c.label), "listRow の競馬場名が null なら prior へ落ちる").toContain("priorの場");
    const neither = buildRaceModel(input({ listRow: listRow(RACE_ID, null), status: { kind: "ready", rows: [], prior: { ...PRIOR, venueName: null } } }));
    expect(neither.breadcrumb.map((c) => c.label)).toEqual(["一覧", "6/28(日)", "11R"]);
  });

  it("前後のレース: 同じ競馬場の R10・R12 へ(行き先はレース画面)。同じ日の別の競馬場は混ざらない", () => {
    const model = buildRaceModel(input({ siblings: SIBLINGS }));
    expect(model.neighbors).toEqual({
      prev: { label: "前のレース 10R", href: "#date=20260628&venue=central&race=202603020210" },
      next: { label: "次のレース 12R", href: "#date=20260628&venue=central&race=202603020212" },
    });
  });

  it("端のレースは、その側だけ null(R12 は次が無い。別の競馬場の 1R を次にしない)", () => {
    const model = buildRaceModel(input({ route: { ...ROUTE, race: "202603020212" }, siblings: SIBLINGS }));
    expect(model.neighbors?.prev?.label).toBe("前のレース 11R");
    expect(model.neighbors?.next).toBeNull();
  });

  it("地方: 前後のリンクの区分は nar のまま", () => {
    const nar = (r: number) => listRow(`2026440628${String(r).padStart(2, "0")}`, "大井");
    const model = buildRaceModel(input({ route: { date: "20260628", venue: "nar", race: "202644062805", analysis: null, settings: false }, siblings: [nar(4), nar(5), nar(6)] }));
    expect(model.neighbors?.prev?.href).toBe("#date=20260628&venue=nar&race=202644062804");
    expect(model.neighbors?.next?.href).toBe("#date=20260628&venue=nar&race=202644062806");
    expect(model.breadcrumb[1]).toMatchObject({ href: "#date=20260628&venue=nar" });
  });

  it("一覧が無い(siblings なし・取得前や失敗)ときは前後なし。パンくずは出る。そのレースが一覧に無いときも前後なし", () => {
    expect(buildRaceModel(input()).neighbors).toBeNull();
    expect(buildRaceModel(input()).breadcrumb.length).toBeGreaterThan(0);
    expect(buildRaceModel(input({ siblings: [listRow("202609020101")] })).neighbors).toBeNull();
  });

  it("閲覧者(readOnly)でも同じに出る", () => {
    const admin = buildRaceModel(input({ siblings: SIBLINGS }));
    const viewer = buildRaceModel(input({ siblings: SIBLINGS, readOnly: true }));
    expect(admin.neighbors, "前提: 管理者では前後が出る").toBeTruthy();
    expect(viewer.neighbors).toEqual(admin.neighbors);
    expect(viewer.breadcrumb).toEqual(admin.breadcrumb);
  });
});

/**
 * Issue #806: 事前分析のカードの下の「別の Worker の確率」の節(`model.modelSection`)。状態の応答の `model` から作る。
 * 発走前の分析が済んでいる(詳しい中身が出る)ときは出さない(二重にしない)。朝の prior が無くても出す。計算なしは注記だけ(表を出さない)。
 */
describe("modelSection(新モデルでの分析の節)", () => {
  const FIT = { same: { runs: 2, wins: 1, top3: 2, best: 1 }, similar: { runs: 0, wins: 0, top3: 0, best: null }, unknownRing: 0 };
  const BLOCK: RaceModelBlock = {
    status: "ok",
    stage: "preday",
    note: "注記の文",
    horses: [
      { umaban: 3, prob: 0.25, ev: 2, aux: { value: 0.3, rank: 1, of: 2 }, courseFit: FIT },
      { umaban: 1, prob: 0.05, ev: null, aux: { value: -0.1, rank: 2, of: 2 } },
    ],
    course: { name: "東京 芝1600", similarShape: [{ name: "中山 芝2000", s: 0.5 }], similarResults: null },
  };
  const ready = (over: { rows?: BoardRow[]; prior?: MorningPriorView | null; model?: RaceModelBlock | undefined } = {}): RaceModelInput["status"] => ({
    kind: "ready",
    rows: over.rows ?? [],
    prior: over.prior ?? null,
    ...(over.model === undefined ? {} : { model: over.model }),
  });
  const section = (status: RaceModelInput["status"]) => buildRaceModel(input({ status })).modelSection;

  it("model が無ければ null(節ごと出さない)。状態の取得中・失敗も null", () => {
    expect(section(ready())).toBeNull();
    expect(buildRaceModel(input({ status: { kind: "loading" } })).modelSection).toBeNull();
    expect(buildRaceModel(input({ status: { kind: "error", message: "x" } })).modelSection).toBeNull();
  });

  it("prior が無くても出る(馬番の昇順)。暫定の見出し・列(3着内率の列は無い)・値の書式は馬ごとの評価の表と同じ。単勝が無い馬の確率×単勝は —", () => {
    const s = section(ready({ model: BLOCK }));
    expect(s, "前提: 節が出る").not.toBeNull();
    expect(s!.heading).toBe("新モデルでの分析");
    expect(s!.note).toBe("注記の文");
    expect(s!.columns.map((c) => c.label)).toEqual(["馬番", "馬名", "確率(暫定)", "買い(新モデル)", "確率×単勝(暫定)", "補助(暫定)"]);
    expect(s!.rows.map((r) => [r.umaban, r.name, r.prior, r.prob, r.ev, r.aux])).toEqual([
      [1, null, null, "5.0%", "—", "−0.10(2位/2頭)"],
      [3, null, null, "25.0%", "2.00", "+0.30(1位/2頭)"],
    ]);
  });

  it("確定(final)の見出しは「暫定」なし。補助が 1 頭も無ければ補助の列は出さない", () => {
    const s = section(ready({ model: { ...BLOCK, stage: "final", horses: [{ umaban: 1, prob: 0.1, ev: 1.5, aux: null }] } }));
    expect(s!.columns.map((c) => c.label)).toEqual(["馬番", "馬名", "確率(新モデル)", "買い(新モデル)", "確率×発走5分前の単勝"]);
    expect(s!.rows[0]!.ev).toBe("1.50");
  });

  it("朝が完了して prior があるときは、3着内率の列と馬名を足す(馬名・値は prior から。prior に無い馬は馬名なし・—)", () => {
    const s = section(ready({ rows: [row(RACE_ID, "morning", "done", { prior: true })], prior: PRIOR, model: BLOCK }));
    expect(s!.columns.map((c) => c.key)).toEqual(["umaban", "name", "prior", "prob", "buy", "ev", "aux"]);
    expect(s!.rows.map((r) => [r.umaban, r.name, r.prior])).toEqual([[1, null, "31.0%"], [3, "アルファ", "52.3%"]]);
    const extra = section(ready({ rows: [row(RACE_ID, "morning", "done", { prior: true })], prior: PRIOR, model: { ...BLOCK, horses: [...BLOCK.horses, { umaban: 5, prob: 0.1, ev: null, aux: null }] } }));
    expect(extra!.rows.map((r) => [r.umaban, r.name, r.prior]), "prior に無い馬は馬名なし・3着内率は —").toEqual([[1, null, "31.0%"], [3, "アルファ", "52.3%"], [5, null, "—"]]);
  });

  it("朝が完了していない・板の prior が false なら、prior があっても列も馬名も出さない(カードの prior と同じ条件)", () => {
    for (const rows of [[row(RACE_ID, "morning", "failed", { prior: true })], [row(RACE_ID, "morning", "done", { prior: false })], []]) {
      const s = section(ready({ rows, prior: PRIOR, model: BLOCK }));
      expect(s!.columns.map((c) => c.key), JSON.stringify(rows)).toEqual(["umaban", "name", "prob", "buy", "ev", "aux"]);
      expect(s!.rows.every((r) => r.name === null && r.prior === null)).toBe(true);
    }
  });

  it("各馬の成績は「馬番 馬名: 同じコース: … / 似たコース: …」の 1 行。成績を持つ馬だけ(1 頭も無ければ空)。回りの決まらない過去走は足す", () => {
    const s = section(ready({ rows: [row(RACE_ID, "morning", "done", { prior: true })], prior: PRIOR, model: { ...BLOCK, horses: [{ ...BLOCK.horses[0]!, courseFit: { ...FIT, unknownRing: 2 } }, BLOCK.horses[1]!] } }));
    expect(s!.fits).toEqual(["3 アルファ: 同じコース: 2走 1勝 3着内2回(最高1着) / 似たコース: 0走 / 回りが分からない過去走: 2走"]);
    const none = section(ready({ model: { ...BLOCK, horses: [BLOCK.horses[1]!] } }));
    expect(none!.fits).toEqual([]);
  });

  it("コースの欄は、馬ごとの評価と同じ部品(見出し・今日のコース・似たコース・注記)。course が無ければ null", () => {
    const s = section(ready({ model: BLOCK }));
    expect(s!.course).not.toBeNull();
    expect(s!.course!.heading).toBe("コースの類似(参考)");
    expect(s!.course!.todayLine).toBe("今日のコース: 東京 芝1600");
    expect(s!.course!.shape!.items).toEqual(["中山 芝2000 0.50"]);
    expect(section(ready({ model: { ...BLOCK, course: undefined } }))!.course).toBeNull();
  });

  it("計算なしは、注記だけ(表の行・列・成績は空。コースも出さない)", () => {
    const s = section(ready({ model: { status: "none", stage: null, note: "計算なし(準備中)", horses: [] } }));
    expect(s).not.toBeNull();
    expect(s!.note).toBe("計算なし(準備中)");
    expect(s!.rows).toEqual([]);
    expect(s!.columns).toEqual([]);
    expect(s!.fits).toEqual([]);
    expect(s!.course).toBeNull();
  });

  it("発走前の分析が済んでいる(板の発走前が done で analysisId あり)ときは出さない(詳しい中身の表と二重にしない)。実行中・失敗・id なしなら出す", () => {
    expect(section(ready({ rows: [row(RACE_ID, "pre_race", "done", { analysisId: 7 })], model: BLOCK }))).toBeNull();
    for (const r of [row(RACE_ID, "pre_race", "fetched"), row(RACE_ID, "pre_race", "failed", { analysisId: 7 }), row(RACE_ID, "pre_race", "done")]) {
      expect(section(ready({ rows: [r], model: BLOCK })), JSON.stringify(r)).not.toBeNull();
    }
    expect(section(ready({ rows: [row(OTHER_RACE_ID, "pre_race", "done", { analysisId: 7 })], model: BLOCK })), "別のレースの分析では隠さない").not.toBeNull();
  });
});

describe("#830 新モデルでの分析の節の買いの列", () => {
  const blockOf = (horses: RaceModelBlock["horses"]): RaceModelBlock => ({ status: "ok", stage: "final", note: "n", horses });
  const sectionOf = (block: RaceModelBlock) => buildRaceModel(input({ status: { kind: "ready", rows: [], prior: null, model: block } })).modelSection!;
  it("AC3: 3 状態を「買い」「見送り」「判定前」に。確率の文字列は変わらない", () => {
    const m = sectionOf(blockOf([{ umaban: 1, prob: 0.1, ev: 1.5, aux: null, buyState: "buy" }, { umaban: 2, prob: 0.1, ev: 1.5, aux: null, buyState: "skip" }, { umaban: 3, prob: 0.1, ev: 1.5, aux: null, buyState: "pending" }]));
    expect(m.rows.map((r) => r.buy)).toEqual(["買い", "見送り", "判定前"]);
    expect(m.rows.map((r) => r.buyState)).toEqual(["buy", "skip", "pending"]);
    expect(m.rows.map((r) => r.prob)).toEqual(["10.0%", "10.0%", "10.0%"]);
  });
  it("AC3: 列は確率の直後に「買い(新モデル)」(暫定でも固定の見出し)", () => {
    const m = sectionOf(blockOf([{ umaban: 1, prob: 0.1, ev: 1.5, aux: { value: 0.1, rank: 1, of: 1 }, buyState: "buy" }]));
    expect(m.columns.map((c) => c.key)).toEqual(["umaban", "name", "prob", "buy", "ev", "aux"]);
    expect(m.columns.find((c) => c.key === "buy")!.label).toBe("買い(新モデル)");
    const prov = sectionOf({ ...blockOf([{ umaban: 1, prob: 0.1, ev: 1.5, aux: null, buyState: "pending" }]), stage: "provisional" });
    expect(prov.columns.find((c) => c.key === "buy")!.label).toBe("買い(新モデル)");
  });
  it("AC3: 計算なしの節は表が無いので、買いの列も無い", () => {
    const m = sectionOf({ status: "none", stage: null, note: "計算なし", horses: [] });
    expect(m.columns).toEqual([]);
  });
});
