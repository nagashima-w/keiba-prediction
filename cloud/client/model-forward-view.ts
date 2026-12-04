/**
 * 新モデルの前向きの記録の節(Issue #827)の描画。画面の木(`h()`)だけで組み、`innerHTML` は使わない(理由の文字列は相手から来る。文字列の子はテキストノードになる)。
 * 新しい CSS は足さず、検証の画面の既存の部品(`verify-rows`・`meta`・`notice`・`empty`・馬ごとの表の枠〈`horse-table-wrap`・`horse-table`〉)を使う。
 */
import type { ForwardRaceRow, ForwardRow, ForwardView } from "./model-forward-model";
import { h, type VNode } from "./vnode";

function rowsNode(rows: readonly ForwardRow[]): VNode {
  return h("ul", { class: "verify-rows" }, rows.map((r) => h("li", {}, [h("span", { class: "verify-row-label" }, [r.label]), h("span", { class: "verify-row-value" }, [r.value])])));
}

function racesTable(rows: readonly ForwardRaceRow[]): VNode {
  const head = ["日付", "発走", "レース", "状態", "理由", "買い目(馬番)", "賭け金", "払戻"];
  return h("div", { class: "horse-table-wrap", role: "region", "aria-label": "新モデルのレースの一覧" }, [
    h("table", { class: "horse-table" }, [
      h("thead", {}, [h("tr", {}, head.map((t) => h("th", { scope: "col" }, [t])))]),
      h("tbody", {}, rows.map((r) => h("tr", {}, [r.date, r.start, r.raceId, r.state, r.reason, r.bets, r.stake, r.ret].map((c) => h("td", {}, [c]))))),
    ]),
  ]);
}

/** 節の中身(見出しから注記まで)。 */
export function forwardNodes(view: ForwardView): VNode[] {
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
  if (races.kind === "rows") nodes.push(racesTable(races.rows));
  else if (races.kind !== "hidden") nodes.push(h("p", { class: races.kind === "empty" ? "empty" : "notice wait" }, [races.text]));
  nodes.push(h("p", { class: "meta" }, [view.note]));
  return nodes;
}
