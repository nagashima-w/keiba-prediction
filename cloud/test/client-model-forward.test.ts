import { describe, expect, it } from "vitest";
import type { FetchLike } from "../client/api";
import { fetchModelForward, parseModelForwardResponse, type ForwardData } from "../client/api-model-forward";
import { buildForwardView, DEFAULT_FORWARD_UI, FORWARD_NOTE, type ForwardLoadState, type ForwardUi, type ForwardView } from "../client/model-forward-model";
import { forwardNodes } from "../client/model-forward-view";
import { createMounter, type DomDocument } from "../client/dom";
import { createVerifyScreen } from "../client/verify-screen";
import { renderScreen } from "../client/view";
import type { ViewActions } from "../client/view";
import { h, type VNode } from "../client/vnode";
import { createFakeTimers, noopActions } from "./client-fakes";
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
/** 競馬場(5〜6 桁目 05=東京・06=中山)・R(末尾 2 桁)は race_id から作る(サーバの `raceLabelParts` と同じ)。レース名は既定で null。 */
const race = (over: Record<string, unknown>) => {
  const r = { race_id: "202605050801", date: "2026-11-28", start: "10:05", state: "settled", reason: null, bets: [1, 2, 5], stake: 300, ret: 0, hit: false, ...over };
  const code = String(r.race_id).slice(4, 6);
  return { venue_name: code === "05" ? "東京" : code === "06" ? "中山" : null, race_number: Number(String(r.race_id).slice(10)), race_name: null, ...r };
};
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
const viewText = (load: ForwardLoadState, ui: ForwardUi = DEFAULT_FORWARD_UI): string => textAll(forwardNodes(buildForwardView(load, ui), noopActions));

/** 全レース表示・全部開いた状態(中身を確かめるときの画面の状態)。 */
const SHOW_ALL: ForwardUi = { showAll: true, toggled: new Set(["d:2026-11-27", "d:2026-11-28"]) };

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
    ["race_name が数値", { ...RACES[0], race_name: 5 }],
    ["venue_name が数値", { ...RACES[0], venue_name: 5 }],
    ["race_number が小数", { ...RACES[0], race_number: 1.5 }],
    ["race_number が 0", { ...RACES[0], race_number: 0 }],
    ["race_name の項目が無い", (() => { const { race_name: _drop, ...rest } = RACES[0]!; return rest; })()],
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
    expect(t).toContain("信頼系列は、開催日数が 10 日に届いてから出ます(いま 4 日)");
    expect(t).toContain("120.0%");
    expect(t).not.toContain("[");
  });

  it("ci が null だが開催日数は足りている(賭けが無い等)ときは、日数の文を出さない", () => {
    const t = viewText(ready({ summary: sum({ days: 12, R: { value: null, ci: null, level: 0.95 }, dLL5: { value: null, n: 0, ci: null, level: 0.95 } }) }));
    expect(t).toContain("信頼系列はまだ出せません");
    expect(t).not.toContain("届いてから");
  });

  it("unread > 0 の文。0 なら出さない", () => {
    expect(viewText(ready({ summary: sum({ unread: 7 }) }))).toContain("結果の読み込みが途中です(7 レース)。画面を開き直すと続きを読み込みます。");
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
    expect(FORWARD_NOTE).toBe("この節の数は、新モデルの側で集計した記録をそのまま出したもので、成績の良し悪しを判定するものではありません。探索の側の記録と食い違うときは、探索の側の記録を正しい値とします。");
    expect(viewText(ready())).toContain(FORWARD_NOTE);
  });

  it("races が読めないとき一覧は「取得できませんでした」と言い、summary の節は残る。races が空なら「まだありません」", () => {
    const t = viewText(ready({ races: { kind: "unavailable", reason: "timeout" } }));
    expect(t).toContain("レースの一覧を取得できませんでした");
    expect(t).toContain("385.5%");
    expect(viewText(ready({ races: { kind: "ok", data: [] } }))).toContain("まだレースはありません");
  });

  it("summary が読めないときは全体を「読めません」にする(固定の文。種類名で言い分ける)", () => {
    const t = viewText(ready({ summary: { kind: "unavailable", reason: "no_binding" } }));
    expect(t).toContain("新モデルの記録を取得できませんでした");
    expect(t).not.toContain("385.5%");
    expect(t).not.toContain("東京"); // 累計が無いのに一覧だけは出さない
    for (const reason of ["no_binding", "timeout", "http", "bad_shape", "error"] as const) {
      expect(viewText(ready({ summary: { kind: "unavailable", reason } }))).toContain("新モデルの記録を取得できませんでした");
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
    const nodes = forwardNodes(buildForwardView(ready({ races: { kind: "ok", data: [race({ state: "dropped", reason: evil, bets: [], stake: null, ret: null, hit: null })] } }), SHOW_ALL_CLOSED), noopActions);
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
/** レース画面へのリンク(href に `race=` を含む a)の数。画面にはほかのリンク(戻るなど)もあるので、タグだけでは数えない。 */
const raceLinkCount = (n: unknown): number => (n instanceof DomEl ? (n.tag === "a" && (n.attrs.get("href") ?? "").includes("&race=") ? 1 : 0) + n.children.reduce<number>((a, c) => a + raceLinkCount(c), 0) : 0);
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
    expect(domCount(mounted, "tr")).toBe(1 + 2); // 見出しの行 + 最新の日(11-29)の買い目のあるレース 2 件(前提: 空振りでない)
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
      const nodes = forwardNodes(buildForwardView(load, SHOW_ALL_CLOSED), noopActions);
      expect(() => mount({ tag: "div", attrs: {}, children: nodes }, true), JSON.stringify(load).slice(0, 50)).not.toThrow();
      expect(domTextOf(mounted)).toContain("新モデルの前向きの記録");
    }
  });
});


// ---- Issue #831: 競馬場・R・レース名の列、A(買い目のあるレースだけ)、B(日付×競馬場の折りたたみ) ----

/** 日・場ごとの構造を平らな文字列の配列にしたもの(順序と開閉を一度に確かめる)。 */
function shape(view: ForwardView): string[] {
  if (view.races.kind !== "groups") throw new Error(`前提: 一覧がグループ(実際: ${view.races.kind})`);
  const out: string[] = [];
  for (const d of view.races.days) {
    out.push(`日 ${d.date} ${d.open ? "開" : "閉"}`);
    for (const v of d.venues) {
      out.push(`  場 ${v.venue} ${v.open ? "開" : "閉"} ${v.rows.map((r) => r.number).join(",")}`);
    }
  }
  return out;
}
const groupsOf = (view: ForwardView) => {
  if (view.races.kind !== "groups") throw new Error("前提: 一覧がグループ");
  return view.races;
};
const rowOf = (view: ForwardView, raceId: string) => {
  for (const d of groupsOf(view).days) for (const v of d.venues) for (const r of v.rows) if (r.raceId === raceId) return r;
  throw new Error(`前提: ${raceId} の行がある`);
};

describe("レースの行(競馬場・R・レース名・リンク)", () => {
  const named = ready({
    races: { kind: "ok", data: [race({ race_id: "202605050811", race_name: "ジャパンカップ" }), race({ race_id: "202605050801" }), race({ race_id: "202699050101", venue_name: null, race_name: null }), race({ race_id: "202605050901", venue_name: null, race_number: null, race_name: null })] },
  });
  const view = buildForwardView(named, SHOW_ALL_CLOSED);

  it("競馬場・R・レース名の列がある。race_id の列は無い(race_id の数字は画面の文字に出ない)", () => {
    const r = rowOf(view, "202605050811");
    expect(r).toMatchObject({ venue: "東京", number: "11", label: "ジャパンカップ" });
    const t = textAll(forwardNodes(view, noopActions));
    for (const id of ["202605050811", "202605050801", "202699050101"]) expect(t).not.toContain(id);
    expect(t).toContain("競馬場");
    expect(t).toContain("レース");
    expect(t).not.toContain("race_id");
  });

  it("レース名が無ければ「競馬場 R」。競馬場も R も取れなければ「—」(リンクは付く)", () => {
    expect(rowOf(view, "202605050801").label).toBe("東京 1R");
    expect(rowOf(view, "202605050901")).toMatchObject({ venue: "—", number: "—", label: "—" });
    expect(rowOf(view, "202699050101")).toMatchObject({ venue: "—", number: "1", label: "1R" });
  });

  it("リンクは、そのレースのレース画面(buildHash の date=YYYYMMDD・venue=central・race=race_id)", () => {
    expect(rowOf(view, "202605050811").href).toBe("#date=20261128&venue=central&race=202605050811");
    expect(rowOf(view, "202605050901").href).toBe("#date=20261128&venue=central&race=202605050901");
    expect(buildHashFor("2026-11-29", "202605060101")).toBe("#date=20261129&venue=central&race=202605060101");
  });

  it("描画: レース名のセルが a(href)で、ほかのセルはリンクにならない。レース名は文字列の子(HTML として解釈されない)", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const nodes = forwardNodes(buildForwardView(ready({ races: { kind: "ok", data: [race({ race_name: evil })] } }), SHOW_ALL_CLOSED), noopActions);
    const links: VNode[] = [];
    const walk = (n: VNode | string): void => {
      if (typeof n === "string") return;
      if (n.tag === "a") links.push(n);
      n.children?.forEach(walk);
    };
    nodes.forEach(walk);
    expect(links).toHaveLength(1);
    expect(links[0]!.attrs?.["href"]).toBe("#date=20261128&venue=central&race=202605050801");
    expect(textOf(links[0]!)).toBe(evil);
  });
});

function buildHashFor(date: string, id: string): string {
  const v = buildForwardView(ready({ races: { kind: "ok", data: [race({ race_id: id, date })] } }), { showAll: true, toggled: new Set() });
  return rowOf(v, id).href;
}

describe("結果待ちの行は、新モデルの理由で状態の語を分ける(理由の欄は「—」)", () => {
  const rows = [
    race({ race_id: "202605060101", date: "2026-11-29", state: "awaiting_result", reason: "結果の読み込み待ち", bets: [4], stake: null, ret: null, hit: null }),
    race({ race_id: "202605060102", date: "2026-11-29", state: "awaiting_result", reason: "結果が無い", bets: [4], stake: null, ret: null, hit: null }),
    race({ race_id: "202605060103", date: "2026-11-29", state: "awaiting_result", reason: "知らない理由", bets: [4], stake: null, ret: null, hit: null }),
    race({ race_id: "202605060104", date: "2026-11-29", state: "awaiting_result", reason: null, bets: [4], stake: null, ret: null, hit: null }),
  ];
  const view = buildForwardView(ready({ races: { kind: "ok", data: rows } }), SHOW_ALL);
  it("理由が「結果の読み込み待ち」なら状態は「結果の読み込み待ち」", () => {
    expect(rowOf(view, "202605060101").state).toBe("結果の読み込み待ち");
  });
  it("理由が「結果が無い」なら状態は「結果なし(数えない)」", () => {
    expect(rowOf(view, "202605060102").state).toBe("結果なし(数えない)");
  });
  it("それ以外の文字列・null は今までどおり「結果待ち」", () => {
    expect(rowOf(view, "202605060103").state).toBe("結果待ち");
    expect(rowOf(view, "202605060104").state).toBe("結果待ち");
  });
  it("どの行も理由の欄は「—」(新モデル側の理由の文字は理由の欄に出ない)", () => {
    for (const id of ["202605060101", "202605060102", "202605060103", "202605060104"]) expect(rowOf(view, id).reason).toBe("—");
  });
  it("見出しの小計の「読み込み待ち」は、awaiting_result のうち理由が「結果が無い」でないものだけを数える", () => {
    const sub = groupsOf(view).days[0]!.subtotal;
    expect(sub).toBe("買ったレース 4 / 賭け金 — / 払戻 — / 読み込み待ち 3");
    expect(sub).not.toContain("結果待ち");
  });
  it("本物の createMounter を通した描画で、状態の語・見出し「単勝の買い目」・小計が出て、旧い見出しは出ない", () => {
    const doc: DomDocument = { createElement: (tag) => new DomEl(tag) as never, createTextNode: (t) => new DomText(t) as never };
    let mounted: unknown = null;
    const mount = createMounter(doc, { replaceChildren: (n: unknown) => (mounted = n) } as never);
    const nodes = forwardNodes(view, noopActions);
    expect(() => mount(h("div", {}, nodes), true)).not.toThrow();
    const t = domTextOf(mounted);
    expect(t).toContain("結果の読み込み待ち");
    expect(t).toContain("結果なし(数えない)");
    expect(t).toContain("単勝の買い目");
    expect(t).not.toContain("買い目(馬番)");
    expect(t).toContain("読み込み待ち 3");
  });
});

describe("ほかの状態の理由の欄", () => {
  const view = buildForwardView(ready(), SHOW_ALL);
  it("ほかの状態(払戻待ち・数えなかった・除いた)は、今までどおり理由を出す。理由が null の行は空", () => {
    expect(rowOf(view, "202605060102").reason).toBe("払戻なし");
    expect(rowOf(view, "202605050805").reason).toBe("5 分前の取得が遅い");
    expect(rowOf(view, "202605060103").reason).toBe("対象外の条件");
    expect(rowOf(view, "202605050801").reason).toBe("");
  });
});

describe("A: 買い目のあるレースだけを先に出す", () => {
  it("初期表示は bets が 1 件以上のレースだけ(結果待ち・払戻待ちも買い目があれば出る。買い目なしの数えなかった・除いたは出ない)", () => {
    const v = buildForwardView(ready(), { showAll: false, toggled: new Set(["d:2026-11-28"]) });
    const ids = groupsOf(v).days.flatMap((d) => d.venues.flatMap((x) => x.rows.map((r) => r.raceId)));
    expect(ids.sort()).toEqual(["202605050801", "202605050812", "202605060101", "202605060102"]);
  });
  it("全レース表示では買い目の無いレースも出る(6 件すべて)", () => {
    const v = buildForwardView(ready(), SHOW_ALL);
    expect(groupsOf(v).days.flatMap((d) => d.venues.flatMap((x) => x.rows))).toHaveLength(RACES.length);
  });
  it("ボタンの文言は切り替えの先を言い、aria-pressed が状態を表す", () => {
    const off = groupsOf(buildForwardView(ready(), DEFAULT_FORWARD_UI));
    const on = groupsOf(buildForwardView(ready(), SHOW_ALL));
    expect([off.showAll, on.showAll]).toEqual([false, true]);
    expect(off.toggleLabel).toBe("全レースを表示(6 レース)");
    expect(on.toggleLabel).toBe("買い目のあるレースだけ表示");
  });
  it("該当が 0 件のとき: その旨を 1 行で出し、切り替えのボタンは残る。全レース表示に切り替えれば出る", () => {
    const none = ready({ races: { kind: "ok", data: [race({ race_id: "202605050805", state: "dropped", reason: "x", bets: [], stake: null, ret: null, hit: null })] } });
    const v = buildForwardView(none, DEFAULT_FORWARD_UI);
    const g = groupsOf(v);
    expect(g.days).toEqual([]);
    expect(g.emptyNote).toBe("買い目のあるレースはまだありません。");
    expect(g.toggleLabel).toBe("全レースを表示(1 レース)");
    const t = textAll(forwardNodes(v, noopActions));
    expect(t).toContain("買い目のあるレースはまだありません。");
    expect(t).toContain("全レースを表示(1 レース)");
    expect(groupsOf(buildForwardView(none, { showAll: true, toggled: new Set() })).emptyNote).toBeNull();
  });
  it("レースが 1 件も無いときは今までどおり「まだレースはありません」(グループにしない)", () => {
    expect(buildForwardView(ready({ races: { kind: "ok", data: [] } }), DEFAULT_FORWARD_UI).races).toEqual({ kind: "empty", text: "まだレースはありません。" });
  });
});

describe("B: 日付×競馬場の折りたたみ", () => {
  const multi = ready({
    races: {
      kind: "ok",
      data: [
        race({ race_id: "202606050803", date: "2026-11-28", start: "", race_name: "開いた中山のレース" }), // 中山(06)。発走が空でも並びは場コード順
        race({ race_id: "202605050812", date: "2026-11-28", start: "15:45", stake: 100, ret: 710, hit: true, bets: [3] }),
        race({ race_id: "202605050801", date: "2026-11-28", start: "10:05" }),
        race({ race_id: "202605060101", date: "2026-11-29", state: "awaiting_result", bets: [4], stake: null, ret: null, hit: null, race_name: "閉じた日のレース" }),
        race({ race_id: "202605060103", date: "2026-11-27", state: "excluded", bets: [], stake: null, ret: null, hit: null, reason: "x" }),
      ],
    },
  });

  it("日付は新しい順、日の中は場コードの昇順(発走に依らない)、場の中は R の昇順。最新の日だけ開く(場は開)", () => {
    expect(shape(buildForwardView(multi, SHOW_ALL_CLOSED))).toEqual([
      "日 2026-11-29 開",
      "  場 東京 開 1",
      "日 2026-11-28 閉",
      "  場 東京 開 1,12",
      "  場 中山 開 3",
      "日 2026-11-27 閉",
      "  場 東京 開 3",
    ]);
  });
  it("A の初期表示(買い目のあるレースだけ)でも、最新の日が開く。買い目のあるレースが無い日・場は出ない", () => {
    expect(shape(buildForwardView(multi, DEFAULT_FORWARD_UI))).toEqual(["日 2026-11-29 開", "  場 東京 開 1", "日 2026-11-28 閉", "  場 東京 開 1,12", "  場 中山 開 3"]);
  });
  it("最新の日は、表示するレースのある日の中で最新(最新の日に買い目が無ければ、その次の日が開く)", () => {
    const v = buildForwardView(ready({ races: { kind: "ok", data: [race({ race_id: "202605050801", date: "2026-11-28" }), race({ race_id: "202605060103", date: "2026-11-29", state: "excluded", bets: [], stake: null, ret: null, hit: null, reason: "x" })] } }), DEFAULT_FORWARD_UI);
    expect(shape(v)).toEqual(["日 2026-11-28 開", "  場 東京 開 1"]);
  });
  it("開閉の操作(toggled)で、日も場も反転する。閉じた日・場の行は作らない", () => {
    const v = buildForwardView(multi, { showAll: true, toggled: new Set(["d:2026-11-29", "d:2026-11-28", "v:2026-11-28:05"]) });
    expect(shape(v)).toEqual([
      "日 2026-11-29 閉",
      "  場 東京 開 1", // 場の開閉は日とは別の状態(日が閉じている間は、場の見出しも行も作らない。下で確かめる)
      "日 2026-11-28 開",
      "  場 東京 閉 1,12",
      "  場 中山 開 3",
      "日 2026-11-27 閉",
      "  場 東京 開 3",
    ]);
    const rendered = textAll(forwardNodes(v, noopActions));
    expect(rendered).not.toContain("閉じた日のレース"); // 11-29(日が閉じている)
    expect(rendered).not.toContain("東京 12R"); // 11-28 の東京(場が閉じている)
    expect(rendered).toContain("開いた中山のレース"); // 11-28 の中山(日も場も開いている)
    expect(rendered).not.toContain("東京 3R"); // 11-27(日が閉じている)
  });
  it("見出しの小計: 買ったレース数・賭け金の合計・払戻の合計(null は数えない)・結果待ちの数", () => {
    const v = buildForwardView(multi, SHOW_ALL_CLOSED);
    const days = groupsOf(v).days;
    // 11-28: 3 レース(中山 3R 300/0・東京 12R 100/710・東京 1R 300/0)
    expect(days[1]!.subtotal).toBe("買ったレース 3 / 賭け金 700円 / 払戻 710円 / 読み込み待ち 0");
    // 11-29: 結果待ち 1 件(買い目あり・賭け金も払戻も null)→ 合計は数えるものが無いので「—」
    expect(days[0]!.subtotal).toBe("買ったレース 1 / 賭け金 — / 払戻 — / 読み込み待ち 1");
    // 11-27: 買い目なし(除いた)→ 買ったレース 0
    expect(days[2]!.subtotal).toBe("買ったレース 0 / 賭け金 — / 払戻 — / 読み込み待ち 0");
    const tokyo28 = days[1]!.venues.find((x) => x.venue === "東京")!;
    expect(tokyo28.subtotal).toBe("買ったレース 2 / 賭け金 400円 / 払戻 710円 / 読み込み待ち 0");
    expect(days[1]!.venues.find((x) => x.venue === "中山")!.subtotal).toBe("買ったレース 1 / 賭け金 300円 / 払戻 0円 / 読み込み待ち 0");
  });
  it("小計は A の切り替えに関係なく、その日・その場の全レースから計算する(表示するレースだけの合計にしない)", () => {
    const withDropped = ready({
      races: { kind: "ok", data: [race({ race_id: "202605050801" }), race({ race_id: "202605050805", state: "dropped", reason: "x", bets: [], stake: null, ret: null, hit: null }), race({ race_id: "202605050806", state: "awaiting_result", bets: [], stake: null, ret: null, hit: null, reason: "y" })] },
    });
    const off = groupsOf(buildForwardView(withDropped, DEFAULT_FORWARD_UI));
    const on = groupsOf(buildForwardView(withDropped, SHOW_ALL_CLOSED));
    expect(off.days[0]!.venues[0]!.rows).toHaveLength(1);
    expect(on.days[0]!.venues[0]!.rows).toHaveLength(3);
    // 結果待ちは、買い目が無くても状態で数える(買い目なしの結果待ちは表示されないが、小計には入る)
    expect(off.days[0]!.subtotal).toBe("買ったレース 1 / 賭け金 300円 / 払戻 0円 / 読み込み待ち 1");
    expect(off.days[0]!.subtotal).toBe(on.days[0]!.subtotal);
    expect(off.days[0]!.venues[0]!.subtotal).toBe(on.days[0]!.venues[0]!.subtotal);
  });
  it("「買ったレース」の判定は bets が 1 件以上(状態を問わない)", () => {
    const v = buildForwardView(ready({ races: { kind: "ok", data: [race({ race_id: "202605050801", state: "pending", bets: [1], stake: null, ret: null, hit: null, reason: "p" }), race({ race_id: "202605050802", state: "dropped", bets: [], stake: null, ret: null, hit: null, reason: "d" })] } }), SHOW_ALL_CLOSED);
    expect(groupsOf(v).days[0]!.subtotal).toBe("買ったレース 1 / 賭け金 — / 払戻 — / 読み込み待ち 0");
  });
  it("見出しのキーが data-key に出る(createMounter は関数を比較しないため、処理の引数を木に出す)", () => {
    const nodes = forwardNodes(buildForwardView(multi, SHOW_ALL_CLOSED), noopActions);
    const keys: string[] = [];
    const walk = (n: VNode | string): void => {
      if (typeof n === "string") return;
      if (n.tag === "button" && n.attrs?.["data-key"] !== undefined) keys.push(String(n.attrs["data-key"]));
      n.children?.forEach(walk);
    };
    nodes.forEach(walk);
    expect(keys).toContain("d:2026-11-29");
    expect(keys).toContain("d:2026-11-28");
    expect(keys).toContain("v:2026-11-29:05");
  });
});

/** 全レース表示で、日の開閉は初期のまま(最新の日だけ開く)。 */
const SHOW_ALL_CLOSED: ForwardUi = { showAll: true, toggled: new Set() };

describe("開閉・切り替えのボタン(VNode と操作)", () => {
  function buttons(nodes: readonly VNode[]): VNode[] {
    const out: VNode[] = [];
    const walk = (n: VNode | string): void => {
      if (typeof n === "string") return;
      if (n.tag === "button") out.push(n);
      n.children?.forEach(walk);
    };
    nodes.forEach(walk);
    return out;
  }
  it("日・場の見出しのボタンは aria-expanded を持ち、押すと onForwardGroupToggle(キー)。全レース表示のボタンは aria-pressed で、押すと onForwardShowAll", () => {
    const calls: string[] = [];
    const actions: ViewActions = { ...noopActions, onForwardGroupToggle: (k: string) => calls.push(`g:${k}`), onForwardShowAll: () => calls.push("all") };
    const nodes = forwardNodes(buildForwardView(ready(), DEFAULT_FORWARD_UI), actions);
    const bs = buttons(nodes);
    const day = bs.find((b) => b.attrs?.["data-key"] === "d:2026-11-29")!;
    const venue = bs.find((b) => b.attrs?.["data-key"] === "v:2026-11-29:05")!;
    const all = bs.find((b) => b.attrs?.["aria-pressed"] !== undefined)!;
    expect(day.attrs?.["aria-expanded"]).toBe("true");
    expect(bs.find((b) => b.attrs?.["data-key"] === "d:2026-11-28")!.attrs?.["aria-expanded"]).toBe("false");
    expect(all.attrs?.["aria-pressed"]).toBe("false");
    day.on!.click!();
    venue.on!.click!();
    all.on!.click!();
    expect(calls).toEqual(["g:d:2026-11-29", "g:v:2026-11-29:05", "all"]);
  });
  it("見出しの文字に日付と小計が出る", () => {
    const t = viewText(ready());
    expect(t).toContain("2026-11-29");
    expect(t).toContain("買ったレース 2 / 賭け金 — / 払戻 — / 読み込み待ち 1");
  });
});

describe("画面(verify-screen)の状態: 全レース表示・開閉はメモリだけに持つ", () => {
  async function entered() {
    const h = screenHarness(() => reply(200, body()));
    h.screen.enter();
    await Promise.all(h.screen.pending());
    return h.screen;
  }
  const racesOf = (screen: Awaited<ReturnType<typeof entered>>) => groupsOf(screen.model().forward!);
  it("初期は買い目のあるレースだけ・最新の日だけ開く。onForwardShowAll で全レース、もう一度で戻る", async () => {
    const screen = await entered();
    expect(racesOf(screen).showAll).toBe(false);
    expect(racesOf(screen).days.flatMap((d) => d.venues.flatMap((v) => v.rows))).toHaveLength(4);
    screen.onForwardShowAll();
    expect(racesOf(screen).days.flatMap((d) => d.venues.flatMap((v) => v.rows))).toHaveLength(6);
    screen.onForwardShowAll();
    expect(racesOf(screen).showAll).toBe(false);
  });
  it("onForwardGroupToggle で日が開閉する。画面を離れると初期に戻る。変化のたびに再描画を依頼する", async () => {
    let changes = 0;
    const screen = createVerifyScreen({ fetch: async (u) => (u.startsWith("/api/model-forward") ? reply(200, body()) : reply(200, REPORT_BODY)), timers: createFakeTimers(), isVisible: () => true, admin: false, onChange: () => (changes += 1) });
    screen.enter();
    await Promise.all(screen.pending());
    const before = changes;
    screen.onForwardGroupToggle("d:2026-11-29");
    screen.onForwardShowAll();
    expect(changes).toBe(before + 2);
    expect(groupsOf(screen.model().forward!).days[0]!.open).toBe(false);
    screen.leave();
    screen.enter();
    await Promise.all(screen.pending());
    expect(groupsOf(screen.model().forward!).days[0]!.open).toBe(true);
    expect(groupsOf(screen.model().forward!).showAll).toBe(false);
  });
});

describe("実際の DOM の組み立てを通した、グループ・リンク・ボタンの描画(Issue #831。#827 で許可外の属性〈th の scope〉が実行時に throw した)", () => {
  it("日・場の見出し(button・aria-expanded・data-key)・小計・リンク(a の href)・全レース表示のボタンが、許可リストを通って throw しない。開いた行だけが出る", async () => {
    const h = screenHarness(() => reply(200, body({ races: { kind: "ok", data: RACES.map((r) => (r.race_id === "202605060101" ? { ...r, race_name: "名前つき" } : r)) } })));
    h.screen.enter();
    await Promise.all(h.screen.pending());
    const doc: DomDocument = { createElement: (tag) => new DomEl(tag) as never, createTextNode: (t) => new DomText(t) as never };
    let mounted: unknown = null;
    const mount = createMounter(doc, { replaceChildren: (n: unknown) => (mounted = n) } as never);
    expect(() => mount(renderScreen(h.screen.model(), actions), true)).not.toThrow();
    const text = domTextOf(mounted);
    expect(text).toContain("名前つき");
    expect(text).toContain("買ったレース 2 / 賭け金 — / 払戻 — / 読み込み待ち 1");
    expect(text).toContain("全レースを表示(6 レース)");
    expect(raceLinkCount(mounted)).toBe(2); // 開いている最新の日(11-29)の買い目のあるレース 2 件
    // 11-28 を開き、全レース表示にしても throw しない
    h.screen.onForwardGroupToggle("d:2026-11-28");
    h.screen.onForwardGroupToggle("d:2026-11-27");
    h.screen.onForwardShowAll();
    expect(() => mount(renderScreen(h.screen.model(), actions), true)).not.toThrow();
    expect(raceLinkCount(mounted)).toBe(6);
  });
});

describe("Issue #841: 新モデルの節の文言", () => {
  it("取得できない理由の文言(Worker・相手・形などの内部の語を出さない)", () => {
    const reasons = {
      no_binding: "この環境では、新モデルの記録の取得先につながっていません",
      timeout: "応答が時間内に返りませんでした",
      http: "新モデル側が正常な応答を返しませんでした",
      bad_shape: "応答の形式が想定と違いました",
      error: "通信に失敗しました",
    } as const;
    for (const [reason, label] of Object.entries(reasons)) {
      const t = viewText(ready({ summary: { kind: "unavailable", reason } }));
      expect(t).toContain(`新モデルの記録を取得できませんでした(${label})。`);
      expect(t).not.toMatch(/Worker|相手|構成/);
      const races = viewText(ready({ races: { kind: "unavailable", reason } }));
      expect(races).toContain(`レースの一覧を取得できませんでした(${label})。`);
    }
  });

  it("内訳の見出しと状態の列は「集計から除いた」(何から除いたかを書く)。数えなかったはそのまま", () => {
    const t = viewText(ready({ summary: sum({ excluded: { 対象外の条件: 4 } }) }));
    expect(t).toContain("集計から除いた");
    expect(t).toContain("対象外の条件");
    const all = viewText(ready(), SHOW_ALL);
    expect(all).toContain("集計から除いた");
    expect(all).toContain("対象外の条件");
  });
});
