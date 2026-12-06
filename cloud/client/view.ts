/**
 * 画面の VNode(Issue #184。純関数)。表示用データ(`list.ts`・`race.ts`〈#185〉・`result.ts`〈#185〉)を、DOM に依存しない木にする。
 * 文字列の子は、アダプタ(`dom.ts`)がテキストノードにする(外から来た文字列が HTML として解釈されない)。
 * Issue #188: 発走前のカードの中に最新の分析の結果を出す。馬ごと・配分の部分は結果画面と共通の `resultSections`(見出しの階層だけ違う)。
 * #185 で足した画面は、#184 の要素・属性の許可リスト(`dom.ts`)の範囲だけで組む(新しい要素・属性は足していない。一覧は `ul`、強調は class と文字)。
 */
import type { TaskMode } from "./api";
import type { BulkModel, BulkPanel } from "./bulk";
import type { Badge } from "./badge";
import type { ListModel, NextRaceItem, RaceGroupItem, RaceItem } from "./list";
import type { Crumb, NeighborLink, RaceNeighbors } from "./neighbors";
import type { CardResult, ModelSection, RaceModel, TaskCard } from "./race";
import { MARK_REPAIRED_BADGE } from "../../packages/core/src/view/format";
import type { AllocationBetRowView } from "../../packages/core/src/view/allocation-proposal-view";
import { ACTUAL_HIGHER_MARK, FAIR_WIN_ODDS_LABEL, LABEL_ADJUSTED_DIFF, LABEL_CONCERNS, LABEL_HIGHLIGHTS, shiftNote, type CloseSection, type CourseListView, type CourseSection, type DevelopmentSection, type HorseCard, type HorseSortKey, type HorseTable, type MarkedHorse, type MarketEdgeCell, type ResultContent, type ResultModel, type SortDir, type TopProbHorse } from "./result";
import type { FieldModel, PreviewModel, SectionModel, SettingsModel, WeightsModel } from "./settings-form";
import { forwardNodes } from "./model-forward-view";
import type { CalibrationTarget, StatRow, StatSection, VerifyModel, VerifyNotice, VersionCard, VersionsSection } from "./verify-model";
import type { VerifyVenue } from "./api-verify";
import type { MonthlyBodyView, MonthlyModel } from "./monthly-model";
import type { RaceRowView, ReportBodyView, ReportModel, WhatIfView } from "./report-model";
import type { AdminOnlyModel } from "./admin-only";
import type { TargetRow, TargetsModel } from "./targets-model";
import type { EdgesModel } from "./market-edges-model";
import { EDGES_HASH } from "./route";
import type { FormationSection } from "./formation-model";
import { h, type VNode } from "./vnode";

export interface ViewActions {
  /** 日付の入力欄の値(YYYY-MM-DD。空・不正なこともある)。 */
  readonly onDateChange: (value: string) => void;
  readonly onRefresh: () => void;
  /** 場の見出しのタップ(Issue #187)。`open` は押したあとの状態(今の逆)。 */
  readonly onToggleGroup: (key: string, open: boolean) => void;
  /** 発走前のカードの結果の見出しのタップ(Issue #188)。引数は見出しの `data-date`・`data-race` と同じ値。`open` は押したあとの状態(今の逆)。 */
  readonly onToggleResult: (date: string, raceId: string, open: boolean) => void;
  /** 結果の説明文(「仕組みを見る」)の開閉のボタン(Issue #546)。引数は `data-analysis`(分析 id)と同じ値。`open` は押したあとの状態(今の逆)。 */
  readonly onToggleNotes: (analysisId: number, open: boolean) => void;
  /** 馬ごとの評価の表の列見出しのボタン(Issue #546-2)。引数は `data-analysis`(分析 id)・`data-sort-key`(列)・`data-sort-dir`(押したあとの向き)と同じ値。 */
  readonly onSortHorses: (analysisId: number, key: HorseSortKey, dir: SortDir) => void;
  /** 馬ごとの評価の表の馬の行の開閉のボタン(Issue #740)。引数は `data-analysis`(分析 id)・`data-umaban`(馬番)と同じ値。`open` は押したあとの状態(今の逆)。 */
  readonly onToggleHorse: (analysisId: number, umaban: number, open: boolean) => void;
  /** 起動のボタン(Issue #186)。引数(開催日・レース・モード)は、ボタンの `data-*` と同じ値。 */
  readonly onRun: (date: string, raceId: string, mode: TaskMode) => void;
  /** 場ごとの一括実行のボタン(Issue #251)。引数(場のキー・モード)は、ボタンの `data-key`・`data-mode` と同じ値。押すと確認画面を開く。 */
  readonly onBulkOpen: (groupKey: string, mode: TaskMode) => void;
  /** 一括実行の確認画面の「実行する」(Issue #251)。引数(場のキー)は `data-key` と同じ値。 */
  readonly onBulkGo: (groupKey: string) => void;
  /** 一括実行の確認画面の「やめる」・結果の「閉じる」(Issue #251)。引数(場のキー)は `data-key` と同じ値。 */
  readonly onBulkDismiss: (groupKey: string) => void;
  /** 追跡の停止の注記の「状態を更新」(Issue #186)。 */
  readonly onRetrack: () => void;
  /** 設定の入力欄の変更(Issue #189)。`key` は入力欄の `data-field` と同じ項目名。真偽の欄は `"true"`・`"false"`。**下書きを書くだけで再描画しない**(`app.ts`)。 */
  readonly onSettingsInput: (key: string, value: string) => void;
  /** 設定の「保存」ボタン(Issue #189)。引数なし(入力は下書きから読む)。 */
  readonly onSettingsSave: () => void;
  /** プロンプトのプレビューの開閉のボタン(Issue #201)。`open` は押したあとの状態(今の逆)。 */
  readonly onSettingsPreviewToggle: (open: boolean) => void;
  /** プロンプトのプレビューの「入力中の内容を反映」ボタン(Issue #201。開いているときだけ出る)。引数なし。 */
  readonly onSettingsPreviewRefresh: () => void;
  /** 「重みを既定値に戻す」(Issue #218): 下書きの重み15項目だけを既定値に戻す(保存はしない)。 */
  readonly onSettingsWeightsReset: () => void;
  /** 設定の節の開閉(Issue #581。押したあとの状態を渡す)。 */
  readonly onSettingsSectionToggle: (id: string, open: boolean) => void;
  /** 検証画面の区分の切替(Issue #219）。 */
  readonly onVerifyVenue: (venue: VerifyVenue) => void;
  /** 検証画面の版別キャリブレーションの開閉(Issue #220)。`key` は版のキー、`open` は押したあとの状態。 */
  readonly onVerifyVersionToggle: (key: string, open: boolean) => void;
  /** 検証画面: 対応表の対象の切替(補正後〈LLM〉/補正前〈統計〉。Issue #254)。 */
  readonly onVerifyCalibrationTarget: (target: CalibrationTarget) => void;
  /** 新モデルの一覧(Issue #831): 全レース表示の切り替えと、日・場の開閉(鍵は `d:<日付>`・`v:<日付>:<場コード>`)。 */
  readonly onForwardShowAll: () => void;
  readonly onForwardGroupToggle: (key: string) => void;
  /** 日報画面の「この日の日報を作る」ボタン(Issue #235)。引数なし(表示中の日は `report-screen.ts` が持つ)。 */
  readonly onReportRun: () => void;
  /** 日報画面の「日報を作り直す」(Issue #268。管理者だけ)。押すと確認が開き、確認の「作り直す」で依頼し、「やめる」で閉じる。 */
  readonly onReportRegenOpen: () => void;
  readonly onReportRegenGo: () => void;
  readonly onReportRegenCancel: () => void;
  /** 日報画面の日付の入力(`<input type="date">`の値 YYYY-MM-DD)。Issue #273。 */
  readonly onReportDateChange: (value: string) => void;
}

function badge(prefix: string, b: Badge): VNode {
  return h("span", { class: `badge ${b.tone}` }, [`${prefix}: ${b.label}`]);
}

function raceRow(item: RaceItem): VNode {
  const head = h("span", { class: "race-head" }, [h("strong", {}, [item.label]), h("span", { class: "race-name" }, [item.name]), ...(item.grade === null ? [] : [h("span", { class: "grade" }, [item.grade])])]);
  const detail = h("span", { class: "race-detail" }, [item.detail]);
  const badges = item.badges === null ? [] : [h("span", { class: "badges" }, [badge("事前", item.badges.morning), badge("発走前", item.badges.preRace)])];
  // 発走済みは薄く出す(Issue #346。`.race.started` は狙い目と同じ。並べ替えはモデルが済ませている)。クラス名を `past` にしない: 詳細カードの `ul.past` の規則〈padding・margin〉が `.race` に勝ってしまう。
  return h("li", {}, [h("a", { class: item.past ? "race started" : "race", href: item.href }, [head, detail, ...badges])]);
}

/**
 * 見出しの文字(開閉が色だけに頼らず分かるよう ▾/▸ を付ける)。例: 「▸ 大井・実行中 3・失敗 1」。0 の項目と、板が無いときの要約は出さない(板が無ければ「▸ 大井」だけ)。
 * レース数(`12R`)は出さない(Issue #186。ユーザーの依頼「『12R』という表記は不要」)。
 */
function groupHeadingText(group: RaceGroupItem): string {
  const parts = [`${group.open ? "▾" : "▸"} ${group.name}`];
  if (group.summary !== null) {
    if (group.summary.running > 0) parts.push(`実行中 ${group.summary.running}`);
    if (group.summary.failed > 0) parts.push(`失敗 ${group.summary.failed}`);
  }
  return parts.join("・");
}

function bulkPanel(key: string, panel: BulkPanel, actions: ViewActions): VNode {
  switch (panel.kind) {
    case "confirm":
      return h("div", { class: "bulk-panel", role: "group", "aria-label": panel.title }, [
        h("h3", {}, [panel.title]),
        h("ul", { class: "bulk-lines" }, panel.lines.map((line) => h("li", {}, [line]))),
        ...(panel.notes.length === 0 ? [] : [h("ul", { class: "bulk-notes" }, panel.notes.map((note) => h("li", { class: "bulk-note-line notice" }, [note])))]),
        h("div", { class: "bulk-actions" }, [
          h("button", { class: "bulk-go", "data-key": key, "data-mode": panel.mode }, [panel.goLabel], { click: () => actions.onBulkGo(key) }),
          h("button", { class: "bulk-cancel", "data-key": key }, [panel.cancelLabel], { click: () => actions.onBulkDismiss(key) }),
        ]),
      ]);
    case "sending":
      return h("p", { class: "bulk-sending notice", role: "status" }, [panel.text]);
    case "result":
      return h("div", { class: `bulk-result notice${panel.tone === "error" ? " error" : ""}`, role: panel.tone === "error" ? "alert" : "status" }, [
        h("p", {}, [panel.text]),
        h("button", { class: "bulk-close", "data-key": key }, ["閉じる"], { click: () => actions.onBulkDismiss(key) }),
      ]);
  }
}

/** 場ごとの一括実行(Issue #251。管理者だけ=閲覧者は `bulk` が null で呼ばれない)。ボタン 2 つ・無効の理由・確認画面/送信中/結果。 */
/**
 * 一覧の先頭の「次に発走するレース」(Issue #559)。見出しは `p`/`strong`、リンクは `a.next-link`(`h2`・`li`・`a.race` は使わない=一覧の行を数える検査と別)。
 * ボタンはリンクの外(`a` の中に `button` は置けない)。バッジは一覧の行と同じピル(`.badges .badge`)。
 */
function nextRaceCard(items: readonly NextRaceItem[], actions: ViewActions): VNode[] {
  if (items.length === 0) return [];
  return [
    h("section", { class: "next-races" }, [
      h("p", { class: "next-head" }, [h("strong", {}, ["次に発走するレース"])]),
      ...items.map((n) =>
        h("div", { class: "next-race" }, [
          h("a", { class: "next-link", href: n.href }, [
            h("span", { class: "race-head" }, [h("strong", {}, [n.label]), h("span", { class: "race-name" }, [n.name]), ...(n.grade === null ? [] : [h("span", { class: "grade" }, [n.grade])])]),
            h("span", { class: "race-detail" }, [`${n.startTime} 発走・${n.left}`]),
          ]),
          ...(n.badge === null ? [] : [h("span", { class: "badges" }, [badge("発走前", n.badge)])]),
          ...(n.button === null ? [] : [runButton(n.button, actions)]),
          ...(n.runError === null ? [] : [h("p", { class: "card-error", role: "alert" }, [n.runError])]),
          ...(n.runInfo === null ? [] : [h("p", { class: "card-note" }, [n.runInfo])]),
        ]),
      ),
    ]),
  ];
}

function bulkSection(key: string, bulk: BulkModel, actions: ViewActions): VNode {
  return h("div", { class: "bulk", "data-key": key }, [
    h(
      "div",
      { class: "bulk-buttons" },
      bulk.buttons.map((b) => h("button", { class: "bulk-run", disabled: b.disabled, "data-key": key, "data-mode": b.mode }, [b.label], { click: () => actions.onBulkOpen(key, b.mode) })),
    ),
    ...(bulk.note === null ? [] : [h("p", { class: "bulk-note meta" }, [bulk.note])]),
    ...(bulk.panel === null ? [] : [bulkPanel(key, bulk.panel, actions)]),
  ]);
}

/**
 * 場のまとまり。見出しは h2 の中のボタン(`<details>` は使わない=描画のたびに DOM を作り直すので、開閉の状態を DOM に持てない)。閉じた場のレースの行は作らない。
 * **クリック処理に渡すキーは `data-key` にも出す**(Issue #186。`createMounter` は JSON が同じ木の DOM を触らない=関数は比較されないので、引数が木に出ていないと古い処理が残る)。
 */
function venueSection(group: RaceGroupItem, actions: ViewActions): VNode {
  const toggle = h("button", { class: "venue-toggle", "aria-expanded": group.open ? "true" : "false", "data-key": group.key }, [groupHeadingText(group)], { click: () => actions.onToggleGroup(group.key, !group.open) });
  // 一括実行(Issue #251)は、場を開いているときだけ、見出しとレースの一覧の間に置く(管理者だけ=閲覧者は group.bulk が null)。
  const bulk = group.open && group.bulk !== null ? [bulkSection(group.key, group.bulk, actions)] : [];
  return h("section", { class: "venue" }, [h("h2", {}, [toggle]), ...bulk, ...(group.open ? [h("ul", { class: "races" }, group.races.map(raceRow))] : [])]);
}

/** 追跡の停止の注記と「状態を更新」(Issue #186)。止まっていないとき(null)は何も出さない。 */
function trackingNotice(message: string | null, actions: ViewActions): VNode[] {
  if (message === null) return [];
  return [h("div", { class: "tracking" }, [h("p", { class: "notice" }, [message]), h("button", { class: "retrack" }, ["状態を更新"], { click: actions.onRetrack })])];
}

function listScreen(model: ListModel, actions: ViewActions): VNode {
  // Issue #560: 上の並びは役割で 2 つに分ける。一覧の絞り込み(開催日・中央/地方・更新)と、画面の移動(狙い目・検証・日報・月報・設定)。リンクのクラス名・href・並びは変えない。
  const filters = h("div", { class: "list-filters", role: "group", "aria-label": "一覧の絞り込み" }, [
    h("label", { class: "date" }, [h("span", {}, ["開催日"]), h("input", { type: "date", value: model.dateInput }, [], { change: actions.onDateChange })]),
    h(
      "nav",
      { class: "tabs", "aria-label": "中央・地方" },
      model.venueTabs.map((t) => h("a", { class: "tab", href: t.href, "aria-current": t.current ? "page" : undefined }, [t.label])),
    ),
    h("button", { class: "refresh", disabled: model.loading }, [model.loading ? "読み込み中…" : "更新"], { click: actions.onRefresh }),
  ]);
  const screens = h("nav", { class: "list-nav", "aria-label": "画面の移動" }, [
    // 今日の狙い目への入口(Issue #336)。閲覧者にも出す(読み取りだけ)。
    h("a", { class: "targets-link", href: model.targetsHref }, ["狙い目"]),
    // 検証への入口は閲覧者にも出す(Issue #263。閲覧者の要求は集計のやり直しを起こさない)。設定への入口は管理者だけ(Issue #238。閲覧者は href が null)。日報は閲覧者にも出す。
    h("a", { class: "verify-link", href: model.verifyHref }, ["検証"]),
    // 騎手・調教師の指標の一覧への入口(Issue #644)。閲覧者にも出す(読み取りだけ)。
    h("a", { class: "edges-link", href: EDGES_HASH }, ["騎手・調教師"]),
    h("a", { class: "report-link", href: model.reportHref }, ["日報"]),
    // 月報の入口(Issue #544)。日報の直後。閲覧者にも出す。`now` を省いたモデルでは出さない(本番の app.ts は必ず now を渡す)。
    ...(model.monthlyHref === null ? [] : [h("a", { class: "monthly-link", href: model.monthlyHref }, ["月報"])]),
    ...(model.settingsHref === null ? [] : [h("a", { class: "settings-link", href: model.settingsHref }, ["設定"])]),
  ]);
  const controls = h("div", { class: "controls" }, [filters, screens]);
  const notices: VNode[] = [];
  if (model.error !== null) {
    notices.push(h("p", { class: "notice error", role: "alert" }, [model.error]));
  }
  if (model.refreshNotice !== null) {
    notices.push(h("p", { class: "notice" }, [model.refreshNotice]));
  }
  if (model.boardNotice !== null) {
    notices.push(h("p", { class: "notice" }, [model.boardNotice]));
  }
  const body: VNode[] = [];
  if (model.listLoading) {
    body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  }
  if (model.empty) {
    body.push(h("p", { class: "empty" }, ["この日・この区分の開催はありません。"]));
  }
  for (const group of model.groups) {
    body.push(venueSection(group, actions));
  }
  // Issue #572: 最終更新の行は controls の直後(「次に発走するレース」のカードの前)。絞り込みの塊の外。
  const updated = model.updatedLabel === null ? [] : [h("p", { class: "list-updated" }, [model.updatedLabel])];
  // Issue #812: DO の拠点(管理者の応答にあるときだけ)。最終更新の行と同じ位置(controls の直後)に、既存の meta の class で小さく。
  const colo = model.coloLine === null ? [] : [h("p", { class: "meta do-colo" }, [model.coloLine])];
  return h("div", { class: "screen" }, [controls, ...colo, ...updated, ...nextRaceCard(model.next, actions), ...trackingNotice(model.tracking, actions), ...notices, ...body]);
}

const loadingLabel = (loading: boolean, label: string): string => (loading ? "読み込み中…" : label);

function priorRow(item: { rank: number; umaban: number; name: string | null; value: string }): VNode {
  return h("li", { class: "prior-row" }, [
    h("strong", {}, [`${item.rank}位`]),
    h("span", {}, [`${item.umaban}番`]),
    ...(item.name === null ? [] : [h("span", { class: "horse-name" }, [item.name])]),
    h("span", {}, [`3着内率 ${item.value}`]),
  ]);
}

/**
 * 起動のボタンは、クリック処理に渡す値(開催日・レース・モード)を `data-*` にも出す(`createMounter` は JSON が同じ木の DOM を触らない=関数は比較されない。
 * 引数が木に出ていないと、レースを移っても古い処理が残る)。`client-view.test.ts` が、処理を持つ要素に `data-*` があること(引数なしの処理を除く)を機械的に固定する。
 */
function runButton(button: NonNullable<TaskCard["button"]>, actions: ViewActions): VNode {
  return h(
    "button",
    { class: "run", disabled: button.disabled, "data-date": button.date, "data-race": button.raceId, "data-mode": button.mode },
    [button.label],
    { click: () => actions.onRun(button.date, button.raceId, button.mode) },
  );
}

/** 見出しの文字(開閉が色だけに頼らず分かるよう ▾/▸ を付ける)。 */
const resultHeadingText = (open: boolean): string => `${open ? "▾" : "▸"} 分析の結果`;

/**
 * 発走前のカードの結果(Issue #188)。読み込み中・失敗は開閉に関係なく出す。開閉の見出しは ready のときだけ(`h3` の中のボタン。`<details>` は使わない=#187 と同じ理由)。
 * **クリック処理に渡す値は `data-date`・`data-race` にも出す**(`createMounter` は JSON が同じ木の DOM を触らない=関数は比較されない)。
 */
function cardResult(result: CardResult, actions: ViewActions): VNode {
  if (result.kind === "loading") {
    return h("p", { class: "card-note" }, ["結果を読み込み中…"]);
  }
  if (result.kind === "error") {
    return h("p", { class: "card-error", role: "alert" }, [`${result.message}(「更新」で再取得できます)`]);
  }
  const { content, open, date, raceId } = result;
  const toggle = h(
    "button",
    { class: "result-toggle", "aria-expanded": open ? "true" : "false", "data-date": date, "data-race": raceId },
    [resultHeadingText(open)],
    { click: () => actions.onToggleResult(date, raceId, !open) },
  );
  return h("section", { class: "card-result" }, [
    h("h3", {}, [toggle]),
    ...(open
      ? [
          ...resultMeta(content, "h3"),
          ...resultSections(content, "h3", actions),
        ]
      : []),
  ]);
}

function taskCard(card: TaskCard, actions: ViewActions): VNode {
  return h("section", { class: "card" }, [
    h("h2", {}, [card.title]),
    h("span", { class: `badge ${card.badge.tone}` }, [card.badge.label]),
    h("p", { class: "card-desc" }, [card.description]),
    ...(card.error === null ? [] : [h("p", { class: "card-error" }, [card.error])]),
    ...(card.runError === null ? [] : [h("p", { class: "card-error", role: "alert" }, [card.runError])]),
    ...(card.runInfo === null ? [] : [h("p", { class: "card-note" }, [card.runInfo])]),
    ...(card.priorNotice === null ? [] : [h("p", { class: "card-note" }, [card.priorNotice])]),
    ...(card.prior === null ? [] : [h("ul", { class: "prior" }, card.prior.map(priorRow))]),
    ...(card.result === null ? [] : [cardResult(card.result, actions)]),
    // 起動のボタンは管理者だけ(Issue #238。閲覧者は null)。
    ...(card.button === null ? [] : [runButton(card.button, actions)]),
  ]);
}

/** パンくず(Issue #571。見出しの上の小さい 1 行)。リンクがあるのは一覧と日付だけ。競馬場はリンクなしの文字、現在地(R)は `aria-current="page"`。区切りは読み上げない。競馬場名は外から来た文字列(テキストノード)。 */
function breadcrumbNode(crumbs: readonly Crumb[]): VNode {
  const parts: VNode[] = [];
  crumbs.forEach((c, i) => {
    if (i > 0) parts.push(h("span", { class: "crumb-sep", "aria-hidden": "true" }, ["›"]));
    parts.push(c.href !== null ? h("a", { href: c.href }, [c.label]) : h("span", c.current ? { "aria-current": "page" } : {}, [c.label]));
  });
  return h("nav", { class: "breadcrumb", "aria-label": "パンくず" }, parts);
}

/** 前後のレース(Issue #571。見出しの下。日報の「前の日報」「次の日報」の nav に倣う)。前後とも無いときは何も出さない。端では、その側を出さない。 */
function neighborNodes(neighbors: RaceNeighbors | null): VNode[] {
  if (neighbors === null) return [];
  const links = [neighbors.prev, neighbors.next].filter((l): l is NeighborLink => l !== null).map((l) => h("a", { class: "tab", href: l.href }, [l.label]));
  return [h("nav", { class: "tabs race-neighbors", "aria-label": "前後のレース" }, links)];
}

/**
 * 「別の Worker の確率」の節(Issue #806)。新しい部品は足さず、馬ごとの評価の表の枠(`horse-table-wrap`・`horse-table`)・注記(`market-note`)・箇条書き(`points-list`)・コースの欄(`courseSection`)を使う。
 * 文字列(注記・馬名・コース名)はすべてテキストノード。計算なしは見出しと注記だけ。並べ替え・開閉は付けない。
 */
function modelSectionNode(s: ModelSection): VNode {
  const table =
    s.rows.length === 0
      ? []
      : [
          h("div", { class: "horse-table-wrap", role: "region", "aria-label": `${s.heading}の表` }, [
            h("table", { class: "horse-table" }, [
              h("thead", {}, [h("tr", {}, s.columns.map((c) => h("th", {}, [c.label])))]),
              h("tbody", {}, s.rows.map((r) => h("tr", { class: "eval-row" }, s.columns.map((c) => (c.key === "buy" ? buyCell(r.buy, r.buyState) : h("td", {}, [c.key === "umaban" ? `${r.umaban}` : (r[c.key] ?? "")])))))),
            ]),
          ]),
        ];
  return h("section", { class: "card model-section" }, [
    h("h2", {}, [s.heading]),
    ...table,
    h("p", { class: "market-note" }, [s.note]),
    ...(s.fits.length === 0 ? [] : [h("ul", { class: "points-list model-fits" }, s.fits.map((line) => h("li", {}, [line])))]),
    ...(s.course === null ? [] : [courseSection(s.course)]),
  ]);
}

function raceScreen(model: RaceModel, actions: ViewActions): VNode {
  const controls = h("div", { class: "controls" }, [
    h("a", { class: "back", href: model.backHref }, ["一覧へ戻る"]),
    h("button", { class: "refresh", disabled: model.loading }, [loadingLabel(model.loading, "更新")], { click: actions.onRefresh }),
  ]);
  const body: VNode[] = [];
  if (model.statusNotice !== null) {
    body.push(h("p", { class: "notice error", role: "alert" }, [model.statusNotice]));
  } else if (model.cards === null) {
    body.push(h("p", { class: "empty" }, ["状態を読み込み中…"]));
  } else {
    // 別の Worker の確率の節(Issue #806)は、事前分析のカードの直後(カードの順は morning → pre_race。`model.modelSection` が null なら出さない)。
    model.cards.forEach((card, i) => {
      body.push(taskCard(card, actions));
      if (i === 0 && model.modelSection !== null) body.push(modelSectionNode(model.modelSection));
    });
  }
  const past = model.past;
  const pastBody: VNode[] = [];
  if (past.kind === "loading") {
    pastBody.push(h("p", { class: "empty" }, ["読み込み中…"]));
  } else if (past.kind === "error") {
    pastBody.push(h("p", { class: "notice error", role: "alert" }, [past.message]));
  } else if (past.items.length === 0) {
    pastBody.push(h("p", { class: "empty" }, ["過去の分析はありません。"]));
  } else {
    pastBody.push(h("ul", { class: "past" }, past.items.map((item) => h("li", {}, [h("a", { class: "past-link", href: item.href }, [item.label])]))));
  }
  return h("div", { class: "screen" }, [controls, breadcrumbNode(model.breadcrumb), ...trackingNotice(model.tracking, actions), h("h1", { class: "title" }, [model.title]), ...neighborNodes(model.neighbors), ...(model.guide === null ? [] : [h("p", { class: "race-guide" }, [model.guide])]), ...body, h("section", { class: "past-section" }, [h("h2", {}, ["過去の分析"]), ...pastBody])]);
}

/**
 * 結果の見出しの下(結果画面と、発走前のカードの中で共通。Issue #195): 先頭に要約(Issue #546)、続けて分析モデル・LLM を使わなかった理由(`llmNote`。モデルの有無に関係なく、null でなければ)・詳細の注記。
 * 理由は「分析モデル」の行のすぐ下(モデル欄の近く)に置く。Issue #198: LLM の所要時間・usage(記録があるとき)は、モデルの行と理由の間。
 */
function resultMeta(content: ResultContent, heading: "h2" | "h3"): VNode[] {
  return [
    // 結果の先頭の要約(Issue #546)。見出しの直後で、分析モデル以下の行より前(開いてすぐ判断できるようにする)。分析時刻は要約の中にある。
    summarySection(content, heading),
    h("p", { class: "meta" }, [`分析モデル: ${content.model}`]),
    // LLM の所要時間・usage(Issue #198)。要約の1行と、該当するときだけの警告(1件ずつ)。理由の注記より上。
    ...(content.llmUsage === null ? [] : [h("p", { class: "meta llm-usage" }, [content.llmUsage.summary]), ...content.llmUsage.warnings.map((w) => h("p", { class: "notice llm-usage-warn" }, [w]))]),
    ...(content.llmNote === null ? [] : [h("p", { class: "notice llm-note" }, [content.llmNote])]),
    ...(content.detailNote === null ? [] : [h("p", { class: "notice" }, [content.detailNote])]),
  ];
}

/** 強調材料・懸念事項の1つの塊(Issue #198)。ラベルと箇条書き(`ul` > `li`)。項目は外から来た文字列(子の文字列は、アダプタがテキストノードにする)。空の側は呼び出し側が出さない。 */
function pointsBlock(kind: "highlights" | "concerns", label: string, items: readonly string[]): VNode {
  return h("div", { class: `horse-points ${kind}` }, [h("span", { class: "points-label" }, [label]), h("ul", { class: "points-list" }, items.map((item) => h("li", {}, [item])))]);
}

/**
 * 馬の詳しい中身(旧「馬のカード」。Issue #740 で縦に 12 枚並べるのをやめ、表の馬の行を押すと開く行の中身にした)。
 * Issue #765: 表の列にある値(馬番・馬名・印・3着内率・AI補正後・EV・EVプラス・複勝下限)は、直前の表の行にあるので出さない。残すのは表に無いもの
 * (印の補修の目印・補正の差・単勝/複勝の想定と実際・タイム指数・根拠・強調材料・懸念事項)。
 * `horse` の class は旧カードのもの(中の `horse-line`・`horse-reason` などの class も同じ)。`hasAdjusted` は表に補正後の列があるか(無いときだけ、補正後の値を詳しい中身に残す)。
 */
function horseDetail(horse: HorseCard): VNode {
  return h("div", { class: horse.positive ? "horse horse-detail positive" : "horse horse-detail" }, [
    // 印の補修の目印は表に無い(印の列は今の印だけ)。補修した馬だけ、先頭に出す。
    ...(horse.markRepair === null ? [] : [h("span", { class: "horse-head" }, [markFixedBadge(horse.markRepair)])]),
    // 補正後の値は表の補正後の列にある(補正後の値を持つ馬がいれば、列が出る)。詳しい中身には、統計モデル(3着内率)からの変化量(Issue #312)だけを出す。
    ...(horse.adjusted === null || horse.adjustedShift === null ? [] : [h("span", { class: "horse-line" }, [`${LABEL_ADJUSTED_DIFF} ${shiftNote(horse.adjustedShift)}`])]),
    // 単勝の想定(目安)と実際(Issue #247)。実際が想定より高いときは文字で示す(色に頼らない)。欠損は「-」。
    h("span", { class: "horse-line win-odds" }, [
      `単勝 ${FAIR_WIN_ODDS_LABEL} ${horse.winOdds.fair} / ${horse.winOdds.actualLabel} ${horse.winOdds.actual}`,
      ...(horse.winOdds.higher ? [h("strong", { class: "odds-higher" }, [ACTUAL_HIGHER_MARK])] : []),
    ]),
    // 複勝の想定(目安)と実際の下限〜上限(Issue #253)。単勝の行の下。見出しは5〜7頭のとき「複勝(2着まで)」。強調は実際の下限が想定より高いとき(文字だけ)。欠損は「-」。
    h("span", { class: "horse-line place-odds" }, [
      `${horse.placeOdds.heading} ${FAIR_WIN_ODDS_LABEL} ${horse.placeOdds.fair} / ${horse.placeOdds.actualLabel} ${horse.placeOdds.actual}`,
      ...(horse.placeOdds.higher ? [h("strong", { class: "odds-higher" }, [ACTUAL_HIGHER_MARK])] : []),
    ]),
    // タイム指数の行(Issue #359)。サーバの文言をそのまま(複勝の行の下・根拠の上)。出さない分析は行ごと出さない。
    ...(horse.timeIndexLine === null ? [] : [h("span", { class: "horse-line time-index" }, [horse.timeIndexLine])]),
    // コース別の成績(Issue #802。参考の情報)。タイム指数の行の下・根拠の上。回りの決まらない過去走は 1 以上のときだけ。
    ...(horse.courseFit === null
      ? []
      : [
          h("span", { class: "horse-line course-fit" }, [horse.courseFit.same]),
          h("span", { class: "horse-line course-fit" }, [horse.courseFit.similar]),
          ...(horse.courseFit.ring === null ? [] : [h("span", { class: "horse-line course-fit" }, [horse.courseFit.ring])]),
        ]),
    ...(horse.reason === null ? [] : [h("span", { class: "horse-reason" }, [`根拠 ${horse.reason}`])]),
    // 根拠の下に、強調材料・懸念事項(LLM が効いたときだけ中身がある。空の側は塊ごと出さない)。
    ...(horse.highlights.length === 0 ? [] : [pointsBlock("highlights", LABEL_HIGHLIGHTS, horse.highlights)]),
    ...(horse.concerns.length === 0 ? [] : [pointsBlock("concerns", LABEL_CONCERNS, horse.concerns)]),
  ]);
}

/** 3着内率の大きさの棒(Issue #582)。`progress` の千分率(max=1000。0〜1 の外は収める)。値が無ければ出さない。数字は別に残る補助なので読み上げは隠す。`style` は使わない(許可リストのまま)。 */
function probBar(v: number | null): VNode[] {
  return v === null ? [] : [h("progress", { class: "horse-bar", value: String(Math.round(Math.min(1, Math.max(0, v)) * 1000)), max: "1000", "aria-hidden": "true" }, [])];
}

/**
 * 馬ごとの評価の表(Issue #546-2)。`overflow-x: auto` の枠(`horse-table-wrap`)に入れ、375px でもページ全体は横にはみ出さない(表が枠の中で横にスクロールする)。
 * 列見出しの並べ替えはボタン。クリック処理に渡す値(分析 id・列・押したあとの向き)は `data-*` にも出す(`createMounter` は JSON が同じ木の DOM を触らない=関数は比較されない。
 * 向きは今の並べ替えから決まり、それは `aria-sort`・矢印として木に出ているので、古い処理が残る経路は無い)。
 * 強調は文字: 印のある行は印の列に記号(`eval-marked`)、EV プラスの行は EV の下に小さく「EVプラス」(`ev-table-plus`・`eval-positive`)。class は既存の節(`horse`・`marked`・`bet`・`positive`)と重ならない名前。
 * 外から来た文字列(馬名・印)は子の文字列(テキストノード)としてだけ入れる。
 */
function marketCell(c: MarketEdgeCell): VNode {
  // 名前・値・件数の 3 段。件数が少ない(50 未満)人は、薄い字(`market-few`)と「少」の文字(色だけに頼らない)。名前は外から来る文字列(テキストノードだけ)。
  return h("td", { class: c.few ? "market-cell market-few" : "market-cell" }, [
    // 要素の間の隙間は、空白のテキストノードで作る(`dom.ts` は子をそのまま appendChild する。無いと実ブラウザの textContent は「騎手A+3.0ptn=312」と詰まる)。
    ...(c.name === null ? [] : [h("span", { class: "market-name" }, [c.name]), " "]),
    h("span", { class: "market-value" }, [c.value]),
    ...(c.n === "" ? [] : [" ", h("small", { class: "market-n" }, [c.n, ...(c.few ? [" ", h("span", { class: "market-few-mark" }, ["少"])] : [])])]),
  ]);
}

/** 「コースの類似(参考)」の欄(Issue #802)。名前は外から来た(サーバが組んだ)文字列で、子の文字列(テキストノード)としてだけ入れる。新しい部品は足さず、既存の `meta`・`past`(箇条書き)・`market-note` を使う。 */
function courseSection(c: CourseSection): VNode {
  const list = (kind: string, v: CourseListView | null): VNode[] =>
    v === null ? [] : [h("p", { class: "meta" }, [v.label]), h("ul", { class: `points-list course-${kind}` }, v.items.map((item) => h("li", {}, [item])))];
  return h("div", { class: "course-ref" }, [h("p", { class: "meta" }, [h("strong", {}, [c.heading])]), h("p", { class: "meta" }, [c.todayLine]), ...list("shape", c.shape), ...list("results", c.results), h("p", { class: "market-note" }, [c.note])]);
}

/** 馬の行の開閉のボタン(馬名の列。Issue #740)。`button` なので Enter・Space で操作できる。馬名が無い馬は記号だけ(外から来た馬名は子の文字列=テキストノードだけ)。 */
function horseToggle(content: ResultContent, r: HorseCard, open: boolean, actions: ViewActions): VNode {
  return h(
    "button",
    { class: "horse-toggle", "aria-expanded": open ? "true" : "false", "aria-controls": `horse-detail-${content.id}-${r.umaban}`, "data-analysis": String(content.id), "data-umaban": String(r.umaban) },
    [`${open ? "▾" : "▸"}${r.name === null ? "" : ` ${r.name}`}`],
    { click: () => actions.onToggleHorse(content.id, r.umaban, !open) },
  );
}

/** 新モデルの買いの列のセル(Issue #830)。「買い」だけ `ev-table-plus` の見た目(小さい強調)。「見送り」「判定前」「—」は素の文字。固定の文字だけ。 */
function buyCell(text: string, state: string | null): VNode {
  return h("td", {}, state === "buy" ? [h("small", { class: "ev-table-plus" }, [text])] : [text]);
}

function horseTable(content: ResultContent, table: HorseTable, actions: ViewActions): VNode[] {
  const hasAdjusted = table.columns.some((c) => c.key === "adjusted");
  const hasMarket = table.columns.some((c) => c.key === "jockey");
  const hasModel = table.columns.some((c) => c.key === "modelProb");
  const hasAux = table.columns.some((c) => c.key === "modelAux");
  const head = table.columns.map((c) =>
    c.sort === null
      ? h("th", {}, [c.label])
      : h("th", { "aria-sort": c.sort.ariaSort }, [
          h(
            "button",
            { class: "sort-button", "data-analysis": String(content.id), "data-sort-key": c.key, "data-sort-dir": c.sort.nextDir },
            [c.sort.arrow === "" ? c.label : `${c.label} ${c.sort.arrow}`],
            { click: () => actions.onSortHorses(content.id, c.key as HorseSortKey, c.sort!.nextDir) },
          ),
        ]),
  );
  const columnCount = table.columns.length;
  const rows = table.rows.flatMap((r) => {
    const marked = r.mark !== null;
    const open = content.openHorses.includes(r.umaban);
    const cls = ["eval-row", ...(marked ? ["eval-marked"] : []), ...(r.positive ? ["eval-positive"] : [])].join(" ");
    const row = h("tr", { class: cls }, [
      h("td", {}, [`${r.umaban}`]),
      h("td", {}, marked ? [h("strong", {}, [r.mark!])] : []),
      h("td", {}, [horseToggle(content, r, open, actions)]),
      h("td", {}, [r.prior, ...probBar(r.sortValues.prior)]),
      ...(hasAdjusted ? [h("td", {}, [r.adjusted ?? "-", ...probBar(r.sortValues.adjusted)])] : []),
      h("td", {}, [r.ev, ...(r.positive ? [h("small", { class: "ev-table-plus" }, ["EVプラス"])] : [])]),
      h("td", {}, [r.winOdds.actual]),
      h("td", {}, [r.odds]),
      ...(hasMarket ? [marketCell(r.marketEdge.jockey), marketCell(r.marketEdge.trainer)] : []),
      ...(hasModel ? [h("td", {}, [r.model.prob]), buyCell(r.model.buy, r.model.buyState), h("td", {}, [r.model.ev]), ...(hasAux ? [h("td", {}, [r.model.aux])] : [])] : []),
    ]);
    // 開いている馬は、その行の直後に詳しい行(id は開閉のボタンの aria-controls と同じ。td は全列にまたがる)。
    return open ? [row, h("tr", { class: "eval-detail", id: `horse-detail-${content.id}-${r.umaban}` }, [h("td", { colspan: String(columnCount) }, [horseDetail(r)])])] : [row];
  });
  const wrap = h("div", { class: "horse-table-wrap", "data-analysis": String(content.id), role: "region", "aria-label": "馬ごとの評価の表" }, [h("table", { class: "horse-table" }, [h("thead", {}, [h("tr", {}, head)]), h("tbody", {}, rows)])]);
  // 騎手・調教師の列の注記(Issue #643。サーバが組み立てた文。表の枠の下に 1 回)。
  return [
    wrap,
    ...(hasMarket && table.marketEdgeNote !== null ? [h("p", { class: "market-note" }, [table.marketEdgeNote])] : []),
    // 別の Worker が計算した確率の列の注記(Issue #796。サーバが組み立てた固定の語彙の文。テキストノードだけ)。
    ...(hasModel && table.modelNote !== null ? [h("p", { class: "market-note" }, [table.modelNote])] : []),
  ];
}

/** 印を補修した馬の目印(Issue #317)。「直」と、あれば「元の印→今の印」。固定の語彙だけ(LLM の生の文字列は出さない)。 */
function markFixedBadge(change: string | null): VNode {
  return h("span", { class: "mark-fixed" }, [change === null ? MARK_REPAIRED_BADGE : `${MARK_REPAIRED_BADGE} ${change}`]);
}

/**
 * 印の付いた馬の1行(Issue #211)。印・馬番・馬名。馬名が無ければ印と馬番だけ。数値は出さない。補修した馬には「直」と元の印(Issue #317)。
 * `cls` は行と中の要素の class の頭(既定「marked」)。要約(Issue #546)は同じ部品を別の class(「summary-marked」)で使い、「印の付いた馬」の節の class を数えるテストと重ならない。
 */
function markedHorseRow(m: MarkedHorse, cls = "marked"): VNode {
  return h("li", { class: cls }, [
    h("span", { class: `${cls}-mark` }, [m.mark]),
    // 要素の間の隙間は、空白のテキストノードで作る(`.marked` に CSS は無く、`dom.ts` は子をそのまま appendChild する。無いと実ブラウザでは「◎3エートラックス」と詰まる)。
    " ",
    h("strong", {}, [`${m.umaban}`]),
    ...(m.name === null ? [] : [" ", h("span", { class: `${cls}-name` }, [m.name])]),
    ...(m.markRepair === null ? [] : [" ", markFixedBadge(m.markRepair)]),
  ]);
}

/** 3着内率の上位5頭の1行(Issue #240)。馬番・馬名・率・印。馬名・印が無ければ省く。 */
function topProbRow(r: TopProbHorse): VNode {
  return h("li", { class: "top-prob" }, [
    h("strong", {}, [`${r.umaban}`]),
    // 要素の間の隙間は、空白のテキストノードで作る(印の付いた馬の行と同じ理由。無いと実ブラウザでは「5エコー45.0%◎」と詰まる)。
    ...(r.name === null ? [] : [" ", h("span", { class: "top-prob-name" }, [r.name])]),
    " ",
    h("span", { class: "top-prob-rate" }, [r.rate]),
    // 統計モデル(3着内率)からの変化量(Issue #312。LLM が効いたときだけ)。率の直後に詰める(「60.0%(統計比 +50.0pt)」)。
    ...(r.shift === null ? [] : [h("span", { class: "top-prob-shift" }, [shiftNote(r.shift)])]),
    ...(r.mark === null ? [] : [" ", h("span", { class: "top-prob-mark" }, [r.mark])]),
    ...(r.repaired ? [" ", markFixedBadge(null)] : []),
  ]);
}

/** AI の展開予想の節(Issue #315)。本文と想定ペースの行は、無ければ要素ごと出さない。 */
function developmentSection(d: DevelopmentSection, heading: "h2" | "h3"): VNode {
  return h("section", { class: "development" }, [
    h(heading, {}, [d.heading]),
    ...(d.text === null ? [] : [h("p", { class: "development-text" }, [d.text])]),
    ...(d.paceLine === null ? [] : [h("p", { class: "meta development-pace" }, [d.paceLine])]),
  ]);
}

/**
 * 「想定隊列図」の節(Issue #362)。注記・想定ペースの行・局面(道中・4コーナー)ごとの図・位置を推定できない馬の行・凡例。
 * 図は 10 列の格子(`.formation-track`)で、チップ(`.formation-chip`)の列は `data-slot`(CSS が `grid-column` に割り当てる)。`style` 属性・`canvas`・`svg` は使わない(`dom.ts` の許可リストのまま)。
 * 図は `role="img"` で、読み上げは `aria-label`(前から後ろの馬番)。文字での代替は凡例(全馬の馬番と馬名)。馬名は外から来た文字列(子の文字列はアダプタがテキストノードにする)。
 */
function formationSection(f: FormationSection, heading: "h2" | "h3", content: ResultContent, actions: ViewActions): VNode {
  return h("section", { class: "formation" }, [
    h(heading, {}, [f.heading]),
    // 注記は説明文の折りたたみ(Issue #546)の対象。既定は閉じる。
    notesToggle(content, actions),
    ...(content.notesOpen ? [h("p", { class: "meta formation-note" }, [f.note])] : []),
    h("p", { class: "meta formation-pace" }, [f.paceLine]),
    ...f.phases.map((p) =>
      h("div", { class: "formation-phase" }, [
        h("p", { class: "formation-phase-title" }, [h("strong", {}, [p.label])]),
        h("div", { class: "formation-axis" }, [h("span", {}, ["先頭"]), h("span", {}, ["後方"])]),
        h(
          "div",
          { class: "formation-track", role: "img", "aria-label": p.ariaLabel },
          p.chips.map((c) => h("span", { class: c.main ? "formation-chip formation-main" : "formation-chip", "data-slot": String(c.slot) }, [String(c.umaban)])),
        ),
      ]),
    ),
    ...(f.unknownLine === null ? [] : [h("p", { class: "meta formation-unknown" }, [f.unknownLine])]),
    h("ul", { class: "formation-legend" }, f.legend.map((l) => h("li", { class: l.main ? "formation-main" : "" }, [l.text]))),
  ]);
}

/** 買い目の表の 1 行(配分の提案と、締切直前の再計算で共通。要約〈Issue #546〉も同じ部品を別の class〈`cls`〉で使う)。 */
const betRow = (b: AllocationBetRowView, cls = "bet"): VNode =>
  h("li", { class: cls }, [h("strong", {}, [b.betTypeLabel]), h("span", {}, [b.comboLabel]), h("span", {}, [b.stake]), h("small", {}, [`オッズ ${b.odds}・EV ${b.ev}`])]);

/** 締切直前の再計算の節(Issue #344)。回ごとに、見出し・状態の行・表・差分の行。回の見出しは見出しの要素ではなく強調の段落(許可リスト〈`dom.ts`〉に h4 が無く、h2/h3 のどちらの下でも同じ形にできる)。 */
function closeSection(close: CloseSection, heading: "h2" | "h3"): VNode {
  return h("section", { class: "close" }, [
    h(heading, {}, [close.heading]),
    h("p", { class: "meta close-note" }, [close.note]),
    ...close.rounds.map((r) =>
      h("div", { class: "close-round" }, [
        h("p", { class: "close-round-title" }, [h("strong", {}, [r.heading])]),
        ...r.summaryLines.map((l) => h("p", { class: "meta" }, [l])),
        ...r.notices.map((n) => h("p", { class: "notice" }, [n])),
        ...(r.bets.length === 0
          ? []
          : [h("ul", { class: "bets" }, r.bets.map((b) => betRow(b)))]),
        ...r.diffLines.map((l) => h("p", { class: "meta" }, [l])),
      ]),
    ),
  ]);
}

/**
 * 結果の先頭の要約(Issue #546。`resultMeta` の先頭)。印の付いた馬・買い目(**最新の配分**。見出しの語で分析時点か再計算かを区別する)の点数と合計・買い目の一覧(配分の表と同じ部品〈`betRow`〉)・発走時刻・分析時刻・締切直前の再計算の最新の結果 1 行。
 * 無い項目は行ごと出さない。class は既存の節(`marked`・`bet`)と重ならない名前にする(それらの数を数える既存のテストが、要約の分を数えない)。
 */
function summarySection(content: ResultContent, heading: "h2" | "h3"): VNode {
  const s = content.summary;
  const bets = s.bets;
  return h("section", { class: "summary" }, [
    h(heading, {}, ["要約"]),
    ...(content.markedHorses.length === 0 ? [] : [h("ul", { class: "summary-marks" }, content.markedHorses.map((m) => markedHorseRow(m, "summary-marked")))]),
    h("p", { class: "summary-bet-line" }, [s.betLine]),
    ...(bets.length === 0 ? [] : [h("ul", { class: "summary-bets" }, bets.map((b) => betRow(b, "summary-bet")))]),
    ...(s.startLine === null ? [] : [h("p", { class: "meta summary-start" }, [s.startLine])]),
    h("p", { class: "meta summary-analyzed" }, [s.analyzedLine]),
    ...(s.closeLine === null ? [] : [h("p", { class: "meta summary-close" }, [s.closeLine])]),
  ]);
}

/**
 * 説明文の開閉のボタン(Issue #546)。見出しは「仕組みを見る」(開閉が色だけに頼らないよう ▾/▸ を付ける)。`<details>` は使わない(#187 と同じ理由)ので、状態は `app.ts` のメモリ(分析 id ごと)。
 * クリック処理に渡す値(分析 id)は `data-analysis` にも出す(`createMounter` は JSON が同じ木の DOM を触らない=関数は比較されない)。説明文を持つ節ごとに 1 つ(同じ状態を共有する)。
 */
function notesToggle(content: ResultContent, actions: ViewActions): VNode {
  const open = content.notesOpen;
  return h(
    "button",
    { class: "notes-toggle", "aria-expanded": open ? "true" : "false", "data-analysis": String(content.id) },
    [`${open ? "▾" : "▸"} 仕組みを見る`],
    { click: () => actions.onToggleNotes(content.id, !open) },
  );
}

/**
 * 結果の「印の付いた馬」(Issue #211。「馬ごとの評価」より前)・「3着内率の上位5頭」(Issue #240。印の付いた馬の直後)・「馬ごとの評価」・「配分の提案」(結果画面と、レース画面の発走前のカード〈Issue #188〉で共通。重複して実装しない)。
 * `heading` は見出しの要素(結果画面は h2、カードの中はカードの見出し h2 の下なので h3)。
 */
function resultSections(content: ResultContent, heading: "h2" | "h3", actions: ViewActions): VNode[] {
  const allocation = content.allocation;
  return [
    // オッズの取得元と時刻(Issue #677)。見出しは持たず、サーバの整形した 1〜2 行を並べる。無ければ section ごと出さない。
    ...(content.oddsLines === null ? [] : [h("section", { class: "odds-sources" }, content.oddsLines.map((line) => h("p", { class: "meta" }, [line])))]),
    // 前の分析との差(Issue #583)。無ければ section ごと出さない。見出しと行はサーバの整形(子の文字列はアダプタがテキストノードにする)。
    ...(content.prevDiff === null ? [] : [h("section", { class: "prev-diff" }, [h(heading, {}, [content.prevDiff.heading]), ...content.prevDiff.lines.map((line) => h("p", { class: "meta" }, [line]))])]),
    // 印の付いた馬(Issue #211)。印が1頭も無ければ section ごと出さない。凡例はここ(見出しの下)に1回だけ(「馬ごとの評価」の中には出さない)。
    ...(content.markedHorses.length === 0
      ? []
      : [
          h("section", { class: "marked-horses" }, [
            h(heading, {}, ["印の付いた馬"]),
            ...(content.markLegend === null ? [] : [h("p", { class: "meta mark-legend" }, [content.markLegend])]),
            h("ul", { class: "horse-list" }, content.markedHorses.map((m) => markedHorseRow(m))),
          ]),
        ]),
    // 3着内率の上位5頭(Issue #240)。印の有無と独立。率が有限な馬が1頭も無ければ section ごと出さない。凡例は足さない(印の付いた馬の凡例が1回出ている)。
    ...(content.topProbs === null ? [] : [h("section", { class: "top-probs" }, [h(heading, {}, [content.topProbs.heading]), h("ul", { class: "horse-list" }, content.topProbs.rows.map(topProbRow))])]),
    // AI の展開予想(Issue #315)。無ければ section ごと出さない。本文は LLM の出力(外から来た文字列。子の文字列はアダプタがテキストノードにする)。
    ...(content.development === null ? [] : [developmentSection(content.development, heading)]),
    // 想定隊列図(Issue #362。旧「レース再生」の位置)。脚質の分かる馬が 2 頭未満の分析は section ごと出さない。
    ...(content.formation === null ? [] : [formationSection(content.formation, heading, content, actions)]),
    // そのとき LLM が見た当日の馬場の値(Issue #295)。無ければ section ごと出さない。行はサーバの整形(外から来た文字列。子の文字列はアダプタがテキストノードにする)。
    ...(content.baba === null ? [] : [h("section", { class: "baba" }, [h(heading, {}, [content.baba.heading]), ...content.baba.lines.map((line) => h("p", { class: "meta baba-line" }, [line]))])]),
    h("section", { class: "horses" }, [
      h(heading, {}, ["馬ごとの評価"]),
      // 説明文(単勝・複勝の想定の説明〈Issue #247・#253〉・タイム指数の説明〈Issue #359〉)は、カードごとには出さず、見出しの下に1回。
      // Issue #546: 「仕組みを見る」の折りたたみの対象(既定は閉じる)。3 つのどれも無い(全頭『-』など)ときは、ボタンごと出さない。
      ...(content.winOddsNote === null && content.placeOddsNote === null && content.timeIndexNote === null ? [] : [notesToggle(content, actions)]),
      ...(!content.notesOpen || content.winOddsNote === null ? [] : [h("p", { class: "meta win-odds-note" }, [content.winOddsNote])]),
      ...(!content.notesOpen || content.placeOddsNote === null ? [] : [h("p", { class: "meta place-odds-note" }, [content.placeOddsNote])]),
      ...(!content.notesOpen || content.timeIndexNote === null ? [] : [h("p", { class: "meta time-index-note" }, [content.timeIndexNote])]),
      // 馬ごとの評価の表(Issue #546-2)。説明文の下。根拠・注目点・懸念点は表に入らないので、馬の行を押すと、その行の直後に詳しい中身が開く(Issue #740。旧カードの縦の並びをやめた)。
      ...(content.horseTable === null ? [] : horseTable(content, content.horseTable, actions)),
      // コースの類似(参考。Issue #802)。表の直後。表が無い分析でも、欄があれば出す。
      ...(content.course === null ? [] : [courseSection(content.course)]),
    ]),
    h("section", { class: "allocation" }, [
      h(heading, {}, ["配分の提案(分析時点)"]),
      ...allocation.notices.map((n) => h("p", { class: "notice" }, [n])),
      ...(allocation.bets.length === 0
        ? []
        : [
            h(
              "ul",
              { class: "bets" },
              allocation.bets.map((b) => betRow(b)),
            ),
          ]),
      ...(allocation.settingsRows.length === 0 ? [] : [h("ul", { class: "settings" }, allocation.settingsRows.map((r) => h("li", {}, [h("small", {}, [r])])))]),
      // 組合せの券種ごとの行(Issue #296)。設定の行の後ろ。サーバの文章(外から来た文字列。子の文字列はアダプタがテキストノードにする)。
      ...(allocation.comboLines.length === 0 ? [] : [h("ul", { class: "settings combo-counts" }, allocation.comboLines.map((r) => h("li", {}, [h("small", {}, [r])])))]),
    ]),
    // 締切直前の再計算(Issue #344)。「配分の提案」の下。無ければ section ごと出さない。文言はサーバの整形(外から来た文字列。子の文字列はアダプタがテキストノードにする)。
    ...(content.close === null ? [] : [closeSection(content.close, heading)]),
  ];
}

function resultScreen(model: ResultModel, actions: ViewActions): VNode {
  const controls = h("div", { class: "controls" }, [
    h("a", { class: "back", href: model.backHref }, ["戻る"]),
    ...(model.error === null ? [] : [h("button", { class: "refresh" }, ["更新"], { click: actions.onRefresh })]),
  ]);
  const body: VNode[] = [];
  if (model.loading) {
    body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  }
  if (model.error !== null) {
    body.push(h("p", { class: "notice error", role: "alert" }, [model.error]));
  }
  const content = model.content;
  if (content !== null) {
    if (model.breadcrumb !== null) body.push(breadcrumbNode(model.breadcrumb));
    body.push(h("h1", { class: "title" }, [content.title]));
    body.push(...neighborNodes(model.neighbors));
    body.push(...resultMeta(content, "h2"));
    body.push(...resultSections(content, "h2", actions));
  }
  return h("div", { class: "screen" }, [controls, ...body]);
}

/**
 * 設定の1項目(Issue #189)。入力欄は `data-field` に項目名を持ち(`createMounter` は JSON が同じ木の DOM を触らない=関数は比較されないので、引数を木に出す)、変更は `onSettingsInput(項目名, 値)`。
 * ラベルが入力欄を包む(id を使わない)。エラーは項目の近くに `role="alert"`、入力欄に `aria-invalid`。補助文は小さい文字。
 */
function settingsField(field: FieldModel, actions: ViewActions): VNode {
  const common = { "data-field": field.key, disabled: field.disabled, "aria-invalid": field.error === null ? undefined : "true" };
  const onValue = (value: string): void => actions.onSettingsInput(field.key, value);
  // 文字を打つ欄(text・textarea)は、`input`(打つたび)でも下書きを書く。**change は blur で発火する**ので、フォーカスがあるまま「保存」をタップして click が先に届くと、直前の入力を取りこぼす。
  // どちらも下書きを書くだけで再描画しない(`app.ts`)。checkbox・select は選んだ時点で change が届く。
  const on = { change: onValue };
  const onTyped = { change: onValue, input: onValue };
  let control: VNode;
  switch (field.kind) {
    case "checkbox":
      control = h("input", { ...common, type: "checkbox", checked: field.value === true }, [], on);
      break;
    case "textarea":
      control = h("textarea", { ...common, value: String(field.value), ...(field.maxlength === null ? {} : { maxlength: field.maxlength }) }, [], onTyped);
      break;
    case "select":
      control = h("select", { ...common, value: String(field.value) }, (field.options ?? []).map((o) => h("option", { value: o.value }, [o.label])), on);
      break;
    case "text":
      control = h("input", { ...common, type: "text", value: String(field.value), ...(field.inputmode === null ? {} : { inputmode: field.inputmode }) }, [], onTyped);
      break;
  }
  // 既定のバッジと「変更あり」の印(Issue #580)。印は文字で出す(色だけに頼らない)。
  const tags: VNode[] = [
    ...(field.badge === null ? [] : [h("span", { class: "field-badge" }, [field.badge])]),
    ...(field.changed ? [h("span", { class: "field-changed" }, ["変更あり"])] : []),
  ];
  const label =
    field.kind === "checkbox"
      ? h("label", { class: "field-check" }, [control, h("span", {}, [field.label, ...tags])])
      : h("label", { class: "field-label" }, [h("span", { class: "field-name" }, [field.label, ...tags]), control]);
  return h("div", { class: field.changed ? "field changed" : "field" }, [
    label,
    // 金額の整形(「¥20,000」)。打つたびに `main.ts` が文字だけを書き換える(木は作り直さない)。
    ...(field.yen === null ? [] : [h("p", { class: "field-yen", "data-yen-for": field.key }, [field.yen])]),
    ...(field.help === null ? [] : [h("p", { class: "field-help" }, [field.help])]),
    ...(field.error === null ? [] : [h("p", { class: "field-error", role: "alert" }, [field.error])]),
  ]);
}

/**
 * プロンプトのプレビュー(Issue #201)。開閉は `h3` の中のボタン(`<details>` は使わない=#187・#188 と同じ理由)。文面は `div`(許可リストに `pre` は無い)に、改行を含む文字列を
 * 1 つのテキストノードとして入れる(改行・折り返しは CSS の `white-space: pre-wrap`。外から来た追加指示も HTML として解釈されない)。内側のスクロールは付けない(スマホで操作しづらいため。ページのスクロールに任せる)。
 */
function previewSection(preview: PreviewModel, saving: boolean, actions: ViewActions): VNode {
  const toggle = h(
    "button",
    // クリック処理に渡す値(押したあとの状態)は `data-open-after` にも出す(`createMounter` は JSON が同じ木の DOM を触らない=関数は比較されないので、引数を木に出す。`result-toggle` と同じ)。
    { class: "preview-toggle", "aria-expanded": preview.open ? "true" : "false", "data-open-after": preview.open ? "false" : "true", disabled: saving },
    [preview.toggleLabel],
    { click: () => actions.onSettingsPreviewToggle(!preview.open) },
  );
  const opened =
    preview.open && preview.text !== null
      ? [
          ...preview.notes.map((note) => h("p", { class: "preview-note" }, [note])),
          ...(preview.refreshLabel === null ? [] : [h("button", { class: "preview-refresh", disabled: saving }, [preview.refreshLabel], { click: actions.onSettingsPreviewRefresh })]),
          h("div", { class: "prompt-preview" }, [preview.text]),
        ]
      : [];
  return h("section", { class: "preview" }, [h("h3", {}, [toggle]), ...opened]);
}

/**
 * スコアリングの重みの節(Issue #218)。見出し(h2)・説明・小見出し(h3)ごとの入力欄(通常の項目と同じ部品 `settingsField`)・「重みを既定値に戻す」ボタン。
 * 開閉はしない(常に表示。`<details>` は使わない=#187・#188 と同じ理由。状態も増やさない)。スマホ幅では、入力欄は通常の項目と同じ縦並び(幅 100%・高さ 44px 以上)。
 */
function weightsSection(weights: WeightsModel, actions: ViewActions): VNode {
  return h("div", { class: "weights" }, [
    h("h3", { class: "weights-heading" }, [weights.heading]),
    ...weights.help.map((line) => h("p", { class: "weights-help" }, [line])),
    ...weights.groups.map((group) => h("div", { class: "weights-group" }, [h("h3", {}, [group.heading]), ...group.fields.map((f) => settingsField(f, actions))])),
    h("button", { class: "weights-reset", disabled: weights.resetDisabled }, [weights.resetLabel], { click: actions.onSettingsWeightsReset }),
  ]);
}

/**
 * 設定の節(Issue #581)。見出しは `h2` の中のボタン(`<details>` は使わない=#187 と同じ理由。開閉はプレビューと同じ作り)。閉じた節の中身(入力欄・重み・リセット)は木に出さない。
 * 「変更あり N 件」はボタンの文字の中(閉じていても分かる。色だけに頼らない)。
 */
function settingsSection(section: SectionModel, weights: WeightsModel | null, actions: ViewActions): VNode {
  const toggle = h(
    "button",
    { class: "section-toggle", "aria-expanded": section.open ? "true" : "false", "data-section": section.id, "data-open-after": section.open ? "false" : "true" },
    [`${section.open ? "▾" : "▸"} ${section.heading}`, ...(section.changedText === null ? [] : [h("span", { class: "section-changed" }, [section.changedText])])],
    { click: () => actions.onSettingsSectionToggle(section.id, !section.open) },
  );
  const inner = section.open ? [...section.fields.map((f) => settingsField(f, actions)), ...(section.hasWeights && weights !== null ? [weightsSection(weights, actions)] : [])] : [];
  return h("section", { class: "settings-section", "data-section": section.id }, [h("h2", {}, [toggle]), ...inner]);
}

function settingsScreen(model: SettingsModel, actions: ViewActions): VNode {
  const controls = h("div", { class: "controls" }, [
    h("a", { class: "back", href: model.backHref }, ["一覧へ戻る"]),
    h("button", { class: "refresh", disabled: model.loading || model.saving }, [model.loading ? "読み込み中…" : "再読込"], { click: actions.onRefresh }),
  ]);
  const body: VNode[] = [];
  if (model.loading) {
    body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  }
  if (model.error !== null) {
    body.push(h("p", { class: "notice error", role: "alert" }, [model.error]));
  }
  if (model.sourceNote !== null) {
    body.push(h("p", { class: "notice" }, [model.sourceNote]));
  }
  if (model.fields.length > 0) {
    body.push(h("p", { class: "meta" }, ["保存した設定は、次に実行する発走前の分析から使われます(実行中の分析は、始めたときの設定のままです)。"]));
    body.push(...model.sections.map((section) => settingsSection(section, model.weights, actions)));
    if (model.preview !== null) {
      body.push(previewSection(model.preview, model.saving, actions));
    }
    // Issue #580: 保存の帯は画面の下に固定する(CSS の sticky。スクロールしても見える)。最後の子にして、項目・プレビューを隠さない。
    // 状態の文(保存済み・未保存・保存中・「保存しました」)は帯の中の 1 行。失敗だけは別の段落(role=alert)。
    body.push(
      h("div", { class: "settings-bar" }, [
        ...(model.saveNotice !== null && model.saveNotice.tone === "error" ? [h("p", { class: "notice error", role: "alert" }, [model.saveNotice.text])] : []),
        h("p", { class: "settings-bar-status", role: "status" }, [model.barStatus]),
        h("button", { class: "settings-save", disabled: model.saving }, [model.saving ? "保存中…" : "保存"], { click: actions.onSettingsSave }),
      ]),
    );
  }
  return h("div", { class: "screen" }, [controls, h("h1", { class: "title" }, ["設定"]), ...body]);
}

function notice(tone: "info" | "ok" | "error" | "wait", text: string): VNode {
  return tone === "error" ? h("p", { class: "notice error", role: "alert" }, [text]) : h("p", { class: tone === "info" ? "notice" : `notice ${tone}` }, [text]);
}

// ---- 検証画面(Issue #219) ----

function verifyNotice(n: VerifyNotice): VNode {
  return notice(n.tone, n.text);
}

function tilesNode(tiles: readonly { readonly label: string; readonly value: string; readonly strong: boolean; readonly tone?: "gain" | "loss"; readonly toneText?: string }[]): VNode {
  return h(
    "div",
    { class: "verify-tiles" },
    tiles.map((t) =>
      h("div", { class: `${t.strong ? "verify-tile strong" : "verify-tile"}${t.tone === undefined ? "" : ` ${t.tone}`}` }, [
        h("span", { class: "verify-tile-label" }, [t.label]),
        h("strong", { class: "verify-tile-value" }, [t.value]),
        ...(t.toneText === undefined ? [] : [h("span", { class: "verify-tile-tone" }, [t.toneText])]),
      ]),
    ),
  );
}

function rowsNode(rows: readonly { readonly label: string; readonly value: string }[]): VNode {
  return h("ul", { class: "verify-rows" }, rows.map((r) => h("li", {}, [h("span", { class: "verify-row-label" }, [r.label]), h("span", { class: "verify-row-value" }, [r.value])])));
}

function typeRowsNode(rows: readonly { readonly label: string; readonly count: string; readonly rate: string }[]): VNode {
  return h("ul", { class: "verify-rows" }, rows.map((r) => h("li", {}, [h("span", { class: "verify-row-label" }, [r.label]), h("span", { class: "verify-row-value" }, [`${r.count} / ${r.rate}`])])));
}

/** 補正方向・キャリブレーションの帯・印の行(Issue #220)。ラベルと「名前 値」の項目を、狭い幅では折り返す(表は使わない)。帯グラフは `progress`(style を使わない)。 */
function statRowsNode(rows: readonly StatRow[], extraClass = ""): VNode {
  return h(
    "ul",
    { class: extraClass === "" ? "verify-stats" : `verify-stats ${extraClass}` },
    rows.map((r) =>
      h("li", { class: "verify-stat" }, [
        h("span", { class: "verify-stat-label" }, [r.label]),
        h(
          "div",
          { class: "verify-stat-cells" },
          r.cells.map((c) => h("span", { class: "verify-stat-cell" }, [h("span", { class: "verify-stat-name" }, [c.name]), h("strong", { class: "verify-stat-value" }, [c.value])])),
        ),
        ...(r.bar === null ? [] : [h("progress", { class: "verify-stat-bar", value: String(r.bar.value), max: String(r.bar.max), "aria-label": r.bar.label }, [])]),
      ]),
    ),
  );
}

function statSectionNodes(section: StatSection): VNode[] {
  return [h("h2", {}, [section.heading]), h("p", { class: "meta" }, [section.description]), statRowsNode(section.rows)];
}

/** 版別比較の 1 版のカード(Issue #220)。キャリブレーションは開いたときだけ。開閉の値は `data-*` にも出す(`createMounter` は関数を比較しない=`result-toggle` と同じ流儀)。 */
function versionCardNode(card: VersionCard, actions: ViewActions): VNode {
  const toggle = h(
    "button",
    { class: "verify-version-toggle", "aria-expanded": card.expanded ? "true" : "false", "data-version-key": card.key, "data-open-after": card.expanded ? "false" : "true" },
    [card.toggleLabel],
    { click: () => actions.onVerifyVersionToggle(card.key, !card.expanded) },
  );
  const opened: VNode[] = [];
  if (card.expanded) {
    if (card.calibrationHeading !== null) opened.push(h("p", { class: "verify-version-calibration-heading" }, [card.calibrationHeading]));
    if (card.fullInstructions !== null) opened.push(h("p", { class: "meta verify-version-instructions-full" }, [card.fullInstructions]));
    if (card.calibrationEmpty !== null) {
      opened.push(h("p", { class: "empty" }, [card.calibrationEmpty]));
    } else {
      // 補正後(LLM)の表に続けて、補正前(統計モデル)の表(Issue #271)
      for (const [label, rows] of [[card.calibrationLabel, card.calibrationRows], [card.priorCalibrationLabel, card.priorCalibrationRows]] as const) {
        opened.push(h("p", { class: "meta verify-version-table-label" }, [label ?? ""]), statRowsNode(rows));
      }
    }
  }
  return h("section", { class: "verify-version" }, [
    h("h3", { class: "verify-version-title" }, [card.title]),
    h("p", { class: "meta verify-version-instructions" }, [card.instructions]),
    h("p", { class: "meta" }, [card.included]),
    tilesNode(card.tiles),
    h("p", { class: "meta verify-version-quality" }, [card.quality]),
    toggle,
    ...opened,
  ]);
}

function versionsNodes(section: VersionsSection, actions: ViewActions): VNode[] {
  const nodes: VNode[] = [h("h2", {}, [section.heading]), h("p", { class: "meta" }, [section.description])];
  if (section.unknownNote !== null) nodes.push(h("p", { class: "meta" }, [section.unknownNote]));
  if (section.link !== null) nodes.push(h("a", { class: "verify-versions-link", href: section.link.href }, [section.link.label]));
  if (section.empty !== null) nodes.push(h("p", { class: "empty" }, [section.empty]));
  nodes.push(...section.cards.map((card) => versionCardNode(card, actions)));
  // 30 件未満のいまの版(集計中の枠)と、出さなかった過去の版の数(Issue #481)
  nodes.push(...section.collecting.map((c) => h("section", { class: "verify-version verify-version-collecting" }, [h("h3", { class: "verify-version-title" }, [c.title]), h("p", { class: "meta" }, [c.text])])));
  if (section.omitted !== null) nodes.push(h("p", { class: "meta verify-versions-omitted" }, [section.omitted]));
  return nodes;
}

function verifyScreen(model: VerifyModel, actions: ViewActions): VNode {
  const controls = h("div", { class: "controls" }, [
    h("a", { class: "back", href: model.backHref }, [model.backLabel]),
    // 更新ボタンは管理者だけ(Issue #263。閲覧者の要求は集計のやり直しを起こさない)
    ...(model.canRefresh ? [h("button", { class: "refresh", disabled: model.refreshDisabled }, [model.loading ? "読み込み中…" : "更新"], { click: actions.onRefresh })] : []),
  ]);
  const venues = h(
    "div",
    { class: "verify-venues", role: "group", "aria-label": "検証の中央・地方の絞り込み" },
    model.venueTabs.map((t) => h("button", { class: "verify-venue", "aria-pressed": t.current ? "true" : "false" }, [t.label], { click: () => actions.onVerifyVenue(t.venue) })),
  );
  // 過去の版のページ(Issue #481)は区分の切替を持たない(版別は全体の集計)
  const body: VNode[] = [h("h1", { class: "title" }, [model.title]), ...(model.venueTabs.length === 0 ? [] : [venues])];
  if (model.loading && model.bet === null) {
    body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  }
  if (model.error !== null) {
    body.push(notice("error", model.error));
  }
  if (model.pollNotice !== null) {
    body.push(notice("info", model.pollNotice));
  }
  if (model.unavailable !== null) {
    body.push(verifyNotice(model.unavailable));
  }
  if (model.computedAt !== null) {
    body.push(h("p", { class: "meta" }, [`集計時点: ${model.computedAt}`]));
  }
  for (const n of model.notices) {
    body.push(verifyNotice(n));
  }
  if (model.bet !== null) {
    const b = model.bet;
    body.push(h("h2", {}, [b.heading]), h("p", { class: "meta" }, [b.description]));
    if (b.empty !== null) {
      body.push(h("p", { class: "empty" }, [b.empty]));
    } else {
      body.push(tilesNode(b.tiles));
      if (b.payoutLine !== null) body.push(h("p", { class: "meta" }, [b.payoutLine]));
    }
    body.push(h("h3", {}, [b.exclusionHeading]), rowsNode(b.exclusions));
    if (b.exclusionNote !== null) body.push(h("p", { class: "meta" }, [b.exclusionNote]));
  }
  if (model.proposed !== null) {
    const p = model.proposed;
    body.push(h("h2", {}, [p.heading]), h("p", { class: "meta" }, [p.description]));
    if (p.empty !== null) {
      body.push(h("p", { class: "empty" }, [p.empty]));
    } else {
      body.push(tilesNode(p.tiles));
      if (p.refund !== null) body.push(h("p", { class: "meta" }, [p.refund]));
      if (p.flat !== null) body.push(h("p", { class: "meta" }, [p.flat]));
      body.push(h("h3", {}, [p.typeHeading]), typeRowsNode(p.types));
      if (p.unjudged !== null) body.push(h("h3", {}, [p.unjudged.heading]), rowsNode(p.unjudged.rows));
      if (p.unknownNotice !== null) body.push(notice("wait", p.unknownNotice));
    }
    body.push(h("h3", {}, [p.populationHeading]), rowsNode(p.population));
  }
  if (model.versions !== null) {
    body.push(...versionsNodes(model.versions, actions));
  }
  if (model.close !== null) {
    const c = model.close;
    body.push(h("h2", {}, [c.heading]), h("p", { class: "meta" }, [c.description]), statRowsNode(c.rows, "verify-close-stats"), h("p", { class: "meta verify-close-note" }, [c.note]));
  }
  for (const b of model.breakdown) {
    body.push(h("h2", {}, [b.heading]), h("p", { class: "meta" }, [b.description]));
    if (b.rows.length > 0) body.push(statRowsNode(b.rows, "verify-breakdown-stats"));
    body.push(h("p", { class: "meta verify-breakdown-note" }, [b.note]));
  }
  if (model.direction !== null) {
    body.push(...statSectionNodes(model.direction));
  }
  if (model.calibration !== null) {
    const c = model.calibration;
    body.push(h("h2", {}, [c.heading]), h("p", { class: "meta" }, [c.description]));
    body.push(
      h(
        "div",
        { class: "verify-targets", role: "group", "aria-label": "キャリブレーションの対象(補正前・補正後)" },
        c.targets.map((t) => h("button", { class: "verify-target", "aria-pressed": t.current ? "true" : "false" }, [t.label], { click: () => actions.onVerifyCalibrationTarget(t.target) })),
      ),
    );
    body.push(c.empty !== null ? h("p", { class: "empty" }, [c.empty]) : statRowsNode(c.rows));
  }
  if (model.marks !== null) {
    body.push(...statSectionNodes(model.marks));
  }
  if (model.forward !== null) {
    body.push(...forwardNodes(model.forward, actions));
  }
  return h("div", { class: "screen verify-screen" }, [controls, ...body]);
}

// ---- 日報画面(Issue #235) ----

function bulletList(items: readonly string[]): VNode {
  return h("ul", { class: "report-list" }, items.map((t) => h("li", {}, [t])));
}

function reportRaceNode(r: RaceRowView): VNode {
  return h("section", { class: "report-race", "data-race": r.raceId }, [
    h("h3", {}, [r.title]),
    h("p", { class: "report-result" }, [r.result]),
    ...(r.marks === null ? [] : [h("p", { class: "report-marks" }, [r.marks])]),
    h("p", { class: "report-bets" }, [r.bets]),
    ...(r.money === null
      ? []
      : [
          h("p", { class: "report-money" }, [
            h("span", {}, [`賭け金 ${r.money.stake}`]),
            h("span", {}, [`払戻 ${r.money.payout}`]),
            h("span", { class: `report-net ${r.money.tone}` }, [`差額 ${r.money.net}`]),
          ]),
        ]),
    ...(r.comment === null ? [] : [h("p", { class: "report-comment" }, [`一言: ${r.comment}`])]),
  ]);
}

/** 印の定型の買い方(もしも)と惜しかったレース(Issue #272)。 */
function whatIfNodes(w: WhatIfView): VNode[] {
  const nodes: VNode[] = [h("h3", {}, [w.heading]), h("p", { class: "meta" }, [w.note])];
  for (const g of w.groups) nodes.push(h("p", {}, [h("strong", {}, [g.title])]), rowsNode(g.rows));
  if (w.near !== null) nodes.push(h("h3", {}, [w.near.heading]), w.near.empty !== null ? h("p", { class: "empty" }, [w.near.empty]) : bulletList(w.near.items));
  return nodes;
}

function reportBodyNodes(b: ReportBodyView): VNode[] {
  const nodes: VNode[] = [h("h2", {}, [b.heading]), h("p", { class: "meta" }, [b.meta]), tilesNode(b.tiles)];
  if (b.rolling !== null) nodes.push(h("h3", {}, [b.rolling.heading]), h("p", { class: "meta" }, [b.rolling.meta]), tilesNode(b.rolling.tiles));
  if (b.textNote !== null) nodes.push(notice("info", b.textNote));
  if (b.summary !== null) nodes.push(h("h3", {}, ["総括"]), h("p", { class: "report-summary" }, [b.summary]));
  if (b.good.length > 0) nodes.push(h("h3", {}, ["良かった点"]), bulletList(b.good));
  if (b.improve.length > 0) nodes.push(h("h3", {}, ["改善点"]), bulletList(b.improve));
  if (b.raw !== null) nodes.push(h("p", { class: "report-raw" }, [b.raw]));
  if (b.typeRows.length > 0) nodes.push(h("h3", {}, [b.typeHeading]), rowsNode(b.typeRows));
  if (b.markRows.length > 0) nodes.push(h("h3", {}, [b.markHeading]), rowsNode(b.markRows));
  if (b.whatIf !== null) nodes.push(...whatIfNodes(b.whatIf));
  nodes.push(h("h2", {}, [b.racesHeading]), ...b.races.map(reportRaceNode));
  return nodes;
}

/** 日報と月報の切り替え(Issue #279。同じ画面の中の 2 つのタブ)。`current` の側が現在位置(aria-current=page)。 */
function reportTabsNode(tabs: { readonly dayHref: string; readonly monthHref: string }, current: "day" | "month"): VNode {
  return h("nav", { class: "tabs report-tabs", "aria-label": "日報と月報" }, [
    h("a", { class: "report-tab", href: tabs.dayHref, "aria-current": current === "day" ? "page" : undefined }, ["日報"]),
    h("a", { class: "report-tab", href: tabs.monthHref, "aria-current": current === "month" ? "page" : undefined }, ["月報"]),
  ]);
}

/**
 * 管理者の操作(日報の #235・#268 と月報の #280 で共有): 「作る」ボタン(注意つき。今日の日付のときは強めの注意を足す)と、「作り直す」ボタン(確認を開いているときは、ボタンの代わりに確認)。
 * 月報の画面も同じ `onReportRun`・`onReportRegen*` を使う(`app.ts` が表示中の画面に振り分ける)。
 */
function reportOperationNodes(model: { readonly create: ReportModel["create"]; readonly regen: ReportModel["regen"] }, actions: ViewActions): VNode[] {
  const nodes: VNode[] = [];
  if (model.create !== null) {
    // 確定の注意は、ボタンの手前(押す前に読める位置)に出す。
    nodes.push(h("p", { class: "meta report-caution" }, [model.create.caution]));
    if (model.create.todayCaution !== null) nodes.push(notice("wait", model.create.todayCaution));
    nodes.push(h("button", { class: "report-run", disabled: model.create.disabled }, [model.create.label], { click: actions.onReportRun }));
  }
  if (model.regen !== null) {
    const r = model.regen;
    // 作り直し(Issue #268)。確認を開いているときは、ボタンの代わりに確認(文面・実行・やめる)を出す。
    nodes.push(
      r.confirm === null
        ? h("button", { class: "report-regen", disabled: r.disabled }, [r.label], { click: actions.onReportRegenOpen })
        : h("div", { class: "report-regen-confirm" }, [
            h("p", { class: "meta report-caution" }, [r.confirm.text]),
            h("button", { class: "report-regen-go" }, [r.confirm.goLabel], { click: actions.onReportRegenGo }),
            h("button", { class: "report-regen-cancel" }, [r.confirm.cancelLabel], { click: actions.onReportRegenCancel }),
          ]),
    );
  }
  return nodes;
}

function reportScreen(model: ReportModel, actions: ViewActions): VNode {
  const controls = h("div", { class: "controls" }, [
    h("a", { class: "back", href: model.backHref }, ["一覧へ戻る"]),
    h("button", { class: "refresh", disabled: model.refreshDisabled }, [model.loading ? "読み込み中…" : "更新"], { click: actions.onRefresh }),
  ]);
  // 日付の選択(Issue #273): レース一覧と同じ日付の入力(カレンダー)と、日報のある日へ飛ぶ前・今日・次のリンク(`<a href>`。ハッシュの変化から画面が切り替わる)。
  const nav = model.dateNav;
  const dateControls = h("div", { class: "controls" }, [
    h("label", { class: "date" }, [h("span", {}, ["日付"]), h("input", { type: "date", value: model.dateInput }, [], { change: actions.onReportDateChange })]),
    h("nav", { class: "tabs", "aria-label": "日報の移動" }, [
      ...(nav.prevHref === null ? [] : [h("a", { class: "tab", href: nav.prevHref }, ["前の日報"])]),
      h("a", { class: "tab", href: nav.todayHref }, ["今日"]),
      ...(nav.nextHref === null ? [] : [h("a", { class: "tab", href: nav.nextHref }, ["次の日報"])]),
    ]),
  ]);
  const body: VNode[] = [h("h1", { class: "title" }, [model.heading]), reportTabsNode(model.tabs, "day"), dateControls];
  if (model.loading && model.body === null) body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  if (model.error !== null) body.push(notice("error", model.error));
  if (model.notice !== null) body.push(notice(model.notice.tone, model.notice.text));
  body.push(...reportOperationNodes(model, actions));
  if (model.body !== null) body.push(...reportBodyNodes(model.body));
  return h("div", { class: "screen report-screen" }, [controls, ...body]);
}

// ---- 月報画面(Issue #279。日報の画面の中の「月」) ----

/**
 * 月報の日ごと・版ごとの行。値が長い(レース数・回収率・的中・賭け金・払戻)ので、ラベルの下に値を折り返して出す(`verify-rows` の左右 2 列にしない = 狭い幅で横にあふれさせない)。
 * `href` があるラベルはリンク(その日の日報)。
 */
function longRowsNode(rows: readonly { readonly label: string; readonly value: string; readonly href?: string }[]): VNode {
  return h(
    "ul",
    { class: "report-days" },
    rows.map((r) => h("li", {}, [r.href === undefined ? h("span", { class: "report-row-label" }, [r.label]) : h("a", { class: "report-day-link", href: r.href }, [r.label]), h("span", { class: "report-row-value" }, [r.value])])),
  );
}

function monthlyBodyNodes(b: MonthlyBodyView): VNode[] {
  const nodes: VNode[] = [h("h2", {}, [b.heading]), h("p", { class: "meta" }, [b.meta]), tilesNode(b.tiles)];
  for (const note of b.notes) nodes.push(h("p", { class: "meta report-note" }, [note]));
  if (b.textNote !== null) nodes.push(notice("info", b.textNote));
  // LLM の文章(Issue #280)。サーバが書いた文は、テキストノードのまま出す(HTML として解釈しない)。
  if (b.summary !== null) nodes.push(h("h3", {}, ["総括"]), h("p", { class: "report-summary" }, [b.summary]));
  if (b.good.length > 0) nodes.push(h("h3", {}, ["良かった点"]), bulletList(b.good));
  if (b.improve.length > 0) nodes.push(h("h3", {}, ["改善点"]), bulletList(b.improve));
  if (b.outlook.length > 0) nodes.push(h("h3", {}, ["来月に向けて"]), bulletList(b.outlook));
  if (b.raw !== null) nodes.push(h("p", { class: "report-raw" }, [b.raw]));
  if (b.dayRows.length > 0) nodes.push(h("h3", {}, [b.dayHeading]), longRowsNode(b.dayRows));
  if (b.typeRows.length > 0) nodes.push(h("h3", {}, [b.typeHeading]), rowsNode(b.typeRows));
  if (b.markRows.length > 0) nodes.push(h("h3", {}, [b.markHeading]), rowsNode(b.markRows));
  if (b.whatIf !== null) nodes.push(h("h3", {}, [b.whatIf.heading]), h("p", { class: "meta" }, [b.whatIf.note]), rowsNode(b.whatIf.rows));
  if (b.versions !== null) nodes.push(h("h3", {}, [b.versions.heading]), longRowsNode(b.versions.rows), h("p", { class: "meta report-version-note" }, [b.versions.note]));
  for (const s of b.fit) nodes.push(h("h3", {}, [s.heading]), ...(s.note === null ? [] : [h("p", { class: "meta" }, [s.note])]), ...(s.rows.length === 0 ? [] : [longRowsNode(s.rows)]));
  return nodes;
}

function monthlyScreen(model: MonthlyModel, actions: ViewActions): VNode {
  const controls = h("div", { class: "controls" }, [
    h("a", { class: "back", href: model.backHref }, ["一覧へ戻る"]),
    h("button", { class: "refresh", disabled: model.refreshDisabled }, [model.loading ? "読み込み中…" : "更新"], { click: actions.onRefresh }),
  ]);
  const nav = model.monthNav;
  const links: VNode[] = [];
  if (nav.prevHref !== null) links.push(h("a", { class: "report-tab", href: nav.prevHref }, ["前の月報"]));
  if (nav.nextHref !== null) links.push(h("a", { class: "report-tab", href: nav.nextHref }, ["次の月報"]));
  if (nav.latestHref !== null) links.push(h("a", { class: "report-tab", href: nav.latestHref }, ["最新の月報"]));
  const body: VNode[] = [h("h1", { class: "title" }, [model.heading]), reportTabsNode(model.tabs, "month"), h("p", { class: "report-month" }, [h("strong", {}, [model.shownLabel])])];
  if (links.length > 0) body.push(h("nav", { class: "tabs report-tabs", "aria-label": "月報の移動" }, links));
  if (model.loading && model.body === null) body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  if (model.error !== null) body.push(notice("error", model.error));
  if (model.notice !== null) body.push(notice(model.notice.tone, model.notice.text));
  body.push(...reportOperationNodes(model, actions));
  if (model.body !== null) body.push(...monthlyBodyNodes(model.body));
  return h("div", { class: "screen report-screen" }, [controls, ...body]);
}

/** 管理者だけの画面を閲覧者が開いたときの案内(Issue #238)。固定文言と、一覧へ戻るリンクだけ。 */
function adminOnlyScreen(model: AdminOnlyModel): VNode {
  return h("div", { class: "screen" }, [
    h("div", { class: "controls" }, [h("a", { class: "back", href: model.backHref }, ["一覧へ戻る"])]),
    h("h1", { class: "title" }, [model.heading]),
    h("p", { class: "notice" }, [model.message]),
  ]);
}

/** 結果のバッジ(Issue #585)。語は固定、色は #558 の tone(ok・fail・none・wait)。 */
const KIND_BADGE = { hit: { label: "的中", tone: "ok" }, miss: { label: "不的中", tone: "fail" }, refund: { label: "返還", tone: "none" }, pending: { label: "未確定", tone: "wait" } } as const;

/** 行。発走済み(クラス `started`。`past` は詳細カードの `ul.past` の規則と衝突する)は薄く出す(隠さず下に回す。決定)。見送り(`skipped`)も薄い。 */
function targetRow(r: TargetRow, past: boolean): VNode {
  return h("li", {}, [
    h("a", { class: `race${r.skipped ? " skipped" : ""}${past ? " started" : ""}`, href: r.href }, [
      h("div", { class: "race-head" }, [h("strong", {}, [r.time]), h("span", {}, [r.place]), ...(r.pick === "" ? [] : [h("span", {}, [r.pick])]), h("span", { class: r.soon ? "t-left soon" : "t-left" }, [r.left])]),
      h("span", { class: "race-detail" }, [r.detail]),
      ...(r.resultKind === "" ? [] : [h("span", { class: "badges" }, [h("span", { class: `badge ${KIND_BADGE[r.resultKind].tone}` }, [KIND_BADGE[r.resultKind].label])])]),
      ...(r.result === "" ? [] : [h("span", { class: `race-detail race-result result-${r.resultState}` }, [r.result])]),
    ]),
  ]);
}

/** 今日の狙い目(Issue #336)。未発走の行が先、発走済みは見出しの下。0 件のときはサーバの要約(理由)を出す。 */
function targetsScreen(model: TargetsModel, actions: ViewActions): VNode {
  const body: VNode[] = [
    h("div", { class: "controls" }, [
      h("a", { class: "back", href: model.backHref }, ["一覧へ戻る"]),
      h("button", { class: "refresh", disabled: model.loading }, [model.loading ? "読み込み中…" : "更新"], { click: actions.onRefresh }),
    ]),
    h("h1", { class: "title" }, [`狙い目 ${model.dateLabel}`]),
  ];
  if (model.summary === null && model.loading) body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  if (model.error !== null) body.push(notice("error", model.error));
  if (model.summary !== null) body.push(h("p", { class: "meta" }, [model.summary]));
  if (model.ledger !== null) body.push(h("p", { class: "meta ledger" }, [model.ledger]));
  if (model.upcoming.length > 0) body.push(h("ul", { class: "races" }, model.upcoming.map((r) => targetRow(r, false))));
  if (model.past.length > 0) body.push(h("h2", {}, ["発走済み"]), h("ul", { class: "races" }, model.past.map((r) => targetRow(r, true))));
  return h("div", { class: "screen" }, body);
}

/** 騎手・調教師の指標の一覧(Issue #644)。サーバが並べた順(指標の大きい順)。少ない人(50 未満)は薄い字と「少」。名前は外から来る文字列(テキストノードだけ)。 */
function edgesScreen(model: EdgesModel, actions: ViewActions): VNode {
  const body: VNode[] = [
    h("div", { class: "controls" }, [
      h("a", { class: "back", href: model.backHref }, ["一覧へ戻る"]),
      h("button", { class: "refresh", disabled: model.loading }, [model.loading ? "読み込み中…" : "更新"], { click: actions.onRefresh }),
    ]),
    h("h1", { class: "title" }, ["騎手・調教師の指標(参考・確かめ中)"]),
    h("nav", { class: "tabs", "aria-label": "騎手・調教師" }, model.tabs.map((t) => h("a", { class: "tab", href: t.href, "aria-current": t.current ? "page" : undefined }, [t.label]))),
  ];
  if (model.note === null && model.loading) body.push(h("p", { class: "empty" }, ["読み込み中…"]));
  if (model.error !== null) body.push(notice("error", model.error));
  if (model.note !== null) body.push(h("p", { class: "market-note" }, [model.note]));
  if (model.rows.length > 0) {
    const th = (label: string): VNode => h("th", {}, [label]);
    const rows = model.rows.map((r) =>
      h("tr", { class: r.few ? "market-few" : "" }, [
        h("td", {}, [String(r.rank)]),
        h("td", { class: "market-name" }, [r.name]),
        h("td", { class: "market-value" }, [r.value]),
        // 要素の間の隙間は、空白のテキストノードで作る(`dom.ts` は子をそのまま appendChild する)。
        h("td", {}, [r.n, ...(r.few ? [" ", h("span", { class: "market-few-mark" }, ["少"])] : [])]),
        h("td", {}, [r.hit]),
        h("td", {}, [r.pred]),
      ]),
    );
    body.push(
      h("div", { class: "edges-table-wrap", role: "region", "aria-label": "騎手・調教師の指標の一覧" }, [
        h("table", { class: "edges-table" }, [h("thead", {}, [h("tr", {}, ["順位", "名前", "指標", "件数", "3着内率", "市場の予測"].map(th))]), h("tbody", {}, rows)]),
      ]),
    );
  }
  return h("div", { class: "screen" }, body);
}

export function renderScreen(model: ListModel | RaceModel | ResultModel | SettingsModel | VerifyModel | ReportModel | MonthlyModel | TargetsModel | EdgesModel | AdminOnlyModel, actions: ViewActions): VNode {
  switch (model.kind) {
    case "list":
      return listScreen(model, actions);
    case "race":
      return raceScreen(model, actions);
    case "result":
      return resultScreen(model, actions);
    case "settings":
      return settingsScreen(model, actions);
    case "verify":
      return verifyScreen(model, actions);
    case "report":
      return reportScreen(model, actions);
    case "monthly":
      return monthlyScreen(model, actions);
    case "targets":
      return targetsScreen(model, actions);
    case "edges":
      return edgesScreen(model, actions);
    case "admin-only":
      return adminOnlyScreen(model);
  }
}
