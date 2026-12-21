// fetch-pace-hook.mjs の判定と間隔の待ち(Issue #889)。判定は純粋な関数で、時刻の読み書きと待ちは注入できる。
//
// 対象: JRA(jra.go.jp・jra.jp とその下)と netkeiba(netkeiba.com とその下)。別ドメイン(notjra.go.jp など)は対象外。
// 見抜けない書き方(変数に入れた URL・URL を分割した文字列・スクリプトファイルの中の URL など)は通ってしまう。

/** 群ごとの、取得の間隔(ミリ秒)。 */
export const INTERVAL_MS = { jra: 3000, netkeiba: 1500 };
/** 1 コマンドで複数回取るときに要る sleep の秒数(群の間隔と同じ)。 */
const SLEEP_SECONDS = { jra: 3, netkeiba: 1.5 };

const DOMAINS = [
  ["jra", "jra.go.jp"],
  ["jra", "jra.jp"],
  ["netkeiba", "netkeiba.com"],
];

/** ホスト名から群(jra・netkeiba)を返す。対象外なら null。サブドメインは対象、`notjra.go.jp` のような別ドメインは対象外。 */
export function hostGroup(host) {
  if (typeof host !== "string") return null;
  const h = host.toLowerCase().replace(/\.$/, "");
  for (const [group, d] of DOMAINS) if (h === d || h.endsWith(`.${d}`)) return group;
  return null;
}

/** URL 文字列から群を返す。読めない・対象外なら null。 */
function urlGroup(url) {
  try {
    return hostGroup(new URL(url).hostname);
  } catch {
    return null;
  }
}

const HOW_TO =
  "代わりに Bash で curl を使い、`-A 'Mozilla/5.0 (compatible; keiba-ev-tool/0.1; personal research)'` を付け、" +
  "JRA は 3 秒・netkeiba は 1.5 秒以上あけて、1 回ずつ取ってください(最小限の回数で)。";

/** WebFetch の入力(tool_input)を判定する。{ block, reason? }。 */
export function decideWebFetch(toolInput) {
  const url = toolInput?.url;
  if (typeof url !== "string") return { block: false };
  const group = urlGroup(url);
  if (group === null) return { block: false };
  return {
    block: true,
    reason:
      `${group === "jra" ? "JRA" : "netkeiba"} の取得に WebFetch は使えません。WebFetch は User-Agent を選べず、間隔も守れないためです。${HOW_TO}`,
  };
}

/** sleep の秒数の最大値。数値に読めない引数(`$X` など)は 0 とみなす。 */
function maxSleepSeconds(command) {
  let max = 0;
  for (const m of command.matchAll(/\bsleep\s+([^\s;&|)]+)/g)) {
    const n = /^(\d+(?:\.\d+)?)s?$/.exec(m[1].replace(/^['"]|['"]$/g, ""));
    if (n) max = Math.max(max, Number(n[1]));
  }
  return max;
}

/** Bash の入力(tool_input)を判定する。{ block, reason?, groups }。groups は、取得の対象になった群(間隔の待ちに使う)。 */
export function decideBash(toolInput) {
  const command = toolInput?.command;
  if (typeof command !== "string") return { block: false, groups: [] };
  const found = [];
  for (const m of command.matchAll(/https?:\/\/[^\s'"<>|;&)\\]+/gi)) {
    const g = urlGroup(m[0]);
    if (g !== null) found.push(g);
  }
  if (found.length === 0) return { block: false, groups: [] };
  const groups = ["jra", "netkeiba"].filter((g) => found.includes(g));
  const withJra = groups.includes("jra");
  if (withJra && !command.includes("keiba-ev-tool")) {
    return {
      block: true,
      groups,
      reason: `JRA を取るときは User-Agent に keiba-ev-tool を含めてください(\`-A 'Mozilla/5.0 (compatible; keiba-ev-tool/0.1; personal research)'\`)。${HOW_TO}`,
    };
  }
  const repeated = found.length >= 2 || /\b(for|while|xargs|parallel)\b/.test(command);
  if (repeated) {
    const need = withJra ? SLEEP_SECONDS.jra : SLEEP_SECONDS.netkeiba;
    if (maxSleepSeconds(command) < need) {
      return {
        block: true,
        groups,
        reason: `1 つのコマンドで何度も取るときは、間隔をあける \`sleep ${need}\` 以上を入れてください(JRA は 3 秒・netkeiba は 1.5 秒以上)。1 回ずつ取るのが望ましいです。`,
      };
    }
  }
  return { block: false, groups };
}

/**
 * 前回の取得から間隔が足りなければ待ち、今の時刻を書く。deps: { read(group)→ミリ秒|null, write(group, ms), now()→ms, sleep(ms) }。
 * 記録が無い・壊れているときは待たない。読み書きの例外は握りつぶす(フックの故障で作業を止めない)。
 */
export function pace(groups, deps) {
  if (groups.length === 0) return;
  let wait = 0;
  const now = deps.now();
  for (const g of groups) {
    let last = null;
    try {
      last = deps.read(g);
    } catch {
      last = null;
    }
    if (typeof last !== "number" || !Number.isFinite(last) || last < 0) continue;
    wait = Math.max(wait, Math.min(INTERVAL_MS[g], last + INTERVAL_MS[g] - now));
  }
  if (wait > 0) {
    try {
      deps.sleep(wait);
    } catch {
      // 待てなくても通す
    }
  }
  const t = deps.now();
  for (const g of groups) {
    try {
      deps.write(g, t);
    } catch {
      // 書けなくても通す
    }
  }
}
