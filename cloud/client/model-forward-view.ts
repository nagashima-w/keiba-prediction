/**
 * 新モデルの前向きの記録の節(Issue #827)の描画。画面の木(`h()`)だけで組み、`innerHTML` は使わない(理由の文字列は相手から来る。文字列の子はテキストノードになる)。
 * 新しい CSS は足さず、検証の画面の既存の部品(`verify-rows`・`meta`・`notice`・`empty`・馬ごとの表の枠〈`horse-table-wrap`・`horse-table`〉)を使う。
 */
import type { ForwardRaceRow, ForwardRacesView, ForwardRow, ForwardView } from "./model-forward-model";
import { h, type VNode } from "./vnode";

function rowsNode(rows: readonly ForwardRow[]): VNode {
  return h("ul", { class: "verify-rows" }, rows.map((r) => h("li", {}, [h("span", { class: "verify-row-label" }, [r.label]), h("span", { class: "verify-row-value" }, [r.value])])));
}

/** 一覧の操作(開閉と全レース表示の切り替え)。処理の引数(キー)は `data-key` にも出す(`createMounter` は関数を比較しないため)。 */
export interface ForwardActions {
  readonly onForwardShowAll: () => void;
  readonly onForwardGroupToggle: (key: string) => void;
}

const HEAD = ["発走", "競馬場", "R", "レース", "状態", "理由", "買い目(馬番)", "賭け金", "払戻"];

function racesTable(rows: readonly ForwardRaceRow[]): VNode {
  return h("div", { class: "horse-table-wrap", role: "region", "aria-label": "新モデルのレースの一覧" }, [
    h("table", { class: "horse-table" }, [
      h("thead", {}, [h("tr", {}, HEAD.map((t) => h("th", {}, [t])))]),
      h(
        "tbody",
        {},
        rows.map((r) =>
          h("tr", {}, [
            h("td", {}, [r.start]),
            h("td", {}, [r.venue]),
            h("td", {}, [r.number]),
            h("td", {}, [h("a", { href: r.href }, [r.label])]),
            ...[r.state, r.reason, r.bets, r.stake, r.ret].map((c) => h("td", {}, [c])),
          ]),
        ),
      ),
    ]),
  ]);
}

/** 見出しのボタン(日・場)。開閉の状態は `aria-expanded`、鍵は `data-key`。`details` は使えない(許可リストに無い)ので、button で作る。 */
function groupHeading(key: string, open: boolean, text: string, actions: ForwardActions): VNode {
  return h("button", { class: "venue-toggle", type: "button", "aria-expanded": open ? "true" : "false", "data-key": key }, [text], { click: () => actions.onForwardGroupToggle(key) });
}

function groupsNodes(g: Extract<ForwardRacesView, { kind: "groups" }>, actions: ForwardActions): VNode[] {
  const nodes: VNode[] = [h("button", { class: "verify-target", type: "button", "aria-pressed": g.showAll ? "true" : "false" }, [g.toggleLabel], { click: actions.onForwardShowAll })];
  if (g.emptyNote !== null) nodes.push(h("p", { class: "empty" }, [g.emptyNote]));
  for (const d of g.days) {
    const inner: VNode[] = [h("p", { class: "meta" }, [d.subtotal])];
    if (d.open) {
      for (const v of d.venues) {
        inner.push(groupHeading(v.key, v.open, `${v.venue}(${v.rows.length} レース)`, actions), h("p", { class: "meta" }, [v.subtotal]));
        if (v.open) inner.push(racesTable(v.rows));
      }
    }
    nodes.push(h("section", { class: "venue" }, [groupHeading(d.key, d.open, d.date, actions), ...inner]));
  }
  return nodes;
}

/** 節の中身(見出しから注記まで)。 */
export function forwardNodes(view: ForwardView, actions: ForwardActions): VNode[] {
  const nodes: VNode[] = [h("h2", {}, [view.heading])];
  if (view.message !== null) {
    nodes.push(view.state === "loading" ? h("p", { class: "empty" }, [view.message]) : h("p", { class: view.state === "error" ? "notice error" : "notice wait", role: view.state === "error" ? "alert" : "status" }, [view.message]));
    nodes.push(h("p", { class: "meta" }, [view.note]));
    return nodes;
  }
  if (view.period !== null) nodes.push(h("p", { class: "meta" }, [`期間: ${view.period}`]));
  nodes.push(rowsNode(view.rows));
  for (const m of view.metrics) {
    nodes.push(h("h3", {}, [m.label]), h("p", { class: "verify-forward-point" }, [h("strong", {}, [m.point])]), h("p", { class: "meta" }, [m.interval]));
  }
  if (view.unreadNotice !== null) nodes.push(h("p", { class: "notice wait", role: "status" }, [view.unreadNotice]));
  for (const b of view.breakdowns) nodes.push(h("h3", {}, [b.heading]), rowsNode(b.rows));
  nodes.push(h("h3", {}, ["レースの一覧"]));
  const races = view.races;
  if (races.kind === "groups") nodes.push(...groupsNodes(races, actions));
  else if (races.kind !== "hidden") nodes.push(h("p", { class: races.kind === "empty" ? "empty" : "notice wait" }, [races.text]));
  nodes.push(h("p", { class: "meta" }, [view.note]));
  return nodes;
}
