/**
 * 地方競馬情報サイトの当日オッズファイルの取得口(Issue #919)。公式の説明書が、この機能に限りプログラムでの取得を認めている。当日ファイルは全体で 2 分に 1 回まで(間隔を守るのは呼ぶ側の段)。
 * URL はこのモジュールの中にだけある。リダイレクトは追わない。失敗は投げずに、固定の語({@link JraFailKind})と HTTP の状態で返す。
 */
import { classifyHttpFailure, classifyThrownKind, type JraFailKind } from "./jra-fail-detail";

export const NAR_ODDS_URL = "https://www.keiba.go.jp/KeibaWeb/DataDownload/OddsDataDownload?type=daily";
export const NAR_ODDS_USER_AGENT = "Mozilla/5.0 (compatible; keiba-ev-tool/0.1; personal research)";
export const NAR_ODDS_TIMEOUT_MS = 15_000;
/** 圧縮したファイル(応答の本文)の大きさの上限(バイト)。2026-12-29 の実物は約 690KB。 */
export const NAR_ODDS_MAX_COMPRESSED_BYTES = 5 * 1024 * 1024;

export type NarOddsFetchResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly fileEpochSec: number | null }
  | { readonly ok: false; readonly kind: JraFailKind; readonly http: number | null };

export interface NarOddsFetcher {
  fetch(): Promise<NarOddsFetchResult>;
}

export type NarOddsFetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** var `NAR_ODDS_ENABLED` が "0" のときだけ止める(未設定・"1" は動く)。 */
export function isNarOddsDisabled(value: string | undefined): boolean {
  return value !== undefined && value.trim() === "0";
}

/** 本文を上限まで読む。超えたら null。 */
async function readBody(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (reader !== undefined) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** ファイル名 `YYYYMMDD_<UNIX 秒>_odds.zip` の UNIX 秒。無ければ null。 */
function fileEpochSecOf(disposition: string | null): number | null {
  const m = /\d{8}_(\d{9,11})_odds\.zip/.exec(disposition ?? "");
  return m === null ? null : Number(m[1]);
}

export function createNarOddsFetcher(deps: { readonly fetch: NarOddsFetchLike }): NarOddsFetcher {
  return {
    async fetch(): Promise<NarOddsFetchResult> {
      let status: number | null = null;
      try {
        const response = await deps.fetch(NAR_ODDS_URL, {
          headers: { "user-agent": NAR_ODDS_USER_AGENT },
          redirect: "manual",
          signal: AbortSignal.timeout(NAR_ODDS_TIMEOUT_MS),
        });
        status = response.status;
        if (status >= 300 && status < 400) {
          await response.body?.cancel().catch(() => undefined);
          return { ok: false, kind: "redirect", http: status };
        }
        if (status !== 200) {
          const body = await readBody(response, NAR_ODDS_MAX_COMPRESSED_BYTES).catch(() => null);
          return { ok: false, kind: classifyHttpFailure(status, response.headers.get("server"), body), http: status };
        }
        const bytes = await readBody(response, NAR_ODDS_MAX_COMPRESSED_BYTES);
        if (bytes === null) {
          return { ok: false, kind: "too-large", http: status };
        }
        return { ok: true, bytes, fileEpochSec: fileEpochSecOf(response.headers.get("content-disposition")) };
      } catch (error) {
        return { ok: false, kind: classifyThrownKind(error), http: status };
      }
    },
  };
}
