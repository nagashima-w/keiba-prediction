/**
 * Discord Webhook 通知クライアント。
 *
 * 仕様「技術スタック(通知: Discord Webhook)」および「5. ui(Discordに送信/自動送信)」に対応する。
 *
 * 設計方針:
 *  - 純ロジック(URL検証・Retry-After解釈・切り詰め・embed整形)を副作用から切り離し、単体テストで固定する。
 *  - 実送信は注入可能な fetch(DiscordFetchLike)経由にし、テストでは実Discordへ送らない。
 *  - 本番の既定 fetch は undici + EnvHttpProxyAgent。http-client.ts の「dispatcher をプロセス内で
 *    1つ生成して使い回す」流儀を踏襲する(プロキシ必須環境でも通す)。
 *  - 送信失敗(非2xx)は理由を保持した DiscordNotifyError にする。呼び出し側(main)がユーザー向け
 *    メッセージ化して表示する。レート制限(429)は Retry-After を尊重して1回だけ待機リトライする。
 */

import type { PredictionMark } from "../analyzer/parse-response.js";
import { DEFAULT_USER_AGENT } from "../scraper/http-client.js";
import { dropDanglingBackslash, escapeDiscordMarkdown } from "./discord-escape.js";

/** Discord embed(送信ペイロードの1要素)。 */
export interface DiscordEmbed {
  /** タイトル(最大256字)。 */
  readonly title?: string;
  /** 説明本文(最大4096字)。 */
  readonly description?: string;
  /** 左側の縦帯の色(10進RGB)。 */
  readonly color?: number;
}

/** Discord Webhook へ送る JSON ペイロード。 */
export interface DiscordPayload {
  /** テキスト本文(省略可)。 */
  readonly content?: string;
  /** embed 群(本ツールは1件のみ送る想定)。 */
  readonly embeds: readonly DiscordEmbed[];
  /**
   * メンションの制御(Issue #301)。**指定しても無視され、{@link sendDiscordNotification} が常に `{ parse: [] }` に固定して送る**
   * (`@everyone`・ユーザー・ロールのメンションで通知が飛ばない)。型に持つのは、受け取った側が値を確かめられるようにするため。
   */
  readonly allowed_mentions?: { readonly parse: readonly string[] };
}

/**
 * fetch(undici互換)のうち POST 送信に必要な最小インターフェース。
 * これに絞ることで、テストでは実ネットワークを使わず疑似レスポンスを注入できる。
 */
export interface DiscordFetchResponse {
  /** HTTPステータスコード。 */
  readonly status: number;
  /** 2xx系かどうか。 */
  readonly ok: boolean;
  /** ヘッダ参照(存在しなければ null)。 */
  readonly headers: { get(name: string): string | null };
  /** レスポンスボディを文字列で取得する(エラー診断用)。 */
  text(): Promise<string>;
}

/** 注入可能な fetch 関数(POST)。undici の fetch 相当を最小限に抽象化したもの。 */
export type DiscordFetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<DiscordFetchResponse>;

/** sendDiscordNotification の依存(注入)。 */
export interface SendDiscordDeps {
  /** 送信に使う fetch。省略時は undici + EnvHttpProxyAgent を使う。 */
  readonly fetch?: DiscordFetchLike;
  /** 待機関数(429リトライ用)。省略時は setTimeout ベース。テストで差し替え可能。 */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * リクエスト単位のタイムアウト(ミリ秒)。省略時は DEFAULT_DISCORD_TIMEOUT_MS。
   * この時間内に応答が完了しなければ打ち切り、DiscordNotifyError を投げる。
   */
  readonly timeoutMs?: number;
}

/** Discord embed の説明本文の文字数上限。 */
export const DISCORD_EMBED_DESCRIPTION_MAX = 4096;
/** Discord embed のタイトルの文字数上限。 */
export const DISCORD_EMBED_TITLE_MAX = 256;

/**
 * リクエスト単位のタイムアウトのデフォルト(ミリ秒)。
 * undiciのfetchはボディ受信ハングに全体タイムアウトを持たないため、本クライアント側で打ち切る
 * (http-client.ts と同方針。UI の送信状態が "sending" のまま復帰不能になるのを防ぐ)。
 */
export const DEFAULT_DISCORD_TIMEOUT_MS = 15000;

/** 429 の Retry-After が欠損・不正なときの既定待機(ミリ秒)。 */
const DEFAULT_RETRY_AFTER_MS = 1000;
/** 待機のクランプ上限(ミリ秒)。過大な Retry-After で長時間ブロックしないため。 */
const MAX_RETRY_AFTER_MS = 60000;

/** EVプラス色(緑)。 */
const COLOR_POSITIVE = 0x2ecc71;
/** 該当なし色(グレー)。 */
const COLOR_NONE = 0x95a5a6;

/** 有効な Discord Webhook URL のホスト(完全一致。サブドメイン・末尾ドットの別名は `new URL()` の正規化後にここへ一致しなければ不可)。 */
const WEBHOOK_HOSTS: ReadonlySet<string> = new Set(["discord.com", "discordapp.com"]);
/** 有効な Discord Webhook URL のパスの先頭。 */
const WEBHOOK_PATH_PREFIX = "/api/webhooks/";

/**
 * Discord 通知の失敗を表す例外。理由(ステータス・応答本文)を保持する。
 * 呼び出し側がユーザー向けメッセージ化して表示する。
 */
export class DiscordNotifyError extends Error {
  /** HTTPステータス(URL検証失敗など送信前エラーでは undefined)。 */
  readonly status?: number;
  /** 応答本文(取得できた範囲。診断用)。 */
  readonly responseBody?: string;

  constructor(
    message: string,
    options: { status?: number; responseBody?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "DiscordNotifyError";
    this.status = options.status;
    this.responseBody = options.responseBody;
  }
}

/**
 * 送信前のURL検証。`new URL()` で解析し、次をすべて満たす https URL のみ許容する(Issue #301。前方一致をやめた)。
 *  - スキームが `https:`
 *  - ホストが `discord.com` / `discordapp.com` の完全一致(`discord.com.evil.example`・`ptb.discord.com`・userinfo 偽装は不可)
 *  - userinfo(`user:pass@`)と明示ポートが無い
 *  - 正規化後のパスが `/api/webhooks/` で始まる(`/api/webhooks/../x` のようなドットセグメントは正規化後に外れて不可)
 * 解析できない文字列は例外にせず false。ホスト・スキームの大文字小文字は解析で正規化されるので許容する。
 * (設定画面レビューの申し送り事項: 実送信の直前でホスト・パスを固定的に検証する。)
 */
export function isDiscordWebhookUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    WEBHOOK_HOSTS.has(parsed.hostname) &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port === "" &&
    parsed.pathname.startsWith(WEBHOOK_PATH_PREFIX)
  );
}

/**
 * 429 応答の Retry-After ヘッダ(秒)をミリ秒へ変換する。
 * 欠損・非数値・負値は既定1000ms、過大値は上限60000msにクランプする。
 */
export function parseRetryAfterMs(header: string | null): number {
  if (header === null) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
}

/**
 * 文字列を最大長 maxLen(コードポイント単位)以内に収める。
 * 超過時は末尾を省略記号「…」に置き換え、結果長を maxLen コードポイントちょうどにする。
 * サロゲートペア(絵文字等)を割らないよう、コードユニットではなくコードポイントで数える。
 * @param maxLen 1以上を想定。
 */
export function truncate(text: string, maxLen: number): string {
  const codePoints = [...text];
  if (codePoints.length <= maxLen) {
    return text;
  }
  // escape 済みの文字列(Issue #301)を切るとき、escape の対(バックスラッシュ + 記号)を割って単独のバックスラッシュを残さない。
  return `${dropDanglingBackslash(codePoints.slice(0, maxLen - 1).join(""))}…`;
}

/** embed 整形に用いるレース情報(`analysis/analysis-types.ts` の AnalysisResult と構造互換)。 */
export interface EmbedRaceInfo {
  /** レース名。 */
  readonly raceName: string;
  /** 開催日(表示用文字列)。 */
  readonly date: string;
  /** 会場名。 */
  readonly venueName: string;
  /** コース種別(芝/ダ/障)。 */
  readonly courseType: string;
  /** 距離(m)。 */
  readonly distance: number;
  /** LLM補正を実行したか。 */
  readonly llmUsed: boolean;
  /**
   * オッズの発売状態(確定/発売中/予想)。
   * middle/yoso は確定オッズではない旨を embed 説明文に注記する(確定 result は注記しない)。
   */
  readonly oddsStatus: "result" | "middle" | "yoso";
}

/**
 * オッズ発売状態の embed 用注記(確定 result は注記なしで null)。
 * `view/format.ts` の `oddsStatusNote`(旧 exe の UI 表示の文言。現在は production からの読み手が無い)より短い文言で、embed 説明文の1行として使う。
 */
function embedOddsStatusNote(
  status: EmbedRaceInfo["oddsStatus"],
): string | null {
  switch (status) {
    case "middle":
      return "※オッズは発売中(暫定)";
    case "yoso":
      return "※複勝未発売のためEV計算不可";
    default:
      return null;
  }
}

/** embed 整形に用いる1頭分の情報(`analysis/analysis-types.ts` の AnalysisRow と構造互換の部分集合)。 */
export interface EmbedHorse {
  /** 馬番。 */
  readonly umaban: number;
  /** 馬名。 */
  readonly horseName: string;
  /** 補正後複勝確率(0〜1)。 */
  readonly adjustedProb: number;
  /** 複勝オッズ下限。欠損なら null。 */
  readonly placeOddsMin: number | null;
  /** 期待値。欠損なら null。 */
  readonly ev: number | null;
  /** EVが閾値を上回るか。 */
  readonly isPositive: boolean;
  /** 予想印(◎〇▲△☆注のいずれか。印なしは null)。Task#23。 */
  readonly mark: PredictionMark | null;
  /**
   * このEV(ev/placeOddsMin)が推定値(発売前・単勝オッズからの複勝下限概算)によるものか(Task#25)。
   * 省略時は false 扱い(確定EV)。true のとき EV 表記の末尾に「(推定)」を付ける。
   * 旧 exe の batch-discord-payload.ts(#287 で削除。3c1664e まで)と表示ロジックを揃えるための項目だった(Task#23で mark を
   * 両実装に入れたのと同じ考え方。兄弟実装パリティ。片方は削除済み)。
   */
  readonly evEstimated?: boolean;
}

/** 0〜1の確率を小数第1位までのパーセント文字列にする。 */
function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** 複勝オッズ下限を小数第1位まで表示する。欠損は "-"。 */
function formatOdds(oddsMin: number | null): string {
  return oddsMin === null ? "-" : oddsMin.toFixed(1);
}

/** 期待値を小数第2位まで表示する。欠損は "-"。 */
function formatEv(ev: number | null): string {
  return ev === null ? "-" : ev.toFixed(2);
}

/** 馬名は行が長くなりすぎないよう個別に切り詰める。 */
const HORSE_NAME_MAX = 32;

/**
 * 分析結果を Discord embed へ整形する(純関数)。
 *
 * - タイトル: 「会場名 レース名」(256字以内)
 * - 説明: 日付・会場・コース距離のメタ行、EVプラス馬の一覧(馬番・馬名・補正後確率・複勝下限・EV)、
 *   EVプラスが無ければ「該当なし」、末尾に LLM使用有無。全体を4096字以内に切り詰める。
 * - 色: EVプラスがあれば緑、無ければグレー。
 */
export function buildAnalysisEmbed(
  raceInfo: EmbedRaceInfo,
  horses: readonly EmbedHorse[],
): DiscordEmbed {
  const positives = horses.filter((h) => h.isPositive);

  // 外から来た文字列(netkeiba 由来の会場名・レース名・馬名)は、切り詰めの後で escape して載せる(Issue #301)。
  const metaLine = `${raceInfo.date} / ${escapeDiscordMarkdown(raceInfo.venueName)} / ${raceInfo.courseType}${raceInfo.distance}m`;

  const horseLines =
    positives.length > 0
      ? positives.map((h) => {
          const name = escapeDiscordMarkdown(truncate(h.horseName, HORSE_NAME_MAX));
          // 予想印(Task#23): 印が付いた馬は行頭に「◎ 」のように添える。印なし馬は従来どおり。
          const markPrefix = h.mark !== null ? `${h.mark} ` : "";
          // 推定EV(Task#25): 発売前の概算EVである旨を末尾に「(推定)」で明示する(印の前置と共存)。
          const estimatedSuffix = h.evEstimated === true ? "(推定)" : "";
          return `${markPrefix}${h.umaban}番 ${name} LLM補正後${formatPercent(h.adjustedProb)} 複勝下限${formatOdds(h.placeOddsMin)} EV${formatEv(h.ev)}${estimatedSuffix}`;
        })
      : ["EVプラスの馬はありません(該当なし)"];

  const llmLine = `LLM補正: ${raceInfo.llmUsed ? "実行" : "スキップ"}`;

  // 確定前(middle/yoso)はオッズ状態の注記をメタ行の直後に差し込む(result は注記なし)。
  const statusNote = embedOddsStatusNote(raceInfo.oddsStatus);
  const metaLines = statusNote === null ? [metaLine] : [metaLine, statusNote];

  const description = truncate(
    [...metaLines, "", ...horseLines, "", llmLine].join("\n"),
    DISCORD_EMBED_DESCRIPTION_MAX,
  );

  return {
    title: truncate(
      `${escapeDiscordMarkdown(raceInfo.venueName)} ${escapeDiscordMarkdown(raceInfo.raceName)}`,
      DISCORD_EMBED_TITLE_MAX,
    ),
    description,
    color: positives.length > 0 ? COLOR_POSITIVE : COLOR_NONE,
  };
}

/**
 * ステータスコードからユーザー向けの失敗理由(日本語)を組み立てる。
 */
function reasonForStatus(status: number): string {
  if (status === 400) {
    return "送信内容が不正です(Discordに拒否されました)";
  }
  if (status === 401 || status === 403) {
    return "Webhook URL が無効か、権限がありません";
  }
  if (status === 404) {
    return "Webhook が見つかりません(削除された可能性があります)";
  }
  if (status === 429) {
    return "レート制限により送信できませんでした(しばらく待って再試行してください)";
  }
  if (status >= 500 && status <= 599) {
    return "Discord サーバでエラーが発生しました(時間をおいて再試行してください)";
  }
  return `Discord への送信に失敗しました(HTTP ${status})`;
}

/** undici本体を遅延ロードする(初回のみ実import、以降はキャッシュ)。 */
let undiciModulePromise: Promise<typeof import("undici")> | undefined;
/** プロキシ対応 dispatcher をプロセス内で1つだけ生成して使い回す。 */
let sharedDispatcher: import("undici").Dispatcher | undefined;

function loadUndici(): Promise<typeof import("undici")> {
  if (undiciModulePromise === undefined) {
    undiciModulePromise = import("undici");
  }
  return undiciModulePromise;
}

/**
 * 既定の fetch 実装。undici の fetch に EnvHttpProxyAgent を dispatcher として渡し、
 * HTTPS_PROXY / NO_PROXY 環境変数に従わせる(http-client.ts と同方針)。
 */
async function defaultDiscordFetch(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
): Promise<DiscordFetchResponse> {
  const { fetch, EnvHttpProxyAgent } = await loadUndici();
  if (sharedDispatcher === undefined) {
    sharedDispatcher = new EnvHttpProxyAgent();
  }
  return fetch(url, {
    ...init,
    dispatcher: sharedDispatcher,
  }) as unknown as Promise<DiscordFetchResponse>;
}

/** setTimeout ベースの待機(vitestのフェイクタイマーで制御可能)。 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * fetch を timeoutMs で打ち切れるようにラップする(http-client.ts と同方式)。
 * setTimeout + AbortController ベースにすることで vitest のフェイクタイマーでも制御できる。
 * タイムアウト時は AbortController を abort して実リクエストの解放を促しつつ、DiscordNotifyError を投げる。
 */
async function fetchWithTimeout(
  fetchFn: DiscordFetchLike,
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
  timeoutMs: number,
): Promise<DiscordFetchResponse> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(
        new DiscordNotifyError(
          `Discord への送信がタイムアウトしました(${timeoutMs}ms)`,
        ),
      );
    }, timeoutMs);
  });

  const fetchPromise = fetchFn(url, { ...init, signal: controller.signal });
  // タイムアウトが先に解決した場合でも fetch 側の reject を握りつぶし、未処理拒否を防ぐ。
  fetchPromise.catch(() => {});

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Discord Webhook へペイロードを POST する。
 *
 * - 送信前に URL を検証し、正規の Webhook URL でなければ送信せず DiscordNotifyError を投げる。
 * - 2xx なら解決。非2xx は理由付きの DiscordNotifyError を投げる。
 * - 429(レート制限)は Retry-After を尊重して1回だけ待機リトライする。
 * - タイムアウトは429リトライとは独立。応答が返らない場合は timeoutMs で打ち切って即 DiscordNotifyError を
 *   投げ、リトライはしない(ハングはサーバ側の一時的過負荷とは限らず、盲目的な再送で状況を悪化させ得るため。
 *   利用者が明示的に再送ボタンを押せる UI 前提でこの設計とする)。
 */
export async function sendDiscordNotification(
  webhookUrl: string,
  payload: DiscordPayload,
  deps: SendDiscordDeps = {},
): Promise<void> {
  if (!isDiscordWebhookUrl(webhookUrl)) {
    throw new DiscordNotifyError(
      // 判定条件(isDiscordWebhookUrl)と対応させた固定の文言。URL そのもの(トークンを含む秘密)は含めない(Issue #328)。
      "Discord Webhook URL が不正です(https:// で始まり、ホストが discord.com または discordapp.com そのもの(サブドメインは不可)で、ユーザー名・パスワード・ポート番号を含まず、パスが /api/webhooks/ で始まる URL が必要です)",
    );
  }

  const fetchFn = deps.fetch ?? defaultDiscordFetch;
  const sleep = deps.sleep ?? defaultSleep;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_DISCORD_TIMEOUT_MS;
  // 常に allowed_mentions を空にして送る(Issue #301。呼び出し側の指定は上書きする)。content を使い始めても @everyone 等で通知が飛ばない。
  const body = JSON.stringify({ ...payload, allowed_mentions: { parse: [] } });

  // 初回 + 429 のとき1回だけリトライ(合計最大2回試行)。
  // タイムアウト時は fetchWithTimeout が DiscordNotifyError を throw し、ループを抜けて即失敗する(リトライしない)。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetchWithTimeout(
      fetchFn,
      webhookUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": DEFAULT_USER_AGENT,
        },
        body,
      },
      timeoutMs,
    );

    if (response.ok) {
      return;
    }

    // 429 かつ初回のみ、Retry-After 分だけ待って1回リトライする。
    if (response.status === 429 && attempt === 0) {
      const waitMs = parseRetryAfterMs(response.headers.get("retry-after"));
      await sleep(waitMs);
      continue;
    }

    const responseBody = await response.text().catch(() => "");
    throw new DiscordNotifyError(reasonForStatus(response.status), {
      status: response.status,
      responseBody: truncate(responseBody, 500),
    });
  }
}
