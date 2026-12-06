import { describe, expect, it } from "vitest";
import type { DomDocument } from "../client/dom";
import { mount } from "./support/dom-mount";
import { buildListModel } from "../client/list";
import { buildSettingsModel, draftFromSettings, FIELD_ORDER, LIVE_SELECTORS, setDraftValue, WEIGHT_FIELD_ORDER, type PreviewFetchState, type SettingsModelInput } from "../client/settings-form";
import { renderScreen, type ViewActions } from "../client/view";
import type { VNode } from "../client/vnode";
import { DEFAULT_CLOUD_SETTINGS, type CloudSettings } from "../src/settings";
import { noopActions } from "./client-fakes";

/**
 * Issue #189(段階2): 設定画面の VNode と、トップの入口。モデル(`settings-form.test.ts`)→ VNode の写し間違いと、許可リスト(`dom.ts`)を通ること、
 * 入力欄の `data-field`・変更の処理が項目名に繋がること。
 */

function findAll(node: VNode | string, pred: (n: VNode) => boolean): VNode[] {
  if (typeof node === "string") return [];
  return [...(pred(node) ? [node] : []), ...(node.children ?? []).flatMap((c) => findAll(c, pred))];
}
const byClass = (tree: VNode, cls: string): VNode[] => findAll(tree, (n) => String(n.attrs?.["class"] ?? "").split(" ").includes(cls));
const textOf = (node: VNode | string): string => (typeof node === "string" ? node : (node.children ?? []).map(textOf).join(" "));
const inputs = (tree: VNode): VNode[] => findAll(tree, (n) => n.attrs?.["data-field"] !== undefined);

/** VNode を許可リストつきのアダプタで偽の document に組み立てる(許可リスト外の要素・属性があれば投げる)。 */
function mountAll(tree: VNode): void {
  const doc: DomDocument = {
    createElement: () => ({ setAttribute() {}, appendChild() {}, addEventListener() {} }),
    createTextNode: () => ({}),
  };
  mount(doc, { replaceChildren() {} }, tree);
}

const CUSTOM: CloudSettings = { ...DEFAULT_CLOUD_SETTINGS, bankroll: 500_000, perRaceCap: 50_000, includeComboOdds: true, includeTrioInAllocation: false, additionalInstruction: "1行目\n2行目", clipVariant: "wide15", analysisModel: "haiku", preRaceOffsetMinutes: 90 };
/** Issue #581: 初めは LLM分析・上級の設定が閉じているので、項目単位の検査は全部開いた木で行う(節の開閉は client-settings-sections.test.ts)。 */
const input = (over: Partial<SettingsModelInput> = {}): SettingsModelInput => ({ load: { kind: "ready", source: "d1" }, draft: draftFromSettings(CUSTOM), errors: {}, save: { kind: "idle" }, sectionOpen: { funds: true, odds: true, llm: true, advanced: true }, ...over });
const tree = (over: Partial<SettingsModelInput> = {}, actions: ViewActions = noopActions): VNode => renderScreen(buildSettingsModel(input(over)), actions);

describe("設定画面の VNode", () => {
  it("許可リスト(dom.ts)の範囲で組める(textarea・select・option・checked・inputmode・maxlength を含む)。保存中・エラー表示でも同じ", () => {
    expect(() => mountAll(tree())).not.toThrow();
    expect(() => mountAll(tree({ save: { kind: "saving" } }))).not.toThrow();
    expect(() => mountAll(tree({ errors: { bankroll: "エラー" }, save: { kind: "error", message: "失敗" } }))).not.toThrow();
    expect(() => mountAll(renderScreen(buildSettingsModel({ load: { kind: "loading" }, draft: null, errors: {}, save: { kind: "idle" } }), noopActions))).not.toThrow();
  });

  it("入力欄は 34 個(既存の 19〈Issue #656 で市場に寄せる割合を足した。18〈Issue #470 で的中確率の下限、Issue #533 で単勝・複勝の点数の上限を足した〉+ スコアリングの重み 15。Issue #218・#353)で、すべて data-field に項目名を持つ(FIELD_ORDER の順、そのあとに WEIGHT_FIELD_ORDER の順)", () => {
    const fields = inputs(tree());
    expect(fields.length).toBe(34);
    // Issue #581: 並びは節の順(資金と配分 → オッズの取得と券種 → LLM分析 → 上級の設定〈重みを含む〉)。項目の集合は FIELD_ORDER + WEIGHT_FIELD_ORDER と同じ。
    expect([...fields.map((n) => String(n.attrs?.["data-field"]))].sort()).toEqual([...FIELD_ORDER, ...WEIGHT_FIELD_ORDER].sort());
  });

  it("入力欄の要素と値: 数値は type=text(inputmode)・追加指示は textarea(maxlength=2000)・クリップ幅は select(value と option)・真偽は checkbox(checked)", () => {
    const byField = Object.fromEntries(inputs(tree()).map((n) => [String(n.attrs?.["data-field"]), n]));
    const bankroll = byField["bankroll"]!;
    expect([bankroll.tag, bankroll.attrs?.["type"], bankroll.attrs?.["value"], bankroll.attrs?.["inputmode"]]).toEqual(["input", "text", "500000", "numeric"]);
    expect(byField["kellyFraction"]!.attrs?.["inputmode"]).toBe("decimal");
    const area = byField["additionalInstruction"]!;
    expect([area.tag, area.attrs?.["value"], area.attrs?.["maxlength"]]).toEqual(["textarea", "1行目\n2行目", "2000"]);
    const select = byField["clipVariant"]!;
    expect([select.tag, select.attrs?.["value"]]).toEqual(["select", "wide15"]);
    expect((select.children ?? []).map((o) => (typeof o === "string" ? o : [o.tag, o.attrs?.["value"]]))).toEqual([["option", "default"], ["option", "wide15"]]);
    // Issue #158: 分析モデルも select(value = 下書きの値、option は4つ)。クリップ幅の選択肢が混ざっていない
    const model = byField["analysisModel"]!;
    expect([model.tag, model.attrs?.["value"]]).toEqual(["select", "haiku"]);
    expect((model.children ?? []).map((o) => (typeof o === "string" ? o : [o.tag, o.attrs?.["value"]]))).toEqual([["option", "auto"], ["option", "sonnet"], ["option", "opus"], ["option", "haiku"]]);
    const combo = byField["includeComboOdds"]!;
    expect([combo.tag, combo.attrs?.["type"], combo.attrs?.["checked"]]).toEqual(["input", "checkbox", true]);
    expect(byField["includeTrioInAllocation"]!.attrs?.["checked"]).toBeFalsy();
    expect(byField["includeWideInAllocation"]!.attrs?.["checked"]).toBe(true);
  });

  it("変更の処理は、その項目名と入力の値で onSettingsInput を呼ぶ(data-field と同じ項目名)", () => {
    const calls: [string, string][] = [];
    const actions: ViewActions = { ...noopActions, onSettingsInput: (key, value) => void calls.push([key, value]) };
    const fields = inputs(tree({}, actions));
    for (const n of fields) {
      expect(n.on?.change, String(n.attrs?.["data-field"])).toBeDefined();
      n.on!.change!(`値:${String(n.attrs?.["data-field"])}`);
    }
    expect(fields.length, "前提: 34 項目すべてに処理がある").toBe(34);
    expect(calls).toEqual(fields.map((n) => [String(n.attrs?.["data-field"]), `値:${String(n.attrs?.["data-field"])}`]));
  });

  it("Issue #189: 文字を打つ欄(数値の text・textarea)は、change に加えて input でも onSettingsInput を呼ぶ(入力中の値を、保存の直前に取りこぼさない)。checkbox・select は change だけ", () => {
    const calls: [string, string][] = [];
    const actions: ViewActions = { ...noopActions, onSettingsInput: (key, value) => void calls.push([key, value]) };
    const typed = new Set<string>(["evThreshold", "bankroll", "perRaceCap", "kellyFraction", "minHitProb", "maxWinBetsPerRace", "maxPlaceBetsPerRace", "marketShrinkWeight", "additionalInstruction", "preRaceOffsetMinutes", ...WEIGHT_FIELD_ORDER]);
    const fields = inputs(tree({}, actions));
    for (const n of fields) {
      const key = String(n.attrs?.["data-field"]);
      expect(n.on?.change, `${key} の change`).toBeDefined();
      if (typed.has(key)) {
        expect(n.on?.input, `${key} の input`).toBeDefined();
        n.on!.input!(`入力:${key}`);
      } else {
        expect(n.on?.input, `${key} は input を持たない`).toBeUndefined();
      }
    }
    expect(calls).toEqual(fields.map((n) => String(n.attrs?.["data-field"])).filter((k) => typed.has(k)).map((k) => [k, `入力:${k}`]));
    expect(typed.size).toBe(10 + 15); // 既存の10項目(Issue #656 で marketShrinkWeight を足した。9項目は(Issue #470 で minHitProb、Issue #533 で単勝・複勝の点数の上限を足した)+ 重み15項目(数値の text 欄)
  });

  it("保存ボタン(class=settings-save。文言は「保存」)のクリックは onSettingsSave。保存中は disabled・文言「保存中…」。入力欄も disabled", () => {
    let saves = 0;
    const actions: ViewActions = { ...noopActions, onSettingsSave: () => void (saves += 1) };
    const save = byClass(tree({}, actions), "settings-save");
    expect(save.length).toBe(1);
    expect(textOf(save[0]!)).toBe("保存");
    expect(save[0]!.attrs?.["disabled"]).toBeFalsy();
    save[0]!.on!.click!();
    expect(saves).toBe(1);
    const saving = tree({ save: { kind: "saving" } });
    expect(byClass(saving, "settings-save")[0]!.attrs?.["disabled"]).toBe(true);
    expect(textOf(byClass(saving, "settings-save")[0]!)).toBe("保存中…");
    expect(inputs(saving).every((n) => n.attrs?.["disabled"] === true)).toBe(true);
    expect(inputs(tree()).every((n) => !n.attrs?.["disabled"])).toBe(true);
  });

  it("再読込(class=refresh)は onRefresh。読み込み中・保存中は disabled", () => {
    let refreshes = 0;
    const actions: ViewActions = { ...noopActions, onRefresh: () => void (refreshes += 1) };
    const refresh = byClass(tree({}, actions), "refresh");
    expect(refresh.length).toBe(1);
    expect(textOf(refresh[0]!)).toBe("再読込");
    refresh[0]!.on!.click!();
    expect(refreshes).toBe(1);
    expect(byClass(tree({ save: { kind: "saving" } }), "refresh")[0]!.attrs?.["disabled"]).toBe(true);
    const loading = renderScreen(buildSettingsModel({ load: { kind: "loading" }, draft: null, errors: {}, save: { kind: "idle" } }), noopActions);
    expect(byClass(loading, "refresh")[0]!.attrs?.["disabled"]).toBe(true);
  });

  it("戻るリンクは `#`(トップ)。見出しは「設定」", () => {
    const back = byClass(tree(), "back");
    expect(back.length).toBe(1);
    expect(back[0]!.attrs?.["href"]).toBe("#");
    expect(textOf(byClass(tree(), "title")[0]!)).toBe("設定");
  });

  it("読み込み中は「読み込み中…」だけ(入力欄・保存ボタンなし)。取得の失敗は role=alert の固定の文言で、入力欄・保存ボタンなし(再読込だけ)", () => {
    const loading = renderScreen(buildSettingsModel({ load: { kind: "loading" }, draft: null, errors: {}, save: { kind: "idle" } }), noopActions);
    expect(textOf(loading)).toContain("読み込み中…");
    expect(inputs(loading)).toEqual([]);
    expect(byClass(loading, "settings-save")).toEqual([]);
    const failed = renderScreen(buildSettingsModel({ load: { kind: "error", message: "取得に失敗" }, draft: null, errors: {}, save: { kind: "idle" } }), noopActions);
    const alerts = findAll(failed, (n) => n.attrs?.["role"] === "alert");
    expect(alerts.map(textOf)).toEqual(["取得に失敗"]);
    expect(inputs(failed)).toEqual([]);
    expect(byClass(failed, "settings-save")).toEqual([]);
    expect(byClass(failed, "refresh").length).toBe(1);
  });

  it("項目ごとのエラーは、その項目の近くに role=alert で出し、入力欄に aria-invalid=true を付ける。他の項目には付けない", () => {
    const t = tree({ errors: { bankroll: "資金のエラー", kellyFraction: "ケリーのエラー" } });
    const alerts = findAll(t, (n) => n.attrs?.["role"] === "alert").map(textOf);
    expect(alerts).toEqual(["資金のエラー", "ケリーのエラー"]);
    const invalid = inputs(t).filter((n) => n.attrs?.["aria-invalid"] === "true").map((n) => n.attrs?.["data-field"]);
    expect(invalid).toEqual(["kellyFraction", "bankroll"].sort((a, b) => FIELD_ORDER.indexOf(a as never) - FIELD_ORDER.indexOf(b as never)));
    expect(invalid.length).toBe(2); // 重みの欄には付かない
  });

  it("保存の結果: 成功は通知(role=alert でない)・失敗は role=alert。source の注記と、補助文(発走何分前の注記。Issue #206 で「次の朝 9:00 の計画から反映」に変更)が出る", () => {
    const ok = tree({ save: { kind: "saved" } });
    expect(textOf(ok)).toContain("保存しました");
    expect(findAll(ok, (n) => n.attrs?.["role"] === "alert")).toEqual([]);
    const failed = tree({ save: { kind: "error", message: "保存できませんでした(固定)" } });
    expect(findAll(failed, (n) => n.attrs?.["role"] === "alert").map(textOf)).toEqual(["保存できませんでした(固定)"]);
    expect(textOf(tree({ load: { kind: "ready", source: "default" } }))).toContain("まだ保存されていません");
    expect(textOf(tree())).toContain("変更は、毎晩 21:00(日本時間)に行う翌日分の事前分析の計画から反映されます。その時刻より前に保存した変更は、翌日の分から反映されます。すでに計画した日の分は変わりません。");
    expect(textOf(tree())).not.toContain("効きません");
  });

  it("外から来た文字列(追加指示の中身)は、テキストノードでなく value として入るだけ。HTML として解釈される経路を作らない(木にスクリプトの要素が無い)", () => {
    const evil = `</textarea><script>alert(1)</script>`;
    const t = tree({ draft: setDraftValue(draftFromSettings(CUSTOM), "additionalInstruction", evil) });
    expect(findAll(t, (n) => n.tag === "script")).toEqual([]);
    expect(inputs(t).find((n) => n.attrs?.["data-field"] === "additionalInstruction")!.attrs?.["value"]).toBe(evil);
    expect(textOf(t)).not.toContain("alert(1)");
  });

  it("2 つの下書きの木は、値が違えば JSON が違う(同じ木は DOM を触らないので、値の違いが木に出ていること)", () => {
    const a = JSON.stringify(tree());
    const b = JSON.stringify(tree({ draft: setDraftValue(draftFromSettings(CUSTOM), "bankroll", "1") }));
    const c = JSON.stringify(tree({ draft: setDraftValue(draftFromSettings(CUSTOM), "includeComboOdds", "false") }));
    expect(new Set([a, b, c]).size).toBe(3);
  });
});

describe("Issue #218: スコアリングの重みの節(VNode)", () => {
  const section = (t: VNode): VNode => {
    const found = byClass(t, "weights");
    expect(found.length).toBe(1);
    return found[0]!;
  };
  const reset = (t: VNode): VNode[] => byClass(t, "weights-reset");

  it("節(section.weights)に、見出し(h2)・説明・小見出し(h3)2つ・入力欄15個がある。小見出しは「環境・状態バイアス補正」→「基礎スコア」で、各小見出しの下に 7 個・8 個の入力欄が並ぶ", () => {
    const s = section(tree());
    expect(findAll(s, (n) => n.tag === "h3").map(textOf)).toEqual(["スコアリングの重み", "環境・状態バイアス補正", "基礎スコア"]); // Issue #581: 上級の設定の中なので、節の見出しは h3(h2 は節の見出し)
    expect(inputs(s).map((n) => n.attrs?.["data-field"])).toEqual([...WEIGHT_FIELD_ORDER]);
    const groups = byClass(s, "weights-group");
    expect(groups.map((g) => inputs(g).length)).toEqual([7, 8]);
    expect(byClass(s, "weights-help").map(textOf).join("\n")).toContain("事前分析と発走前の分析の両方で使われ");
  });

  it("重みの入力欄は type=text・inputmode=decimal・値は下書きの文字・ラベルは exe と同じ日本語。ラベルが入力欄を包む(通常の項目と同じ部品)", () => {
    const byField = Object.fromEntries(inputs(section(tree({ draft: setDraftValue(draftFromSettings(CUSTOM), "biasWeightVenue", "0.75") }))).map((n) => [String(n.attrs?.["data-field"]), n]));
    const venue = byField["biasWeightVenue"]!;
    expect([venue.tag, venue.attrs?.["type"], venue.attrs?.["value"], venue.attrs?.["inputmode"]]).toEqual(["input", "text", "0.75", "decimal"]);
    expect(byField["baseScoreWeightRecentForm"]!.attrs?.["value"]).toBe("0.7");
    const labels = byClass(section(tree()), "field-label").map(textOf);
    expect(labels.length).toBe(15);
    expect(labels).toContain("競馬場適性 ");
    expect(labels.some((l) => l.startsWith("馬場状態適性(道悪)"))).toBe(true);
  });

  it("入力欄の位置: 重みは最後の節(上級の設定)の中で通常の項目の後ろ・保存ボタンの前。プレビューより前", () => {
    const t = tree({ previewOpen: true });
    const top = t.children as VNode[];
    const idx = (pred: (c: VNode) => boolean): number => top.findIndex((c) => typeof c !== "string" && pred(c));
    const weightsIndex = idx((c) => byClass(c, "weights").length > 0 || (c.attrs?.["class"] ?? "") === "weights");
    const saveIndex = idx((c) => byClass(c, "settings-save").length > 0); // 保存ボタンは帯(settings-bar)の中
    const previewIndex = idx((c) => byClass(c, "preview-toggle").length > 0);
    const lastFieldIndex = Math.max(...FIELD_ORDER.map((k) => idx((c) => inputs(c).some((n) => n.attrs?.["data-field"] === k))));
    expect(weightsIndex).toBeGreaterThanOrEqual(lastFieldIndex); // Issue #581: 重みは最後の節(上級の設定)の中にある
    const advancedKeys = inputs(top[weightsIndex] as VNode).map((n) => String(n.attrs?.["data-field"]));
    expect(advancedKeys).toEqual(["kellyFraction", "marketShrinkWeight", "preRaceOffsetMinutes", ...WEIGHT_FIELD_ORDER]); // 節の中でも、通常の項目のあとに重み
    expect(weightsIndex).toBeGreaterThan(idx((c) => inputs(c).some((n) => n.attrs?.["data-field"] === "additionalInstruction")));
    expect(saveIndex).toBeGreaterThan(weightsIndex);
    expect(previewIndex).toBeGreaterThan(weightsIndex);
    expect(saveIndex).toBeGreaterThan(previewIndex); // Issue #580: 保存の帯は画面の末尾(プレビューより後ろ)
  });

  it("変更の処理は、重みの欄でも項目名と入力の値で onSettingsInput を呼ぶ(change と input の両方)", () => {
    const calls: [string, string][] = [];
    const actions: ViewActions = { ...noopActions, onSettingsInput: (key, value) => void calls.push([key, value]) };
    for (const n of inputs(section(tree({}, actions)))) {
      const key = String(n.attrs?.["data-field"]);
      n.on!.change!(`c:${key}`);
      n.on!.input!(`i:${key}`);
    }
    expect(calls).toEqual(WEIGHT_FIELD_ORDER.flatMap((k) => [[k, `c:${k}`], [k, `i:${k}`]]));
  });

  it("「重みを既定値に戻す」ボタン(class=weights-reset)が1つ。クリックは onSettingsWeightsReset。保存中は disabled", () => {
    let n = 0;
    const actions: ViewActions = { ...noopActions, onSettingsWeightsReset: () => void (n += 1) };
    const buttons = reset(tree({}, actions));
    expect(buttons.length).toBe(1);
    expect(buttons[0]!.tag).toBe("button");
    expect(textOf(buttons[0]!)).toBe("重みを既定値に戻す");
    expect(buttons[0]!.attrs?.["disabled"]).toBeFalsy();
    buttons[0]!.on!.click!();
    expect(n).toBe(1);
    expect(reset(tree({ save: { kind: "saving" } }))[0]!.attrs?.["disabled"]).toBe(true);
    expect(byClass(section(tree()), "weights-reset").length).toBe(1); // ボタンは節の中にある
  });

  it("重みの欄のエラーは、その欄の近くに role=alert で出し、aria-invalid=true を付ける。保存中は全欄 disabled", () => {
    const t = tree({ errors: { biasWeightVenue: "重みのエラー" } });
    expect(findAll(section(t), (n) => n.attrs?.["role"] === "alert").map(textOf)).toEqual(["重みのエラー"]);
    expect(inputs(t).filter((n) => n.attrs?.["aria-invalid"] === "true").map((n) => n.attrs?.["data-field"])).toEqual(["biasWeightVenue"]);
    const saving = tree({ save: { kind: "saving" } });
    expect(inputs(section(saving)).every((n) => n.attrs?.["disabled"] === true)).toBe(true);
  });

  it("読み込み中・取得の失敗では、節もボタンも出ない。許可リスト(dom.ts)の範囲で組める", () => {
    for (const load of [{ kind: "loading" }, { kind: "error", message: "失敗" }] as const) {
      const t = renderScreen(buildSettingsModel({ load, draft: null, errors: {}, save: { kind: "idle" } }), noopActions);
      expect(byClass(t, "weights"), load.kind).toEqual([]);
      expect(reset(t), load.kind).toEqual([]);
    }
    expect(() => mountAll(tree())).not.toThrow();
  });

  it("重みの値の違いは木の JSON に出る(同じ木は DOM を触らないので、違いが木に出ていること)", () => {
    const a = JSON.stringify(tree());
    const b = JSON.stringify(tree({ draft: setDraftValue(draftFromSettings(CUSTOM), "baseScoreWeightJockey", "9") }));
    expect(a).not.toBe(b);
  });
});

describe("トップ(一覧)の設定への入口", () => {
  const route = { date: "20260628", venue: "central", race: null, analysis: null, settings: false } as const;
  const list = (): VNode => renderScreen(buildListModel({ route, list: { kind: "ready", races: [] }, board: { kind: "none" } }), noopActions);

  it("モデルの settingsHref は `#settings`", () => {
    expect(buildListModel({ route, list: { kind: "loading" }, board: { kind: "none" } }).settingsHref).toBe("#settings");
  });

  it("一覧の画面に「設定」のリンク(class=settings-link・href=#settings)が1つある。一覧が読み込み中・失敗のときも出る", () => {
    const link = byClass(list(), "settings-link");
    expect(link.length).toBe(1);
    expect(link[0]!.tag).toBe("a");
    expect(link[0]!.attrs?.["href"]).toBe("#settings");
    expect(textOf(link[0]!)).toBe("設定");
    for (const source of [{ kind: "loading" }, { kind: "error", message: "x" }] as const) {
      expect(byClass(renderScreen(buildListModel({ route, list: source, board: { kind: "none" } }), noopActions), "settings-link").length).toBe(1);
    }
  });
});

describe("Issue #201・#396: プロンプトのプレビュー(VNode。文面はサーバが組み立てて返すので、取得した文面を入力に渡す)", () => {
  /** サーバが返した文面(改行を含む)の例。組み立てそのものは `prompt-preview.test.ts` が固定する。 */
  const FETCHED: PreviewFetchState = { kind: "ready", preview: { text: "サンプルの文面\n1行目\n2行目", clamped: false, promptVersion: "v-test" } };
  const OPEN = { previewOpen: true, previewFetch: FETCHED } as const;
  const toggle = (t: VNode): VNode[] => byClass(t, "preview-toggle");
  const refresh = (t: VNode): VNode[] => byClass(t, "preview-refresh");
  const body = (t: VNode): VNode[] => byClass(t, "prompt-preview");

  it("閉じているとき: 開閉ボタン(aria-expanded=false)だけ。注記・文面・反映ボタンは無い", () => {
    const t = tree();
    expect(toggle(t).length).toBe(1);
    expect(toggle(t)[0]!.tag).toBe("button");
    expect(toggle(t)[0]!.attrs?.["aria-expanded"]).toBe("false");
    expect(textOf(toggle(t)[0]!)).toBe("LLMへ送るプロンプトのプレビューを開く");
    expect(refresh(t)).toEqual([]);
    expect(body(t)).toEqual([]);
    expect(byClass(t, "preview-note")).toEqual([]);
  });

  it("開いているとき: 開閉ボタン(aria-expanded=true・「閉じる」)・反映ボタン・注記・文面が出る", () => {
    const t = tree({ ...OPEN });
    expect(toggle(t)[0]!.attrs?.["aria-expanded"]).toBe("true");
    expect(textOf(toggle(t)[0]!)).toBe("LLMへ送るプロンプトのプレビューを閉じる");
    expect(refresh(t).length).toBe(1);
    expect(textOf(refresh(t)[0]!)).toBe("入力中の内容を反映");
    expect(byClass(t, "preview-note").length).toBeGreaterThan(2);
    expect(body(t).length).toBe(1);
  });

  it("文面は、改行を含むそのままの文字列 1 つをテキストノードとして入れる(div。許可リストに pre は無い)。モデルの文面と一致する", () => {
    const t = tree({ ...OPEN });
    const model = buildSettingsModel(input({ ...OPEN }));
    const node = body(t)[0]!;
    expect(node.tag).toBe("div");
    expect(node.children).toEqual([model.preview!.text!]);
    expect(model.preview!.text!).toContain("\n");
    expect(model.preview!.text!).toBe("サンプルの文面\n1行目\n2行目"); // 取得した文面がそのまま入っている
  });

  it("外から来た文字列(追加指示を含む、サーバが返した文面)は、文面の中でもテキストノードのまま。HTML として解釈される要素を作らない", () => {
    const evil = `</div><script>alert(1)</script>`;
    const t = tree({ previewOpen: true, previewFetch: { kind: "ready", preview: { text: `前${evil}後`, clamped: false, promptVersion: "v-test" } } });
    expect(findAll(t, (n) => n.tag === "script")).toEqual([]);
    expect(body(t)[0]!.children).toHaveLength(1);
    expect(String(body(t)[0]!.children![0])).toContain(evil);
  });

  it("開閉ボタンのクリックは onSettingsPreviewToggle(押したあとの状態=今の逆)。閉じているなら true、開いているなら false", () => {
    const calls: boolean[] = [];
    const actions: ViewActions = { ...noopActions, onSettingsPreviewToggle: (open) => void calls.push(open) };
    toggle(tree({}, actions))[0]!.on!.click!();
    toggle(tree({ ...OPEN }, actions))[0]!.on!.click!();
    expect(calls).toEqual([true, false]);
  });

  it("開閉ボタンは、クリック処理に渡す値(押したあとの状態)を data-open-after にも出す(同じ木の DOM は触られないので、引数が木に出ていること)。値はクリックで渡す値と一致する", () => {
    const calls: boolean[] = [];
    const actions: ViewActions = { ...noopActions, onSettingsPreviewToggle: (open) => void calls.push(open) };
    const closed = toggle(tree({}, actions))[0]!;
    const opened = toggle(tree({ ...OPEN }, actions))[0]!;
    expect([closed.attrs?.["data-open-after"], opened.attrs?.["data-open-after"]]).toEqual(["true", "false"]);
    closed.on!.click!();
    opened.on!.click!();
    expect(calls.map(String)).toEqual([closed.attrs?.["data-open-after"], opened.attrs?.["data-open-after"]]);
  });

  it("反映ボタンのクリックは onSettingsPreviewRefresh", () => {
    let n = 0;
    const actions: ViewActions = { ...noopActions, onSettingsPreviewRefresh: () => void (n += 1) };
    refresh(tree({ ...OPEN }, actions))[0]!.on!.click!();
    expect(n).toBe(1);
  });

  it("保存中は開閉・反映のボタンも disabled。通常は disabled でない", () => {
    const saving = tree({ ...OPEN, save: { kind: "saving" } });
    expect(toggle(saving)[0]!.attrs?.["disabled"]).toBe(true);
    expect(refresh(saving)[0]!.attrs?.["disabled"]).toBe(true);
    const normal = tree({ ...OPEN });
    expect(toggle(normal)[0]!.attrs?.["disabled"]).toBeFalsy();
    expect(refresh(normal)[0]!.attrs?.["disabled"]).toBeFalsy();
  });

  it("Issue #580: プレビューは保存の帯より前に置き、帯が画面の末尾(最後の子)。入力欄(data-field)は増えない(34 個のまま)", () => {
    const t = tree({ ...OPEN });
    const top = t.children as VNode[];
    const saveIndex = top.findIndex((c) => typeof c !== "string" && byClass(c, "settings-save").length > 0);
    const previewIndex = top.findIndex((c) => typeof c !== "string" && byClass(c, "preview-toggle").length > 0);
    expect(previewIndex).toBeGreaterThan(0);
    expect(saveIndex).toBe(top.length - 1);
    expect(previewIndex).toBeLessThan(saveIndex);
    expect(inputs(t).length).toBe(34);
  });

  it("読み込み中・取得の失敗では、プレビューのボタンも出ない", () => {
    for (const load of [{ kind: "loading" }, { kind: "error", message: "失敗" }] as const) {
      const t = renderScreen(buildSettingsModel({ load, draft: null, errors: {}, save: { kind: "idle" }, previewOpen: true }), noopActions);
      expect(toggle(t), load.kind).toEqual([]);
    }
  });

  it("許可リスト(dom.ts)の範囲で組める(開いているとき・閉じているとき)", () => {
    expect(() => mountAll(tree({ ...OPEN }))).not.toThrow();
    expect(() => mountAll(tree({ previewOpen: false }))).not.toThrow();
  });

  it("開閉・文面の違いは木の JSON に出る(同じ木は DOM を触らないので、違いが木に出ていること)", () => {
    const closed = JSON.stringify(tree());
    const opened = JSON.stringify(tree({ ...OPEN }));
    const other = JSON.stringify(tree({ previewOpen: true, previewFetch: { kind: "ready", preview: { text: "別の文面", clamped: false, promptVersion: "v-test" } } }));
    const loading = JSON.stringify(tree({ previewOpen: true, previewFetch: { kind: "loading", previous: null } }));
    expect(new Set([closed, opened, other, loading]).size).toBe(4);
  });
});


describe("Issue #580: 下に固定した保存の帯と、金額・バッジ・変更の印の VNode", () => {
  const bar = (t: VNode): VNode => {
    const found = byClass(t, "settings-bar");
    expect(found.length).toBe(1);
    return found[0]!;
  };

  it("帯(settings-bar)は画面の最後の子で、保存ボタン 1 つと状態の文(role=status)を持つ", () => {
    const t = tree({ dirty: true });
    expect((t.children as VNode[])[(t.children as VNode[]).length - 1]).toBe(bar(t));
    expect(byClass(bar(t), "settings-save").length).toBe(1);
    const status = byClass(bar(t), "settings-bar-status");
    expect(status.length).toBe(1);
    expect(status[0]!.attrs?.["role"]).toBe("status");
    expect(textOf(status[0]!)).toBe("未保存の変更があります");
    expect(byClass(tree({}), "settings-bar-status").map(textOf)).toEqual(["変更はありません(保存済み)"]);
  });

  it("保存の成功は帯の状態の文に出る(「保存しました。…」。文面は変えない)。失敗は帯の中の role=alert", () => {
    expect(byClass(tree({ save: { kind: "saved" } }), "settings-bar-status").map(textOf)).toEqual(["保存しました。次に実行する発走前の分析から使われます。"]);
    const failed = tree({ save: { kind: "error", message: "保存できませんでした" } });
    const alerts = findAll(bar(failed), (n) => n.attrs?.["role"] === "alert");
    expect(alerts.map(textOf)).toEqual(["保存できませんでした"]);
    expect(findAll(failed, (n) => n.attrs?.["role"] === "alert").length).toBe(1);
    expect(findAll(tree({ save: { kind: "saved" } }), (n) => n.attrs?.["role"] === "alert").length).toBe(0);
  });

  it("保存中は帯の文が「保存中…」で、ボタンが disabled", () => {
    const t = tree({ save: { kind: "saving" } });
    expect(byClass(bar(t), "settings-bar-status").map(textOf)).toEqual(["保存中…"]);
    expect(byClass(bar(t), "settings-save")[0]!.attrs?.["disabled"]).toBe(true);
  });

  it("金額の項目は、入力欄の下に整形(field-yen。data-yen-for に項目名)を持つ。入力欄の value は下書きのまま", () => {
    const t = tree({ draft: setDraftValue(draftFromSettings(CUSTOM), "bankroll", "20000") });
    const yen = byClass(t, "field-yen");
    expect(yen.map((n) => n.attrs?.["data-yen-for"])).toEqual(["bankroll", "perRaceCap"]);
    expect(yen.map(textOf)).toEqual(["¥20,000", "¥50,000"]);
    const bankroll = inputs(t).find((n) => n.attrs?.["data-field"] === "bankroll")!;
    expect(bankroll.attrs?.["value"]).toBe("20000");
  });

  it("バッジ(field-badge)と変更の印(field-changed。文字「変更あり」)。変えた項目の field には changed の class", () => {
    const base = draftFromSettings(DEFAULT_CLOUD_SETTINGS);
    const clean = tree({ draft: base });
    expect(byClass(clean, "field-changed")).toEqual([]);
    expect(byClass(clean, "field").length).toBe(34);
    expect(byClass(clean, "field-badge").length).toBe(16);
    expect(byClass(clean, "field-badge").map(textOf)).toContain("[既定: ON]");
    const t = tree({ draft: setDraftValue(setDraftValue(base, "kellyFraction", "0.25"), "biasWeightVenue", "2") });
    expect(byClass(t, "field-changed").map(textOf)).toEqual(["変更あり", "変更あり"]);
    expect(byClass(t, "changed").length).toBe(2);
    expect(byClass(t, "field-badge").length).toBe(16); // 重みにはバッジを付けない
  });

  it("書き換え先の選択子(LIVE_SELECTORS)は、描いた木の要素に実際に当たる(class と data-yen-for が一致)。当たらないと打つたびの表示が静かに効かない", () => {
    const t = tree({});
    const matches = (selector: string): number => {
      const m = /^\.([a-z-]+)(?:\[data-yen-for="(\w+)"\])?$/.exec(selector);
      expect(m, selector).not.toBeNull();
      return byClass(t, m![1]!).filter((n) => m![2] === undefined || n.attrs?.["data-yen-for"] === m![2]).length;
    };
    for (const sel of Object.values(LIVE_SELECTORS)) expect(matches(sel), sel).toBe(1);
  });
});
