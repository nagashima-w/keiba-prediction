import { PLACE_ODDS_NOTE } from "../src/place-odds-format";
import { WIN_ODDS_NOTE } from "../src/win-odds-format";
import { describe, expect, it } from "vitest";
import type { AnalysisDetail } from "../client/api-analysis";
import { createMounter, type DomDocument } from "../client/dom";
import { mount } from "./support/dom-mount";
import { buildListModel, type ListModelInput } from "../client/list";
import { buildRaceModel, type RaceModelInput, type RunUi } from "../client/race";
import { buildResultModel, type HorseSort, type ResultSource } from "../client/result";
import { buildSettingsModel, draftFromSettings } from "../client/settings-form";
import { MARK_LEGEND } from "../../packages/core/src/view/format";
import { DEFAULT_CLOUD_SETTINGS } from "../src/settings";
import { renderScreen, type ViewActions } from "../client/view";
import { h, type VNode } from "../client/vnode";
import { noopActions } from "./client-fakes";

/**
 * Issue #185: レース画面・結果画面の VNode。モデル(純関数。race.test・result.test が検証)→ VNode の写し間違い(出し忘れ・出しすぎ)と、XSS の守り(外から来た文字列はテキストノードだけ。
 * 要素・属性は #184 の許可リストのまま=偽の document に mount して、許可リストに投げられないことを確かめる)。
 * Issue #188: 発走前のカードの中の最新の分析の結果(読み込み中・失敗・開閉の見出し・馬ごとの表示・配分)。旧「結果を見る」のリンクは出さない。
 * Issue #186: 起動のボタン・起動の失敗の注記・追跡の停止の注記(「状態を更新」)・クリック処理の引数が data-* に出ていること(`createMounter` が同じ木の DOM を触らないため)。
 */

const RACE_ID = "202603020211";

function textOf(node: VNode | string): string {
  if (typeof node === "string") return node;
  return (node.children ?? []).map(textOf).join(" ");
}
/** 実 DOM の `textContent` 相当(子の文字列を区切りなしで連結する)。`textOf` は子を空白で結ぶので、要素の間の空白が実 DOM に無くても成立してしまう(Issue #211 で見逃した)。 */
function rawTextOf(node: VNode | string): string {
  if (typeof node === "string") return node;
  return (node.children ?? []).map(rawTextOf).join("");
}
function findAll(node: VNode | string, pred: (n: VNode) => boolean): VNode[] {
  if (typeof node === "string") return [];
  return [...(pred(node) ? [node] : []), ...(node.children ?? []).flatMap((c) => findAll(c, pred))];
}
const byClass = (tree: VNode, cls: string): VNode[] => findAll(tree, (n) => (n.attrs?.["class"] ?? "").toString().split(" ").includes(cls));
const hrefs = (tree: VNode): string[] => findAll(tree, (n) => n.tag === "a").map((n) => String(n.attrs?.["href"]));

/** VNode を許可リストつきのアダプタで偽の document に組み立てる(許可リスト外の要素・属性・href があれば投げる)。作った要素のタグと、テキストノードを返す。 */
function mountAll(tree: VNode): { tags: string[]; texts: string[] } {
  const tags: string[] = [];
  const texts: string[] = [];
  const doc: DomDocument = {
    createElement: (tag) => {
      tags.push(tag);
      return { setAttribute() {}, appendChild() {}, addEventListener() {} };
    },
    createTextNode: (text) => {
      texts.push(text);
      return {};
    },
  };
  mount(doc, { replaceChildren() {} }, tree);
  return { tags, texts };
}

/**
 * Issue #740: 馬の詳しい中身(旧カード)は、表の馬の行を押すまで閉じている。このファイルの既存のテストは旧カードの中身を検査するので、
 * 結果の分析を渡す入力(結果画面・レース画面)では、既定で全頭を開いた状態にする(`openHorses` を明示したときはそれを使う)。閉じた状態・開閉の検査は client-horse-toggle.test.ts。
 */
const allOpen = (a: AnalysisDetail): number[] => a.horses.map((x) => x.umaban);
const raceInput = (over: Partial<RaceModelInput> = {}): RaceModelInput => ({
  route: { date: "20260628", venue: "central", race: RACE_ID, analysis: null, settings: false },
  status: { kind: "ready", rows: [], prior: null },
  past: { kind: "ready", analyses: [] },
  listRow: undefined,
  ...(over.result?.kind === "ready" && over.openHorses === undefined ? { openHorses: allOpen(over.result.analysis) } : {}),
  ...over,
});

const PRIOR_VIEW = { raceName: "福島民報杯", venueName: "福島", date: "2026-06-28", computedAt: 5000, rows: [{ rank: 1, umaban: 3, horseName: "アルファ", prior: 0.523 }] };
const row = (mode: "morning" | "pre_race", status: "queued" | "fetched" | "done" | "failed", over: Record<string, unknown> = {}) =>
  ({ raceId: RACE_ID, mode, status, attempts: 0, error: null, queuedAt: 1, updatedAt: 2, prior: false, analysisId: null, ...over }) as const;

describe("レース画面の VNode", () => {
  it("見出し・戻るリンク・2 枚のカード(事前分析・発走前)・過去の分析。ボタンは「更新」と、各カードの起動のボタン(Issue #186。旧版は「更新」だけ)", () => {
    const tree = renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("morning", "done", { prior: true })], prior: null } })), noopActions);
    expect(textOf(tree)).toContain(`レース ${RACE_ID}`);
    expect(hrefs(tree)).toContain("#date=20260628&venue=central");
    const cards = byClass(tree, "card");
    expect(cards).toHaveLength(2);
    expect(textOf(cards[0]!)).toContain("事前分析");
    expect(textOf(cards[0]!)).toContain("完了");
    expect(textOf(cards[1]!)).toContain("発走前");
    expect(textOf(cards[1]!)).toContain("未実行");
    const buttons = findAll(tree, (n) => n.tag === "button");
    expect(buttons.map(textOf)).toEqual(["更新", "事前分析をやり直す", "発走前の分析を実行"]);
    expect(textOf(tree)).toContain("過去の分析");
    expect(textOf(tree)).toContain("過去の分析はありません");
  });

  it("朝の prior: 完了なら順位・馬番・馬名・3着内率が出る。馬名が null の馬も行は出る", () => {
    const tree = renderScreen(
      buildRaceModel(
        raceInput({
          status: {
            kind: "ready",
            rows: [row("morning", "done", { prior: true })],
            prior: { raceName: null, venueName: null, date: null, computedAt: 1, rows: [{ rank: 1, umaban: 3, horseName: "アルファ", prior: 0.523 }, { rank: 2, umaban: 1, horseName: null, prior: 0.3 }] },
          },
        }),
      ),
      noopActions,
    );
    const items = byClass(tree, "prior-row");
    expect(items).toHaveLength(2);
    expect(textOf(items[0]!)).toContain("1位");
    expect(textOf(items[0]!)).toContain("3番");
    expect(textOf(items[0]!)).toContain("アルファ");
    expect(textOf(items[0]!)).toContain("3着内率 52.3%");
    expect(textOf(items[1]!)).toContain("2位");
    expect(textOf(items[1]!)).toContain("30.0%");
  });

  it("「結果を見る」のリンクはどの状態でも出ない(Issue #188 で廃止。旧版は発走前の完了で a を出していた)。analysis= のリンクは過去の分析の一覧だけにある", () => {
    const past = { kind: "ready", analyses: [{ id: 12, analyzedAt: "2026-06-28T05:00:00.000Z", evEstimated: false, model: null }] } as const;
    const done = renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("pre_race", "done", { analysisId: 12 })], prior: null }, past, result: { kind: "ready", analysis: analysis({ id: 12 }) } })), noopActions);
    expect(textOf(done)).not.toContain("結果を見る");
    expect(byClass(done, "result-link")).toHaveLength(0);
    // 前提: 完了した発走前のカードには結果が出ている(リンクを消しただけでなく、中身に置き換わっている)
    expect(byClass(byClass(done, "card")[1]!, "horse").length).toBeGreaterThan(0);
    const analysisLinks = hrefs(done).filter((x) => x.includes("analysis="));
    expect(analysisLinks).toEqual(["#date=20260628&venue=central&analysis=12"]);
    expect(byClass(done, "past-link")).toHaveLength(1);
    expect(byClass(byClass(done, "card")[1]!, "past-link")).toHaveLength(0);
  });

  it("失敗したカードは、エラー文(板の error)を出す。状態が失敗でなければ出さない", () => {
    const failed = renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("pre_race", "failed", { error: "ソケット接続に失敗しました" })], prior: null } })), noopActions);
    expect(textOf(byClass(failed, "card")[1]!)).toContain("ソケット接続に失敗しました");
    expect(textOf(byClass(failed, "card")[0]!)).not.toContain("ソケット");
  });

  it("状態の取得に失敗したら、カードを出さず(「未実行」と誤読させない)、注記(role=alert)を出す。過去の分析は出る", () => {
    const tree = renderScreen(
      buildRaceModel(raceInput({ status: { kind: "error", message: "状態を取得できません" }, past: { kind: "ready", analyses: [{ id: 5, analyzedAt: "2026-06-28T05:00:00.000Z", evEstimated: false, model: null }] } })),
      noopActions,
    );
    expect(byClass(tree, "card")).toHaveLength(0);
    const alerts = findAll(tree, (n) => n.attrs?.["role"] === "alert");
    expect(alerts.map(textOf)).toEqual(["状態を取得できません"]);
    expect(hrefs(tree)).toContain("#date=20260628&venue=central&analysis=5");
    expect(textOf(tree)).toContain("2026-06-28 14:00");
  });

  it("過去の分析の取得に失敗しても、カードは出る。取得中は「更新」が disabled", () => {
    const failed = renderScreen(buildRaceModel(raceInput({ past: { kind: "error", message: "一覧を取得できません" } })), noopActions);
    expect(byClass(failed, "card")).toHaveLength(2);
    expect(textOf(failed)).toContain("一覧を取得できません");
    const loading = renderScreen(buildRaceModel(raceInput({ status: { kind: "loading" } })), noopActions);
    const refresh = findAll(loading, (n) => n.tag === "button")[0]!;
    expect(refresh.attrs?.["disabled"]).toBe(true);
    expect(textOf(refresh)).toContain("読み込み中");
  });

  it("「更新」のクリックは onRefresh に繋がる", () => {
    let count = 0;
    const tree = renderScreen(buildRaceModel(raceInput()), { ...noopActions, onRefresh: () => (count += 1) });
    findAll(tree, (n) => n.tag === "button")[0]!.on!.click!();
    expect(count).toBe(1);
  });
});

describe("起動のボタン・注記の VNode(Issue #186)", () => {
  const readyInput = (over: Partial<RaceModelInput> = {}) => raceInput({ status: { kind: "ready", rows: [], prior: null }, ...over });
  const runButtons = (tree: VNode) => byClass(tree, "run");

  it("各カードに起動のボタン(class=run)。文言・disabled はモデルのとおり。開催日・レース・モードを data-* に持つ", () => {
    const tree = renderScreen(buildRaceModel(readyInput({ status: { kind: "ready", rows: [row("pre_race", "queued")], prior: null } })), noopActions);
    const buttons = runButtons(tree);
    expect(buttons).toHaveLength(2);
    expect(buttons.every((b) => b.tag === "button")).toBe(true);
    expect(buttons.map(textOf)).toEqual(["事前分析を実行", "待ち"]);
    expect(buttons.map((b) => b.attrs?.["disabled"])).toEqual([false, true]);
    expect(buttons.map((b) => [b.attrs?.["data-date"], b.attrs?.["data-race"], b.attrs?.["data-mode"]])).toEqual([
      ["20260628", RACE_ID, "morning"],
      ["20260628", RACE_ID, "pre_race"],
    ]);
    // カードの中にある(それぞれのカードの子孫)
    const cards = byClass(tree, "card");
    expect(runButtons(cards[0]!)).toHaveLength(1);
    expect(runButtons(cards[1]!)).toHaveLength(1);
  });

  it("クリックは onRun(開催日, レース, モード)に繋がる(data-* と同じ値)", () => {
    const calls: [string, string, string][] = [];
    const actions: ViewActions = { ...noopActions, onRun: (date, raceId, mode) => void calls.push([date, raceId, mode]) };
    const buttons = runButtons(renderScreen(buildRaceModel(readyInput({ route: { date: "20260629", venue: "nar", race: "202654062801", analysis: null, settings: false } })), actions));
    expect(buttons).toHaveLength(2);
    for (const b of buttons) b.on!.click!();
    expect(calls).toEqual([
      ["20260629", "202654062801", "morning"],
      ["20260629", "202654062801", "pre_race"],
    ]);
    // data-* とクリックの引数が一致する
    expect(buttons.map((b) => [b.attrs?.["data-date"], b.attrs?.["data-race"], b.attrs?.["data-mode"]])).toEqual(calls);
  });

  it("状態を取得できていないレース画面(読み込み中・失敗)には、起動のボタンが出ない", () => {
    expect(runButtons(renderScreen(buildRaceModel(raceInput({ status: { kind: "loading" } })), noopActions))).toHaveLength(0);
    expect(runButtons(renderScreen(buildRaceModel(raceInput({ status: { kind: "error", message: "x" } })), noopActions))).toHaveLength(0);
  });

  it("起動の失敗は role=alert の段落、すでに実行中・prior の注記は通常の段落で、そのカードの中に出る。外から来た文字列はテキストノード", () => {
    const evil = `<img src=x onerror=alert(1)>`;
    const runs = new Map<"morning" | "pre_race", RunUi>([
      ["morning", { kind: "already" }],
      ["pre_race", { kind: "error", message: evil }],
    ]);
    const tree = renderScreen(
      buildRaceModel(readyInput({ status: { kind: "ready", rows: [row("morning", "queued")], prior: PRIOR_VIEW, priorNotice: "順位を取得できませんでした" }, runs })),
      noopActions,
    );
    const [morning, preRace] = byClass(tree, "card");
    const alerts = findAll(preRace!, (n) => n.attrs?.["role"] === "alert");
    expect(alerts.map(textOf)).toEqual([evil]);
    expect(findAll(morning!, (n) => n.attrs?.["role"] === "alert")).toHaveLength(0);
    expect(textOf(morning!)).toContain("すでに実行中");
    expect(textOf(preRace!)).not.toContain("すでに実行中");
    // prior の注記は朝のカードにだけ出る
    expect(textOf(preRace!)).not.toContain("順位を取得できませんでした");
    expect(textOf(morning!)).toContain("順位を取得できませんでした");
    expect(() => mountAll(tree)).not.toThrow();
    expect(mountAll(tree).texts.some((t) => t.includes(evil))).toBe(true);
    expect(mountAll(tree).tags.filter((t) => ["img", "script"].includes(t))).toEqual([]);
  });

  it("追跡の停止の注記: 文言と「状態を更新」ボタン(クリックは onRetrack)。一覧・レースの両方に出る。無ければ出ない", () => {
    let count = 0;
    const actions: ViewActions = { ...noopActions, onRetrack: () => (count += 1) };
    const list = renderScreen(buildListModel({ route: { date: "20260628", venue: "central", race: null, analysis: null, settings: false }, list: { kind: "ready", races: [] }, board: { kind: "none" }, tracking: "自動更新を止めました" }), actions);
    const race = renderScreen(buildRaceModel(readyInput({ tracking: "自動更新を止めました" })), actions);
    for (const tree of [list, race]) {
      const boxes = byClass(tree, "tracking");
      expect(boxes).toHaveLength(1);
      expect(textOf(boxes[0]!)).toContain("自動更新を止めました");
      const button = byClass(boxes[0]!, "retrack");
      expect(button).toHaveLength(1);
      expect(textOf(button[0]!)).toBe("状態を更新");
      button[0]!.on!.click!();
    }
    expect(count).toBe(2);
    expect(byClass(renderScreen(buildRaceModel(readyInput()), noopActions), "tracking")).toHaveLength(0);
    expect(byClass(renderScreen(buildListModel({ route: { date: "20260628", venue: "central", race: null, analysis: null, settings: false }, list: { kind: "ready", races: [] }, board: { kind: "none" } }), noopActions), "tracking")).toHaveLength(0);
  });
});

/**
 * **`data-*` の契約(Issue #186 段階1 の【記録】→ 段階2で機械的に固定)**: `createMounter` は JSON が同じ木の DOM を触らない。関数(クリック処理)は JSON にならないので、
 * 木が同じでクリック処理だけが違うと古い処理が残る。そこで「クリック処理に引数を渡すボタン」は、その引数を `data-*` にも出す。
 * 引数を取らない処理(更新・状態を更新・日付の入力〈値はイベントから読む〉)は、許可リスト(class)で除外する。
 */
describe("data-* の契約: 引数を渡すクリック処理は、引数を data-* に出している", () => {
  // Issue #189: 設定の「保存」ボタン(settings-save)も、引数を取らない処理。設定の入力欄は引数(項目名)を data-field に出すので、除外しない。
  // Issue #201: プレビューの「入力中の内容を反映」(preview-refresh)も、引数を取らない処理。開閉のボタン(preview-toggle)は引数(押したあとの状態)を data-open-after に出すので、除外しない。
  // Issue #218: 「重みを既定値に戻す」(weights-reset)も、引数を取らない処理。重みの入力欄は通常の設定の入力欄と同じ部品で、引数(項目名)を data-field に出す。
  const NO_ARGUMENT_CLASSES = new Set(["refresh", "retrack", "settings-save", "preview-refresh", "weights-reset"]);
  const hasDataAttr = (n: VNode): boolean => Object.keys(n.attrs ?? {}).some((k) => k.startsWith("data-"));
  const handlers = (tree: VNode): VNode[] => findAll(tree, (n) => n.on?.click !== undefined || n.on?.change !== undefined || n.on?.input !== undefined);
  const exempt = (n: VNode): boolean => String(n.attrs?.["class"] ?? "").split(" ").some((c) => NO_ARGUMENT_CLASSES.has(c)) || (n.tag === "input" && n.attrs?.["type"] === "date");

  const rr = (raceId: string, venueName: string) => ({ raceId, venueName, raceNumber: 1, raceName: "r", courseType: "芝", distance: 1800, entryCount: 16, grade: null, startTime: null }) as const;
  const route = { date: "20260628", venue: "central", race: null, analysis: null, settings: false } as const;
  const trees = (): { name: string; tree: VNode }[] => [
    { name: "一覧(場が 2 つ・閉)", tree: renderScreen(buildListModel({ route, list: { kind: "ready", races: [rr("202602010101", "函館"), rr("202603020211", "福島")] }, board: { kind: "none" }, tracking: "止めました" }), noopActions) },
    { name: "レース画面(カード 2 枚・失敗の注記・追跡の注記つき)", tree: renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("morning", "failed")], prior: null }, tracking: "止めました", runs: new Map([["morning", { kind: "error", message: "x" }]]) })), noopActions) },
    { name: "レース画面(発走前の結果が ready。開閉の見出し)", tree: renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("pre_race", "done", { analysisId: 5 })], prior: null }, result: { kind: "ready", analysis: analysis({ id: 5 }) } })), noopActions) },
    { name: "結果画面(失敗の「更新」)", tree: renderScreen(buildResultModel({ route: { ...route, analysis: 5 }, source: { kind: "error", message: "失敗" } }), noopActions) },
    {
      name: "設定画面(取得済み。入力欄 30 個〈既存 15 + 重み 14〉・保存・再読込・重みを既定値に戻す・プレビューを開いた状態の開閉と反映)",
      tree: renderScreen(buildSettingsModel({ load: { kind: "ready", source: "d1" }, draft: draftFromSettings(DEFAULT_CLOUD_SETTINGS), errors: {}, save: { kind: "idle" }, previewOpen: true, sectionOpen: { llm: true, advanced: true } }), noopActions),
    },
  ];

  it("クリック・変更の処理を持つ要素は、data-* を持つか、引数を取らない許可リスト(更新・状態を更新・日付の入力)のどれか", () => {
    let withData = 0;
    let exemptCount = 0;
    for (const { name, tree } of trees()) {
      expect(handlers(tree).length, `前提: ${name} に処理を持つ要素がある`).toBeGreaterThan(0);
      for (const n of handlers(tree)) {
        if (exempt(n)) {
          exemptCount += 1;
          continue;
        }
        expect(hasDataAttr(n), `${name}: ${n.tag}.${String(n.attrs?.["class"])} に data-* が無い(引数を渡す処理は data-* に出す)`).toBe(true);
        withData += 1;
      }
    }
    // 空振り防止: 場の見出し(2)・起動のボタン(2+2)・結果の開閉の見出し(1)・設定の入力欄(18〈Issue #470 で的中確率の下限、Issue #533 で点数の上限を足した〉+ 重み 15 = 33)・プレビューの開閉(1)が data-* の対象として数えられ、除外も使われている(保存・再読込・重みを既定値に戻す・プレビューの反映を含む)
    expect(withData).toBe(7 + 5 + 34 + 1 + 4 + 2); // 2 = 馬の行の開閉のボタン(Issue #740。分析の馬 2 頭。data-analysis・data-umaban) // 4 = 設定の節の開閉の見出し(Issue #581。data-section) // 5 = 馬ごとの評価の表の列見出しのボタン(Issue #546-2。馬番・3着内率・EV・単勝・複勝下限)。発走前の結果が ready の木に出る
    expect(exemptCount).toBeGreaterThanOrEqual(4 + 2 + 1 + 1);
  });

  it("対照: 検査は、data-* の無いクリック処理(許可リスト外)を拾える(空振りでない)。data-field の無い設定の入力欄も拾う", () => {
    const bad = h("div", {}, [h("button", { class: "run" }, ["x"], { click: () => {} }), h("button", { class: "refresh" }, ["更新"], { click: () => {} })]);
    const offenders = handlers(bad).filter((n) => !exempt(n) && !hasDataAttr(n));
    expect(offenders.map((n) => n.attrs?.["class"])).toEqual(["run"]);
    const noField = h("div", {}, [h("input", { type: "text" }, [], { change: () => {} }), h("button", { class: "settings-save" }, ["保存"], { click: () => {} })]);
    expect(handlers(noField).filter((n) => !exempt(n) && !hasDataAttr(n)).map((n) => n.tag)).toEqual(["input"]); // 保存ボタンだけが除外される
  });
});

function analysis(over: Partial<AnalysisDetail> = {}): AnalysisDetail {
  return {
    id: 7,
    raceId: RACE_ID,
    analyzedAt: "2026-06-28T05:00:00.000Z",
    kaisaiDate: "20260628",
    evEstimated: false,
    model: null,
    llmNote: null,
    llmCalls: null,
    race: { venueName: "福島", raceNumber: 11, raceName: "テストステークス", grade: null, oddsStatus: "result", placeBasis: "top3" },
    horses: [
      { umaban: 1, name: "アルファ", prior: 0.2, adjustedProb: 0.18, placeOddsMin: 1.8, ev: 1.25, isPositive: true, mark: "◎", reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
      { umaban: 2, name: "ブラボー", prior: 0.1, adjustedProb: 0.09, placeOddsMin: null, ev: null, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
    ],
    allocation: null,
    detail: "present",
    ...over,
  };
}
const route = { date: "20260628", venue: "central" as const, race: null, analysis: 7, settings: false };
const resultTree = (a: AnalysisDetail) => renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a) }), noopActions);

describe("結果画面の VNode", () => {
  it("見出し・分析時刻・分析モデル・戻るリンクを出す。モデルが null なら「LLM 未使用(統計のみ)」", () => {
    const tree = resultTree(analysis());
    expect(textOf(tree)).toContain("福島11R テストステークス");
    expect(textOf(tree)).toContain("分析時刻");
    expect(textOf(tree)).toContain("2026-06-28 14:00");
    expect(textOf(tree)).toContain("分析モデル");
    expect(textOf(tree)).toContain("LLM 未使用(統計のみ)");
    // 戻るリンク(先頭)と、パンくずの一覧・日付(Issue #571。前後のレースは一覧のキャッシュが無いので出ない)。リンクはこの 3 つだけ
    expect(hrefs(tree)).toEqual([`#date=20260628&venue=central&race=${RACE_ID}`, "#", "#date=20260628&venue=central"]);
    expect(textOf(resultTree(analysis({ model: "claude-x" })))).toContain("claude-x");
  });

  it("馬の詳しい中身(Issue #765): 表の列にある値(3着内率・複勝オッズ下限・EV・馬名)は詳しい中身に出さず、表の行に出る。EV プラスは表の行(eval-positive・「EVプラス」の文字)と詳しい中身の class(positive)で強調。想定オッズは詳しい中身に残る", () => {
    const tree = resultTree(analysis());
    const cards = byClass(tree, "horse");
    expect(cards).toHaveLength(2);
    const rows = byClass(tree, "eval-row");
    expect(rows).toHaveLength(2); // 前提: 表の行が馬の数
    // 表の行に値が出ている
    expect(textOf(rows[0]!)).toContain("アルファ");
    expect(textOf(rows[0]!)).toContain("20.0%");
    expect(textOf(rows[0]!)).toContain("1.8");
    expect(textOf(rows[0]!)).toContain("1.25");
    expect(textOf(rows[0]!)).toContain("EVプラス");
    expect(textOf(rows[1]!)).not.toContain("EVプラス");
    expect(textOf(rows[1]!)).toContain("-"); // 複勝下限の欠損
    // 詳しい中身には、同じ値の行が無い
    for (const c of cards) for (const s of ["3着内率", "複勝オッズ下限", "EV ", "アルファ", "EVプラス"]) expect(textOf(c), s).not.toContain(s);
    expect(byClass(tree, "positive")).toHaveLength(1);
    // 表に無いもの(想定オッズ)は残る
    expect(textOf(cards[0]!)).toContain("単勝");
    expect(textOf(cards[0]!)).toContain("複勝");
  });

  it("印は mark があるときだけ要素を出す(null の馬に印の要素を出さない)。LLM なし(モデル null)なら「LLM補正後」は画面のどこにも出ない", () => {
    const tree = resultTree(analysis({ model: null }));
    // 印は表の印の列(Issue #765: 詳しい中身の見出しからは外した)。印のある行だけ強調(eval-marked)で、印の無い馬の行に印の要素は無い。
    const marks = byClass(tree, "eval-row").flatMap((r) => findAll(r, (n) => n.tag === "strong" && ["◎", "○", "▲", "△"].includes(textOf(n))));
    expect(marks.map(textOf)).toEqual(["◎"]);
    expect(byClass(tree, "eval-marked")).toHaveLength(1);
    expect(byClass(tree, "mark")).toHaveLength(0);
    expect(textOf(tree)).not.toContain("LLM補正後");
    expect(textOf(tree)).not.toContain("18.0%"); // adjustedProb(0.18。prior の 0.2 と違う値)は、LLM なしでは出さない
  });

  it("detail の注記: present では出さず、missing・none では注記を出す", () => {
    const present = textOf(resultTree(analysis()));
    expect(present).not.toContain("取得できませんでした");
    expect(present).not.toContain("保存されていません");
    expect(textOf(resultTree(analysis({ detail: "missing" })))).toContain("取得できませんでした");
    expect(textOf(resultTree(analysis({ detail: "none" })))).toContain("保存されていません");
  });

  it("配分: 注記・買い目・実効設定を出す。null は専用の文言", () => {
    const allocation = {
      route: "mixed", unavailableReason: null, fallbackReason: null, skipReasonCode: null, bankroll: 10000, perRaceCap: 3000, kellyFraction: 0.25, evThreshold: 1.1,
      includeComboOdds: true, includeWide: true, includeTrio: false, includeQuinella: null, includeExacta: true, includeTrifecta: false, includeBracketQuinella: null, betUnit: 100, oddsStatus: "result",
      bets: [{ betType: "place", comboKey: "01", stake: 300, odds: 1.8, ev: 1.2 }],
    };
    const tree = resultTree(analysis({ allocation }));
    expect(textOf(tree)).toContain("配分の提案");
    const bets = byClass(tree, "bet");
    expect(bets).toHaveLength(1);
    expect(textOf(bets[0]!)).toContain("複勝");
    expect(textOf(bets[0]!)).toContain("300円");
    expect(textOf(tree)).toContain("総資金: 10,000円");
    const none = resultTree(analysis({ allocation: null }));
    expect(textOf(none)).toContain("配分の記録がありません");
    expect(byClass(none, "bet")).toHaveLength(0);
  });

  it("読み込み中は文言、失敗は role=alert と「更新」ボタン(再取得の手段)。内容がある(成功の)画面には「更新」を出さない(R2 の操作回数を無駄に使わない)", () => {
    const loading = renderScreen(buildResultModel({ route, source: { kind: "loading" } }), noopActions);
    expect(textOf(loading)).toContain("読み込み中");
    expect(findAll(loading, (n) => n.tag === "button")).toHaveLength(0);
    let count = 0;
    const failed = renderScreen(buildResultModel({ route, source: { kind: "error", message: "取得できません" } }), { ...noopActions, onRefresh: () => (count += 1) });
    expect(findAll(failed, (n) => n.attrs?.["role"] === "alert").map(textOf)).toEqual(["取得できません"]);
    const buttons = findAll(failed, (n) => n.tag === "button");
    expect(buttons.map(textOf)).toEqual(["更新"]);
    buttons[0]!.on!.click!();
    expect(count).toBe(1);
    // 成功の画面のボタンは、馬ごとの評価の表の列見出し(sort-button。Issue #546-2)だけ。「更新」は無い
    const okButtons = findAll(resultTree(analysis()), (n) => n.tag === "button");
    expect(okButtons.length, "前提: 表の列見出しのボタンがある").toBeGreaterThan(0);
    // Issue #740: 表の馬の行の開閉のボタン(horse-toggle)も、成功の画面にある(「更新」ではない)
    expect(okButtons.every((b) => ["sort-button", "horse-toggle"].includes(String(b.attrs?.["class"])))).toBe(true);
    expect(okButtons.filter((b) => String(b.attrs?.["class"]) === "horse-toggle")).toHaveLength(2);
    expect(okButtons.map(textOf).filter((t) => t.includes("更新"))).toEqual([]);
  });
});

/** Issue #188: 発走前のカードの中の結果。馬ごと・配分の表示は結果画面と共通(`resultSections`)。読み込み中・失敗は開閉に関係なく常に出す。 */
describe("発走前のカードの結果(Issue #188)", () => {
  const ALLOCATION = {
    route: "mixed", unavailableReason: null, fallbackReason: null, skipReasonCode: null, bankroll: 10000, perRaceCap: 3000, kellyFraction: 0.25, evThreshold: 1.1,
    includeComboOdds: true, includeWide: true, includeTrio: false, includeQuinella: null, includeExacta: true, includeTrifecta: false, includeBracketQuinella: null, betUnit: 100, oddsStatus: "result",
    bets: [{ betType: "place", comboKey: "01", stake: 300, odds: 1.8, ev: 1.2 }],
  };
  const doneRows = { kind: "ready", rows: [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })], prior: null } as const;
  const raceTree = (result: ResultSource | undefined, extra: Partial<RaceModelInput> = {}, actions: ViewActions = noopActions) =>
    renderScreen(buildRaceModel(raceInput({ status: doneRows, ...(result === undefined ? {} : { result }), ...extra })), actions);
  const preRaceCard = (tree: VNode): VNode => byClass(tree, "card")[1]!;
  const ready = (a: AnalysisDetail): ResultSource => ({ kind: "ready", analysis: a });

  it("読み込み中は発走前のカードに「読み込み中…」。馬のカードも開閉の見出しも出さない。朝のカードには何も出ない", () => {
    const tree = raceTree({ kind: "loading" });
    expect(textOf(preRaceCard(tree))).toContain("読み込み中…");
    expect(byClass(preRaceCard(tree), "horse")).toHaveLength(0);
    expect(byClass(tree, "result-toggle")).toHaveLength(0);
    expect(byClass(byClass(tree, "card")[0]!, "card-result")).toHaveLength(0);
    expect(textOf(byClass(tree, "card")[0]!)).not.toContain("読み込み中");
  });

  it("失敗は、固定の文言(role=alert)と「更新」での再取得の案内。馬のカードは出さない。開閉の見出しも出さない(失敗を畳みで隠さない)", () => {
    const tree = raceTree({ kind: "error", message: "分析の結果を取得できませんでした" });
    const alerts = findAll(preRaceCard(tree), (n) => n.attrs?.["role"] === "alert");
    expect(alerts).toHaveLength(1);
    expect(textOf(alerts[0]!)).toContain("分析の結果を取得できませんでした");
    expect(textOf(alerts[0]!)).toContain("更新");
    expect(byClass(preRaceCard(tree), "horse")).toHaveLength(0);
    expect(byClass(tree, "result-toggle")).toHaveLength(0);
  });

  it("取得できたら、開閉の見出し(h3 の中のボタン。aria-expanded=true・▾・data-date・data-race)の下に、分析時刻・分析モデル・馬のカード・配分を出す", () => {
    const tree = raceTree(ready(analysis({ id: 7, allocation: ALLOCATION })));
    const card = preRaceCard(tree);
    const toggles = byClass(card, "result-toggle");
    expect(toggles).toHaveLength(1);
    expect(toggles[0]!.tag).toBe("button");
    expect(toggles[0]!.attrs?.["aria-expanded"]).toBe("true");
    expect(toggles[0]!.attrs?.["data-date"]).toBe("20260628");
    expect(toggles[0]!.attrs?.["data-race"]).toBe(RACE_ID);
    expect(textOf(toggles[0]!)).toContain("▾");
    expect(findAll(card, (n) => n.tag === "h3" && byClass(n, "result-toggle").length === 1)).toHaveLength(1);
    expect(textOf(card)).toContain("分析時刻: 2026-06-28 14:00");
    expect(textOf(card)).toContain("分析モデル: LLM 未使用(統計のみ)");
    const horses = byClass(card, "horse");
    expect(horses).toHaveLength(2);
    expect(textOf(byClass(card, "eval-row")[0]!)).toContain("アルファ");
    expect(textOf(byClass(card, "eval-row")[0]!)).toContain("20.0%");
    expect(textOf(byClass(card, "eval-row")[0]!)).toContain("1.8");
    expect(textOf(byClass(card, "eval-row")[0]!)).toContain("1.25");
    expect(textOf(byClass(card, "eval-row")[0]!)).toContain("EVプラス");
    expect(textOf(horses[0]!)).not.toContain("3着内率"); // 表にある値は詳しい中身に出さない(Issue #765)
    expect(byClass(card, "positive")).toHaveLength(1);
    expect(byClass(card, "eval-marked").map((r) => findAll(r, (n) => n.tag === "strong" && textOf(n) === "◎").length)).toEqual([1]); // 印は表の行(Issue #765)
    expect(textOf(card)).not.toContain("LLM補正後");
    expect(byClass(card, "bet")).toHaveLength(1);
    expect(textOf(card)).toContain("配分の提案");
    // 朝のカードには出ない
    expect(byClass(byClass(tree, "card")[0]!, "horse")).toHaveLength(0);
  });

  it("結果は起動のボタンの前(朝のカードの prior と同じ並び)。結果の画面へのリンクは無い", () => {
    const card = preRaceCard(raceTree(ready(analysis({ id: 7 }))));
    const kids = card.children ?? [];
    const indexOf = (cls: string) => kids.findIndex((k) => typeof k !== "string" && (k.attrs?.["class"] ?? "").toString().split(" ").includes(cls));
    expect(indexOf("card-result")).toBeGreaterThan(-1);
    expect(indexOf("run")).toBeGreaterThan(-1);
    expect(indexOf("card-result")).toBeLessThan(indexOf("run"));
    expect(byClass(card, "result-link")).toHaveLength(0);
    expect(findAll(card, (n) => n.tag === "a")).toHaveLength(0);
  });

  it("畳んだとき(resultOpen: false): 見出しは残り aria-expanded=false・▸。馬のカード・配分・分析時刻は描画しない(描画と状態が一致する)", () => {
    const tree = raceTree(ready(analysis({ id: 7, allocation: ALLOCATION })), { resultOpen: false });
    const card = preRaceCard(tree);
    const toggles = byClass(card, "result-toggle");
    expect(toggles).toHaveLength(1);
    expect(toggles[0]!.attrs?.["aria-expanded"]).toBe("false");
    expect(textOf(toggles[0]!)).toContain("▸");
    expect(textOf(toggles[0]!)).not.toContain("▾");
    expect(byClass(card, "horse")).toHaveLength(0);
    expect(byClass(card, "bet")).toHaveLength(0);
    expect(textOf(card)).not.toContain("分析時刻");
    expect(textOf(card)).not.toContain("配分の提案");
  });

  it("開閉のクリックは onToggleResult(開催日, レース, 押したあとの状態)に繋がる。開いているときは false、畳んでいるときは true(引数は data-* と同じ値)", () => {
    const calls: [string, string, boolean][] = [];
    const actions: ViewActions = { ...noopActions, onToggleResult: (date, raceId, open) => void calls.push([date, raceId, open]) };
    for (const resultOpen of [true, false]) {
      const toggle = byClass(raceTree(ready(analysis({ id: 7 })), { resultOpen }, actions), "result-toggle")[0]!;
      toggle.on!.click!();
      expect([toggle.attrs?.["data-date"], toggle.attrs?.["data-race"]]).toEqual(["20260628", RACE_ID]);
    }
    expect(calls).toEqual([
      ["20260628", RACE_ID, false],
      ["20260628", RACE_ID, true],
    ]);
  });

  it("同じ見出し・別のレース(または別の日)は、data-* が違うので木が違う(同じ木なら DOM を触らない描画で、開閉の取り違えを隠さない)", () => {
    const a = JSON.stringify(raceTree(ready(analysis({ id: 7 }))));
    const otherRace = JSON.stringify(
      renderScreen(buildRaceModel({ ...raceInput({ status: { kind: "ready", rows: [{ ...row("pre_race", "done", { analysisId: 7 }), raceId: "202603020212" }], prior: null }, result: ready(analysis({ id: 7 })) }), route: { date: "20260628", venue: "central", race: "202603020212", analysis: null, settings: false } }), noopActions),
    );
    const otherDate = JSON.stringify(
      renderScreen(buildRaceModel({ ...raceInput({ status: doneRows, result: ready(analysis({ id: 7 })) }), route: { date: "20260629", venue: "central", race: RACE_ID, analysis: null, settings: false } }), noopActions),
    );
    expect(a).not.toBe(otherRace);
    expect(a).not.toBe(otherDate);
    expect(otherRace).toContain('"data-race":"202603020212"');
    expect(otherDate).toContain('"data-date":"20260629"');
  });

  it("馬のカード・配分の部分は結果画面と同じ木(共通の `resultSections`。見出しの h2/h3 の違いだけ)。detail の注記・配分なしの注記も同じ", () => {
    const strip = (n: VNode | string): unknown => (typeof n === "string" ? n : { ...n, tag: n.tag === "h2" || n.tag === "h3" ? "h" : n.tag, children: (n.children ?? []).map(strip), on: undefined });
    for (const a of [analysis({ id: 7, allocation: ALLOCATION }), analysis({ id: 7, allocation: null, detail: "missing" }), analysis({ id: 7, evEstimated: true, detail: "none" })]) {
      const screen = resultTree(a);
      const card = preRaceCard(raceTree(ready(a)));
      for (const cls of ["horses", "allocation"]) {
        const inScreen = byClass(screen, cls);
        const inCard = byClass(card, cls);
        expect(inScreen, `前提: 結果画面に ${cls}`).toHaveLength(1);
        expect(inCard, `前提: カードに ${cls}`).toHaveLength(1);
        expect(strip(inCard[0]!)).toEqual(strip(inScreen[0]!));
      }
      // 注記(detail)もカードに出る(結果画面と同じ文)
      const screenNotices = byClass(screen, "notice").map(textOf);
      for (const n of screenNotices) {
        expect(textOf(card)).toContain(n);
      }
    }
    // 対照: detail の注記が実際に出る分析が、上の分析の中にある(空振りでない)
    expect(textOf(preRaceCard(raceTree(ready(analysis({ id: 7, detail: "missing" })))))).toContain("取得できませんでした");
    expect(textOf(preRaceCard(raceTree(ready(analysis({ id: 7, detail: "none" })))))).toContain("保存されていません");
  });

  it("カードの結果の見出し(h3)は、カードの見出し(h2)の下。結果画面の見出し(h2)の階層は変えない", () => {
    const card = preRaceCard(raceTree(ready(analysis({ id: 7 }))));
    expect(findAll(card, (n) => n.tag === "h2").map(textOf)).toEqual(["発走前"]);
    expect(findAll(card, (n) => n.tag === "h3").map(textOf)).toEqual(["▾ 分析の結果", "要約", "印の付いた馬", "3着内率 上位5頭", "馬ごとの評価", "配分の提案(分析時点)"]); // 開閉・要約(#546)・印の付いた馬(#211)・3着内率の上位5頭(#240。既定の分析はモデル null)・馬ごとの評価・配分の提案
    const screen = resultTree(analysis());
    expect(findAll(screen, (n) => n.tag === "h2").map(textOf)).toEqual(["要約", "印の付いた馬", "3着内率 上位5頭", "馬ごとの評価", "配分の提案(分析時点)"]); // 要約(Issue #546)が先頭。Issue #211: 既定の分析は印「◎」の馬がいる
  });
});

describe("XSS: 馬名・レース名・エラー文・モデル名・注記の悪意のある文字列は、テキストノードだけになる(許可リストのアダプタを通る)", () => {
  const PAYLOAD = `<img src=x onerror=alert(1)>"><script>alert(2)</script>`;

  it("レース画面(エラー文・prior の馬名・レース名)", () => {
    const tree = renderScreen(
      buildRaceModel(
        raceInput({
          status: {
            kind: "ready",
            rows: [row("morning", "done", { prior: true }), row("pre_race", "failed", { error: PAYLOAD })],
            prior: { raceName: PAYLOAD, venueName: PAYLOAD, date: null, computedAt: 1, rows: [{ rank: 1, umaban: 1, horseName: PAYLOAD, prior: 0.5 }] },
          },
        }),
      ),
      noopActions,
    );
    const { tags, texts } = mountAll(tree);
    expect(tags.filter((t) => ["img", "script", "svg", "iframe", "style"].includes(t))).toEqual([]);
    expect(texts.filter((t) => t.includes("<img")).length).toBeGreaterThanOrEqual(3); // 悪意の文字列は、そのまま(解釈されず)テキストに入っている
  });

  it("レース画面の発走前のカードの結果(馬名・印・モデル名)", () => {
    const a = analysis({
      id: 7,
      model: PAYLOAD,
      horses: [{ umaban: 1, name: PAYLOAD, prior: 0.2, adjustedProb: 0.2, placeOddsMin: 1.8, ev: 1.2, isPositive: true, mark: PAYLOAD, reason: PAYLOAD, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null }],
    });
    const tree = renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("pre_race", "done", { analysisId: 7 })], prior: null }, result: { kind: "ready", analysis: a } })), noopActions);
    expect(byClass(tree, "horse")).toHaveLength(1); // 前提: カードの中に馬が出ている
    const { tags, texts } = mountAll(tree);
    expect(tags.filter((t) => ["img", "script", "svg", "iframe", "style"].includes(t))).toEqual([]);
    expect(texts.filter((t) => t.includes("<img")).length).toBeGreaterThanOrEqual(3); // 馬名・印・モデル名
  });

  it("結果画面(馬名・レース名・モデル名・印)", () => {
    const a = analysis({
      model: PAYLOAD,
      race: { venueName: PAYLOAD, raceNumber: 11, raceName: PAYLOAD, grade: null, oddsStatus: PAYLOAD, placeBasis: "top3" },
      horses: [{ umaban: 1, name: PAYLOAD, prior: 0.2, adjustedProb: 0.2, placeOddsMin: 1.8, ev: 1.2, isPositive: true, mark: PAYLOAD, reason: PAYLOAD, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null }],
    });
    const { tags, texts } = mountAll(resultTree(a));
    expect(tags.filter((t) => ["img", "script", "svg", "iframe", "style"].includes(t))).toEqual([]);
    expect(texts.filter((t) => t.includes("<img")).length).toBeGreaterThanOrEqual(4);
  });

  it("href は # で始まるハッシュだけ(レース画面・結果画面のすべてのリンクが、許可リストを通る)", () => {
    const race = renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("pre_race", "done", { analysisId: 3 })], prior: null }, past: { kind: "ready", analyses: [{ id: 1, analyzedAt: "2026-06-28T05:00:00Z", evEstimated: false, model: null }] } })), noopActions);
    for (const href of [...hrefs(race), ...hrefs(resultTree(analysis()))]) {
      expect(href.startsWith("#"), href).toBe(true);
    }
    // 戻る・過去の分析(Issue #188 で、発走前の完了のリンク「結果を見る」を廃止したぶん 1 つ減った)
    expect(hrefs(race).length).toBeGreaterThanOrEqual(2);
    expect(() => mountAll(race)).not.toThrow();
    expect(() => mountAll(resultTree(analysis()))).not.toThrow();
  });
});

/** Issue #187: 一覧の場ごとの見出し(開閉のボタン)。開閉・aria-expanded・要約の表示と、閉じた場の行を描画しないこと。 */
describe("一覧の場の見出し(開閉ボタン)", () => {
  const rr = (raceId: string, venueName: string, over: Record<string, unknown> = {}) =>
    ({ raceId, venueName, raceNumber: Number(raceId.slice(-2)), raceName: `レース${raceId.slice(-2)}`, courseType: "芝", distance: 1800, entryCount: 16, grade: null, startTime: null, ...over }) as const;
  const FUKU = [rr("202603020211", "福島"), rr("202603020212", "福島")];
  const HAKO = [rr("202602010101", "函館"), rr("202602010102", "函館")];
  const brow = (raceId: string, mode: "morning" | "pre_race", status: "queued" | "fetched" | "done" | "failed") =>
    ({ raceId, mode, status, attempts: 0, error: null, queuedAt: 1, updatedAt: 2, prior: false, analysisId: null }) as const;
  const listInput = (over: Partial<ListModelInput> = {}): ListModelInput => ({
    route: { date: "20260628", venue: "central", race: null, analysis: null, settings: false },
    list: { kind: "ready", races: [...FUKU, ...HAKO] },
    board: { kind: "none" },
    ...over,
  });
  const toggles = (tree: VNode): VNode[] => byClass(tree, "venue-toggle");
  const raceLinks = (tree: VNode): VNode[] => byClass(tree, "race");

  it("見出しは h2 の中のボタン。aria-expanded は開閉の実際の状態と一致し、開閉が文字(▾/▸)でも分かる", () => {
    const keysAll = buildListModel(listInput()).groups.map((g) => g.key);
    const tree = renderScreen(buildListModel(listInput({ choices: new Map([[keysAll[1]!, true]]) })), noopActions);
    const buttons = toggles(tree);
    expect(buttons).toHaveLength(2);
    expect(buttons.every((b) => b.tag === "button")).toBe(true);
    // 函館(閉)・福島(開)の順
    expect(buttons.map((b) => b.attrs?.["aria-expanded"])).toEqual(["false", "true"]);
    expect(textOf(buttons[0]!)).toContain("▸");
    expect(textOf(buttons[0]!)).not.toContain("▾");
    expect(textOf(buttons[1]!)).toContain("▾");
    expect(textOf(buttons[1]!)).not.toContain("▸");
    // 見出し(h2)の中にある
    const headings = findAll(tree, (n) => n.tag === "h2" && byClass(n, "venue-toggle").length === 1);
    expect(headings).toHaveLength(2);
  });

  it("Issue #236: 開いた場の行に、発走予定時刻が見える。時刻なしの行には出ない", () => {
    const races = [rr("202603020211", "福島", { startTime: "15:40" }), rr("202603020212", "福島", { startTime: null })];
    const tree = renderScreen(buildListModel(listInput({ list: { kind: "ready", races } })), noopActions);
    const links = raceLinks(tree);
    expect(links).toHaveLength(2); // 前提: 場が 1 つなので開いている
    expect(textOf(links[0]!)).toContain("15:40 発走・芝 1800m・16頭");
    expect(textOf(links[1]!)).toContain("芝 1800m・16頭");
    expect(textOf(links[1]!)).not.toContain("発走");
  });

  it("閉じた場のレースの行(a.race と ul.races)は描画しない。開いた場の行だけが出る", () => {
    const keys = buildListModel(listInput()).groups.map((g) => g.key);
    const allClosed = renderScreen(buildListModel(listInput()), noopActions);
    expect(raceLinks(allClosed)).toHaveLength(0);
    expect(byClass(allClosed, "races")).toHaveLength(0);
    const oneOpen = renderScreen(buildListModel(listInput({ choices: new Map([[keys[1]!, true]]) })), noopActions);
    expect(raceLinks(oneOpen)).toHaveLength(2);
    expect(raceLinks(oneOpen).map((a) => a.attrs?.["href"])).toEqual(["#date=20260628&venue=central&race=202603020211", "#date=20260628&venue=central&race=202603020212"]);
    expect(byClass(oneOpen, "races")).toHaveLength(1);
  });

  // Issue #186(ユーザーの依頼 2026-10-07): 見出しからレース数(`12R`)を外した。旧版の「場名・レース数が出る」(`toContain("2R")`)は意図して置き換える。
  it("見出しの文字は「▸/▾ 場名」だけ(板が無いとき)。レース数(数字+R)は出さない。閉じていても場名は出る", () => {
    const tree = renderScreen(buildListModel(listInput()), noopActions);
    // 前提: 函館・福島の 2 つの見出し(どちらもレースが 2 つある=旧版ならどちらも「2R」が付いた)
    expect(toggles(tree)).toHaveLength(2);
    expect(toggles(tree).map(textOf)).toEqual(["▸ 函館", "▸ 福島"]);
    const keys = buildListModel(listInput()).groups.map((g) => g.key);
    const open = renderScreen(buildListModel(listInput({ choices: new Map([[keys[1]!, true]]) })), noopActions);
    expect(toggles(open).map(textOf)).toEqual(["▸ 函館", "▾ 福島"]);
    for (const text of [...toggles(tree), ...toggles(open)].map(textOf)) {
      expect(text).not.toMatch(/[0-9]+R/);
    }
  });

  it("要約があっても、見出しは「▸ 場名・実行中 n・失敗 m」(数字+R を挟まない。0 の項目は出さない)", () => {
    const board = [brow("202603020211", "morning", "queued"), brow("202603020212", "pre_race", "fetched"), brow("202603020212", "morning", "failed"), brow("202602010101", "morning", "done")];
    const closed = toggles(renderScreen(buildListModel(listInput({ board: { kind: "ready", rows: board } })), noopActions)).map(textOf);
    expect(closed).toEqual(["▸ 函館", "▸ 福島・実行中 2・失敗 1"]);
    const only = (rows: ReturnType<typeof brow>[]) => toggles(renderScreen(buildListModel(listInput({ board: { kind: "ready", rows } })), noopActions)).map(textOf)[1];
    expect(only([brow("202603020211", "morning", "failed")])).toBe("▸ 福島・失敗 1");
    expect(only([brow("202603020211", "morning", "queued")])).toBe("▸ 福島・実行中 1");
    for (const text of closed) {
      expect(text).not.toMatch(/[0-9]+R/);
    }
  });

  it("要約: 実行中・失敗の数を見出しに出す。0 の項目は出さない。板が無ければ要約を出さない", () => {
    const board = [brow("202603020211", "morning", "queued"), brow("202603020212", "pre_race", "fetched"), brow("202603020212", "morning", "failed"), brow("202602010101", "morning", "done")];
    const tree = renderScreen(buildListModel(listInput({ board: { kind: "ready", rows: board } })), noopActions);
    const [hako, fuku] = toggles(tree).map(textOf);
    // 函館: 完了だけ → 実行中・失敗とも 0 で、どちらの語も出ない
    expect(hako).not.toContain("実行中");
    expect(hako).not.toContain("失敗");
    // 福島: 2 レースとも実行中(1 つは失敗も)。失敗 1
    expect(fuku).toContain("実行中 2");
    expect(fuku).toContain("失敗 1");
    const noBoard = toggles(renderScreen(buildListModel(listInput()), noopActions)).map(textOf);
    expect(noBoard.join(" ")).not.toContain("実行中");
    expect(noBoard.join(" ")).not.toContain("失敗");
  });

  it("失敗だけ・実行中だけのとき、出すのはその語だけ", () => {
    const failedOnly = toggles(renderScreen(buildListModel(listInput({ board: { kind: "ready", rows: [brow("202603020211", "morning", "failed")] } })), noopActions)).map(textOf);
    expect(failedOnly[1]).toContain("失敗 1");
    expect(failedOnly[1]).not.toContain("実行中");
    const runningOnly = toggles(renderScreen(buildListModel(listInput({ board: { kind: "ready", rows: [brow("202603020211", "morning", "queued")] } })), noopActions)).map(textOf);
    expect(runningOnly[1]).toContain("実行中 1");
    expect(runningOnly[1]).not.toContain("失敗");
  });

  // Issue #186 段階1: 「同じ木なら DOM を触らない」(createMounter)では、JSON にならない関数(クリック処理)が古いまま残りうる。
  // そこで、クリック処理に渡す引数は必ず data-* にも出す(= 引数が違えば木が違う)。
  it("見出しのボタンは、クリックで onToggleGroup に渡すキーと同じ値を data-key に持つ(同じ木なら DOM を触らない描画で、古い処理が残らないため)", () => {
    const calls: string[] = [];
    const actions: ViewActions = { ...noopActions, onToggleGroup: (key) => void calls.push(key) };
    const model = buildListModel(listInput());
    const buttons = toggles(renderScreen(model, actions));
    expect(buttons).toHaveLength(2); // 前提: 2 つの見出し
    expect(model.groups.map((g) => g.key)).toEqual(["函館#0", "福島#0"]); // 前提: キーは「場名#出現順」(値そのものを固定)
    for (const b of buttons) {
      b.on!.click!();
    }
    expect(calls).toHaveLength(2);
    expect(buttons.map((b) => b.attrs?.["data-key"])).toEqual(calls);
  });

  it("同じ場名が離れて 2 組できても(見出しの文字は同じ)、data-key が違うので木が違う(開閉の取り違えを、描画のスキップに隠さない)", () => {
    const rows = [rr("202601010101", "福島"), rr("202602010101", "函館"), rr("202603010101", "福島")];
    const model = buildListModel(listInput({ list: { kind: "ready", races: rows } }));
    expect(model.groups.map((g) => g.name)).toEqual(["福島", "函館", "福島"]); // 前提: 離れた同名が 2 組
    const tree = renderScreen(model, noopActions);
    const texts = toggles(tree).map(textOf);
    expect(texts[0]).toBe(texts[2]); // 前提: 見出しの文字は同じ
    const dataKeys = toggles(tree).map((b) => b.attrs?.["data-key"]);
    expect(new Set(dataKeys).size).toBe(3);
    // 「文字が同じ 2 つのボタン」の木は、data-key の違いだけで JSON が異なる
    const [a, , c] = toggles(tree);
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(c));
  });

  // Issue #186 段階1(#184 の【記録】1・3): 板の取得中は「更新」を押せない/板だけが失敗したら、そのことが分かる注記を出す。
  it("板だけを取得中(一覧は取得済み)でも「更新」は disabled で「読み込み中…」。取得中でなければ押せる", () => {
    const refresh = (tree: VNode) => findAll(tree, (n) => n.tag === "button" && n.attrs?.["class"] === "refresh")[0]!;
    const idle = refresh(renderScreen(buildListModel(listInput()), noopActions));
    expect(textOf(idle)).toBe("更新"); // 前提: 取得中でなければ「更新」で押せる
    expect(idle.attrs?.["disabled"]).toBe(false);
    const boardLoading = refresh(renderScreen(buildListModel(listInput({ boardLoading: true })), noopActions));
    expect(textOf(boardLoading)).toBe("読み込み中…");
    expect(boardLoading.attrs?.["disabled"]).toBe(true);
  });

  it("板の取得に失敗したときは、「実行状態(バッジ)を取得できない」ことを示す注記が出る。一覧のレースは出たまま。板が取れているときは出ない", () => {
    const notices = (tree: VNode) => byClass(tree, "notice").map(textOf);
    const failed = renderScreen(buildListModel(listInput({ board: { kind: "error", message: "通信に失敗しました。" } })), noopActions);
    expect(raceLinks(failed)).toHaveLength(0); // 既定は全部閉(前提: 一覧は描画されている=見出しが 2 つある)
    expect(toggles(failed)).toHaveLength(2);
    expect(notices(failed)).toHaveLength(1);
    expect(notices(failed)[0]).toContain("実行状態");
    expect(notices(failed)[0]).toContain("通信に失敗しました。");
    expect(notices(renderScreen(buildListModel(listInput({ board: { kind: "ready", rows: [] } })), noopActions))).toEqual([]);
    expect(notices(renderScreen(buildListModel(listInput()), noopActions))).toEqual([]);
  });

  it("タップは onToggleGroup(その場のキー, 反転した次の値)に繋がる(閉→開・開→閉)", () => {
    const calls: [string, boolean][] = [];
    const actions: ViewActions = { ...noopActions, onToggleGroup: (key, open) => void calls.push([key, open]) };
    const model = buildListModel(listInput());
    const closed = renderScreen(model, actions);
    toggles(closed)[1]!.on!.click!();
    expect(calls).toEqual([[model.groups[1]!.key, true]]);
    const open = renderScreen(buildListModel(listInput({ choices: new Map([[model.groups[0]!.key, true]]) })), actions);
    toggles(open)[0]!.on!.click!();
    expect(calls[1]).toEqual([model.groups[0]!.key, false]);
  });

  it("外から来た会場名は、見出しのボタンの中でもテキストノードだけ(許可リストの要素・属性で組み立てられる)", () => {
    const evil = `<img src=x onerror=alert(1)>`;
    const tree = renderScreen(buildListModel(listInput({ list: { kind: "ready", races: [rr("202603020211", evil), rr("202602010101", "函館")] } })), noopActions);
    const { tags, texts } = mountAll(tree);
    expect(tags.filter((t) => ["img", "script", "iframe", "style", "details", "summary"].includes(t))).toEqual([]);
    expect(texts.some((t) => t.includes(evil))).toBe(true);
    expect(tags).toContain("button");
  });
});

/**
 * Issue #191: カードの説明の VNode。各カードに `p.card-desc` が1つ。子は文字列1つ(アダプタがテキストノードにする=HTML として解釈されない)。
 */
describe("カードの説明の VNode(Issue #191)", () => {
  const sections = (tree: VNode): VNode[] => findAll(tree, (n) => n.tag === "section" && String(n.attrs?.["class"]) === "card");

  const cases: readonly [string, Parameters<typeof raceInput>[0]][] = [
    ["未実行", {}],
    ["実行中・失敗の注記つき", { status: { kind: "ready", rows: [row("morning", "failed", { error: "取得失敗" }), row("pre_race", "queued")], prior: null }, runs: new Map([["morning", { kind: "error", message: "x" }]]) }],
    ["発走前の結果つき", { status: { kind: "ready", rows: [row("pre_race", "done", { analysisId: 5 })], prior: null }, result: { kind: "ready", analysis: analysis({ id: 5 }) } }],
  ];
  for (const [name, over] of cases) {
    it(`${name}: カードごとに p.card-desc が1つあり、子はテキスト(文字列)1つだけ`, () => {
      const tree = renderScreen(buildRaceModel(raceInput(over)), noopActions);
      const cardNodes = sections(tree);
      expect(cardNodes, "前提: カードが 2 枚").toHaveLength(2);
      for (const card of cardNodes) {
        const descs = byClass(card, "card-desc");
        expect(descs).toHaveLength(1);
        expect(descs[0]!.tag).toBe("p");
        expect(descs[0]!.children).toHaveLength(1);
        expect(typeof descs[0]!.children![0]).toBe("string");
        expect((descs[0]!.children![0] as string).length).toBeGreaterThan(0);
      }
      // 朝のカードと発走前のカードで、説明が違う(取り違えない)
      const texts = cardNodes.map((c) => textOf(byClass(c, "card-desc")[0]!));
      expect(texts[0]).not.toBe(texts[1]);
    });
  }

  it("画面に出る説明の取り違えを検出する: 見出し「事前分析」のカードの説明は戦績に、「発走前」のカードの説明は LLM に触れる(逆に引くと赤)", () => {
    const tree = renderScreen(buildRaceModel(raceInput()), noopActions);
    const byTitle = (title: string): VNode => sections(tree).find((c) => (c.children ?? []).some((k) => typeof k !== "string" && k.tag === "h2" && textOf(k) === title))!;
    const morning = textOf(byClass(byTitle("事前分析"), "card-desc")[0]!);
    const preRace = textOf(byClass(byTitle("発走前"), "card-desc")[0]!);
    expect(morning).toContain("戦績");
    expect(morning).not.toContain("LLM");
    expect(preRace).toContain("LLM");
    expect(preRace).not.toContain("戦績");
  });

  it("説明は見出し(h2)の後・起動のボタンの前に出る(カードの中の並び)", () => {
    const tree = renderScreen(buildRaceModel(raceInput()), noopActions);
    for (const card of sections(tree)) {
      const kids = card.children ?? [];
      const at = (pred: (n: VNode) => boolean) => kids.findIndex((k) => typeof k !== "string" && pred(k));
      const h2 = at((n) => n.tag === "h2");
      const desc = at((n) => String(n.attrs?.["class"]) === "card-desc");
      const button = at((n) => n.tag === "button");
      expect(h2).toBeGreaterThanOrEqual(0);
      expect(desc).toBeGreaterThan(h2);
      expect(button).toBeGreaterThan(desc);
    }
  });

  it("状態を取得できていないときは、カードも説明も出ない", () => {
    expect(byClass(renderScreen(buildRaceModel(raceInput({ status: { kind: "loading" } })), noopActions), "card-desc")).toHaveLength(0);
  });
});

/**
 * Issue #195: LLM の結果の表示。結果画面(`#analysis=<id>`)と発走前のカードの中(`resultSections` を共有)の**両方**で同じ表示になること。
 * 補正後の3着内率・根拠は LLM が効いたとき(モデル ID があるとき)だけ。理由(`llmNote`)はモデルの有無に関係なく、null でなければ出す。
 */
describe("LLM の結果の表示(Issue #195。結果画面とカードの中の両方)", () => {
  const NO_KEY = "LLM の API キーが未登録のため、LLM を使わず統計のみで分析しました";
  const MARKS = "印の制約違反のため、印は付けていません(3着内率の補正は反映しています)";
  const llmHorses: AnalysisDetail["horses"] = [
    { umaban: 1, name: "アルファ", prior: 0.2, adjustedProb: 0.25, placeOddsMin: 1.8, ev: 1.35, isPositive: true, mark: "◎", reason: "調教の動きが良い", highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
    { umaban: 2, name: "ブラボー", prior: 0.1, adjustedProb: 0.09, placeOddsMin: 3, ev: 0.27, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
  ];
  const noLlmHorses: AnalysisDetail["horses"] = [
    { umaban: 1, name: "アルファ", prior: 0.2, adjustedProb: 0.2, placeOddsMin: 1.8, ev: 0.36, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
  ];
  const cardTree = (a: AnalysisDetail): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a } })), noopActions);
  };
  const screens: readonly [string, (a: AnalysisDetail) => VNode][] = [
    ["結果画面", resultTree],
    ["発走前のカードの中", cardTree],
  ];

  for (const [name, tree] of screens) {
    describe(name, () => {
      it("LLM が効いたとき: 「3着内率」と「LLM補正後」は表の行に両方出て、詳しい中身には出ない。根拠の行(根拠のある馬だけ)は詳しい中身に出る。モデル ID を出す(Issue #765)", () => {
        const t = tree(analysis({ model: "claude-sonnet-x", horses: llmHorses }));
        const cards = byClass(t, "horse");
        const rows = byClass(t, "eval-row");
        expect(cards).toHaveLength(2);
        expect(rows).toHaveLength(2);
        expect(textOf(rows[0]!)).toContain("20.0%");
        expect(textOf(rows[0]!)).toContain("25.0%");
        expect(textOf(cards[0]!)).not.toContain("LLM補正後 25.0%");
        expect(textOf(cards[0]!)).not.toContain("3着内率");
        expect(byClass(cards[0]!, "horse-reason").map(textOf)).toEqual(["根拠 調教の動きが良い"]);
        expect(textOf(rows[1]!)).toContain("10.0%");
        expect(textOf(rows[1]!)).toContain("9.0%");
        expect(byClass(cards[1]!, "horse-reason")).toHaveLength(0); // 根拠が null の馬は、根拠の行を出さない
        expect(textOf(t)).toContain("分析モデル: claude-sonnet-x");
        expect(textOf(t)).not.toContain("LLM 未使用");
      });

      it("Issue #312・#765: LLM が効いたとき、詳しい中身に統計モデル(3着内率)からの変化量の行を出す(「補正の差 (統計比 +5.0pt)」。補正後の値そのものは表にあるので出さない。下がれば -、差が丸めて 0 なら ±0.0pt)。LLM なしでは出ない", () => {
        const t = tree(analysis({ model: "claude-sonnet-x", horses: [...llmHorses, { ...llmHorses[1]!, umaban: 3, prior: 0.1, adjustedProb: 0.1 }] }));
        const lines = (cardIndex: number) => byClass(byClass(t, "horse")[cardIndex]!, "horse-line").map(rawTextOf).filter((x) => x.startsWith("補正の差"));
        expect(byClass(t, "horse")).toHaveLength(3);
        expect(lines(0)).toEqual(["補正の差 (統計比 +5.0pt)"]);
        expect(lines(1)).toEqual(["補正の差 (統計比 -1.0pt)"]);
        expect(lines(2)).toEqual(["補正の差 (統計比 ±0.0pt)"]);
        const adjustedCells = (i: number) => textOf(byClass(t, "eval-row")[i]!);
        expect(adjustedCells(0)).toContain("25.0%"); // 補正後の値そのものは表の行にある
        expect(byClass(t, "horse").every((c) => !textOf(c).includes("LLM補正後"))).toBe(true);
        const none = tree(analysis({ model: null, horses: llmHorses }));
        expect(byClass(none, "horse")).toHaveLength(2); // 前提: 馬のカードは出ている
        expect(textOf(none)).not.toContain("統計比");
        expect(textOf(none)).not.toContain("pt)");
      });

      it("LLM なし(モデル null): 「LLM補正後」の行・根拠の行は、データに値があっても出ない。3着内率とモデル欄「LLM 未使用(統計のみ)」は出る", () => {
        const t = tree(analysis({ model: null, horses: [{ ...llmHorses[0]!, isPositive: false }, llmHorses[1]!] }));
        expect(llmHorses[0]!.adjustedProb, "前提: 補正後が prior と違う").not.toBe(llmHorses[0]!.prior);
        expect(byClass(t, "horse")).toHaveLength(2);
        expect(textOf(t)).not.toContain("LLM補正後");
        expect(textOf(t)).not.toContain("25.0%");
        expect(byClass(t, "horse-reason")).toHaveLength(0);
        expect(textOf(t)).not.toContain("調教の動きが良い");
        expect(textOf(byClass(t, "eval-row")[0]!)).toContain("20.0%"); // 3着内率は表の行にある
        expect(textOf(t)).toContain("分析モデル: LLM 未使用(統計のみ)");
      });

      it("理由(llmNote): LLM なし+理由、LLM あり+理由(印の制約違反)のどちらでも出る。理由なし(過去の分析・問題なく効いた)では注記の要素が出ない", () => {
        const noKey = byClass(tree(analysis({ model: null, llmNote: NO_KEY, horses: noLlmHorses })), "llm-note");
        expect(noKey.map(textOf)).toEqual([NO_KEY]);
        const marks = byClass(tree(analysis({ model: "claude-x", llmNote: MARKS, horses: llmHorses })), "llm-note");
        expect(marks.map(textOf)).toEqual([MARKS]);
        expect(byClass(tree(analysis({ model: null, llmNote: null, horses: noLlmHorses })), "llm-note")).toHaveLength(0);
        expect(byClass(tree(analysis({ model: "claude-x", llmNote: null, horses: llmHorses })), "llm-note")).toHaveLength(0);
      });

      it("理由の注記は「分析モデル」の行のあと、馬一覧の前にある(モデル欄の近く)", () => {
        const t = tree(analysis({ model: null, llmNote: NO_KEY, horses: noLlmHorses }));
        const all = textOf(t);
        expect(all.indexOf("分析モデル")).toBeGreaterThan(-1);
        expect(all.indexOf(NO_KEY)).toBeGreaterThan(all.indexOf("分析モデル"));
        expect(all.indexOf(NO_KEY)).toBeLessThan(all.indexOf("馬ごとの評価"));
      });

      it("印の凡例: 印が1頭でもあるときだけ、「印の付いた馬」の見出しの下に exe の凡例(MARK_LEGEND)を1行出す(馬ごとの評価の中には出さない)。印が無ければ出さない", () => {
        const withMark = byClass(tree(analysis({ model: "claude-x", horses: llmHorses })), "mark-legend");
        expect(withMark.map(textOf)).toEqual([MARK_LEGEND]);
        expect(byClass(byClass(tree(analysis({ model: "claude-x", horses: llmHorses })), "marked-horses")[0]!, "mark-legend")).toHaveLength(1);
        expect(byClass(tree(analysis({ model: "claude-x", horses: [llmHorses[1]!] })), "mark-legend")).toHaveLength(0);
      });

      it("悪意のある文字列(根拠・理由)は、解釈されずテキストになる(script・img などの要素を作らない)", () => {
        const PAYLOAD = "<img src=x onerror=alert(1)>";
        const a = analysis({ model: "claude-x", llmNote: PAYLOAD, horses: [{ ...llmHorses[0]!, reason: PAYLOAD }] });
        const { tags, texts } = mountAll(tree(a));
        expect(tags.filter((t) => ["img", "script", "svg", "iframe", "style"].includes(t))).toEqual([]);
        expect(texts.filter((t) => t.includes("<img")).length).toBeGreaterThanOrEqual(2); // 根拠・理由(モデル名なし。馬名は通常の文字)
      });
    });
  }
});

/**
 * Issue #198: 馬ごとの強調材料・懸念事項と、LLM の所要時間・usage。結果画面と発走前のカードの中(`resultSections`・`resultMeta` を共有)の**両方**で同じ表示になること。
 *  - 強調材料・懸念事項は、根拠の行の下。ラベルと箇条書き(`ul`/`li`)。LLM が効いたとき(モデル ID があるとき)だけ。空ならその塊ごと出さない
 *  - 所要時間・usage は、「分析モデル」の行の下(要約の1行。警告は該当するときだけ別の行)。理由(`llmNote`)より上
 *  - 外から来た文字列は、テキストノードだけ(要素を作らない)
 */
describe("強調材料・懸念事項・LLM の usage の表示(Issue #198。結果画面とカードの中の両方)", () => {
  const POINT_HORSES: AnalysisDetail["horses"] = [
    { umaban: 1, name: "アルファ", prior: 0.2, adjustedProb: 0.25, placeOddsMin: 1.8, ev: 1.35, isPositive: true, mark: "◎", reason: "調教の動きが良い", highlights: ["追い切り好時計", "内枠有利"], concerns: ["距離延長"], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
    { umaban: 2, name: "ブラボー", prior: 0.1, adjustedProb: 0.09, placeOddsMin: 3, ev: 0.27, isPositive: false, mark: null, reason: "特筆なし", highlights: [], concerns: ["外枠", "休み明け"], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
    { umaban: 3, name: "チャーリー", prior: 0.1, adjustedProb: 0.1, placeOddsMin: 4, ev: 0.4, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
  ];
  const CALL = { ok: true, ms: 41_234, inputTokens: 15_001, outputTokens: 6_020, stopReason: "end_turn", model: "claude-sonnet-5-5", replayed: false, error: null } as const;
  const cardTree = (a: AnalysisDetail): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a } })), noopActions);
  };
  const screens: readonly [string, (a: AnalysisDetail) => VNode][] = [
    ["結果画面", resultTree],
    ["発走前のカードの中", cardTree],
  ];

  for (const [name, tree] of screens) {
    describe(name, () => {
      it("LLM が効いたとき: 根拠の行の下に、強調材料・懸念事項のラベルと箇条書き(ul > li)。順序のまま。取り違えない", () => {
        const cards = byClass(tree(analysis({ model: "claude-x", horses: POINT_HORSES })), "horse");
        expect(cards).toHaveLength(3);
        const first = cards[0]!;
        const highlights = byClass(first, "highlights");
        const concerns = byClass(first, "concerns");
        expect(highlights).toHaveLength(1);
        expect(concerns).toHaveLength(1);
        expect(byClass(highlights[0]!, "points-label").map(textOf)).toEqual(["強調材料"]);
        expect(byClass(concerns[0]!, "points-label").map(textOf)).toEqual(["懸念事項"]);
        // ul の直下が li(項目ごとに1つ。順序のまま)
        const hUl = findAll(highlights[0]!, (n) => n.tag === "ul");
        expect(hUl).toHaveLength(1);
        expect(hUl[0]!.children!.map((c) => (typeof c === "string" ? "text" : c.tag))).toEqual(["li", "li"]);
        expect(hUl[0]!.children!.map(textOf)).toEqual(["追い切り好時計", "内枠有利"]);
        const cUl = findAll(concerns[0]!, (n) => n.tag === "ul");
        expect(cUl[0]!.children!.map(textOf)).toEqual(["距離延長"]);
        // 根拠の行より下(馬のカードの中の並び)
        const text = textOf(first);
        expect(text.indexOf("根拠 調教の動きが良い")).toBeGreaterThan(-1);
        expect(text.indexOf("強調材料")).toBeGreaterThan(text.indexOf("根拠 調教の動きが良い"));
        expect(text.indexOf("懸念事項")).toBeGreaterThan(text.indexOf("強調材料"));
      });

      it("片方だけ空の馬は、空でない側だけ出す。両方空の馬は、塊を一切出さない(ラベルも出ない)", () => {
        const cards = byClass(tree(analysis({ model: "claude-x", horses: POINT_HORSES })), "horse");
        expect(byClass(cards[1]!, "highlights")).toHaveLength(0);
        expect(byClass(cards[1]!, "concerns")).toHaveLength(1);
        expect(textOf(cards[1]!)).not.toContain("強調材料");
        expect(findAll(cards[1]!, (n) => n.tag === "ul")[0]!.children!.map(textOf)).toEqual(["外枠", "休み明け"]);
        expect(byClass(cards[2]!, "horse-points")).toHaveLength(0);
        expect(textOf(cards[2]!)).not.toMatch(/強調材料|懸念事項/);
        expect(findAll(cards[2]!, (n) => n.tag === "ul")).toHaveLength(0);
      });

      it("LLM なし(モデル null)では、データに項目があっても塊は出ない(ラベルも項目の文字も)", () => {
        const t = tree(analysis({ model: null, horses: POINT_HORSES }));
        expect(POINT_HORSES[0]!.highlights.length, "前提: データに項目がある").toBeGreaterThan(0);
        expect(byClass(t, "horse")).toHaveLength(3);
        expect(byClass(t, "horse-points")).toHaveLength(0);
        expect(textOf(t)).not.toMatch(/強調材料|懸念事項|追い切り好時計|距離延長|外枠/);
      });

      it("悪意のある文字列(強調材料・懸念事項)は、解釈されずテキストになる(要素を作らない)", () => {
        const PAYLOAD = "<img src=x onerror=alert(1)>";
        const horses: AnalysisDetail["horses"] = [{ ...POINT_HORSES[0]!, highlights: [PAYLOAD], concerns: [PAYLOAD], winProb: null, fairWinOdds: null, winOdds: null }];
        const t = tree(analysis({ model: "claude-x", horses }));
        expect(byClass(t, "horse-points")).toHaveLength(2); // 前提: 塊が出ている
        const { tags, texts } = mountAll(t);
        expect(tags.filter((x) => ["img", "script", "svg", "iframe", "style"].includes(x))).toEqual([]);
        expect(texts.filter((x) => x === PAYLOAD)).toHaveLength(2);
      });

      it("LLM の usage: 記録があれば、分析モデルの行の下・理由の注記の上に、要約の1行。馬一覧より前", () => {
        const NOTE = "印の制約違反のため、印は付けていません(3着内率の補正は反映しています)";
        const t = tree(analysis({ model: "claude-x", llmNote: NOTE, llmCalls: [CALL], horses: POINT_HORSES }));
        const usage = byClass(t, "llm-usage");
        expect(usage.map(textOf)).toEqual(["LLM の呼び出し: 1回・41秒・入力 15,001・出力(思考を含む) 6,020 トークン"]);
        expect(byClass(t, "llm-usage-warn")).toHaveLength(0); // 警告なし(問題のない1回)
        const all = textOf(t);
        expect(all.indexOf("分析モデル")).toBeGreaterThan(-1);
        expect(all.indexOf("LLM の呼び出し: 1回")).toBeGreaterThan(all.indexOf("分析モデル"));
        expect(all.indexOf(NOTE)).toBeGreaterThan(all.indexOf("LLM の呼び出し: 1回"));
        expect(all.indexOf("LLM の呼び出し: 1回")).toBeLessThan(all.indexOf("馬ごとの評価"));
      });

      it("LLM の usage: 警告は該当する行だけ(切り詰め・失敗・再生)。要約とは別の要素で、1件ずつ", () => {
        const calls = [{ ...CALL, stopReason: "max_tokens", outputTokens: 16_000 }, { ok: false, ms: 5_000, inputTokens: null, outputTokens: null, stopReason: null, model: null, replayed: false, error: "種別=timeout" }, { ...CALL, replayed: true }];
        const t = tree(analysis({ model: "claude-x", llmCalls: calls }));
        expect(byClass(t, "llm-usage")).toHaveLength(1);
        expect(byClass(t, "llm-usage-warn").map(textOf)).toEqual([
          "出力の上限に達して途中で切れた呼び出しが 1 回ありました",
          "失敗した呼び出しが 1 回ありました",
          "うち 1 回は、前の実行で記録した応答を再生したものです(時間・トークン数は元の呼び出しの値)",
        ]);
      });

      it("LLM の usage: 記録なし(null・空配列)なら要素が出ない。モデルが null でも、記録があれば出る(全回が失敗したフォールバック)", () => {
        expect(byClass(tree(analysis({ model: "claude-x", llmCalls: null })), "llm-usage")).toHaveLength(0);
        expect(byClass(tree(analysis({ model: "claude-x", llmCalls: [] })), "llm-usage")).toHaveLength(0);
        const failed = { ok: false, ms: 180_001, inputTokens: null, outputTokens: null, stopReason: null, model: null, replayed: false, error: "種別=timeout" } as const;
        const t = tree(analysis({ model: null, llmCalls: [failed, failed] }));
        expect(byClass(t, "llm-usage").map(textOf)).toEqual(["LLM の呼び出し: 2回・6分00秒"]);
        expect(byClass(t, "llm-usage-warn").map(textOf)).toEqual(["失敗した呼び出しが 2 回ありました"]);
      });

      it("LLM の usage: 記録の外から来た文字列(stopReason・model・error)は画面のどこにも出ない", () => {
        const PAYLOAD = "<img src=x onerror=alert(1)>";
        const t = tree(analysis({ model: "claude-x", llmCalls: [{ ...CALL, stopReason: PAYLOAD, model: PAYLOAD, error: PAYLOAD }] }));
        expect(byClass(t, "llm-usage")).toHaveLength(1); // 前提: usage は出ている
        const { tags, texts } = mountAll(t);
        expect(tags.filter((x) => ["img", "script", "svg", "iframe", "style"].includes(x))).toEqual([]);
        expect(texts.filter((x) => x.includes("<img"))).toEqual([]);
      });
    });
  }
});

/**
 * Issue #211: 「印の付いた馬」の section(印・馬番・馬名だけ。数値は出さない)。結果画面(h2)と発走前のカードの中(開いたときだけ。h3)の**両方**で、
 * 「馬ごとの評価」より前に出る。凡例(`mark-legend`)は、この section の見出しの下に1回だけ(「馬ごとの評価」の中には出さない)。印が1頭も無ければ section ごと出さない。
 */
describe("印の付いた馬の section(Issue #211。結果画面とカードの中の両方)", () => {
  const H = (umaban: number, name: string | null, mark: string | null) =>
    ({ umaban, name, prior: 0.2, adjustedProb: 0.2, placeOddsMin: 1.8, ev: 1.05, isPositive: false, mark, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null }) as AnalysisDetail["horses"][number];
  const markedHorses: AnalysisDetail["horses"] = [H(5, "ゴー", null), H(3, "エートラックス", "◎"), H(2, null, "▲"), H(1, "アイ", "〇")];
  const noMarkHorses: AnalysisDetail["horses"] = [H(1, "アイ", null), H(2, "ウー", null)];
  const cardTree = (a: AnalysisDetail, resultOpen = true): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a }, resultOpen })), noopActions);
  };
  const screens: readonly [string, "h2" | "h3", (a: AnalysisDetail) => VNode][] = [
    ["結果画面", "h2", resultTree],
    ["発走前のカードの中", "h3", (a) => cardTree(a)],
  ];

  for (const [name, heading, tree] of screens) {
    describe(name, () => {
      it(`見出し「印の付いた馬」(${heading})の section が、「馬ごとの評価」の section より前にある`, () => {
        const t = tree(analysis({ model: "claude-x", horses: markedHorses }));
        const sections = byClass(t, "marked-horses");
        expect(sections).toHaveLength(1);
        expect(findAll(sections[0]!, (n) => n.tag === heading).map(textOf)).toEqual(["印の付いた馬"]);
        const all = findAll(t, (n) => n.tag === "section").map((n) => String(n.attrs?.["class"]));
        expect(all.indexOf("marked-horses")).toBeGreaterThan(-1);
        expect(all.indexOf("horses")).toBeGreaterThan(-1);
        expect(all.indexOf("marked-horses")).toBeLessThan(all.indexOf("horses"));
        expect(textOf(t).indexOf("印の付いた馬")).toBeLessThan(textOf(t).indexOf("馬ごとの評価"));
      });

      it("1行は印・馬番・馬名(馬名が無ければ印と馬番だけ)。印の順 → 馬番の昇順。数値(3着内率・EV)は出さない。馬のカード(horse)の数は変わらない", () => {
        const t = tree(analysis({ model: "claude-x", horses: markedHorses }));
        const items = byClass(byClass(t, "marked-horses")[0]!, "marked");
        expect(items.map(rawTextOf)).toEqual(["◎ 3 エートラックス", "〇 1 アイ", "▲ 2"]); // 実 DOM の textContent 相当。要素の間に空白のテキストノードが要る
        for (const li of items) {
          expect(li.tag).toBe("li");
          expect(textOf(li)).not.toMatch(/3着内率|EV|%|オッズ/);
        }
        expect(byClass(t, "horse")).toHaveLength(markedHorses.length); // 馬ごとの評価は全頭のまま
      });

      it("凡例は、この section の中に1回だけ(見出しの下、一覧の前)。「馬ごとの評価」の section の中には出さない", () => {
        const t = tree(analysis({ model: "claude-x", horses: markedHorses }));
        const legends = byClass(t, "mark-legend");
        expect(legends.map(textOf)).toEqual([MARK_LEGEND]);
        const section = byClass(t, "marked-horses")[0]!;
        expect(byClass(section, "mark-legend")).toHaveLength(1);
        expect(byClass(byClass(t, "horses")[0]!, "mark-legend")).toHaveLength(0);
        const kids = (section.children ?? []).map((k) => (typeof k === "string" ? "" : String(k.attrs?.["class"] ?? k.tag)));
        expect(kids.indexOf("meta mark-legend")).toBeGreaterThan(0); // 見出しの後
        expect(kids.indexOf("meta mark-legend")).toBeLessThan(kids.indexOf("horse-list"));
      });

      it("印が1頭も無い分析では、section ごと出さない(凡例も出さない)。馬ごとの評価は出る", () => {
        const t = tree(analysis({ model: "claude-x", horses: noMarkHorses }));
        expect(byClass(t, "marked-horses")).toHaveLength(0);
        expect(byClass(t, "mark-legend")).toHaveLength(0);
        expect(textOf(t)).not.toContain("印の付いた馬");
        expect(byClass(t, "horses")).toHaveLength(1);
      });

      it("LLM なし(モデル null)でも、印があれば出す(印の有無だけで決まる)", () => {
        const t = tree(analysis({ model: null, horses: markedHorses }));
        expect(byClass(byClass(t, "marked-horses")[0]!, "marked")).toHaveLength(3);
      });

      it("悪意のある文字列(印・馬名)は、解釈されずテキストになる(未知の印は落とさず出す)", () => {
        const PAYLOAD = "<img src=x onerror=alert(1)>";
        const t = tree(analysis({ horses: [H(1, PAYLOAD, PAYLOAD), H(2, "アイ", "◎")] }));
        expect(byClass(byClass(t, "marked-horses")[0]!, "marked").map(rawTextOf)).toEqual(["◎ 2 アイ", `${PAYLOAD} 1 ${PAYLOAD}`]);
        const { tags } = mountAll(t);
        expect(tags.filter((x) => ["img", "script", "svg", "iframe", "style"].includes(x))).toEqual([]);
      });
    });
  }

  it("カードを畳んでいるときは、section を描画しない。開いているときは出る(対照)", () => {
    const a = analysis({ model: "claude-x", horses: markedHorses });
    expect(byClass(cardTree(a, true), "marked-horses")).toHaveLength(1); // 前提: 開けば出る
    expect(byClass(cardTree(a, false), "marked-horses")).toHaveLength(0);
    expect(byClass(cardTree(a, false), "mark-legend")).toHaveLength(0);
  });

  it("結果画面とカードの中で、この section は同じ木(見出しの h2/h3 の違いだけ)", () => {
    const strip = (n: VNode | string): unknown => (typeof n === "string" ? n : { ...n, tag: n.tag === "h2" || n.tag === "h3" ? "h" : n.tag, children: (n.children ?? []).map(strip), on: undefined });
    const a = analysis({ id: 7, model: "claude-x", horses: markedHorses });
    const inScreen = byClass(resultTree(a), "marked-horses");
    const inCard = byClass(cardTree(a), "marked-horses");
    expect(inScreen).toHaveLength(1);
    expect(inCard).toHaveLength(1);
    expect(strip(inCard[0]!)).toEqual(strip(inScreen[0]!));
  });
});

/**
 * Issue #240: 「3着内率の上位5頭」の section。結果画面(h2)と発走前のカードの中(h3)の**両方**で、「印の付いた馬」の section の直後・「馬ごとの評価」の前に出る。
 * 印が1頭も無くても出る(印の付いた馬の section の有無とは独立)。率が有限な馬が1頭も無ければ section ごと出さない。
 */
describe("3着内率の上位5頭の section(Issue #240。結果画面とカードの中の両方)", () => {
  const H = (umaban: number, name: string | null, mark: string | null, prior: number, adjustedProb: number) =>
    ({ umaban, name, prior, adjustedProb, placeOddsMin: 1.8, ev: 1.05, isPositive: false, mark, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null }) as AnalysisDetail["horses"][number];
  // prior の順位 = 馬1,2,3,4,5,6、adjustedProb の順位 = 馬6,5,4,3,2,1(食い違わせて、見出しと並べる値の取り違えを検出する)
  const sixHorses: AnalysisDetail["horses"] = [
    H(1, "アイ", "◎", 0.6, 0.1),
    H(2, null, null, 0.5, 0.2),
    H(3, "スリー", "▲", 0.4, 0.3),
    H(4, "フォー", null, 0.3, 0.4),
    H(5, "ファイブ", "  ", 0.2, 0.5),
    H(6, "シックス", null, 0.1, 0.6),
  ];
  const noMarkHorses: AnalysisDetail["horses"] = [H(1, "アイ", null, 0.3, 0.3), H(2, "ウー", null, 0.2, 0.2)];
  const nanHorses: AnalysisDetail["horses"] = [H(1, "アイ", "◎", Number.NaN, Number.NaN), H(2, "ウー", null, Number.NaN, Number.NaN)];
  const cardTree = (a: AnalysisDetail, resultOpen = true): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a }, resultOpen })), noopActions);
  };
  const screens: readonly [string, "h2" | "h3", (a: AnalysisDetail) => VNode][] = [
    ["結果画面", "h2", resultTree],
    ["発走前のカードの中", "h3", (a) => cardTree(a)],
  ];

  for (const [name, heading, tree] of screens) {
    describe(name, () => {
      it(`見出し(${heading})と行: LLM あり → 「LLM補正後の3着内率 上位5頭」で補正後の率の降順・5頭まで。1行は「馬番 馬名 率 印」(馬名・印が無ければ省く)`, () => {
        const t = tree(analysis({ model: "claude-x", horses: sixHorses }));
        const sections = byClass(t, "top-probs");
        expect(sections).toHaveLength(1);
        expect(findAll(sections[0]!, (n) => n.tag === heading).map(textOf)).toEqual(["LLM補正後の3着内率 上位5頭"]);
        const items = byClass(sections[0]!, "top-prob");
        for (const li of items) expect(li.tag).toBe("li");
        expect(items.map(rawTextOf)).toEqual(["6 シックス 60.0%(統計比 +50.0pt)", "5 ファイブ 50.0%(統計比 +30.0pt)", "4 フォー 40.0%(統計比 +10.0pt)", "3 スリー 30.0%(統計比 -10.0pt) ▲", "2 20.0%(統計比 -30.0pt)"]); // 実 DOM の textContent 相当(要素の間に空白のテキストノードが要る)
      });

      it("LLM なし(モデル null)→ 「3着内率 上位5頭」で prior の降順。印は ◎ の馬1に付く", () => {
        const t = tree(analysis({ model: null, horses: sixHorses }));
        const section = byClass(t, "top-probs")[0]!;
        expect(findAll(section, (n) => n.tag === heading).map(textOf)).toEqual(["3着内率 上位5頭"]);
        expect(byClass(section, "top-prob").map(rawTextOf)).toEqual(["1 アイ 60.0% ◎", "2 50.0%", "3 スリー 40.0% ▲", "4 フォー 30.0%", "5 ファイブ 20.0%"]);
      });

      it("section の位置: 「印の付いた馬」の直後・「馬ごとの評価」の前。凡例は足さない(印の付いた馬の1回だけ)", () => {
        const t = tree(analysis({ model: "claude-x", horses: sixHorses }));
        const all = findAll(t, (n) => n.tag === "section").map((n) => String(n.attrs?.["class"]));
        expect(all.indexOf("marked-horses")).toBeGreaterThan(-1); // 前提: 印の付いた馬がある
        expect(all.indexOf("top-probs")).toBe(all.indexOf("marked-horses") + 1);
        expect(all.indexOf("horses")).toBe(all.indexOf("top-probs") + 1);
        expect(byClass(t, "mark-legend")).toHaveLength(1);
        expect(byClass(byClass(t, "top-probs")[0]!, "mark-legend")).toHaveLength(0);
        expect(byClass(t, "horse")).toHaveLength(sixHorses.length); // 馬ごとの評価は全頭のまま
      });

      it("印が1頭も無くても出る(「印の付いた馬」の section は出ない)", () => {
        const t = tree(analysis({ model: "claude-x", horses: noMarkHorses }));
        expect(byClass(t, "marked-horses")).toHaveLength(0);
        expect(byClass(byClass(t, "top-probs")[0]!, "top-prob").map(rawTextOf)).toEqual(["1 アイ 30.0%(統計比 ±0.0pt)", "2 ウー 20.0%(統計比 ±0.0pt)"]); // Issue #312: この入力は prior = 補正後なので変化量は ±0.0pt
        const all = findAll(t, (n) => n.tag === "section").map((n) => String(n.attrs?.["class"]));
        expect(all.indexOf("top-probs")).toBeLessThan(all.indexOf("horses"));
      });

      it("率が有限な馬が1頭も無ければ、section ごと出さない(馬ごとの評価は出る)", () => {
        const t = tree(analysis({ model: "claude-x", horses: nanHorses }));
        expect(byClass(t, "top-probs")).toHaveLength(0);
        expect(textOf(t)).not.toContain("上位5頭");
        expect(byClass(t, "horses")).toHaveLength(1);
      });

      it("悪意のある文字列(馬名・印)は、解釈されずテキストになる", () => {
        const PAYLOAD = "<img src=x onerror=alert(1)>";
        const t = tree(analysis({ horses: [H(1, PAYLOAD, PAYLOAD, 0.3, 0.3)] }));
        expect(byClass(byClass(t, "top-probs")[0]!, "top-prob").map(rawTextOf)).toEqual([`1 ${PAYLOAD} 30.0% ${PAYLOAD}`]);
        const { tags } = mountAll(t);
        expect(tags.filter((x) => ["img", "script", "svg", "iframe", "style"].includes(x))).toEqual([]);
      });
    });
  }

  it("カードを畳んでいるときは、section を描画しない。開いているときは出る(対照)", () => {
    const a = analysis({ model: "claude-x", horses: sixHorses });
    expect(byClass(cardTree(a, true), "top-probs")).toHaveLength(1); // 前提: 開けば出る
    expect(byClass(cardTree(a, false), "top-probs")).toHaveLength(0);
  });

  it("結果画面とカードの中で、この section は同じ木(見出しの h2/h3 の違いだけ)", () => {
    const strip = (n: VNode | string): unknown => (typeof n === "string" ? n : { ...n, tag: n.tag === "h2" || n.tag === "h3" ? "h" : n.tag, children: (n.children ?? []).map(strip), on: undefined });
    const a = analysis({ id: 7, model: "claude-x", horses: sixHorses });
    const inScreen = byClass(resultTree(a), "top-probs");
    const inCard = byClass(cardTree(a), "top-probs");
    expect(inScreen).toHaveLength(1);
    expect(inCard).toHaveLength(1);
    expect(strip(inCard[0]!)).toEqual(strip(inScreen[0]!));
  });
});

/**
 * Issue #247: 馬のカードに「単勝 想定(目安) 8.5倍 / 実際 12.3倍」を出す。結果画面と発走前のカードの中の**両方**(`resultSections` を共有)で同じ表示になること。
 *  - 実際が想定より高いときは「↑想定より高い」の文字(色に頼らない)。欠損は「-」。オッズの状態でラベルが変わる(暫定・予想)
 *  - 説明文は「馬ごとの評価」の見出しの下に1回(カードごとには出さない)。勝率の数値は出さない
 */
describe("単勝の想定・実際のオッズの表示(Issue #247。結果画面とカードの中の両方)", () => {
  const oddsHorse = (umaban: number, fairWinOdds: number | null, winOdds: number | null, over: Partial<AnalysisDetail["horses"][number]> = {}): AnalysisDetail["horses"][number] => ({
    umaban,
    name: `馬${umaban}`,
    prior: 0.2,
    adjustedProb: 0.18,
    placeOddsMin: 1.8,
    ev: 1.05,
    isPositive: false,
    mark: null,
    reason: null,
    highlights: [],
    concerns: [],
    winProb: fairWinOdds === null ? null : 0.8 / fairWinOdds,
    fairWinOdds,
    winOdds,
    fairPlaceOdds: null,
    actualPlaceOddsMin: null,
    actualPlaceOddsMax: null,
    ...over,
  });
  const HORSES = [oddsHorse(1, 8.5, 12.3), oddsHorse(2, 4.0, 3.0), oddsHorse(3, null, 5.5), oddsHorse(4, 6.0, null), oddsHorse(5, null, null)];
  const cardTree = (a: AnalysisDetail): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a }, notesOpen: true })), noopActions);
  };
  const screens: readonly [string, (a: AnalysisDetail) => VNode][] = [
    ["結果画面", (a) => renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a), notesOpen: true }), noopActions)], // 説明文は既定で閉じる(Issue #546)ので、説明文の中身を見るこのブロックは開いた状態で描く
    ["発走前のカードの中", cardTree],
  ];

  for (const [name, tree] of screens) {
    describe(name, () => {
      it("馬ごとに『単勝 想定(目安) … / 実際 …』を出す。実際が高い馬だけ『↑想定より高い』。欠損は『-』", () => {
        const cards = byClass(tree(analysis({ horses: HORSES })), "horse");
        expect(cards).toHaveLength(5);
        expect(byClass(cards[0]!, "win-odds").map(textOf)).toEqual(["単勝 想定(目安) 8.5倍 / 実際 12.3倍 ↑想定より高い"]);
        expect(byClass(cards[1]!, "win-odds").map(textOf)).toEqual(["単勝 想定(目安) 4.0倍 / 実際 3.0倍"]);
        expect(byClass(cards[2]!, "win-odds").map(textOf)).toEqual(["単勝 想定(目安) - / 実際 5.5倍"]);
        expect(byClass(cards[3]!, "win-odds").map(textOf)).toEqual(["単勝 想定(目安) 6.0倍 / 実際 -"]);
        expect(byClass(cards[4]!, "win-odds").map(textOf)).toEqual(["単勝 想定(目安) - / 実際 -"]);
        // 強調の文字は、高い馬のカードにだけある
        expect(cards.map((c) => textOf(c).includes("↑想定より高い"))).toEqual([true, false, false, false, false]);
        expect(byClass(cards[0]!, "odds-higher").map(textOf)).toEqual(["↑想定より高い"]);
        expect(cards.slice(1).flatMap((c) => byClass(c, "odds-higher"))).toEqual([]);
      });

      it("オッズの状態: 発売中は『実際(暫定)』・発売前は『実際(予想)』", () => {
        for (const [status, label] of [["middle", "実際(暫定)"], ["yoso", "実際(予想)"]] as const) {
          const a = analysis({ race: { venueName: "福島", raceNumber: 11, raceName: "テスト", grade: null, oddsStatus: status, placeBasis: "top3" }, horses: [oddsHorse(1, 8.5, 12.3)] });
          expect(byClass(tree(a), "win-odds").map(textOf), status).toEqual([`単勝 想定(目安) 8.5倍 / ${label} 12.3倍 ↑想定より高い`]);
        }
      });

      it("説明文は『馬ごとの評価』の見出しの下に1回だけ。価値判断の語(妙味・お得)を含まない。勝率の数値は画面に出ない", () => {
        const t = tree(analysis({ horses: [oddsHorse(1, 8.5, 12.3, { winProb: 0.093817 }), oddsHorse(2, 4.0, 3.0)] }));
        const notes = byClass(t, "win-odds-note");
        expect(notes).toHaveLength(1);
        expect(textOf(notes[0]!)).toBe(WIN_ODDS_NOTE);
        expect(textOf(notes[0]!)).not.toMatch(/妙味|お得/);
        expect(textOf(t)).not.toContain("0.093817");
        expect(textOf(t)).not.toContain("9.4%");
        // 説明文は馬ごとの評価の section の中で、表より前(Issue #740: 旧カードの一覧〈horse-list〉は無くなり、馬の詳しい中身は表の行の直後に開く)
        const section = byClass(t, "horses")[0]!;
        expect(byClass(section, "win-odds-note")).toHaveLength(1);
        expect(byClass(section, "horse-table-wrap")).toHaveLength(1);
        expect(byClass(section, "horse-list")).toHaveLength(0);
      });

      it("全頭が『-』なら説明文は出さない(カードの行は出る)", () => {
        const t = tree(analysis({ horses: [oddsHorse(1, null, null), oddsHorse(2, null, null)] }));
        expect(byClass(t, "win-odds-note")).toEqual([]);
        expect(byClass(t, "win-odds")).toHaveLength(2);
      });

      // ---- Issue #253: 複勝の想定・実際(下限〜上限) ----
      describe("複勝の想定・実際(Issue #253)", () => {
        const raceOf = (placeBasis: "top3" | "top2" | null, oddsStatus: string = "result"): AnalysisDetail["race"] => ({
          venueName: "福島",
          raceNumber: 11,
          raceName: "テスト",
          grade: null,
          oddsStatus,
          placeBasis,
        });
        const placeHorse = (umaban: number, fairPlaceOdds: number | null, min: number | null, max: number | null) =>
          oddsHorse(umaban, null, null, { fairPlaceOdds, actualPlaceOddsMin: min, actualPlaceOddsMax: max });
        const PLACE_HORSES = [
          placeHorse(1, 1.4, 1.5, 2.3),
          placeHorse(2, 2.0, 1.5, 2.3),
          placeHorse(3, null, 1.5, 2.3),
          placeHorse(4, 1.4, null, null),
          placeHorse(5, 0.9, 1.0, 1.2),
          placeHorse(6, 1.2, 1.5, null),
        ];

        it("馬ごとに『複勝 想定(目安) … / 実際 …』を出す。実際の下限が高い馬だけ『↑想定より高い』。幅・欠損・1.0倍未満・上限なしの形", () => {
          const cards = byClass(tree(analysis({ race: raceOf("top3"), horses: PLACE_HORSES })), "horse");
          expect(cards).toHaveLength(6);
          expect(cards.map((c) => byClass(c, "place-odds").map(textOf))).toEqual([
            ["複勝 想定(目安) 1.4倍 / 実際 1.5〜2.3倍 ↑想定より高い"],
            ["複勝 想定(目安) 2.0倍 / 実際 1.5〜2.3倍"],
            ["複勝 想定(目安) - / 実際 1.5〜2.3倍"],
            ["複勝 想定(目安) 1.4倍 / 実際 -"],
            ["複勝 想定(目安) 1.0倍未満 / 実際 1.0〜1.2倍"],
            ["複勝 想定(目安) 1.2倍 / 実際 1.5倍〜 ↑想定より高い"],
          ]);
          // 強調の文字は、高い馬(1・6)のカードの複勝の行にだけある(単勝の行ではない)
          const marksIn = (c: VNode) => byClass(c, "place-odds").flatMap((n) => byClass(n, "odds-higher")).map(textOf);
          expect(cards.map(marksIn)).toEqual([["↑想定より高い"], [], [], [], [], ["↑想定より高い"]]);
          expect(byClass(cards[0]!, "win-odds").flatMap((n) => byClass(n, "odds-higher"))).toEqual([]);
        });

        it("複勝の行は、単勝の行の直下(根拠より前)に1行だけ出る", () => {
          const card = byClass(tree(analysis({ race: raceOf("top3"), horses: [oddsHorse(1, 8.5, 12.3, { fairPlaceOdds: 1.4, actualPlaceOddsMin: 1.5, actualPlaceOddsMax: 2.3 })] })), "horse")[0]!;
          const classes = (card.children ?? []).flatMap((c) => (typeof c === "string" ? [] : [String(c.attrs?.["class"] ?? "")]));
          const win = classes.indexOf("horse-line win-odds");
          const place = classes.indexOf("horse-line place-odds");
          expect(win, "前提: 単勝の行がある").toBeGreaterThanOrEqual(0);
          expect(place).toBe(win + 1);
          expect(classes.filter((c) => c === "horse-line place-odds")).toHaveLength(1);
        });

        it("5〜7頭(2着まで)は『複勝(2着まで)』の見出し。8頭以上には付かない", () => {
          const top2 = byClass(tree(analysis({ race: raceOf("top2"), horses: [placeHorse(1, 2.4, 1.5, 2.3)] })), "place-odds").map(textOf);
          expect(top2).toEqual(["複勝(2着まで) 想定(目安) 2.4倍 / 実際 1.5〜2.3倍"]);
          const top3 = byClass(tree(analysis({ race: raceOf("top3"), horses: [placeHorse(1, 2.4, 1.5, 2.3)] })), "place-odds").map(textOf);
          expect(top3).toEqual(["複勝 想定(目安) 2.4倍 / 実際 1.5〜2.3倍"]);
        });

        it("4頭以下(基準なし)は想定も実際も『-』で、説明文は出ない", () => {
          const t = tree(analysis({ race: raceOf(null), horses: [placeHorse(1, 2.4, 1.5, 2.3)] }));
          expect(byClass(t, "place-odds").map(textOf)).toEqual(["複勝 想定(目安) - / 実際 -"]);
          expect(byClass(t, "place-odds-note")).toEqual([]);
        });

        it("オッズの状態: 発売中は『実際(暫定)』・発売前は『実際(予想)』(複勝は未発売で『-』)", () => {
          expect(byClass(tree(analysis({ race: raceOf("top3", "middle"), horses: [placeHorse(1, 1.4, 1.5, 2.3)] })), "place-odds").map(textOf)).toEqual(["複勝 想定(目安) 1.4倍 / 実際(暫定) 1.5〜2.3倍 ↑想定より高い"]);
          expect(byClass(tree(analysis({ race: raceOf("top3", "yoso"), horses: [placeHorse(1, 1.4, null, null)] })), "place-odds").map(textOf)).toEqual(["複勝 想定(目安) 1.4倍 / 実際(予想) -"]);
        });

        it("説明文は『馬ごとの評価』の中で1回だけ(単勝の説明とは別の段落)。単勝の説明文はそのまま。全頭が『-』なら複勝の説明文は出ない", () => {
          const t = tree(analysis({ race: raceOf("top3"), horses: [oddsHorse(1, 8.5, 12.3, { fairPlaceOdds: 1.4, actualPlaceOddsMin: 1.5, actualPlaceOddsMax: 2.3 }), placeHorse(2, 2.0, 1.5, 2.3)] }));
          const notes = byClass(t, "place-odds-note");
          expect(notes).toHaveLength(1);
          expect(textOf(notes[0]!)).toBe(PLACE_ODDS_NOTE);
          expect(textOf(notes[0]!)).not.toMatch(/妙味|お得/);
          expect(byClass(t, "win-odds-note").map(textOf)).toEqual([WIN_ODDS_NOTE]);
          const section = byClass(t, "horses")[0]!;
          expect(byClass(section, "place-odds-note")).toHaveLength(1);
          expect(byClass(section, "horse-table-wrap")).toHaveLength(1); // Issue #740: 旧カードの一覧(horse-list)の代わりに表
          expect(byClass(section, "horse-list")).toHaveLength(0);
          const none = tree(analysis({ race: raceOf("top3"), horses: [placeHorse(1, null, null, null), placeHorse(2, null, null, 2.3)] }));
          expect(byClass(none, "place-odds-note")).toEqual([]);
          expect(byClass(none, "place-odds")).toHaveLength(2);
        });

        it("外から来た文字列はテキストのみ(オッズの状態が奇妙な文字列でも要素を作らない)", () => {
          const a = analysis({ race: raceOf("top3", "<img src=x onerror=alert(1)>"), horses: [placeHorse(1, 1.4, 1.5, 2.3)] });
          const cards = byClass(tree(a), "horse");
          expect(textOf(cards[0]!)).toContain("複勝 想定(目安) 1.4倍 / 実際 1.5〜2.3倍");
          expect(findAll(cards[0]!, (n) => n.tag === "img")).toEqual([]);
        });
      });

      it("外から来た文字列はテキストのみ(オッズの状態が奇妙な文字列でも要素を作らない)", () => {
        const a = analysis({ race: { venueName: "福島", raceNumber: 11, raceName: "テスト", grade: null, oddsStatus: '<img src=x onerror=alert(1)>', placeBasis: "top3" }, horses: [oddsHorse(1, 8.5, 12.3)] });
        const cards = byClass(tree(a), "horse");
        expect(textOf(cards[0]!)).toContain("単勝 想定(目安) 8.5倍 / 実際 12.3倍");
        expect(findAll(cards[0]!, (n) => n.tag === "img")).toEqual([]);
      });
    });
  }
});

/** Issue #312: 手動で分析するときの案内は、見出しの下・最初のカードの前に 1 つ(`p.race-guide`。カードの説明 `card-desc` とは別)。 */
describe("手動で分析するときの案内の VNode(Issue #312)", () => {
  it("管理者: 見出し(h1)の後・最初のカードの前に p.race-guide が 1 つ、子はテキスト 1 つ。カードの説明(card-desc)は 2 枚のまま", () => {
    const tree = renderScreen(buildRaceModel(raceInput()), noopActions);
    const guides = byClass(tree, "race-guide");
    expect(guides).toHaveLength(1);
    expect(guides[0]!.tag).toBe("p");
    expect(guides[0]!.children).toHaveLength(1);
    expect(typeof guides[0]!.children![0]).toBe("string");
    expect(textOf(guides[0]!)).toContain("事前分析は不要");
    const kids = tree.children ?? [];
    const at = (pred: (n: VNode) => boolean) => kids.findIndex((k) => typeof k !== "string" && pred(k));
    const h1 = at((n) => n.tag === "h1");
    const guide = at((n) => String(n.attrs?.["class"]) === "race-guide");
    const firstCard = at((n) => String(n.attrs?.["class"]) === "card");
    expect(h1).toBeGreaterThanOrEqual(0);
    expect(guide).toBeGreaterThan(h1);
    expect(firstCard).toBeGreaterThan(guide);
    expect(byClass(tree, "card-desc")).toHaveLength(2);
  });

  it("閲覧者(readOnly)・状態を取得できていないときは出ない", () => {
    expect(byClass(renderScreen(buildRaceModel(raceInput({ readOnly: true })), noopActions), "race-guide")).toHaveLength(0);
    expect(byClass(renderScreen(buildRaceModel(raceInput({ status: { kind: "loading" } })), noopActions), "race-guide")).toHaveLength(0);
  });
});

/**
 * Issue #359: 馬のカードに「タイム指数 +1.2(レース内 2位)」の行を出し、説明の 1 行を「馬ごとの評価」の見出しの下に 1 回だけ出す。
 * 結果画面と発走前のカードの中の**両方**(`resultSections` を共有)で同じ表示になること。文言はサーバが組み立てたものをそのまま出す(クライアントに日本語を置かない)。
 */
describe("タイム指数の行と説明の表示(Issue #359。結果画面とカードの中の両方)", () => {
  const tiHorse = (umaban: number, timeIndexLine: string | null): AnalysisDetail["horses"][number] => ({
    umaban,
    name: `馬${umaban}`,
    prior: 0.2,
    adjustedProb: 0.18,
    placeOddsMin: 1.8,
    ev: 1.05,
    isPositive: false,
    mark: null,
    reason: "根拠の文",
    highlights: [],
    concerns: [],
    winProb: null,
    fairWinOdds: null,
    winOdds: null,
    fairPlaceOdds: null,
    actualPlaceOddsMin: null,
    actualPlaceOddsMax: null,
    timeIndexLine,
  });
  const NOTE = "タイム指数: 基準タイムより 1000m あたり何秒速いか(説明の文)。";
  const HORSES = [tiHorse(1, "タイム指数 +1.2(レース内 2位)"), tiHorse(2, "タイム指数 —"), tiHorse(3, "タイム指数 +3.0(レース内 1位)")];
  const cardTree = (a: AnalysisDetail, readOnly = false): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ readOnly, status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a }, notesOpen: true })), noopActions);
  };
  const resultOf = (a: AnalysisDetail, readOnly = false): VNode => renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a), readOnly, notesOpen: true }), noopActions);
  const screens: readonly [string, (a: AnalysisDetail, readOnly?: boolean) => VNode][] = [
    ["結果画面", resultOf],
    ["発走前のカードの中", cardTree],
  ];

  for (const [name, tree] of screens) {
    describe(name, () => {
      it("各馬のカードに、サーバの文言をそのまま 1 行出す(複勝の行の下・根拠の上)", () => {
        // 根拠の行は LLM が効いたとき(モデル ID があるとき)だけ出るので、順序の確認のためにモデルを入れる
        const cards = byClass(tree(analysis({ model: "claude-x", horses: HORSES, timeIndexNote: NOTE })), "horse");
        expect(cards).toHaveLength(3);
        expect(cards.map((c) => byClass(c, "time-index").map(textOf))).toEqual([["タイム指数 +1.2(レース内 2位)"], ["タイム指数 —"], ["タイム指数 +3.0(レース内 1位)"]]);
        // 並び: 複勝の行 → タイム指数の行 → 根拠
        const classes = (c: VNode): string[] => (c.children ?? []).filter((x): x is VNode => typeof x !== "string").map((x) => String(x.attrs?.["class"] ?? ""));
        const order = classes(cards[0]!);
        const place = order.findIndex((c) => c.includes("place-odds"));
        const ti = order.findIndex((c) => c.includes("time-index"));
        const reason = order.findIndex((c) => c.includes("horse-reason"));
        expect(place).toBeGreaterThan(-1);
        expect(ti).toBe(place + 1);
        expect(reason).toBe(ti + 1);
      });

      it("説明は『馬ごとの評価』の見出しの下に 1 回だけ(カードごとには出さない)。カードの一覧より前", () => {
        const t = tree(analysis({ horses: HORSES, timeIndexNote: NOTE }));
        const notes = byClass(t, "time-index-note");
        expect(notes).toHaveLength(1);
        expect(textOf(notes[0]!)).toBe(NOTE);
        const section = byClass(t, "horses")[0]!;
        expect(byClass(section, "time-index-note")).toHaveLength(1);
        const kids = (section.children ?? []).filter((x): x is VNode => typeof x !== "string");
        const noteAt = kids.findIndex((k) => String(k.attrs?.["class"] ?? "").includes("time-index-note"));
        const listAt = kids.findIndex((k) => String(k.attrs?.["class"] ?? "").includes("horse-table-wrap")); // Issue #740: 旧カードの一覧(horse-list)の代わりに表
        expect(noteAt).toBeGreaterThan(-1);
        expect(listAt).toBeGreaterThan(noteAt);
        expect(kids.findIndex((k) => String(k.attrs?.["class"] ?? "").includes("horse-list"))).toBe(-1);
      });

      it("null(出さない分析・古いサーバの応答)のときは、行も説明も出さない", () => {
        const t = tree(analysis({ horses: [tiHorse(1, null), tiHorse(2, null)], timeIndexNote: null }));
        expect(byClass(t, "horse")).toHaveLength(2); // 前提: カードは出る
        expect(byClass(t, "time-index")).toEqual([]);
        expect(byClass(t, "time-index-note")).toEqual([]);
        expect(textOf(t)).not.toContain("タイム指数");
      });

      it("閲覧者(readOnly)にも同じ行と説明を出す", () => {
        const admin = textOf(tree(analysis({ horses: HORSES, timeIndexNote: NOTE }), false));
        const viewer = tree(analysis({ horses: HORSES, timeIndexNote: NOTE }), true);
        expect(byClass(viewer, "time-index")).toHaveLength(3);
        expect(byClass(viewer, "time-index-note")).toHaveLength(1);
        expect(admin).toContain(NOTE);
        expect(textOf(viewer)).toContain(NOTE);
      });
    });
  }
});

/**
 * Issue #546(#545-A の 1 段目): 結果の先頭の要約のカードと、説明文(単勝・複勝・タイム指数・隊列図の注記)の折りたたみ。結果画面とカードの中の両方。
 * 守ること: 要約は結果の見出しの直後(分析モデル以下の行より前)・既存の節の class と重ならない(`bet`・`marked`・`horse-list` の数を増やさない)・説明文は既定で閉じる・開閉は `<details>` でなく
 * ボタン(aria-expanded・▾/▸・data-analysis)・閲覧者にも同じに出る・退化した入力(LLM なし・買い目 0 点・印 0 頭・締切の回なし・発走時刻なし)でも壊れない。
 */
describe("要約のカードと説明文の折りたたみ(Issue #546)", () => {
  const STYLES = ["逃げ", "先行", "差し", "追込"] as const;
  const ALLOC = {
    route: "mixed", unavailableReason: null, fallbackReason: null, skipReasonCode: null, bankroll: 10000, perRaceCap: 3000, kellyFraction: 0.25, evThreshold: 1.1,
    includeComboOdds: true, includeWide: true, includeTrio: false, includeQuinella: null, includeExacta: true, includeTrifecta: false, includeBracketQuinella: null, betUnit: 100, oddsStatus: "result",
    bets: [
      { betType: "place", comboKey: "01", stake: 700, odds: 1.8, ev: 1.2 },
      { betType: "wide", comboKey: "0102", stake: 500, odds: 6.5, ev: 1.3 },
    ],
  };
  /** 4 頭(印は 1 番と 3 番)。単勝・複勝の想定と実際・脚質と序盤の位置・タイム指数の説明を持つ(説明文が 4 つ全部出る材料)。 */
  const rich = (over: Partial<AnalysisDetail> = {}): AnalysisDetail =>
    analysis({
      race: { venueName: "福島", raceNumber: 11, raceName: "テストステークス", grade: null, oddsStatus: "result", placeBasis: "top3", startTime: "15:45", distance: 1800, pace: "平均" },
      timeIndexNote: "タイム指数: 説明の文。",
      horses: [1, 2, 3, 4].map((u) => ({
        umaban: u, name: `馬${u}`, prior: 0.3, adjustedProb: 0.25, placeOddsMin: 1.8, ev: 1.05, isPositive: u === 1, mark: u === 1 ? "◎" : u === 3 ? "〇" : null, reason: null, highlights: [], concerns: [],
        winProb: 0.25, fairWinOdds: 3.2, winOdds: 4.1, fairPlaceOdds: 1.4, actualPlaceOddsMin: 1.5, actualPlaceOddsMax: 2.3, legStyle: STYLES[u - 1]!, earlyPos: u / 5, timeIndexLine: "タイム指数 +1.2(レース内 2位)",
      })),
      allocation: ALLOC,
      close: { note: "注記", rounds: [{ label: "発走2分前", summaryLines: ["再計算した"], allocation: { ...ALLOC, bets: [ALLOC.bets[0]!] }, diffLines: ["追加 0点・削除 1点・賭け金の変化 0点(合計 1,200円 → 700円)"] }] },
      ...over,
    });
  const resultOf = (a: AnalysisDetail, over: { readOnly?: boolean; notesOpen?: boolean } = {}, actions: ViewActions = noopActions): VNode =>
    renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a), ...over }), actions);
  const cardOf = (a: AnalysisDetail, over: { readOnly?: boolean; notesOpen?: boolean; resultOpen?: boolean } = {}, actions: ViewActions = noopActions): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a }, ...over })), actions);
  };
  const screens: readonly [string, "h2" | "h3", typeof resultOf][] = [
    ["結果画面", "h2", resultOf],
    ["発走前のカードの中", "h3", cardOf],
  ];
  const sectionClasses = (tree: VNode): string[] => findAll(tree, (n) => n.tag === "section").map((n) => String(n.attrs?.["class"]).split(" ")[0]!);
  const NOTE_CLASSES = ["win-odds-note", "place-odds-note", "time-index-note", "formation-note"] as const;

  for (const [name, heading, tree] of screens) {
    describe(name, () => {
      it("要約は 1 つで、結果の節(印の付いた馬以下)より前。見出しは「要約」(階層は画面に合わせる)", () => {
        const t = tree(rich());
        const summaries = byClass(t, "summary");
        expect(summaries).toHaveLength(1);
        const order = sectionClasses(t);
        expect(order.indexOf("summary")).toBeGreaterThan(-1);
        expect(order.indexOf("summary")).toBeLessThan(order.indexOf("marked-horses"));
        expect(order.indexOf("summary")).toBe(order.findIndex((c) => ["summary", "marked-horses", "top-probs", "development", "formation", "baba", "horses", "allocation", "close"].includes(c)));
        const head = findAll(summaries[0]!, (n) => n.tag === heading);
        expect(head.map(textOf)).toEqual(["要約"]);
      });

      it("要約は見出しの直後で、分析モデル・LLM の usage・LLM を使わなかった理由・詳細の注記の行より前(開いてすぐ判断できるようにするため)。それらの行は残る", () => {
        const a = rich({
          model: "claude-x",
          llmNote: "印の制約違反のため、印は付けていません(3着内率の補正は反映しています)",
          detail: "missing",
          llmCalls: [{ ok: true, ms: 41000, inputTokens: 9000, outputTokens: 3000, stopReason: "end_turn", model: "claude-x", replayed: false, error: null }],
        });
        const t = tree(a);
        const metaClasses = ["llm-usage", "llm-note"];
        const isMeta = (n: VNode): boolean => n.tag === "p" && (textOf(n).startsWith("分析モデル:") || metaClasses.some((c) => String(n.attrs?.["class"] ?? "").split(" ").includes(c)) || textOf(n).includes("取得できませんでした"));
        const inDocumentOrder = findAll(t, (n) => (n.tag === "section" && String(n.attrs?.["class"]) === "summary") || isMeta(n));
        const labels = inDocumentOrder.map((n) => (n.tag === "section" ? "summary" : String(n.attrs?.["class"]).includes("llm-usage") ? "llm-usage" : String(n.attrs?.["class"]).includes("llm-note") ? "llm-note" : textOf(n).startsWith("分析モデル:") ? "model" : "detail-note"));
        expect(labels, "前提: 4 種類の行がすべて出ている").toHaveLength(5);
        expect(labels).toEqual(["summary", "model", "llm-usage", "llm-note", "detail-note"]);
      });

      it("中身: 印の付いた馬(印・馬番・馬名)・買い目の一覧と点数・合計・発走時刻・分析時刻・締切直前の再計算の 1 行", () => {
        const s = byClass(tree(rich()), "summary")[0]!;
        expect(byClass(s, "summary-marked").map(rawTextOf)).toEqual(["◎ 1 馬1", "〇 3 馬3"]);
        // 買い目は最新の配分(締切直前の再計算の回があればその回。rich は 700円 の 1 点)。見出しの語で出どころを区別する。
        expect(byClass(s, "summary-bet-line").map(textOf)).toEqual(["買い目(発走2分前の再計算) 1点・合計 700円"]);
        expect(byClass(s, "summary-bet").map(textOf)).toHaveLength(1);
        expect(byClass(s, "summary-start").map(textOf)).toEqual(["発走時刻: 15:45"]);
        expect(byClass(s, "summary-analyzed").map(textOf)).toEqual(["分析時刻: 2026-06-28 14:00"]);
        expect(byClass(s, "summary-close").map(textOf)).toEqual(["締切直前の再計算(発走2分前): 追加 0点・削除 1点・賭け金の変化 0点(合計 1,200円 → 700円)"]);
      });

      it("要約の買い目の行は、最新の配分の表の行と同じ文字・同じ順(同じ部品)。再計算の回があればその回の表、無ければ分析時点の表。既存の節の class(bet・marked)の数は増えない", () => {
        const t = tree(rich());
        const inSummary = byClass(byClass(t, "summary")[0]!, "summary-bet").map(textOf);
        const inAllocation = byClass(byClass(t, "allocation")[0]!, "bet").map(textOf);
        const inClose = byClass(byClass(t, "close")[0]!, "bet").map(textOf);
        expect(inAllocation, "前提: 配分の表(分析時点)に 2 行ある").toHaveLength(2);
        expect(inClose, "前提: 締切直前の再計算の表に 1 行ある").toHaveLength(1);
        expect(inSummary).toEqual(inClose);
        expect(inSummary).not.toEqual(inAllocation);
        expect(byClass(t, "bet")).toHaveLength(2 + 1); // 配分の提案 2 + 締切直前の再計算の表 1(要約は summary-bet なので数えない)
        expect(byClass(t, "marked")).toHaveLength(2); // 「印の付いた馬」の節だけ
        // 再計算の回が無ければ、分析時点の表と同じ行・見出しは「分析時点」
        const t2 = tree(rich({ close: null }));
        const s2 = byClass(t2, "summary")[0]!;
        expect(byClass(s2, "summary-bet").map(textOf)).toEqual(byClass(byClass(t2, "allocation")[0]!, "bet").map(textOf));
        expect(byClass(s2, "summary-bet-line").map(textOf)).toEqual(["買い目(分析時点) 2点・合計 1,200円"]);
      });

      it("分析時刻は要約にだけ出す(結果の見出しの下の行には出さない)。分析モデルの行は残る", () => {
        const t = tree(rich());
        expect(textOf(t).split("分析時刻:").length - 1).toBe(1);
        expect(byClass(byClass(t, "summary")[0]!, "summary-analyzed")).toHaveLength(1);
        expect(textOf(t)).toContain("分析モデル:");
      });

      it("退化した入力(LLM なし・買い目 0 点・印 0 頭・締切の回なし・発走時刻なし)でも、要約は分析時刻と「配分なし」を出し、無い項目は行ごと出さない", () => {
        const bare = analysis({ allocation: null, close: null, model: null, horses: [rich().horses[1]!, rich().horses[3]!] });
        const t = tree(bare);
        expect(byClass(t, "summary"), "前提: 要約は出る").toHaveLength(1);
        const s = byClass(t, "summary")[0]!;
        expect(byClass(s, "summary-analyzed").map(textOf)).toEqual(["分析時刻: 2026-06-28 14:00"]);
        expect(byClass(s, "summary-bet-line").map(textOf)).toEqual(["配分なし"]);
        for (const cls of ["summary-marks", "summary-marked", "summary-bets", "summary-bet", "summary-start", "summary-close"]) {
          expect(byClass(s, cls), cls).toHaveLength(0);
        }
        // 対照: 材料を足すと、同じ行が出る(上の「出ない」が、実装の抜けでなく入力によること)
        const full = byClass(tree(rich()), "summary")[0]!;
        for (const cls of ["summary-marks", "summary-marked", "summary-bets", "summary-bet", "summary-start", "summary-close"]) {
          expect(byClass(full, cls).length, cls).toBeGreaterThan(0);
        }
      });

      it("閲覧者(readOnly)にも、管理者と同じ要約を出す(文字が同じ)", () => {
        const admin = byClass(tree(rich(), { readOnly: false }), "summary")[0]!;
        const viewer = byClass(tree(rich(), { readOnly: true }), "summary")[0]!;
        expect(textOf(admin).length, "前提: 空でない").toBeGreaterThan(20);
        expect(textOf(viewer)).toBe(textOf(admin));
      });

      it("配分が「未設定」の分析でも、要約には設定への案内(括弧書き)を出さない(閲覧者・管理者とも「配分なし」だけ)", () => {
        const unset = rich({ allocation: { ...ALLOC, route: "unset", bankroll: 0, perRaceCap: 0, bets: [] }, close: null }); // 資金が未設定なら再計算の回は ok にならない(`close` なし)
        for (const readOnly of [false, true]) {
          const s = byClass(tree(unset, { readOnly }), "summary")[0]!;
          expect(textOf(s)).toContain("配分なし");
          expect(textOf(s)).not.toContain("設定");
        }
      });

      describe("説明文の折りたたみ(仕組みを見る)", () => {
        const toggles = (t: VNode): VNode[] => byClass(t, "notes-toggle");

        it("既定は閉じる: 4 つの説明文(単勝・複勝・タイム指数・隊列図の注記)は出さず、開閉のボタンが「▸ 仕組みを見る」(aria-expanded=false・data-analysis)", () => {
          const t = tree(rich());
          for (const cls of NOTE_CLASSES) expect(byClass(t, cls), cls).toHaveLength(0);
          expect(byClass(t, "formation"), "前提: 隊列図の節自体は出ている").toHaveLength(1);
          expect(byClass(t, "horse-list").length, "前提: 馬のカードは出ている").toBeGreaterThan(0);
          const ts = toggles(t);
          expect(ts).toHaveLength(2); // 「馬ごとの評価」の中と「想定隊列図」の中
          expect(ts.map(textOf)).toEqual(["▸ 仕組みを見る", "▸ 仕組みを見る"]);
          expect(ts.map((b) => b.attrs?.["aria-expanded"])).toEqual(["false", "false"]);
          expect(ts.map((b) => b.attrs?.["data-analysis"])).toEqual(["7", "7"]);
          expect(ts.every((b) => b.tag === "button")).toBe(true);
        });

        it("開くと、4 つの説明文が出る(文面は変えない)。ボタンは「▾ 仕組みを見る」(aria-expanded=true)。説明文は馬のカードの一覧より前", () => {
          const t = tree(rich(), { notesOpen: true });
          expect(byClass(t, "win-odds-note").map(textOf)).toEqual([WIN_ODDS_NOTE]);
          expect(byClass(t, "place-odds-note").map(textOf)).toEqual([PLACE_ODDS_NOTE]);
          expect(byClass(t, "time-index-note").map(textOf)).toEqual(["タイム指数: 説明の文。"]);
          expect(byClass(t, "formation-note")).toHaveLength(1);
          expect(textOf(byClass(t, "formation-note")[0]!).length).toBeGreaterThan(20);
          expect(toggles(t).map(textOf)).toEqual(["▾ 仕組みを見る", "▾ 仕組みを見る"]);
          expect(toggles(t).map((b) => b.attrs?.["aria-expanded"])).toEqual(["true", "true"]);
          const horses = byClass(t, "horses")[0]!;
          const kids = (horses.children ?? []).filter((x): x is VNode => typeof x !== "string").map((k) => String(k.attrs?.["class"] ?? ""));
          expect(kids.findIndex((c) => c.includes("win-odds-note"))).toBeLessThan(kids.findIndex((c) => c.includes("horse-table-wrap"))); // Issue #740: 旧カードの一覧(horse-list)の代わりに表
          expect(kids.findIndex((c) => c.includes("notes-toggle"))).toBeLessThan(kids.findIndex((c) => c.includes("win-odds-note")));
        });

        it("ボタンのタップは onToggleNotes(分析 id, 押したあとの状態)。閉→開と開→閉。引数は data-analysis と同じ値", () => {
          const calls: [number, boolean][] = [];
          const actions: ViewActions = { ...noopActions, onToggleNotes: (id, open) => void calls.push([id, open]) };
          for (const b of toggles(tree(rich(), {}, actions))) b.on!.click!();
          expect(calls).toEqual([[7, true], [7, true]]);
          for (const b of toggles(tree(rich(), { notesOpen: true }, actions))) b.on!.click!();
          expect(calls.slice(2)).toEqual([[7, false], [7, false]]);
          const other = rich({ id: 42 });
          const t = tree(other, {}, actions);
          expect(toggles(t).map((b) => b.attrs?.["data-analysis"])).toEqual(["42", "42"]);
          toggles(t)[0]!.on!.click!();
          expect(calls[4]).toEqual([42, true]);
        });

        it("説明文が 1 つも無い節にはボタンを出さない(馬ごとの評価: 想定が全頭『-』・タイム指数の説明なし。隊列図: 脚質の分かる馬が 2 頭未満)", () => {
          const plain = rich({
            timeIndexNote: null,
            horses: rich().horses.map((h) => ({ ...h, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null, legStyle: null, earlyPos: null, timeIndexLine: null })),
          });
          const t = tree(plain, { notesOpen: true });
          expect(byClass(t, "horses"), "前提: 馬ごとの評価は出る").toHaveLength(1);
          expect(byClass(t, "formation"), "前提: 隊列図は出ない").toHaveLength(0);
          expect(toggles(t)).toHaveLength(0);
          for (const cls of NOTE_CLASSES) expect(byClass(t, cls), cls).toHaveLength(0);
          // 対照: 同じ入力で想定を 1 頭だけ入れると、馬ごとの評価のボタンだけが出る
          const one = rich({ timeIndexNote: null, horses: plain.horses.map((h, i) => (i === 0 ? { ...h, fairWinOdds: 3.2, winOdds: 4.1 } : h)) });
          expect(toggles(tree(one))).toHaveLength(1);
        });

        it("馬ごとの評価のボタンは、説明文が 1 つでも残れば出す(単勝だけ・複勝だけ・タイム指数だけ)。3 つとも無ければ出さない", () => {
          const base = rich({ timeIndexNote: null }).horses;
          const horsesOnly = (over: Partial<AnalysisDetail["horses"][number]>) => base.map((h) => ({ ...h, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null, legStyle: null, earlyPos: null, timeIndexLine: null, ...over }));
          const cases: readonly [string, AnalysisDetail, string[]][] = [
            ["単勝だけ", rich({ timeIndexNote: null, horses: horsesOnly({ fairWinOdds: 3.2, winOdds: 4.1 }) }), ["win-odds-note"]],
            ["複勝だけ", rich({ timeIndexNote: null, horses: horsesOnly({ fairPlaceOdds: 1.4, actualPlaceOddsMin: 1.5, actualPlaceOddsMax: 2.3 }) }), ["place-odds-note"]],
            ["タイム指数だけ", rich({ timeIndexNote: "タイム指数: 説明の文。", horses: horsesOnly({}) }), ["time-index-note"]],
            ["3 つとも無い", rich({ timeIndexNote: null, horses: horsesOnly({}) }), []],
          ];
          for (const [label, a, shown] of cases) {
            const closed = tree(a);
            const open = tree(a, { notesOpen: true });
            // 隊列図のボタンは出ない入力(脚質なし)なので、ボタンの数は「馬ごとの評価」の分だけ
            expect(byClass(closed, "formation"), `${label}: 前提: 隊列図は出ない`).toHaveLength(0);
            expect(toggles(closed), label).toHaveLength(shown.length === 0 ? 0 : 1);
            for (const cls of NOTE_CLASSES) expect(byClass(closed, cls), `${label}(閉): ${cls}`).toHaveLength(0);
            for (const cls of NOTE_CLASSES) expect(byClass(open, cls), `${label}(開): ${cls}`).toHaveLength(shown.includes(cls) ? 1 : 0);
          }
        });

        it("`<details>`・`<summary>` は使わない。許可リストの要素・属性だけで組み立てられる(閉・開とも)", () => {
          for (const notesOpen of [false, true]) {
            const { tags, texts } = mountAll(tree(rich(), { notesOpen }));
            expect(tags.filter((x) => ["details", "summary"].includes(x))).toEqual([]);
            expect(texts.some((x) => x.includes("仕組みを見る"))).toBe(true);
          }
        });

        it("クリック処理を持つボタンは data-analysis を持つ(createMounter は関数を比較しない。引数が木に出ていないと古い処理が残る)", () => {
          const handlers = (t: VNode) => findAll(t, (n) => n.on?.click !== undefined && String(n.attrs?.["class"]) === "notes-toggle");
          expect(handlers(tree(rich()))).toHaveLength(2);
          for (const b of handlers(tree(rich()))) expect(Object.keys(b.attrs ?? {}).filter((k) => k.startsWith("data-"))).toEqual(["data-analysis"]);
        });
      });
    });
  }

  it("発走前のカードで結果を畳んだとき(resultOpen: false)は、要約も描画しない(開いたときだけ出る)", () => {
    expect(byClass(cardOf(rich(), { resultOpen: true }), "summary"), "前提: 開いていれば出る").toHaveLength(1);
    expect(byClass(cardOf(rich(), { resultOpen: false }), "summary")).toHaveLength(0);
  });
});

/**
 * Issue #546-2: 馬ごとの評価の表(結果画面とカードの中の両方)。置き場所は「馬ごとの評価」の節の説明文の下・カードの一覧より前。
 * 守ること: 既存の節の class(`horse`・`marked`・`bet`・`positive`・`ev-plus`・`horse-list`)と重ならない・列見出しはボタン(aria-sort・矢印の文字・data-*)・
 * 強調は文字(印の列・EV の列)・外から来た文字列はテキストだけ・閲覧者にも同じ・カードは残す・`<details>` は使わない。
 */
describe("馬ごとの評価の表(Issue #546-2)", () => {
  const HORSES_T: AnalysisDetail["horses"] = [
    { umaban: 1, name: "アルファ", prior: 0.3, adjustedProb: 0.2, placeOddsMin: 3.0, ev: 0.9, isPositive: false, mark: "◎", reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: 8.0, winOdds: 12.0, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
    { umaban: 2, name: "ブラボー", prior: 0.5, adjustedProb: 0.6, placeOddsMin: null, ev: 1.4, isPositive: true, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: 3.0, winOdds: 3.5, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
    { umaban: 3, name: "<b>チャーリー</b>", prior: 0.1, adjustedProb: 0.1, placeOddsMin: 1.5, ev: null, isPositive: false, mark: "▲", reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: null, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
  ];
  const mk = (over: Partial<AnalysisDetail> = {}): AnalysisDetail => analysis({ horses: HORSES_T, ...over });
  const resultOf = (a: AnalysisDetail, over: { readOnly?: boolean; horseSort?: HorseSort } = {}, actions: ViewActions = noopActions): VNode =>
    renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a), ...over }), actions);
  const cardOf = (a: AnalysisDetail, over: { readOnly?: boolean; horseSort?: HorseSort } = {}, actions: ViewActions = noopActions): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a }, ...over })), actions);
  };
  const screens: readonly [string, typeof resultOf][] = [
    ["結果画面", resultOf],
    ["発走前のカードの中", cardOf],
  ];
  const kids = (n: VNode): VNode[] => (n.children ?? []).filter((x): x is VNode => typeof x !== "string");
  const rowsOf = (t: VNode): VNode[] => byClass(t, "eval-row");
  const umabanOf = (r: VNode): string => textOf(findAll(r, (n) => n.tag === "td")[0]!);

  for (const [name, tree] of screens) {
    describe(name, () => {
      it("表は 1 つで、『馬ごとの評価』の節の中・説明文(仕組みを見る)の下・カードの一覧より前。見出しの行に th が列の数だけ", () => {
        const t = tree(mk());
        const section = byClass(t, "horses")[0]!;
        const wraps = byClass(section, "horse-table-wrap");
        expect(wraps).toHaveLength(1);
        expect(findAll(t, (n) => n.tag === "table")).toHaveLength(1);
        const order = kids(section).map((k) => String(k.attrs?.["class"] ?? k.tag));
        const wrapAt = order.findIndex((c) => c.includes("horse-table-wrap"));
        const listAt = order.findIndex((c) => c.includes("horse-list"));
        const toggleAt = order.findIndex((c) => c.includes("notes-toggle"));
        expect(wrapAt).toBeGreaterThan(-1);
        expect(listAt, "Issue #740: 旧カードの縦の並び(horse-list)は節の直下に無い(馬の詳しい中身は表の行の直後に開く)").toBe(-1);
        expect(toggleAt, "前提: 説明文のボタンがある").toBeGreaterThan(-1);
        expect(wrapAt).toBeGreaterThan(toggleAt);
        expect(findAll(t, (n) => n.tag === "th")).toHaveLength(7); // LLM なし: 馬番・印・馬名・3着内率・EV・単勝・複勝下限
        expect(findAll(t, (n) => n.tag === "details" || n.tag === "summary")).toHaveLength(0);
      });

      it("行は既定で馬番の昇順。LLM が効いた分析では『LLM補正後』の列が増える(th が 8)。LLM なしでは出さない", () => {
        const t = tree(mk());
        expect(rowsOf(t).map(umabanOf)).toEqual(["1", "2", "3"]);
        expect(textOf(t)).not.toContain("LLM補正後 ");
        const llm = tree(mk({ model: "claude-x" }));
        expect(findAll(llm, (n) => n.tag === "th")).toHaveLength(8);
        const first = findAll(rowsOf(llm)[0]!, (n) => n.tag === "td").map(rawTextOf);
        expect(first).toEqual(["1", "◎", "▾ アルファ", "30.0%", "20.0%", "0.90", "12.0倍", "3.0"]); // Issue #740: 馬名の列は開閉のボタン(全頭を開いた状態なので「▾ 馬名」)
      });

      it("列見出しはボタン(馬番・3着内率・EV・単勝・複勝下限。印・馬名は対象外)。aria-sort は今の列だけ ascending/descending、矢印は文字", () => {
        const t = tree(mk());
        const buttons = byClass(t, "sort-button");
        expect(buttons.map((b) => b.attrs?.["data-sort-key"])).toEqual(["umaban", "prior", "ev", "winOdds", "placeOddsMin"]);
        const ths = findAll(t, (n) => n.tag === "th");
        expect(ths.map((th) => th.attrs?.["aria-sort"])).toEqual(["ascending", undefined, undefined, "none", "none", "none", "none"]);
        expect(textOf(buttons[0]!)).toBe("馬番 ▲");
        expect(textOf(buttons[1]!)).toBe("3着内率");
        const sorted = tree(mk(), { horseSort: { key: "ev", dir: "desc" } });
        const ths2 = findAll(sorted, (n) => n.tag === "th");
        expect(ths2.map((th) => th.attrs?.["aria-sort"])).toEqual(["none", undefined, undefined, "none", "descending", "none", "none"]);
        expect(textOf(byClass(sorted, "sort-button")[2]!)).toBe("EV ▼");
        expect(rowsOf(sorted).map(umabanOf), "EV の大きい順。null の馬 3 は末尾").toEqual(["2", "1", "3"]);
      });

      it("ボタンは data-analysis・data-sort-key・data-sort-dir(押したあとの向き)を持ち、押すと onSortHorses(分析 id・列・向き)。createMounter は関数を比べないので、引数が木に出ている", () => {
        const calls: unknown[][] = [];
        const actions: ViewActions = { ...noopActions, onSortHorses: (...args) => calls.push(args) };
        const t = tree(mk(), {}, actions);
        const buttons = byClass(t, "sort-button");
        expect(buttons).toHaveLength(5);
        for (const b of buttons) {
          expect(Object.keys(b.attrs ?? {}).filter((k) => k.startsWith("data-")).sort()).toEqual(["data-analysis", "data-sort-dir", "data-sort-key"]);
          expect(b.attrs?.["data-analysis"]).toBe("7");
          expect(b.on?.click).toBeTypeOf("function");
        }
        expect(buttons.map((b) => b.attrs?.["data-sort-dir"])).toEqual(["desc", "desc", "desc", "asc", "asc"]); // 馬番は今 asc → 次 desc。EV・3着内率は初期値 desc
        for (const b of buttons) b.on!.click!();
        expect(calls).toEqual([[7, "umaban", "desc"], [7, "prior", "desc"], [7, "ev", "desc"], [7, "winOdds", "asc"], [7, "placeOddsMin", "asc"]]);
        // 同じ列をもう一度押すと向きが逆: 3着内率を大きい順にした後の木では、3着内率のボタンの次の向きは asc
        const after = tree(mk(), { horseSort: { key: "prior", dir: "desc" } }, actions);
        expect(byClass(after, "sort-button").map((b) => b.attrs?.["data-sort-dir"])).toEqual(["asc", "asc", "desc", "asc", "asc"]);
      });

      it("強調は文字: 印のある行は eval-marked(印の列に記号)、EV プラスの行は eval-positive(EV の列の下に小さく『EVプラス』〈ev-table-plus〉)。色だけに頼らない", () => {
        const t = tree(mk());
        const rows = rowsOf(t);
        expect(rows.map((r) => String(r.attrs?.["class"]))).toEqual(["eval-row eval-marked", "eval-row eval-positive", "eval-row eval-marked"]);
        expect(byClass(t, "ev-table-plus")).toHaveLength(1);
        expect(textOf(byClass(t, "ev-table-plus")[0]!)).toBe("EVプラス");
        const evCell = findAll(rows[1]!, (n) => n.tag === "td")[4]!;
        expect(evCell.children?.[0], "値の文字列の後ろに、小さい文字の『EVプラス』").toBe("1.40");
        expect((evCell.children?.[1] as VNode).attrs?.["class"]).toBe("ev-table-plus");
        expect(findAll(rows[0]!, (n) => n.tag === "td").map(textOf)[1]).toBe("◎");
        expect(findAll(rows[1]!, (n) => n.tag === "td").map(textOf)[1], "印の無い馬は空").toBe("");
        // 印も EV プラスも無い行は class が eval-row だけ
        const plain = tree(analysis({ horses: [{ ...HORSES_T[0]!, mark: null }] }));
        expect(rowsOf(plain).map((r) => String(r.attrs?.["class"]))).toEqual(["eval-row"]);
        // 印と EV プラスの両方
        const both = tree(analysis({ horses: [{ ...HORSES_T[1]!, mark: "〇" }] }));
        expect(rowsOf(both).map((r) => String(r.attrs?.["class"]))).toEqual(["eval-row eval-marked eval-positive"]);
      });

      it("値の無い馬(EV・単勝・複勝下限)のセルは「-」。推定の EV は『(推定)』付きのまま、補修の『直』は表に出さない", () => {
        const t = tree(mk({ evEstimated: true }));
        const cells = (i: number) => findAll(rowsOf(t)[i]!, (n) => n.tag === "td").map(rawTextOf);
        expect(cells(2)).toEqual(["3", "▲", "▾ <b>チャーリー</b>", "10.0%", "-", "-", "1.5"]); // Issue #740: 馬名の列は開閉のボタン
        expect(cells(0)[4]).toBe("0.90(推定)");
        expect(cells(1)[6]).toBe("-");
        const repaired = tree(analysis({ horses: [{ ...HORSES_T[0]!, mark: "〇", markFrom: "◎" } as AnalysisDetail["horses"][number]] }));
        expect(textOf(rowsOf(repaired)[0]!)).not.toContain("直");
      });

      it("外から来る文字列(馬名・印)はテキストだけ: 馬名の <b> は要素にならず、そのまま文字", () => {
        const t = tree(mk());
        expect(findAll(t, (n) => n.tag === "b")).toHaveLength(0);
        const { tags, texts } = mountAll(t);
        expect(tags).not.toContain("b");
        expect(texts.some((x) => x.includes("<b>チャーリー</b>")), "馬名は文字のまま(開閉のボタンの文字の中)").toBe(true);
        expect(tags, "表の要素が許可リストつきのアダプタで作れる").toEqual(expect.arrayContaining(["table", "thead", "tbody", "tr", "th", "td"]));
      });

      it("既存の節の class と重ならない: 表の中に horse・horse-list・marked・bet・positive・ev-plus は無く、カードの数は馬の数のまま", () => {
        const t = tree(mk());
        const wrap = byClass(t, "horse-table-wrap")[0]!;
        // Issue #740: 表の行(eval-row)の中に、既存の節の class は無い。詳しい中身(旧カード=horse)は、開いた馬の行の直後の詳しい行(eval-detail)の中だけにある(全頭を開いた状態で 3)。
        for (const r of byClass(wrap, "eval-row")) for (const cls of ["horse", "horse-list", "marked", "bet", "positive", "ev-plus", "mark", "top-prob"]) expect(byClass(r, cls), cls).toHaveLength(0);
        expect(byClass(t, "horse"), "詳しい中身は開いた馬の数").toHaveLength(3);
        expect(byClass(byClass(wrap, "eval-detail")[0]!, "horse")).toHaveLength(1);
        expect(byClass(t, "horse").every((x) => byClass(wrap, "eval-detail").some((d) => byClass(d, "horse").includes(x)))).toBe(true);
        expect(byClass(t, "marked")).toHaveLength(2);
        expect(byClass(t, "horse-list").length).toBeGreaterThan(0);
      });

      it("表を overflow-x の枠(horse-table-wrap。role=region・aria-label)に入れる", () => {
        const wrap = byClass(tree(mk()), "horse-table-wrap")[0]!;
        expect(wrap.attrs?.["role"]).toBe("region");
        expect(String(wrap.attrs?.["aria-label"])).toContain("馬ごとの評価");
        expect(findAll(wrap, (n) => n.tag === "table")).toHaveLength(1);
      });

      it("Issue #582: 3着内率・LLM補正後のセルに、数字の下に細い棒(progress。value は千分率・max=1000・aria-hidden)。数字の文字列は今のまま", () => {
        const t = tree(mk({ model: "claude-x" }));
        const cellsOf = (i: number) => findAll(rowsOf(t)[i]!, (n) => n.tag === "td");
        const barOf = (td: VNode): VNode[] => findAll(td, (n) => n.tag === "progress");
        // 3着内率(3 列目の次=index 3)と LLM補正後(index 4)にだけ棒。EV 以降には出ない
        const tds = cellsOf(0);
        expect(barOf(tds[3]!)).toHaveLength(1);
        expect(barOf(tds[4]!)).toHaveLength(1);
        for (const i of [0, 1, 2, 5, 6, 7]) expect(barOf(tds[i]!), `列 ${i} には棒が無い`).toHaveLength(0);
        expect(findAll(t, (n) => n.tag === "progress" && String(n.attrs?.["class"]) === "horse-bar")).toHaveLength(6); // 3 頭 × 2 列
        // 値が数字(0.3 → 300、0.2 → 200)と一致する
        expect(barOf(tds[3]!)[0]!.attrs).toMatchObject({ class: "horse-bar", value: "300", max: "1000", "aria-hidden": "true" });
        expect(barOf(tds[4]!)[0]!.attrs).toMatchObject({ value: "200", max: "1000", "aria-hidden": "true" });
        expect(barOf(cellsOf(1)[3]!)[0]!.attrs?.["value"]).toBe("500");
        expect(barOf(cellsOf(1)[4]!)[0]!.attrs?.["value"]).toBe("600");
        // 数字の文字列は変わらない(棒は子の末尾。textContent は数字だけ)
        expect(rowsOf(t).map((r) => findAll(r, (n) => n.tag === "td").map(rawTextOf).slice(3, 5))).toEqual([["30.0%", "20.0%"], ["50.0%", "60.0%"], ["10.0%", "10.0%"]]);
        expect(tds[3]!.children![0]).toBe("30.0%");
        // LLM なしでは補正後の列ごと無いので、棒は 3 着内率の 3 本だけ
        expect(findAll(tree(mk()), (n) => n.tag === "progress")).toHaveLength(3);
      });

      it("Issue #582: 値が無い(null)・非有限のときは棒を出さず数字(または -)だけ。範囲外は 0〜1000 に収める", () => {
        const odd = (prior: number | null, adjustedProb: number | null): AnalysisDetail =>
          analysis({ model: "claude-x", horses: [{ ...HORSES_T[0]!, prior, adjustedProb } as unknown as AnalysisDetail["horses"][number]] });
        const bars = (a: AnalysisDetail): string[] => findAll(tree(a), (n) => n.tag === "progress").map((n) => String(n.attrs?.["value"]));
        expect(bars(odd(0.25, 0.4)), "前提: 値があれば 2 本").toEqual(["250", "400"]);
        expect(bars(odd(null, 0.4))).toEqual(["400"]);
        expect(bars(odd(Number.NaN, Number.POSITIVE_INFINITY))).toEqual([]);
        expect(bars(odd(-0.2, 1.5)), "0 未満は 0、1 超は 1000").toEqual(["0", "1000"]);
      });

      it("Issue #582: 棒の属性は許可リストの範囲(style を使わない)。実 DOM のアダプタで作れる", () => {
        const { tags } = mountAll(tree(mk({ model: "claude-x" })));
        expect(tags).toContain("progress");
        expect(JSON.stringify(tree(mk({ model: "claude-x" })))).not.toContain('"style"');
      });

      it("閲覧者(readOnly)にも同じ表(行・列・並べ替えのボタン)を出す", () => {
        const admin = tree(mk({ model: "claude-x" }), { readOnly: false });
        const viewer = tree(mk({ model: "claude-x" }), { readOnly: true });
        expect(rowsOf(admin), "前提: 管理者に行がある").toHaveLength(3);
        // ハンドラ(関数)は比べない。木の JSON(createMounter が比べるもの)が同じ
        expect(JSON.stringify(byClass(viewer, "horse-table-wrap"))).toBe(JSON.stringify(byClass(admin, "horse-table-wrap")));
      });

      it("馬が 0 頭の分析は表を出さない(枠ごと無い)", () => {
        const t = tree(analysis({ horses: [] }));
        expect(byClass(t, "horse-table-wrap")).toHaveLength(0);
        expect(findAll(t, (n) => n.tag === "table")).toHaveLength(0);
      });
    });
  }
});

/**
 * Issue #643: 馬ごとの評価の表の「騎手(参考)」「調教師(参考)」の列(結果画面と、発走前のカードの中)。セルは 名前・値・件数。
 * 件数が少ない(50 未満)ときは薄い字(class)と「少」の文字(色だけに頼らない)。注記は表の下に 1 回。名前は外から来る文字列なので、テキストノードだけ。
 */
describe("騎手・調教師の指標の列の VNode(Issue #643)", () => {
  const person = (name: string | null, edge: number | null, n: number | null) => ({ name, edge, n });
  const MARKET: AnalysisDetail["horses"] = [
    { umaban: 1, name: "アルファ", prior: 0.3, adjustedProb: 0.2, placeOddsMin: 3.0, ev: 0.9, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: 12.0, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null, marketEdge: { jockey: person("騎手A", 0.03, 312), trainer: person("厩舎A", -0.0125, 49) } },
    { umaban: 2, name: "ブラボー", prior: 0.5, adjustedProb: 0.6, placeOddsMin: null, ev: 1.4, isPositive: true, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: 3.5, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null, marketEdge: { jockey: person("<b>騎手B</b>", null, null), trainer: person("厩舎B", 0.02, 50) } },
  ];
  const NOTE = "注記(<i>外から来ない固定の文</i>)";
  const mk = (over: Partial<AnalysisDetail> = {}): AnalysisDetail => analysis({ horses: MARKET, marketEdgeNote: NOTE, ...over });
  const resultOf = (a: AnalysisDetail): VNode => renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a) }), noopActions);
  const cardOf = (a: AnalysisDetail): VNode => {
    const rows = [row("morning", "done", { prior: true }), row("pre_race", "done", { analysisId: 7 })];
    return renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior: null }, result: { kind: "ready", analysis: a } })), noopActions);
  };
  const screens: readonly [string, (a: AnalysisDetail) => VNode][] = [
    ["結果画面", resultOf],
    ["発走前のカードの中", cardOf],
  ];
  const rowsOf = (t: VNode): VNode[] => byClass(t, "eval-row");
  const tds = (r: VNode): VNode[] => findAll(r, (n) => n.tag === "td");

  for (const [name, tree] of screens) {
    describe(name, () => {
      it("th は 既存 7 + 2、各行の td も 9。見出しは「騎手(参考)」「調教師(参考)」(並べ替えのボタンにしない)。既存のセルは変わらない", () => {
        const t = tree(mk());
        const ths = findAll(t, (n) => n.tag === "th");
        expect(ths.map(textOf).slice(-2)).toEqual(["騎手(参考)", "調教師(参考)"]);
        expect(ths).toHaveLength(9);
        expect(byClass(t, "sort-button")).toHaveLength(5);
        expect(ths.slice(-2).every((th) => th.attrs?.["aria-sort"] === undefined)).toBe(true);
        for (const r of rowsOf(t)) expect(tds(r)).toHaveLength(9);
        expect(tds(rowsOf(t)[0]!).map(rawTextOf).slice(0, 7)).toEqual(["1", "", "▾ アルファ", "30.0%", "0.90", "12.0倍", "3.0"]); // Issue #740: 馬名の列は開閉のボタン
      });

      it("セルは 名前・値・件数。件数 49 は「少」と薄い字(market-few)、50 は出さない。値が無い人は「—」(件数は出さない)。名前は残す", () => {
        const t = tree(mk());
        const [r1, r2] = rowsOf(t);
        const cell = (r: VNode, i: number) => tds(r)[i]!;
        expect(rawTextOf(cell(r1!, 7))).toBe("騎手A +3.0pt n=312");
        expect(byClass(cell(r1!, 7), "market-few")).toHaveLength(0);
        expect(byClass(cell(r1!, 7), "market-few-mark")).toHaveLength(0);
        expect(rawTextOf(cell(r1!, 8))).toBe("厩舎A -1.3pt n=49 少");
        expect(byClass(cell(r1!, 8), "market-few")).toHaveLength(1);
        expect(textOf(byClass(cell(r1!, 8), "market-few-mark")[0]!), "色に頼らない印は文字").toBe("少");
        expect(rawTextOf(cell(r2!, 8))).toBe("厩舎B +2.0pt n=50");
        expect(byClass(cell(r2!, 8), "market-few")).toHaveLength(0);
        expect(rawTextOf(cell(r2!, 7))).toBe("<b>騎手B</b> —");
        expect(byClass(cell(r2!, 7), "market-n")).toHaveLength(0);
      });

      it("★外から来る名前(<b>)はテキストだけ: 要素にならず、そのまま文字。実 DOM のアダプタで作れる", () => {
        const t = tree(mk());
        expect(findAll(t, (n) => n.tag === "b")).toHaveLength(0);
        expect(findAll(t, (n) => n.tag === "i")).toHaveLength(0);
        const { tags, texts } = mountAll(t);
        expect(tags).not.toContain("b");
        expect(texts).toContain("<b>騎手B</b>");
        expect(texts).toContain(NOTE);
      });

      it("注記は表の枠の下に 1 回(market-note)。列を出さないとき(注記なし)は注記も無い", () => {
        const t = tree(mk());
        const notes = byClass(t, "market-note");
        expect(notes).toHaveLength(1);
        expect(textOf(notes[0]!)).toBe(NOTE);
        const section = byClass(t, "horses")[0]!;
        const order = (section.children ?? []).filter((x): x is VNode => typeof x !== "string").map((k) => String(k.attrs?.["class"] ?? k.tag));
        const wrapAt = order.findIndex((c) => c.includes("horse-table-wrap"));
        expect(order[wrapAt + 1], "枠の直後").toContain("market-note");
        const none = tree(mk({ marketEdgeNote: null }));
        expect(byClass(none, "market-note")).toHaveLength(0);
        expect(findAll(none, (n) => n.tag === "th")).toHaveLength(7);
        expect(textOf(none)).not.toContain("参考");
      });

      it("閲覧者にも同じ(木が同じ)", () => {
        const a = mk();
        const admin = renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a), readOnly: false }), noopActions);
        const viewer = renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a), readOnly: true }), noopActions);
        expect(JSON.stringify(byClass(viewer, "market-note"))).toBe(JSON.stringify(byClass(admin, "market-note")));
        expect(JSON.stringify(byClass(viewer, "horse-table-wrap"))).toBe(JSON.stringify(byClass(admin, "horse-table-wrap")));
      });
    });
  }
});

/** Issue #796: 別の Worker が計算した確率の列の VNode。注記は表の下に 1 回(テキストノードだけ)。値が無い馬は「—」。 */
describe("別の Worker が計算した確率の列の VNode(Issue #796)", () => {
  const MODEL: AnalysisDetail["horses"] = [
    { umaban: 1, name: "アルファ", prior: 0.3, adjustedProb: 0.2, placeOddsMin: 3.0, ev: 0.9, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: 12.0, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null, modelProb: 0.25, modelEv: 2 },
    { umaban: 2, name: "ブラボー", prior: 0.5, adjustedProb: 0.6, placeOddsMin: null, ev: 1.4, isPositive: true, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: 3.5, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null, modelProb: null, modelEv: null },
  ];
  const NOTE = "注記(<i>タグに見える文字</i>)";
  const mk = (over: Partial<AnalysisDetail> = {}): AnalysisDetail => analysis({ horses: MODEL, modelNote: NOTE, ...over });
  const resultOf = (a: AnalysisDetail): VNode => renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a) }), noopActions);
  const rowsOf = (t: VNode): VNode[] => byClass(t, "eval-row");
  const tds = (r: VNode): VNode[] => findAll(r, (n) => n.tag === "td");

  it("th は 既存 7 + 3、各行の td も 10。見出しは並べ替えのボタンにしない。値が無い馬は「—」。既存のセルは変わらない", () => {
    const t = resultOf(mk());
    const ths = findAll(t, (n) => n.tag === "th");
    expect(ths.map(textOf).slice(-3)).toEqual(["確率(新モデル)", "買い(新モデル)", "確率×発走5分前の単勝"]);
    expect(ths).toHaveLength(10);
    expect(byClass(t, "sort-button")).toHaveLength(5);
    const [r1, r2] = rowsOf(t);
    expect(tds(r1!)).toHaveLength(10);
    expect(tds(r1!).map(rawTextOf).slice(-3)).toEqual(["25.0%", "判定前", "2.00"]);
    expect(tds(r2!).map(rawTextOf).slice(-3)).toEqual(["—", "—", "—"]);
    expect(tds(r1!).map(rawTextOf).slice(0, 7)).toEqual(["1", "", "▾ アルファ", "30.0%", "0.90", "12.0倍", "3.0"]);
  });

  it("注記は表の下に 1 回。外の文字列はテキストノードだけ(タグとして解釈しない)", () => {
    const t = resultOf(mk());
    const notes = byClass(t, "market-note");
    expect(notes).toHaveLength(1);
    expect(textOf(notes[0]!)).toBe(NOTE);
    expect(findAll(notes[0]!, (n) => n.tag === "i")).toHaveLength(0);
  });

  it("注記が無ければ列も注記も出ない(MODEL が無い構成)", () => {
    const t = resultOf(analysis({ horses: MODEL }));
    expect(findAll(t, (n) => n.tag === "th")).toHaveLength(7);
    expect(byClass(t, "market-note")).toHaveLength(0);
  });
});

/** Issue #800: 補助の符号の列と暫定の見出しの VNode。 */
describe("補助の符号の列の VNode(Issue #800)", () => {
  const withSign = (stage?: string): AnalysisDetail =>
    analysis({
      horses: [
        { ...(HORSES_FOR_SIGN[0] as object), modelProb: 0.25, modelEv: 2, modelAux: { value: 0.42, rank: 2, of: 16 } },
        { ...(HORSES_FOR_SIGN[1] as object), modelProb: 0.5, modelEv: null, modelAux: null },
      ],
      modelNote: "注記",
      ...(stage === undefined ? {} : { modelStage: stage }),
    } as never);
  const resultOf = (a: AnalysisDetail): VNode => renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a) }), noopActions);
  it("th・td が 1 つ増えて 11。補助は +0.42(2位/16頭)、無い馬は —。暫定の見出しは「(暫定)」", () => {
    const t = resultOf(withSign("provisional"));
    const ths = findAll(t, (n) => n.tag === "th");
    expect(ths).toHaveLength(11);
    expect(ths.map(textOf).slice(-4)).toEqual(["確率(暫定)", "買い(新モデル)", "確率×単勝(暫定)", "補助(暫定)"]);
    const rows = byClass(t, "eval-row");
    expect(findAll(rows[0]!, (n) => n.tag === "td").map(rawTextOf).slice(-4)).toEqual(["25.0%", "判定前", "2.00", "+0.42(2位/16頭)"]);
    expect(findAll(rows[1]!, (n) => n.tag === "td").map(rawTextOf).slice(-4)).toEqual(["50.0%", "判定前", "—", "—"]);
  });
  it("確定は今までの見出し + 補助(新モデル)", () => {
    const ths = findAll(resultOf(withSign("final")), (n) => n.tag === "th");
    expect(ths.map(textOf).slice(-4)).toEqual(["確率(新モデル)", "買い(新モデル)", "確率×発走5分前の単勝", "補助(新モデル)"]);
  });
});
const HORSES_FOR_SIGN = [
  { umaban: 1, name: "アルファ", prior: 0.3, adjustedProb: 0.2, placeOddsMin: 3.0, ev: 0.9, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: 12.0, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
  { umaban: 2, name: "ブラボー", prior: 0.5, adjustedProb: 0.6, placeOddsMin: null, ev: 1.4, isPositive: true, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: 3.5, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null },
];

/**
 * Issue #806: 事前分析のカードの下の「別の Worker の確率」の節の VNode。モデル(`modelSection`。race.test が検証)の写し間違い(出し忘れ・出しすぎ・順序)と、外から来た文字列がテキストノードだけであること。
 * 新しい部品は足さず、馬ごとの評価の表と同じ枠・注記・コースの欄の class を使う。
 */
describe("別の Worker の確率の節の VNode(Issue #806)", () => {
  const FIT = { same: { runs: 2, wins: 1, top3: 2, best: 1 }, similar: { runs: 0, wins: 0, top3: 0, best: null }, unknownRing: 0 };
  const BLOCK = {
    status: "ok" as const,
    stage: "preday" as const,
    note: "注記 <b>太字</b>",
    horses: [
      { umaban: 3, prob: 0.25, ev: 2, aux: { value: 0.3, rank: 1, of: 2 }, buyState: "skip" as const, courseFit: FIT },
      { umaban: 1, prob: 0.05, ev: null, aux: null, buyState: "buy" as const },
    ],
    course: { name: "東京 芝1600", similarShape: [{ name: "中山 芝2000", s: 0.5 }], similarResults: null },
  };
  const tree = (model: unknown, rows: unknown[] = [row("morning", "done", { prior: true })], prior: unknown = PRIOR_VIEW): VNode =>
    renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows, prior, ...(model === undefined ? {} : { model }) } as RaceModelInput["status"] })), noopActions);
  const sectionOf = (t: VNode): VNode => {
    const found = byClass(t, "model-section");
    expect(found, "前提: 節が 1 つ出る").toHaveLength(1);
    return found[0]!;
  };

  it("model が無ければ節を出さない", () => {
    expect(byClass(tree(undefined), "model-section")).toHaveLength(0);
  });

  it("見出し・表(列は馬番・馬名・3着内率・確率・買い・確率×単勝・補助)・注記・各馬の成績・コースの欄が、この順で出る。表は馬ごとの評価の表の枠と同じ class", () => {
    const sec = sectionOf(tree(BLOCK));
    expect(sec.tag).toBe("section");
    expect(textOf(findAll(sec, (n) => n.tag === "h2")[0]!)).toBe("新モデルでの分析");
    const ths = findAll(sec, (n) => n.tag === "th").map(textOf);
    expect(ths).toEqual(["馬番", "馬名", "3着内率", "確率(暫定)", "買い(新モデル)", "確率×単勝(暫定)", "補助(暫定)"]);
    const trs = findAll(sec, (n) => n.tag === "tr" && findAll(n, (c) => c.tag === "td").length > 0);
    expect(trs.map((r) => findAll(r, (c) => c.tag === "td").map(rawTextOf))).toEqual([
      ["1", "", "—", "5.0%", "買い", "—", "—"],
      ["3", "アルファ", "52.3%", "25.0%", "見送り", "2.00", "+0.30(1位/2頭)"],
    ]);
    expect(byClass(sec, "horse-table-wrap")).toHaveLength(1);
    expect(byClass(sec, "horse-table")).toHaveLength(1);
    expect(byClass(sec, "sort-button"), "並べ替えのボタンは無い").toHaveLength(0);
    const fits = byClass(sec, "points-list").filter((n) => (n.attrs?.["class"] ?? "").toString().includes("model-fits"));
    expect(fits).toHaveLength(1);
    expect(fits[0]!.children!.map(rawTextOf)).toEqual(["3 アルファ: 同じコース: 2走 1勝 3着内2回(最高1着) / 似たコース: 0走"]);
    expect(byClass(sec, "course-ref")).toHaveLength(1);
    const order = (sec.children ?? []).map((c) => (typeof c === "string" ? "" : `${c.tag}.${c.attrs?.["class"] ?? ""}`));
    const at = (needle: string): number => order.findIndex((o) => o.includes(needle));
    expect([at("horse-table-wrap"), at("market-note"), at("model-fits"), at("course-ref")].every((i) => i >= 0), `前提: すべて子にある ${JSON.stringify(order)}`).toBe(true);
    expect(at("horse-table-wrap")).toBeLessThan(at("market-note"));
    expect(at("market-note")).toBeLessThan(at("model-fits"));
    expect(at("model-fits")).toBeLessThan(at("course-ref"));
  });

  it("事前分析のカードの直後・発走前のカードの前に置く", () => {
    const t = tree(BLOCK);
    const kids = (findAll(t, (n) => (n.attrs?.["class"] ?? "").toString() === "screen")[0]!.children ?? []).filter((c): c is VNode => typeof c !== "string");
    const titles = kids.filter((c) => c.tag === "section" && !(c.attrs?.["class"] ?? "").toString().includes("past-section")).map((c) => (byClass(c, "model-section").length > 0 || (c.attrs?.["class"] ?? "").toString().includes("model-section") ? "model" : textOf(findAll(c, (n) => n.tag === "h2")[0]!)));
    expect(titles).toEqual(["事前分析", "model", "発走前"]);
  });

  it("外から来た文字列(注記・馬名・コース名)は、要素にならず文字のまま(実 DOM のアダプタで作れる)", () => {
    const t = tree({ ...BLOCK, course: { name: "<i>東京</i> 芝1600", similarShape: null, similarResults: null } });
    expect(findAll(t, (n) => n.tag === "b" || n.tag === "i")).toHaveLength(0);
    const { tags, texts } = mountAll(t);
    expect(tags).not.toContain("b");
    expect(tags).not.toContain("i");
    expect(texts).toContain("注記 <b>太字</b>");
    expect(texts.some((x) => x.includes("<i>東京</i>"))).toBe(true);
  });

  it("計算なしは、見出しと注記だけ(表・成績・コースの欄は出さない)。prior が無くても出る", () => {
    const sec = sectionOf(tree({ status: "none", stage: null, note: "計算なし(準備中)", horses: [] }, [], null));
    expect(byClass(sec, "horse-table-wrap")).toHaveLength(0);
    expect(byClass(sec, "course-ref")).toHaveLength(0);
    expect(findAll(sec, (n) => n.tag === "table")).toHaveLength(0);
    expect(textOf(byClass(sec, "market-note")[0]!)).toBe("計算なし(準備中)");
  });

  it("発走前の分析が済んでいるときは、節を出さない(馬ごとの評価の表と二重にしない)", () => {
    const t = renderScreen(
      buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("pre_race", "done", { analysisId: 12 })], prior: null, model: BLOCK }, result: { kind: "ready", analysis: analysis({ id: 12 }) } })),
      noopActions,
    );
    expect(byClass(t, "model-section")).toHaveLength(0);
  });
});

/**
 * Issue #830: 新モデルの買いの判定は、独立した列「買い(新モデル)」(確率の直後)に「買い」「見送り」「判定前」の 3 語で出す。
 * 分析の詳しい中身の表(B)と、新モデルでの分析の節(A)の両方。確率のセルの下の小さい「買い」は無い。外の文字列(`buy_reason` など)は画面に出ない。
 */
describe("新モデルの買いの列の VNode(Issue #830)", () => {
  const H = (umaban: number, over: Record<string, unknown>) =>
    ({ umaban, name: `馬${umaban}`, prior: 0.3, adjustedProb: 0.2, placeOddsMin: 3.0, ev: 0.9, isPositive: false, mark: null, reason: null, highlights: [], concerns: [], winProb: null, fairWinOdds: null, winOdds: 12.0, fairPlaceOdds: null, actualPlaceOddsMin: null, actualPlaceOddsMax: null, modelProb: 0.25, modelEv: 2, ...over }) as AnalysisDetail["horses"][number];
  const tds = (r: VNode): VNode[] => findAll(r, (n) => n.tag === "td");
  const ths = (r: VNode): string[] => findAll(r, (n) => n.tag === "th").map(rawTextOf);
  const resultOf = (a: AnalysisDetail): VNode => renderScreen(buildResultModel({ route, source: { kind: "ready", analysis: a }, openHorses: allOpen(a) }), noopActions);

  it("AC3: 分析の表(B): 見出し「買い(新モデル)」が確率の直後。セルは buy「買い」・skip「見送り」・pending「判定前」。新モデルの値が無い馬は「—」", () => {
    const a = analysis({ horses: [H(1, { modelBuyState: "buy" }), H(2, { modelBuyState: "skip" }), H(3, { modelBuyState: "pending" }), H(4, {}), H(5, { modelProb: null, modelEv: null, modelBuyState: "buy" })], modelNote: "注記" });
    const t = resultOf(a);
    const heads = ths(t);
    const k = heads.findIndex((x) => x.includes("買い(新モデル)"));
    expect(k).toBeGreaterThan(0);
    expect(heads[k - 1]).toContain("確率(新モデル)");
    expect(heads[k + 1]).toContain("確率×発走5分前の単勝");
    const rows = byClass(t, "eval-row");
    expect(rows).toHaveLength(5);
    expect(tds(rows[0]!)).toHaveLength(10);
    expect(rows.map((r) => rawTextOf(tds(r)[7]!))).toEqual(["25.0%", "25.0%", "25.0%", "25.0%", "—"]);
    expect(rows.map((r) => rawTextOf(tds(r)[8]!))).toEqual(["買い", "見送り", "判定前", "判定前", "—"]);
  });

  it("AC3: 分析の表(B): 小さい「買い」は買いの列のセルだけ(確率のセルには出ない)。「EVプラス」とも別のセルで見分けられる", () => {
    const t = resultOf(analysis({ horses: [H(1, { modelBuyState: "buy", isPositive: true, ev: 1.4 }), H(2, { modelBuyState: "skip" })], modelNote: "注記" }));
    const cells = tds(byClass(t, "eval-row")[0]!);
    const plus = byClass(t, "ev-table-plus");
    expect(plus.map(textOf).sort()).toEqual(["EVプラス", "買い"]);
    expect(rawTextOf(cells[7]!)).toBe("25.0%");
    expect(rawTextOf(cells[4]!)).toContain("EVプラス");
    expect(rawTextOf(cells[4]!)).not.toContain("買い");
    expect(byClass(cells[8]!, "ev-table-plus")).toHaveLength(1);
    expect(byClass(tds(byClass(t, "eval-row")[1]!)[8]!, "ev-table-plus")).toHaveLength(0);
  });

  it("AC3: 分析の表(B): 新モデルの列が無いレース(注記なし)では、買いの列も無い", () => {
    const t = resultOf(analysis({ horses: [H(1, { modelBuyState: "buy" })] }));
    expect(ths(t).some((x) => x.includes("買い(新モデル)"))).toBe(false);
    expect(byClass(t, "ev-table-plus")).toHaveLength(0);
  });

  it("AC3: 新モデルでの分析の節(A): 確率の直後の買いの列に 3 語。外の文字列(buy_reason など)は出ない", () => {
    const block = {
      status: "ok" as const,
      stage: "final" as const,
      note: "注記",
      horses: [
        { umaban: 1, prob: 0.05, ev: null, aux: null, buyState: "buy", buy_reason: "<b>秘密の理由</b>", ev_win: 987.654 },
        { umaban: 3, prob: 0.25, ev: 2, aux: null, buyState: "skip" },
        { umaban: 4, prob: 0.1, ev: 1, aux: null, buyState: "pending" },
      ],
    };
    const t = renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("morning", "done", { prior: true })], prior: PRIOR_VIEW, model: block } as RaceModelInput["status"] })), noopActions);
    const sec = byClass(t, "model-section")[0]!;
    const heads = ths(sec);
    expect(heads.findIndex((x) => x.includes("買い(新モデル)"))).toBe(heads.findIndex((x) => x.includes("確率(新モデル)")) + 1);
    const trs = findAll(sec, (n) => n.tag === "tr" && tds(n).length > 0);
    expect(trs.map((r) => rawTextOf(tds(r)[3]!))).toEqual(["5.0%", "25.0%", "10.0%"]);
    expect(trs.map((r) => rawTextOf(tds(r)[4]!))).toEqual(["買い", "見送り", "判定前"]);
    expect(byClass(sec, "ev-table-plus")).toHaveLength(1);
    expect(JSON.stringify(t)).not.toContain("秘密の理由");
    expect(JSON.stringify(t)).not.toContain("987.654");
  });

  it("AC3: 新モデルでの分析の節(A): 計算なしは表が無く、買いの列も無い", () => {
    const block = { status: "none" as const, stage: null, note: "計算なし(準備中)", horses: [] };
    const t = renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("morning", "done", { prior: true })], prior: PRIOR_VIEW, model: block } as RaceModelInput["status"] })), noopActions);
    expect(ths(t).some((x) => x.includes("買い(新モデル)"))).toBe(false);
  });

  it("AC5: 実際の dom.ts(createMounter)を通しても throw しない。列あり(分析の表・節)・暫定・計算なし", () => {
    const doc: DomDocument = { createElement: (tag) => new DomEl(tag) as never, createTextNode: (t) => new DomText(t) as never };
    const mountOk = (tree: VNode): unknown => {
      let mounted: unknown = null;
      const mount = createMounter(doc, { replaceChildren: (n: unknown) => (mounted = n) } as never);
      expect(() => mount(tree, true)).not.toThrow();
      return mounted;
    };
    const full = mountOk(resultOf(analysis({ horses: [H(1, { modelBuyState: "buy" }), H(2, { modelBuyState: "skip" }), H(3, { modelBuyState: "pending" }), H(4, { modelProb: null, modelEv: null })], modelNote: "注記" })));
    expect(domTextOf(full)).toContain("買い(新モデル)");
    expect(domTextOf(full)).toContain("見送り");
    const prov = mountOk(resultOf(analysis({ horses: [H(1, { modelBuyState: "pending" })], modelNote: "暫定", modelStage: "provisional" } as never)));
    expect(domTextOf(prov)).toContain("判定前");
    expect(domTextOf(mountOk(resultOf(analysis({ horses: [H(1, { modelProb: null, modelEv: null })], modelNote: "新モデルの確率: 計算なし" }))))).toContain("買い(新モデル)");
    const mk = (model: unknown) => mountOk(renderScreen(buildRaceModel(raceInput({ status: { kind: "ready", rows: [row("morning", "done", { prior: true })], prior: PRIOR_VIEW, model } as RaceModelInput["status"] })), noopActions));
    const sec = mk({ status: "ok", stage: "final", note: "注記", horses: [{ umaban: 1, prob: 0.05, ev: null, aux: null, buyState: "buy" }, { umaban: 2, prob: 0.2, ev: 1, aux: null, buyState: "skip" }] });
    expect(domTextOf(sec)).toContain("見送り");
    expect(domTextOf(mk({ status: "none", stage: null, note: "計算なし", horses: [] }))).toContain("計算なし");
  });
});

class DomText {
  constructor(readonly data: string) {}
}
class DomEl {
  readonly children: unknown[] = [];
  readonly attrs = new Map<string, string>();
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  appendChild(child: unknown): void {
    this.children.push(child);
  }
  addEventListener(): void {}
}
const domTextOf = (n: unknown): string => (n instanceof DomText ? n.data : n instanceof DomEl ? n.children.map(domTextOf).join(" ") : "");
