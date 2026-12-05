import { describe, expect, it } from "vitest";
import { handle, type Env } from "../src/handler";
import { GOOD_ENV, localKeys, makeKey, NOW, signToken } from "./helpers";

/**
 * Issue #827: `GET /api/model-forward`(新モデルの前向きの記録)。別の Worker(`env.MODEL`)の summary と races を 1 回ずつ並行に取り、画面に要る項目だけに狭めて返す。
 * 守ること: 閲覧者にも開く(GET だけ)・別サイトからなら 403 で MODEL を呼ばない・HTTP は 200 に統一して失敗は固定の種類名だけ(例外の文面・相手の message は返さない)・
 * races の `to` は今日(JST)・summary と races は独立に「読めない」にする・こちらの D1・R2 には触れない。
 */

const ORIGIN = "https://cloud.invalid";
const NOT_CALLED = (): never => {
  throw new Error("呼ばれない想定");
};

const SUMMARY = {
  format: "f720-summary/1", basis: "forward720-flash/1", kind: "記述(固定文字)", since: "2026-11-26", deadline: "2027-03-31", first_date: "2026-12-05", last_date: "2027-01-10",
  n_target: 900, usable: 24, days: 12, races_bet: 21, bets: 42, stake: 4200, ret: 16190,
  R: { value: 3.854761904761905, sd: 5.96, t: 12, ci: [-1.5697307867896275, 9.279254596313438], level: 0.95 },
  dLL5: { value: -0.02856270757172674, sd: 0.279, n: 24, ci: [-0.3632612475650661, 0.30613583242161263], level: 0.95 },
  ci_from_days: 10, rho: { R: 0.48, dLL5: 0.09 }, t_star: { R_days: 35, dLL5_races: 900 },
  pending: { 払戻なし: 2 }, excluded: {}, dropped: { "5 分前の取得が遅い": 1 }, unread: 0, computed_at: "2026-12-04T07:00:00.000Z",
};
const RACE_SETTLED = { race_id: "202605050801", date: "2026-11-28", start: "10:05", state: "settled", reason: null, bets: [1, 2, 5], stake: 300, ret: 0, hit: false, win: [{ umaban: 3, payout: 710 }] };
const RACE_DROPPED = { race_id: "202605050805", date: "2026-11-28", start: "12:05", state: "dropped", reason: "5 分前の取得が遅い", bets: [], stake: null, ret: null, hit: null, win: null };
const RACES = { format: "f720-races/1", basis: "forward720-flash/1", kind: "記述", from: "2026-11-26", to: "2026-12-04", computed_at: "2026-12-04T07:00:00.000Z", races: [RACE_SETTLED, RACE_DROPPED] };

interface Fake {
  readonly fetcher: Fetcher;
  readonly urls: string[];
}

/** 経路ごとの応答(値・関数・Promise。throw する関数も可)。 */
function fakeModel(routes: { summary?: () => unknown; races?: () => unknown }): Fake {
  const urls: string[] = [];
  const fetcher = {
    fetch: async (input: string) => {
      urls.push(input);
      const u = new URL(input);
      const make = u.pathname === "/model/f720/summary" ? routes.summary : u.pathname === "/model/f720/races" ? routes.races : undefined;
      if (make === undefined) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      return make() as Response;
    },
  } as unknown as Fetcher;
  return { fetcher, urls };
}
const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });

async function get(opts: { db?: Env["DB"]; model?: Fetcher; headers?: Record<string, string>; method?: string; now?: Date; viewer?: boolean; path?: string } = {}): Promise<{ status: number; text: string; body: Record<string, unknown> | null; dbTouched: boolean }> {
  const key = await makeKey("k1");
  const exp = Math.floor((opts.now ?? NOW).getTime() / 1000) + 3600;
  const token = opts.viewer === true ? await signToken(key, { email: "stranger@example.com", exp }) : await signToken(key, { exp });
  let dbTouched = false;
  const env = {
    ...GOOD_ENV,
    NETKEIBA_GATE: { idFromName: NOT_CALLED, get: NOT_CALLED },
    DB: opts.db ?? ({ prepare: () => ((dbTouched = true), NOT_CALLED()), batch: NOT_CALLED } as unknown as Env["DB"]),
    ...(opts.model === undefined ? {} : { MODEL: opts.model }),
  } as unknown as Env;
  const res = await handle(
    new Request(`${ORIGIN}${opts.path ?? "/api/model-forward"}`, { method: opts.method ?? "GET", headers: { "Cf-Access-Jwt-Assertion": token, ...opts.headers } }),
    env,
    {},
    { keys: () => localKeys(key), now: () => opts.now ?? NOW, log: () => {} },
  );
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* 本文が JSON でない応答 */
  }
  return { status: res.status, text, body, dbTouched };
}

describe("GET /api/model-forward: 正常系", () => {
  it("200: summary は画面に要る項目だけに狭め、R と ΔLL5 の値・信頼区間は丸めず切り詰めず(負の下限も)そのまま出す。races は win を落とす", async () => {
    const f = fakeModel({ summary: ok(SUMMARY), races: ok(RACES) });
    const r = await get({ model: f.fetcher, headers: { "Sec-Fetch-Site": "same-origin" } });
    expect(r.status).toBe(200);
    const summary = r.body!["summary"] as { kind: string; data: Record<string, unknown> };
    expect(summary.kind).toBe("ok");
    expect(summary.data["R"]).toEqual({ value: 3.854761904761905, ci: [-1.5697307867896275, 9.279254596313438], level: 0.95 });
    expect(summary.data["dLL5"]).toEqual({ value: -0.02856270757172674, n: 24, ci: [-0.3632612475650661, 0.30613583242161263], level: 0.95 });
    expect(summary.data).toMatchObject({ since: "2026-11-26", last_date: "2027-01-10", n_target: 900, usable: 24, days: 12, races_bet: 21, bets: 42, stake: 4200, ret: 16190, ci_from_days: 10, pending: { 払戻なし: 2 }, excluded: {}, dropped: { "5 分前の取得が遅い": 1 }, unread: 0 });
    // 画面が読まない項目は載せない(kind の文・探索側の補助の値・sd)
    for (const dropped of ["kind", "rho", "t_star", "basis", "computed_at", "format"]) expect(summary.data).not.toHaveProperty(dropped);
    expect(summary.data["R"]).not.toHaveProperty("sd");
    const races = r.body!["races"] as { kind: string; data: Record<string, unknown>[] };
    expect(races.kind).toBe("ok");
    expect(races.data).toEqual([
      { race_id: "202605050801", date: "2026-11-28", start: "10:05", state: "settled", reason: null, bets: [1, 2, 5], stake: 300, ret: 0, hit: false, venue_name: "東京", race_number: 1, race_name: null },
      { race_id: "202605050805", date: "2026-11-28", start: "12:05", state: "dropped", reason: "5 分前の取得が遅い", bets: [], stake: null, ret: null, hit: null, venue_name: "東京", race_number: 5, race_name: null },
    ]);
  });

  it("応答は no-store。summary と races を 1 回ずつ呼び、races は from=2026-11-26・to=今日(JST)", async () => {
    const f = fakeModel({ summary: ok(SUMMARY), races: ok(RACES) });
    await get({ model: f.fetcher });
    expect(f.urls).toHaveLength(2);
    expect(f.urls).toContain("https://model/model/f720/summary");
    expect(f.urls).toContain(`https://model/model/f720/races?from=2026-11-26&to=${jstDate(NOW)}`);
  });

  it("summary と races は並行に呼ぶ(summary の応答を待たずに races を呼び始める)", async () => {
    const order: string[] = [];
    let releaseSummary: (r: Response) => void = () => {};
    const fetcher = {
      fetch: async (input: string) => {
        const p = new URL(input).pathname;
        order.push(`start:${p}`);
        if (p.endsWith("/summary")) return new Promise<Response>((resolve) => (releaseSummary = resolve));
        return new Response(JSON.stringify(RACES), { status: 200 });
      },
    } as unknown as Fetcher;
    const pending = get({ model: fetcher });
    for (let i = 0; i < 200 && order.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["start:/model/f720/summary", "start:/model/f720/races"]);
    releaseSummary(new Response(JSON.stringify(SUMMARY), { status: 200 }));
    expect((await pending).status).toBe(200);
  });

  it("ci が null・value が null(stake=0 などの退化)は null のまま受ける", async () => {
    const s = { ...SUMMARY, stake: 0, ret: 0, bets: 0, R: { value: null, sd: null, t: null, ci: null, level: 0.95 }, dLL5: { value: null, sd: null, n: 0, ci: null, level: 0.95 }, first_date: null, last_date: null };
    const r = await get({ model: fakeModel({ summary: ok(s), races: ok({ ...RACES, races: [] }) }).fetcher });
    const summary = r.body!["summary"] as { kind: string; data: Record<string, unknown> };
    expect(summary.kind).toBe("ok");
    expect(summary.data["R"]).toEqual({ value: null, ci: null, level: 0.95 });
    expect(summary.data["dLL5"]).toEqual({ value: null, n: 0, ci: null, level: 0.95 });
    expect(summary.data["last_date"]).toBeNull();
    expect((r.body!["races"] as { data: unknown[] }).data).toEqual([]);
  });
});

/** 今日(JST)の日付(テスト側の手計算。実装とは別に書く)。 */
function jstDate(d: Date): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  return p;
}

describe("GET /api/model-forward: to は今日の JST", () => {
  it.each([
    ["UTC 14:59:59(JST 23:59:59)は同じ日", "2026-12-04T14:59:59.000Z", "2026-12-04"],
    ["UTC 15:00:00(JST 翌 00:00)は翌日", "2026-12-04T15:00:00.000Z", "2026-12-05"],
    ["UTC 00:00:00(JST 09:00)は同じ日", "2026-12-04T00:00:00.000Z", "2026-12-04"],
  ])("%s", async (_name, iso, expectedTo) => {
    const f = fakeModel({ summary: ok(SUMMARY), races: ok(RACES) });
    await get({ model: f.fetcher, now: new Date(iso) });
    expect(f.urls.find((u) => u.includes("/races"))).toBe(`https://model/model/f720/races?from=2026-11-26&to=${expectedTo}`);
  });
});

describe("GET /api/model-forward: 失敗は固定の種類名だけ", () => {
  it("MODEL が無い構成: 両方 no_binding(200)", async () => {
    const r = await get({});
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, summary: { kind: "unavailable", reason: "no_binding" }, races: { kind: "unavailable", reason: "no_binding" } });
  });

  it("summary の format 違い: summary だけ bad_shape。races は出る", async () => {
    const r = await get({ model: fakeModel({ summary: ok({ ...SUMMARY, format: "f720-summary/2" }), races: ok(RACES) }).fetcher });
    expect(r.body!["summary"]).toEqual({ kind: "unavailable", reason: "bad_shape" });
    expect((r.body!["races"] as { kind: string }).kind).toBe("ok");
  });

  it("summary の必須の型違い(stake が文字列・R.ci が長さ 3・pending の件数が負)は bad_shape", async () => {
    for (const bad of [{ stake: "4200" }, { R: { ...SUMMARY.R, ci: [1, 2, 3] } }, { pending: { x: -1 } }, { usable: 1.5 }, { R: { ...SUMMARY.R, value: "x" } }]) {
      const r = await get({ model: fakeModel({ summary: ok({ ...SUMMARY, ...bad }), races: ok(RACES) }).fetcher });
      expect(r.body!["summary"], JSON.stringify(bad)).toEqual({ kind: "unavailable", reason: "bad_shape" });
    }
  });

  it("races の 1 件が崩れると races だけ bad_shape(部分だけは出さない)。summary は出る", async () => {
    const broken = { ...RACES, races: [RACE_SETTLED, { ...RACE_SETTLED, race_id: "20260505" }] };
    const r = await get({ model: fakeModel({ summary: ok(SUMMARY), races: ok(broken) }).fetcher });
    expect(r.body!["races"]).toEqual({ kind: "unavailable", reason: "bad_shape" });
    expect((r.body!["summary"] as { kind: string }).kind).toBe("ok");
  });

  it.each([
    ["settled なのに stake が null", { ...RACE_SETTLED, stake: null }],
    ["settled なのに hit が null", { ...RACE_SETTLED, hit: null }],
    ["dropped なのに stake が値", { ...RACE_DROPPED, stake: 100 }],
    ["pending なのに hit が値", { ...RACE_DROPPED, state: "pending", hit: false }],
    ["state が語彙の外(ほかの項目は dropped と同じで、語彙の検査だけが拒める)", { ...RACE_DROPPED, state: "won" }],
    ["bets が昇順でない", { ...RACE_SETTLED, bets: [2, 1] }],
    ["bets に重複", { ...RACE_SETTLED, bets: [1, 1] }],
    ["bets に 0", { ...RACE_SETTLED, bets: [0, 1] }],
    ["date の形が違う", { ...RACE_SETTLED, date: "2026/11/28" }],
    ["start の形が違う", { ...RACE_SETTLED, start: "1005" }],
    ["reason が数", { ...RACE_SETTLED, reason: 3 }],
    ["race_id が 12 桁でない", { ...RACE_SETTLED, race_id: "2026050508011" }],
  ])("races の要素の崩れ: %s", async (_name, race) => {
    const r = await get({ model: fakeModel({ summary: ok(SUMMARY), races: ok({ ...RACES, races: [race] }) }).fetcher });
    expect(r.body!["races"]).toEqual({ kind: "unavailable", reason: "bad_shape" });
  });

  it("races の format 違いも bad_shape。start が空文字の要素は受ける", async () => {
    const r1 = await get({ model: fakeModel({ summary: ok(SUMMARY), races: ok({ ...RACES, format: "x" }) }).fetcher });
    expect(r1.body!["races"]).toEqual({ kind: "unavailable", reason: "bad_shape" });
    const r2 = await get({ model: fakeModel({ summary: ok(SUMMARY), races: ok({ ...RACES, races: [{ ...RACE_DROPPED, start: "" }] }) }).fetcher });
    expect((r2.body!["races"] as { kind: string }).kind).toBe("ok");
  });

  it("相手が 404・400・500 を返す: http。500 の message は本文に出ない", async () => {
    const secret = "SECRET-INTERNAL-MESSAGE";
    const r = await get({
      model: fakeModel({
        summary: () => new Response(JSON.stringify({ error: "internal", message: secret }), { status: 500 }),
        races: () => new Response(JSON.stringify({ error: "from_to" }), { status: 400 }),
      }).fetcher,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, summary: { kind: "unavailable", reason: "http" }, races: { kind: "unavailable", reason: "http" } });
    expect(r.text).not.toContain(secret);
  });

  it("JSON でない本文は bad_shape", async () => {
    const r = await get({ model: fakeModel({ summary: () => new Response("<html>", { status: 200 }), races: ok(RACES) }).fetcher });
    expect(r.body!["summary"]).toEqual({ kind: "unavailable", reason: "bad_shape" });
  });

  it("例外は error、時間切れ(TimeoutError)は timeout。例外の文面は出ない", async () => {
    const secret = "SECRET-EXCEPTION-TEXT";
    const r = await get({
      model: fakeModel({
        summary: () => {
          throw new Error(secret);
        },
        races: () => {
          throw new DOMException(secret, "TimeoutError");
        },
      }).fetcher,
    });
    expect(r.body).toEqual({ ok: true, summary: { kind: "unavailable", reason: "error" }, races: { kind: "unavailable", reason: "timeout" } });
    expect(r.text).not.toContain(secret);
  });

  it("MODEL の呼び出しに時間切れの signal を付ける", async () => {
    const signals: unknown[] = [];
    const fetcher = {
      fetch: async (_i: string, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Response(JSON.stringify(SUMMARY), { status: 200 });
      },
    } as unknown as Fetcher;
    await get({ model: fetcher });
    expect(signals).toHaveLength(2);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
  });
});

describe("GET /api/model-forward: 入口", () => {
  it("閲覧者にも 200(GET)。POST・HEAD は 405(MODEL を呼ばない)", async () => {
    const f = fakeModel({ summary: ok(SUMMARY), races: ok(RACES) });
    expect((await get({ model: f.fetcher, viewer: true })).status).toBe(200);
    const before = f.urls.length;
    expect((await get({ model: f.fetcher, method: "POST" })).status).toBe(405);
    expect((await get({ model: f.fetcher, method: "HEAD" })).status).toBe(405);
    expect(f.urls.length).toBe(before);
  });

  it("別サイト(Sec-Fetch-Site: cross-site・same-site)は 403 で MODEL を呼ばない。none・same-origin・無しは通す", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const f = fakeModel({ summary: ok(SUMMARY), races: ok(RACES) });
      const r = await get({ model: f.fetcher, headers: { "Sec-Fetch-Site": site } });
      expect(r.status, site).toBe(403);
      expect(f.urls, site).toEqual([]);
    }
    for (const site of ["none", "same-origin"]) {
      const f = fakeModel({ summary: ok(SUMMARY), races: ok(RACES) });
      expect((await get({ model: f.fetcher, headers: { "Sec-Fetch-Site": site } })).status, site).toBe(200);
    }
  });

  it("クエリは受け付けない(400。MODEL を呼ばない)", async () => {
    const f = fakeModel({ summary: ok(SUMMARY), races: ok(RACES) });
    const r = await get({ model: f.fetcher, path: "/api/model-forward?from=2020-01-01" });
    expect(r.status).toBe(400);
    expect(f.urls).toEqual([]);
  });
});


describe("GET /api/model-forward: 競馬場・R・レース名(Issue #831)", () => {
  /** D1 の偽物。prepare の回数・束縛した値を記録する。 */
  function fakeDb(rows: unknown[] | "throw") {
    const calls: { sql: string; binds: unknown[] }[] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...binds: unknown[]) => ({
          all: async () => {
            calls.push({ sql, binds });
            if (rows === "throw") throw new Error("D1 失敗(この文面は応答に出ない)");
            return { results: rows };
          },
        }),
      }),
    } as unknown as Env["DB"];
    return { db, calls };
  }

  it("競馬場と R は race_id から、レース名は D1 から付く。D1 は 1 回だけ、race_id の JSON を 1 つ束縛して読む", async () => {
    const d = fakeDb([{ race_id: "202605050801", race_name: "東京 1R 名" }]);
    const r = await get({ model: fakeModel({ summary: ok(SUMMARY), races: ok(RACES) }).fetcher, db: d.db });
    const races = (r.body!["races"] as { data: Record<string, unknown>[] }).data;
    expect(races[0]).toMatchObject({ race_id: "202605050801", venue_name: "東京", race_number: 1, race_name: "東京 1R 名" });
    expect(races[1]).toMatchObject({ race_id: "202605050805", venue_name: "東京", race_number: 5, race_name: null });
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0]!.binds).toEqual([JSON.stringify(["202605050801", "202605050805"])]);
  });

  it("D1 の読み取りが失敗しても節は壊れず(200・races は ok)、名前だけ null。例外の文面は応答に出ない", async () => {
    const d = fakeDb("throw");
    const r = await get({ model: fakeModel({ summary: ok(SUMMARY), races: ok(RACES) }).fetcher, db: d.db });
    expect(r.status).toBe(200);
    const races = r.body!["races"] as { kind: string; data: Record<string, unknown>[] };
    expect(races.kind).toBe("ok");
    expect(races.data.map((x) => x["race_name"])).toEqual([null, null]);
    expect(races.data[0]).toMatchObject({ venue_name: "東京", race_number: 1 });
    expect(r.text).not.toContain("D1 失敗");
    expect(d.calls).toHaveLength(1);
  });

  it("races が読めない・空のときは D1 を読まない。MODEL が無い構成でも読まない", async () => {
    const d = fakeDb([]);
    await get({ model: fakeModel({ summary: ok(SUMMARY), races: () => new Response("x", { status: 500 }) }).fetcher, db: d.db });
    await get({ model: fakeModel({ summary: ok(SUMMARY), races: ok({ ...RACES, races: [] }) }).fetcher, db: d.db });
    await get({ db: d.db });
    expect(d.calls).toHaveLength(0);
  });
});
