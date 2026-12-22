/**
 * Issue #882: 時間切れのテストを、強制 GC を挟んで決定的に確かめるための補助(テスト専用。src からは import しない)。
 *
 * 背景: テストの偽 fetcher が `new Request(url, init)` で作る `Request` は、作った側が参照を持たないと、
 * その signal・abort のリスナー・待っている Promise ごと GC で回収されうる(元の signal からの abort の伝播は弱参照)。
 * 回収されると abort が届かず、テストの時間切れ(30 秒)まで待つ。偽 fetcher は `Request` を保持すること。
 */
import v8 from "node:v8";
import vm from "node:vm";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

/** 期限内に決着しなかった(固まった)ことを表す値。 */
export const HUNG = "固まった";

export interface AbortProbe {
  /** abort のリスナーが呼ばれたか。 */
  abortFired: boolean;
  /** 強制 GC が abort より前に走ったか(false なら、そのテストは回収の有無を確かめていない)。 */
  gcRanBeforeAbort: boolean;
}

export const newAbortProbe = (): AbortProbe => ({ abortFired: false, gcRanBeforeAbort: false });

/**
 * 後のタスクで強制 GC をかける(同じタスク内では弱参照の先が回収されない)。
 * {@link hangUntilAbort} の中にクロージャを書かないこと。V8 は同じ関数のクロージャで文脈を共有するので、
 * タイマーが `req` を保持してしまい、回収を確かめられなくなる(空振りする)。
 */
function scheduleForcedGc(probe: AbortProbe): void {
  setTimeout(() => {
    gc();
    probe.gcRanBeforeAbort = !probe.abortFired;
  }, 10);
}

/** abort されるまで決着しない応答を返し、後のタスクで強制 GC をかける。 */
export function hangUntilAbort(probe: AbortProbe): (req: Request) => Promise<Response> {
  return (req) => {
    scheduleForcedGc(probe);
    return new Promise<Response>((_, reject) =>
      req.signal.addEventListener("abort", () => {
        probe.abortFired = true;
        reject(req.signal.reason);
      }),
    );
  };
}

/** `ms` 以内に決着すればその値、しなければ {@link HUNG}。判定用のタイマーは必ず消す。 */
export async function settleOrHung<T>(promise: Promise<T>, ms = 5_000): Promise<T | typeof HUNG> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<typeof HUNG>((resolve) => {
    timer = setTimeout(() => resolve(HUNG), ms);
  });
  try {
    return await Promise.race([promise, hung]);
  } finally {
    clearTimeout(timer);
  }
}
