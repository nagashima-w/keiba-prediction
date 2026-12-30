import { describe, expect, it } from "vitest";

import { createNarOddsFetcher, isNarOddsDisabled, NAR_ODDS_MAX_COMPRESSED_BYTES, NAR_ODDS_URL, NAR_ODDS_USER_AGENT } from "../src/nar-odds-fetch";

/** Issue #919: 当日オッズファイルの取得口。fetch は偽(実際のサイトには出ない)。 */
const zipBytes = new Uint8Array([1, 2, 3]);
const okResponse = (headers: Record<string, string> = {}, body: Uint8Array = zipBytes): Response => new Response(body as unknown as BodyInit, { status: 200, headers });

describe("当日オッズファイルの取得", () => {
  it("決まった URL を、決まった User-Agent・タイムアウト・リダイレクトを追わない指定で 1 回取り、ファイル名の UNIX 時刻を返す", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = createNarOddsFetcher({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init! });
        return okResponse({ "content-disposition": 'attachment; filename="20261230_1798603577_odds.zip"' });
      },
    });
    const r = await f.fetch();
    expect(r).toEqual({ ok: true, bytes: zipBytes, fileEpochSec: 1798603577 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(NAR_ODDS_URL);
    const url = new URL(NAR_ODDS_URL);
    expect([url.protocol, url.hostname, url.pathname, url.search]).toEqual(["https:", "www.keiba.go.jp", "/KeibaWeb/DataDownload/OddsDataDownload", "?type=daily"]);
    expect(NAR_ODDS_USER_AGENT).toBe("Mozilla/5.0 (compatible; keiba-ev-tool/0.1; personal research)");
    expect(new Headers(calls[0]!.init.headers).get("user-agent")).toBe(NAR_ODDS_USER_AGENT);
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });
  it("ファイル名が無い・形違いなら時刻は null", async () => {
    const f = createNarOddsFetcher({ fetch: async () => okResponse({ "content-disposition": "attachment; filename=x.zip" }) });
    expect(await f.fetch()).toMatchObject({ ok: true, fileEpochSec: null });
  });
  it.each([
    ["403(配信の防御)", () => new Response("Access Denied edgesuite", { status: 403 }), { kind: "blocked", http: 403 }],
    ["500", () => new Response("x", { status: 500 }), { kind: "http", http: 500 }],
    ["302", () => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }), { kind: "redirect", http: 302 }],
    ["content-length が上限超え", () => okResponse({ "content-length": String(NAR_ODDS_MAX_COMPRESSED_BYTES + 1) }), { kind: "too-large", http: 200 }],
    ["本文が上限超え", () => okResponse({}, new Uint8Array(NAR_ODDS_MAX_COMPRESSED_BYTES + 1)), { kind: "too-large", http: 200 }],
  ])("%s は失敗の語と状態を返す", async (_name, response, expected) => {
    const f = createNarOddsFetcher({ fetch: async () => response() });
    expect(await f.fetch()).toEqual({ ok: false, ...expected });
  });
  it("例外は分類して返し、投げない", async () => {
    const throwing = (error: Error) => createNarOddsFetcher({ fetch: async () => Promise.reject(error) });
    expect(await throwing(new Error("Network connection lost.")).fetch()).toEqual({ ok: false, kind: "reset", http: null });
    expect(await throwing(Object.assign(new Error("t"), { name: "TimeoutError" })).fetch()).toEqual({ ok: false, kind: "timeout", http: null });
  });
  it('var は "0" のときだけ止める', () => {
    expect([undefined, "1", "0", " 0 ", ""].map(isNarOddsDisabled)).toEqual([false, false, true, true, false]);
  });
});
