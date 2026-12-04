import { describe, expect, it } from "vitest";
import type { FetchLike } from "../client/api";
import { fetchModelForward, parseModelForwardResponse, type ForwardData } from "../client/api-model-forward";
import { buildForwardView, FORWARD_NOTE, type ForwardLoadState } from "../client/model-forward-model";
import { forwardNodes } from "../client/model-forward-view";
import { createMounter, type DomDocument } from "../client/dom";
import { createVerifyScreen } from "../client/verify-screen";
import { renderScreen } from "../client/view";
import type { ViewActions } from "../client/view";
import type { VNode } from "../client/vnode";
import { createFakeTimers } from "./client-fakes";
import { calibrationFixture, priorCalibrationFixture, trendFixture, versionsFixture } from "./verify-fixtures";

/**
 * Issue #827: 検証の画面の節「新モデルの前向きの記録」。
 * 守ること: R の点推定を % で(3.8547… → 385.5%)・信頼区間の負の下限はそのまま・区間が無い(null)ことが分かる文・unread・内訳・一覧の並び(日付・発走の降順)・
 * 判定の言葉(有意・効い・勝て・優位・合格・勝ち越し)を画面に出さない・取得の失敗でも既存の検証の節が残る・画面に入ったとき 1 回だけ取る(ポーリングしない)。
 */

const SUMMARY = {
  since: "2026-11-26", deadline: "2027-03-31", first_date: "2026-12-05", last_date: "2027-01-10", n_target: 900, usable: 24, days: 12, races_bet: 21, bets: 42, stake: 4200, ret: 16190,
  R: { value: 3.854761904761905, ci: [-1.5697307867896275, 9.279254596313438], level: 0.95 },
  dLL5: { value: -0.02856270757172674, n: 24, ci: [-0.3632612475650661, 0.30613583242161263], level: 0.95 },
  ci_from_days: 10, pending: {}, excluded: {}, dropped: {}, unread: 0,
};
const race = (over: Record<string, unknown>) => ({ race_id: "202605050801", date: "2026-11-28", start: "10:05", state: "settled", reason: null, bets: [1, 2, 5], stake: 300, ret: 0, hit: false, ...over });
const RACES = [
  race({ race_id: "202605050801" }),
  race({ race_id: "202605050812", start: "15:45", state: "settled", bets: [3], stake: 100, ret: 710, hit: true }),
  race({ race_id: "202605050805", start: "12:05", state: "dropped", reason: "5 分前の取得が遅い", bets: [], stake: null, ret: null, hit: null }),
  race({ race_id: "202605060101", date: "2026-11-29", start: "09:55", state: "awaiting_result", reason: "結果の読み込み待ち", bets: [4, 6], stake: null, ret: null, hit: null }),
  race({ race_id: "202605060102", date: "2026-11-29", start: "", state: "pending", reason: "払戻なし", bets: [1], stake: null, ret: null, hit: null }),
  race({ race_id: "202605060103", date: "2026-11-27", start: "11:00", state: "excluded", reason: "対象外の条件", bets: [], stake: null, ret: null, hit: null }),
];
const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ok: true, summary: { kind: "ok", data: SUMMARY }, races: { kind: "ok", data: RACES }, ...over });
const sum = (over: Record<string, unknown>) => ({ kind: "ok", data: { ...SUMMARY, ...over } });

function dataOf(over: Record<string, unknown> = {}): ForwardData {
  const r = parseModelForwardResponse(200, body(over));
  if (!r.ok) throw new Error("前提: 応答は読めるはず");
  return r.data;
}
const ready = (over: Record<string, unknown> = {}): ForwardLoadState => ({ kind: "ready", data: dataOf(over) });

const textOf = (node: VNode | string): string => (typeof node === "string" ? node : (node.children ?? []).map(textOf).join(" "));
const textAll = (nodes: readonly VNode[]): string => nodes.map(textOf).join("\n");
const viewText = (load: ForwardLoadState): string => textAll(forwardNodes(buildForwardView(load)));

/** 判定の言葉(この節の画面には出さない)。 */
const FORBIDDEN = ["有意", "効い", "勝て", "優位", "合格", "勝ち越し"];

describe("parseModelForwardResponse", () => {
  it("正常な応答は読める。値は丸めず、負の下限もそのまま", () => {
    const d = dataOf();
    expect(d.summary.kind).toBe("ok");
    if (d.summary.kind !== "ok") return;
    expect(d.summary.data.R.value).toBe(3.854761904761905);
    expect(d.summary.data.R.ci).toEqual([-1.5697307867896275, 9.279254596313438]);
  });

  it.each([
    ["200 以外", 500, body()],
    ["本文が配列", 200, []],
    ["ok が true でない", 200, { ...body(), ok: false }],
    ["summary の種類が語彙の外", 200, body({ summary: { kind: "weird" } })],
    ["unavailable の理由が語彙の外", 200, body({ races: { kind: "unavailable", reason: "<script>" } })],
    ["races が無い", 200, (() => { const b = body(); delete b["races"]; return b; })()],
  ])("全体の形が違う: %s は失敗(想定外)", (_n, status, b) => {
    expect(parseModelForwardResponse(status, b).ok).toBe(false);
  });

  it.each([
    ["stake が文字列", sum({ stake: "1" })],
    ["R.ci が長さ 1", sum({ R: { value: 1, ci: [1], level: 0.95 } })],
    ["pending の件数が文字列", sum({ pending: { a: "1" } })],
    ["unread が負", sum({ unread: -1 })],
  ])("summary の型違い: %s は summary だけ読めない扱い(bad_shape)で、races は残る", (_n, summary) => {
    const d = dataOf({ summary });
    expect(d.summary).toEqual({ kind: "unavailable", reason: "bad_shape" });
    expect(d.races.kind).toBe("ok");
  });

  it.each([
    ["settled なのに hit が null", { ...RACES[0], hit: null }],
    ["settled なのに stake が null", { ...RACES[0], stake: null }],
    ["dropped なのに stake が値", { ...RACES[2], stake: 100 }],
    ["state が語彙の外(ほかは dropped と同じ)", { ...RACES[2], state: "won" }],
  ])("races の要素の state ごとの null の約束に反する: %s は races だけ読めない扱い(サーバが検査済みでも、画面で再検査する)", (_n, bad) => {
    const d = dataOf({ races: { kind: "ok", data: [RACES[1], bad] } });
    expect(d.races).toEqual({ kind: "unavailable", reason: "bad_shape" });
  });

  it("races の 1 件の型違いは races だけ読めない扱い", () => {
    const d = dataOf({ races: { kind: "ok", data: [RACES[0], { ...RACES[1], bets: "1" }] } });
    expect(d.races).toEqual({ kind: "unavailable", reason: "bad_shape" });
    expect(d.summary.kind).toBe("ok");
  });
});

describe("fetchModelForward", () => {
  const reply = (status: number, b: unknown) => ({ status, json: async () => b });
  it("GET /api/model-forward を 1 回(クエリなし)", async () => {
    const urls: string[] = [];
    const f: FetchLike = async (url, init) => (urls.push(`${init.method} ${url}`), reply(200, body()));
    const r = await fetchModelForward(f);
    expect(r.ok).toBe(true);
    expect(urls).toEqual(["GET /api/model-forward"]);
  });
  it("通信の例外は network。サーバの文面は持ち込まない", async () => {
    const r = await fetchModelForward(async () => {
      throw new Error("SECRET");
    });
    expect(r).toEqual({ ok: false, error: { kind: "network" } });
  });
  it("403 は forbidden・500 は server-error", async () => {
    expect(await fetchModelForward(async () => reply(403, {}))).toMatchObject({ ok: false, error: { kind: "forbidden" } });
    expect(await fetchModelForward(async () => reply(503, {}))).toMatchObject({ ok: false, error: { kind: "server-error" } });
  });
});

describe("節の表示(buildForwardView・forwardNodes)", () => {
  it("R は点推定を % の小数 1 桁(385.5%)、信頼系列は水準と [下限, 上限] を % 小数 1 桁で、負の下限をそのまま出す", () => {
    const t = viewText(ready());
    expect(t).toContain("385.5%");
    expect(t).toContain("95%");
    expect(t).toContain("-157.0%");
    expect(t).toContain("927.9%");
    expect(t).not.toContain("385.4%");
  });

  it("ΔLL5 は点推定と信頼系列を小数 3 桁(単位なし)で出す。負の値・負の下限もそのまま", () => {
    const t = viewText(ready());
    expect(t).toContain("-0.029");
    expect(t).toContain("-0.363");
    expect(t).toContain("0.306");
  });

  it("期間・数えたレース/目標・開催日数・買ったレース・点数・賭け金・払戻を出す", () => {
    const t = viewText(ready());
    expect(t).toContain("2026-11-26");
    expect(t).toContain("2027-01-10");
    expect(t).toContain("24 / 900");
    expect(t).toContain("12 日");
    expect(t).toContain("21");
    expect(t).toContain("42");
    expect(t).toContain("4,200円");
    expect(t).toContain("16,190円");
  });

  it("last_date が null なら「数えたレースはまだありません」", () => {
    const t = viewText(ready({ summary: sum({ last_date: null, first_date: null, usable: 0, races_bet: 0, bets: 0, stake: 0, ret: 0, R: { value: null, ci: null, level: 0.95 }, dLL5: { value: null, n: 0, ci: null, level: 0.95 } }) }));
    expect(t).toContain("数えたレースはまだありません");
    expect(t).toContain("—");
  });

  it("ci が null で開催日数が足りないとき、区間が無いことと、あと何日かの条件(10 日・いま 12→例では 4 日)を文で言う", () => {
    const t = viewText(ready({ summary: sum({ days: 4, R: { value: 1.2, ci: null, level: 0.95 }, dLL5: { value: 0.01, n: 3, ci: null, level: 0.95 } }) }));
    expect(t).toContain("信頼系列は開催日が 10 日に届いてから出ます(いま 4 日)");
    expect(t).toContain("120.0%");
    expect(t).not.toContain("[");
  });

  it("ci が null だが開催日数は足りている(賭けが無い等)ときは、日数の文を出さない", () => {
    const t = viewText(ready({ summary: sum({ days: 12, R: { value: null, ci: null, level: 0.95 }, dLL5: { value: null, n: 0, ci: null, level: 0.95 } }) }));
    expect(t).toContain("信頼系列はまだ出せません");
    expect(t).not.toContain("届いてから");
  });

  it("unread > 0 の文。0 なら出さない", () => {
    expect(viewText(ready({ summary: sum({ unread: 7 }) }))).toContain("結果の読み込みが途中です(7 レース)。開き直すと進みます");
    expect(viewText(ready())).not.toContain("読み込みが途中");
  });

  it("pending・excluded・dropped の内訳(理由: 件数)。空の群は出さない", () => {
    const t = viewText(ready({ summary: sum({ pending: { 払戻なし: 2 }, dropped: { "5 分前の取得が遅い": 3 } }) }));
    expect(t).toContain("払戻なし");
    expect(t).toContain("5 分前の取得が遅い");
    expect(t).toContain("2");
    expect(t).toContain("3");
    expect(t).toContain("払戻待ち");
    expect(t).toContain("数えなかった");
    expect(t).not.toContain("除いた(");
    const none = viewText(ready());
    expect(none).not.toContain("払戻待ち(");
    expect(none).not.toContain("数えなかった(");
  });

  it("注記を出す(記述であること・探索側が正であること)", () => {
    expect(FORWARD_NOTE).toBe("記述です。累計は新モデルの Worker が数えた値で、探索側の記録と食い違うときは探索側が正です。");
    expect(viewText(ready())).toContain(FORWARD_NOTE);
  });

  it("一覧は日付・発走の降順(発走が空は同じ日の最後)で、状態は日本語の 6 語", () => {
    const view = buildForwardView(ready());
    if (view.races.kind !== "rows") throw new Error("前提: 一覧がある");
    expect(view.races.rows.map((r) => r.raceId)).toEqual(["202605060101", "202605060102", "202605050812", "202605050805", "202605050801", "202605060103"]);
    const byId = Object.fromEntries(view.races.rows.map((r) => [r.raceId, r]));
    expect(byId["202605050812"]!.state).toBe("的中");
    expect(byId["202605050801"]!.state).toBe("外れ");
    expect(byId["202605060102"]!.state).toBe("払戻待ち");
    expect(byId["202605060103"]!.state).toBe("除いた");
    expect(byId["202605050805"]!.state).toBe("数えなかった");
    expect(byId["202605060101"]!.state).toBe("結果待ち");
  });

  it("一覧の各行: 日付・発走・race_id・状態・理由・買い目の馬番・賭け金・払戻。発走が空・賭け金が null は「—」", () => {
    const view = buildForwardView(ready());
    if (view.races.kind !== "rows") throw new Error("前提");
    const byId = Object.fromEntries(view.races.rows.map((r) => [r.raceId, r]));
    expect(byId["202605050801"]).toMatchObject({ date: "2026-11-28", start: "10:05", bets: "1, 2, 5", stake: "300円", ret: "0円", reason: "" });
    expect(byId["202605060102"]).toMatchObject({ start: "—", stake: "—", ret: "—", reason: "払戻なし" });
    expect(byId["202605050805"]).toMatchObject({ bets: "—", reason: "5 分前の取得が遅い" });
    const t = viewText(ready());
    expect(t).toContain("202605050812");
    expect(t).toContain("710円");
  });

  it("races が読めないとき一覧は「読めません」と言い、summary の節は残る。races が空なら「まだありません」", () => {
    const t = viewText(ready({ races: { kind: "unavailable", reason: "timeout" } }));
    expect(t).toContain("レースの一覧は読めませんでした");
    expect(t).toContain("385.5%");
    expect(viewText(ready({ races: { kind: "ok", data: [] } }))).toContain("まだレースはありません");
  });

  it("summary が読めないときは全体を「読めません」にする(固定の文。種類名で言い分ける)", () => {
    const t = viewText(ready({ summary: { kind: "unavailable", reason: "no_binding" } }));
    expect(t).toContain("読めません");
    expect(t).not.toContain("385.5%");
    expect(t).not.toContain("202605050801"); // 累計が無いのに一覧だけは出さない
    for (const reason of ["no_binding", "timeout", "http", "bad_shape", "error"] as const) {
      expect(viewText(ready({ summary: { kind: "unavailable", reason } }))).toContain("読めません");
    }
  });

  it("取得中・取得失敗の表示。失敗の文にサーバの文面を含めない", () => {
    expect(viewText({ kind: "loading" })).toContain("読み込み中");
    const t = viewText({ kind: "error", message: "新モデルの記録を取得できませんでした。" });
    expect(t).toContain("新モデルの記録を取得できませんでした");
  });

  it("判定の言葉(有意・効い・勝て・優位・合格・勝ち越し)が、どの状態の描画にも出ない", () => {
    const loads: ForwardLoadState[] = [
      ready(),
      ready({ summary: sum({ days: 3, R: { value: 5, ci: null, level: 0.95 }, dLL5: { value: 0.5, n: 1, ci: null, level: 0.95 }, pending: { a: 1 }, excluded: { b: 2 }, dropped: { c: 3 }, unread: 4 }) }),
      ready({ summary: sum({ days: 12, R: { value: null, ci: null, level: 0.95 }, dLL5: { value: null, n: 0, ci: null, level: 0.95 }, last_date: null }) }),
      ready({ races: { kind: "ok", data: [] } }),
      ready({ summary: { kind: "unavailable", reason: "error" } }),
      ready({ races: { kind: "unavailable", reason: "http" } }),
      { kind: "loading" },
      { kind: "error", message: "x" },
    ];
    for (const load of loads) {
      const t = viewText(load);
      for (const w of FORBIDDEN) expect(t, `${w} / ${JSON.stringify(load).slice(0, 60)}`).not.toContain(w);
    }
  });

  it("理由の文字列は textContent(文字列の子)として出る。HTML として解釈される形にならない", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const nodes = forwardNodes(buildForwardView(ready({ races: { kind: "ok", data: [race({ state: "dropped", reason: evil, bets: [], stake: null, ret: null, hit: null })] } })));
    const tags = new Set<string>();
    const walk = (n: VNode | string): void => {
      if (typeof n === "string") return;
      tags.add(n.tag);
      for (const c of n.children ?? []) walk(c);
    };
    nodes.forEach(walk);
    expect(tags.has("img")).toBe(false);
    expect(textAll(nodes)).toContain(evil);
  });
});

// ---- 画面(verify-screen)との結び付き ----

type Resp = { status: number; json: () => Promise<unknown> };
const reply = (code: number, b: unknown): Resp => ({ status: code, json: async () => b });
const REPORT_BODY = {
  ok: true, status: "ready", venue: "all", computedAt: "2026-10-10T03:00:00.000Z", stale: false, staleReason: null, nextRecomputeAt: null, diag: { startTimeGaps: { lost: 0, affecting: 0 } },
  currentPromptVersions: ["2026-10-09.2"], promptVersions: versionsFixture().map((v) => ({ ...v, includedAnalysisCount: 40 })),
  report: {
    includedAnalysisCount: 3, excludedAnalysisCount: 0, supersededAnalysisCount: 0, excludedEstimatedCount: 0, excludedLookaheadSuspectCount: 0, excludedLookaheadUnknownCount: 0,
    bet: { betCount: 1, totalStake: 100, totalReturn: 150, recoveryRate: 1.5, actualPayoutCount: 1, approximatePayoutCount: 0 },
    calibration: calibrationFixture(), priorCalibration: priorCalibrationFixture(), trend: trendFixture(),
    proposedBet: {
      population: { allocated: 1, skipped: 0, unreached: 0, noRecord: 0 },
      ...Object.fromEntries(["overall", "place", "win", "wide", "trio", "quinella", "exacta", "trifecta", "bracketQuinella"].map((k) => [k, { betCount: 1, totalStake: 100, totalReturn: 150, recoveryRate: 1.5, unjudgedCount: 0, refundedCount: 0, refundedStake: 0, flatStake: 100, flatReturn: 150, flatRecoveryRate: 1.5 }])),
      unknownBetType: { count: 0, totalStake: 0, betTypes: [] },
    },
  },
};

function screenHarness(forward: () => Resp | "throw") {
  const timers = createFakeTimers();
  const urls: string[] = [];
  const screen = createVerifyScreen({
    fetch: async (url) => {
      urls.push(url);
      if (url.startsWith("/api/model-forward")) {
        const r = forward();
        if (r === "throw") throw new Error("通信失敗");
        return r;
      }
      return reply(200, REPORT_BODY);
    },
    timers,
    isVisible: () => true,
    admin: false,
    onChange: () => {},
  });
  return { screen, urls };
}
const actions = new Proxy({}, { get: () => () => {} }) as unknown as ViewActions;

describe("verify-screen と結び付いた節", () => {
  it("画面に入ったとき /api/model-forward を 1 回だけ取る(既存の /api/verify とは独立。ポーリングで増えない)", async () => {
    const h = screenHarness(() => reply(200, body()));
    h.screen.enter();
    await Promise.all(h.screen.pending());
    expect(h.urls.filter((u) => u.startsWith("/api/model-forward"))).toEqual(["/api/model-forward"]);
    h.screen.enter(); // 重ねて入っても増えない
    await Promise.all(h.screen.pending());
    expect(h.urls.filter((u) => u.startsWith("/api/model-forward"))).toHaveLength(1);
    h.screen.onVenue("central"); // 区分の切替は /api/verify だけ取り直す
    await Promise.all(h.screen.pending());
    expect(h.urls.filter((u) => u.startsWith("/api/model-forward"))).toHaveLength(1);
    expect(h.urls.filter((u) => u.startsWith("/api/verify"))).toHaveLength(2);
  });

  it("描画: 検証の節の下に「新モデルの前向きの記録」の節が出る", async () => {
    const h = screenHarness(() => reply(200, body()));
    h.screen.enter();
    await Promise.all(h.screen.pending());
    const t = textOf(renderScreen(h.screen.model(), actions));
    expect(t).toContain("新モデルの前向きの記録");
    expect(t).toContain("385.5%");
  });

  it("取得に失敗しても(例外・500・形違い)、既存の検証の節は残り、新モデルの節だけが失敗の表示になる", async () => {
    for (const make of [() => "throw" as const, () => reply(500, {}), () => reply(200, { ok: true })]) {
      const h = screenHarness(make);
      h.screen.enter();
      await Promise.all(h.screen.pending());
      const m = h.screen.model();
      expect(m.error).toBeNull();
      expect(m.bet).not.toBeNull();
      const t = textOf(renderScreen(m, actions));
      expect(t).toContain("新モデルの前向きの記録");
      expect(t).toContain("取得できませんでした");
      expect(t).not.toContain("385.5%");
    }
  });

  it("取得中は「読み込み中」。離れると状態を捨て、遅れて届く応答を反映しない", async () => {
    let release: (r: Resp) => void = () => {};
    const timers = createFakeTimers();
    const screen = createVerifyScreen({
      fetch: async (url) => (url.startsWith("/api/model-forward") ? new Promise<Resp>((res) => (release = res)) : reply(200, REPORT_BODY)),
      timers,
      isVisible: () => true,
      admin: true,
      onChange: () => {},
    });
    screen.enter();
    await Promise.resolve();
    expect(textOf(renderScreen(screen.model(), actions))).toContain("新モデルの記録を読み込み中");
    screen.leave();
    release(reply(200, body()));
    await Promise.all(screen.pending());
    expect(screen.model().forward).toEqual(buildForwardView({ kind: "loading" }));
  });

  it("過去の版のページには出さない", async () => {
    const h = screenHarness(() => reply(200, body()));
    h.screen.enter();
    await Promise.all(h.screen.pending());
    expect(h.screen.model("past").forward).toBeNull();
  });
});

// ---- 実際の dom.ts の組み立て(許可リスト)を通した描画 ----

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
const domCount = (n: unknown, tag: string): number => (n instanceof DomEl ? (n.tag === tag ? 1 : 0) + n.children.reduce<number>((a, c) => a + domCount(c, tag), 0) : 0);

describe("実際の DOM の組み立て(dom.ts の許可リスト)を通した描画", () => {
  it("レースの一覧に行がある状態でも、許可されていない要素・属性で例外にならず、表の行が出る", async () => {
    const h = screenHarness(() => reply(200, body()));
    h.screen.enter();
    await Promise.all(h.screen.pending());
    const tree = renderScreen(h.screen.model(), actions);
    const doc: DomDocument = { createElement: (tag) => new DomEl(tag) as never, createTextNode: (t) => new DomText(t) as never };
    let mounted: unknown = null;
    const mount = createMounter(doc, { replaceChildren: (n: unknown) => (mounted = n) } as never);
    expect(() => mount(tree, true)).not.toThrow();
    expect(domCount(mounted, "tr")).toBeGreaterThanOrEqual(RACES.length + 1); // 見出しの行 + 一覧の行(前提: 空振りでない)
    expect(domTextOf(mounted)).toContain("202605050812");
    expect(domTextOf(mounted)).toContain("385.5%");
  });

  it("節のどの状態(取得中・失敗・読めない・一覧が空・一覧が読めない・内訳と未読あり)も、許可リストを通って描画できる", () => {
    const doc: DomDocument = { createElement: (tag) => new DomEl(tag) as never, createTextNode: (t) => new DomText(t) as never };
    const loads: ForwardLoadState[] = [
      { kind: "loading" },
      { kind: "error", message: "x" },
      ready({ summary: { kind: "unavailable", reason: "error" } }),
      ready({ races: { kind: "ok", data: [] } }),
      ready({ races: { kind: "unavailable", reason: "http" } }),
      ready({ summary: sum({ days: 3, R: { value: 1, ci: null, level: 0.95 }, pending: { a: 1 }, excluded: { b: 2 }, dropped: { c: 3 }, unread: 4 }) }),
    ];
    for (const load of loads) {
      let mounted: unknown = null;
      const mount = createMounter(doc, { replaceChildren: (n: unknown) => (mounted = n) } as never);
      const nodes = forwardNodes(buildForwardView(load));
      expect(() => mount({ tag: "div", attrs: {}, children: nodes }, true), JSON.stringify(load).slice(0, 50)).not.toThrow();
      expect(domTextOf(mounted)).toContain("新モデルの前向きの記録");
    }
  });
});
