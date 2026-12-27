/**
 * 発走 5 分前・10 分前・2 分前(#824)(と、前日の夜〈-1〉・当日の朝〈-2〉。#787)の単勝・複勝の全頭のオッズの記録の段(Issue #732)。`RaceDayCore.runNextStep` が、時刻が来た予定の行を 1 つずつ渡す。定数・型・DO の表は `race-day-odds-snapshot.ts`。
 * **純ロジック**: `cloudflare:workers` を import しない。時計・警告の出口・保存先・JRA の取得口・取得キャッシュは注入(`setAlarm` 系には触れない。状態を必ず変えるので、張り直しは本体の `armAlarm`)。
 *
 * ## 1 ステップ(1 レース・1 時点〈発走の 10 分前か 5 分前〉の 1 回ぶん)
 *  1. 最初に動いた時刻を永続化。
 *  2. DO に結果(`payload_json`)があれば取り直さずに 4 へ。無ければ 3 で決める。
 *  3. その時点の取得が意味を持つ最後の時刻(5 分前・2 分前は発走、10 分前は 5 分前の時刻。`oddsSnapshotSupersedeMs`)以降なら JRA に出ず skipped(`too-late`)。そうでなければ JRA の単勝・複勝の頁(必須)を取り、取れたら馬連 → 枠連 → ワイド → 3連複の頁を 1 本ずつ取る(#751。組合せは任意で再試行なし。失敗は頁ごとに {err}。`JraOddsStage` を、メモリ上の進み具合で使う。締切の再計算と同じ部品。
 *     場・レースのリンクは取得キャッシュから読み、無ければ開催選択 → レース選択をたどる)。取得キャッシュに置いた JSON(**この起床より前のものは使わない**)から全頭の値を作る。
 *     取れなかったら、試行が {@link ODDS_SNAPSHOT_FETCH_MAX_ATTEMPTS} 未満で、再試行の時刻がその最後の時刻より前のときだけ {@link ODDS_SNAPSHOT_FETCH_RETRY_DELAY_MS} 後に再試行。それ以外は failed(`fetch-failed`)。
 *     結果は**保存の前に** DO に書く。
 *  4. D1 に保存(先着の INSERT なので再保存は無害)。失敗したら {@link ODDS_SNAPSHOT_SAVE_MAX_ATTEMPTS} まで {@link ODDS_SNAPSHOT_SAVE_RETRY_DELAY_MS} 後に再試行し、尽きたら abandoned(警告だけ残す)。
 * 例外は投げない。警告は固定の語と race_id だけ(URL・cname・本文・例外の文面は出さない。例外の文面は鍵を伏せて 200 文字まで)。通知はしない。
 *
 * ## #787: 前日の夜(`lead_min = -1`)・当日の朝(`-2`)
 * 単勝・複勝の頁 1 本だけ(組合せは取らず `combos` は null)。取り方・再試行・保存は 10・5 分前と同じ。最後の時刻は、前日の夜が開催日の 05:00 JST、当日の朝が発走の 10 分前(`oddsSnapshotSupersedeMs`)。当日の朝の取り始め(`due_ms`)は、09:30 JST と発走の 15 分前の早いほう(#903)。
 *
 * ## #824: 発走の 2 分前(`lead_min = 2`)
 * 単勝・複勝の頁 1 本だけ(組合せは取らず `combos` は null)。最後の時刻は発走。再試行・保存は 10・5 分前と同じ。保存後のフック(`onSaved`)は呼ばない(5・10 分前だけ)。1 レースにつき JRA の頁が 1 本増える。
 *
 * JRA への出方(10・5 分前): 1 レースにつき頁 6 本〔10 分前〕・7 本〔5 分前。#794 で 馬単・三連単を足した。三連単は 5 分前だけで最後〕(単勝・複勝・馬連・枠連・ワイド・3連複・馬単〔・三連単〕。リンクが取得キャッシュに無い最初のレースだけ、開催選択とレース選択の 2 本が足される。単勝・複勝が取れなければ 1 本)。間隔は注入の取得口(DO では他の JRA の取得と共有の `createJraPacer`)が守る。
 */
import { redactSecrets } from "./llm-run";
import { buildFailDetail } from "./jra-fail-detail";
import { createJraOddsOverride, jraLinksCacheKey, jraOddsCacheKey } from "./jra-odds-cache";
import type { JraOddsFetcher, JraOddsSession } from "./jra-odds-fetch";
import type { OddsSnapshotSink } from "./odds-snapshot-repository";
import { MemoryJraOddsStageStore } from "./race-day-jra-odds";
import { JraOddsStage, linksMatch, type JraOddsPageFailure, type JraOddsStageCache } from "./race-day-jra-odds-stage";
import {
  comboPageOfCache,
  horsesOfSnapshot,
  ODDS_SNAPSHOT_FETCH_MAX_ATTEMPTS,
  ODDS_SNAPSHOT_FETCH_RETRY_DELAY_MS,
  ODDS_SNAPSHOT_SAVE_MAX_ATTEMPTS,
  ODDS_SNAPSHOT_SAVE_RETRY_DELAY_MS,
  oddsSnapshotSupersedeMs,
  parseOddsSnapshotPayload,
  widePageOfCache,
  type OddsSnapshotComboErr,
  type OddsSnapshotComboPage,
  type OddsSnapshotWidePage,
  type OddsSnapshotCombos,
  type OddsSnapshotLeadMin,
  type OddsSnapshotPayload,
  type OddsSnapshotReason,
  type OddsSnapshotStore,
  type OddsSnapshotTaskRow,
} from "./race-day-odds-snapshot";
import { errorMessage } from "./race-day-support";

/** 1 ステップの結果(`StepOutcome` の 1 種)。`ok` = 取れて D1 に保存した / `retry` = 取得か保存の再試行待ち / `failed` = 取れなかった・取らなかった(D1 に failed・skipped の行を保存した。保存を諦めた場合も)。`reason` は D1 に書いた固定の理由(`ok`・`retry` は null)。 */
export interface OddsSnapshotStepOutcome {
  readonly kind: "ran";
  readonly raceId: string;
  /** 時点(発走の何分前の予定か)。 */
  readonly leadMin: OddsSnapshotLeadMin;
  readonly mode: "odds-snapshot";
  readonly step: "record";
  readonly result: "ok" | "retry" | "failed";
  readonly reason: OddsSnapshotReason | null;
}

export interface OddsSnapshotStageDeps {
  /** 予定の表(本体も同じものを持つ: アラームの候補)。 */
  readonly store: OddsSnapshotStore;
  readonly now: () => number;
  /** 警告の出口(本体の `onWarn`)。 */
  readonly onWarn: (message: string) => void;
  /** D1 への保存口。 */
  readonly sink: OddsSnapshotSink;
  /** JRA のオッズの取得口(DO では馬場の取得口と間隔の部品を共有)。 */
  readonly fetcher: JraOddsFetcher;
  /** 取得キャッシュ(`fetch_cache`)。リンクの読み書きと、頁の JSON の置き場(発走前の分析・締切の再計算と同じキー `jra-odds:<raceId>:tanpuku`)。 */
  readonly cache: JraOddsStageCache;
  /** 固定の語のログ(所要時間・本数)。 */
  readonly onInfo?: (message: string) => void;
  /**
   * 保存と `markDone` が済んだあとの依頼(Issue #796。別の Worker への「計算を頼む口」。本番は `ModelHook.odds`)。発走の 10 分前・5 分前の記録が `ok` で保存できたときだけ、1 回呼ぶ。
   * 失敗は握る(投げても結果・行の状態・再試行に影響しない)。省略時は何もしない。
   */
  readonly onSaved?: (raceId: string, minutesBefore: 5 | 10) => Promise<void>;
  /**
   * 失敗の行の詳細(Issue #804)に付ける拠点(3 文字。取れていなければ null)。本番は DO が 1 日 1 回 `cdn-cgi/trace` から読んだ値で、
   * **「その日の最初の JRA の取得のときの拠点」**(その後に DO の場所が変わっても、その日のうちは同じ値)。省略時は付けない。
   */
  readonly colo?: () => string | null;
}

/** 1 回の取得で、単勝・複勝の頁(必須)の最後の失敗を受け取る入れ物(Issue #804。試行ごとに作り直す)。 */
interface FailureCapture {
  failure: JraOddsPageFailure | null;
}

/** 取得キャッシュの JSON から、馬番 → 馬の ID を読む(形が違えば空)。 */
function horseIdsOf(json: string): Record<number, string> {
  try {
    const ids = (JSON.parse(json) as { horseIds?: unknown }).horseIds;
    if (typeof ids !== "object" || ids === null) {
      return {};
    }
    return Object.fromEntries(Object.entries(ids).filter(([k, v]) => /^\d{1,2}$/.test(k) && typeof v === "string" && /^\d{10}$/.test(v))) as Record<number, string>;
  } catch {
    return {};
  }
}

export class OddsSnapshotStage {
  private readonly store: OddsSnapshotStore;
  private readonly now: () => number;
  private readonly onWarn: (message: string) => void;
  private readonly sink: OddsSnapshotSink;
  private readonly fetcher: JraOddsFetcher;
  private readonly cache: JraOddsStageCache;
  private readonly onInfo: ((message: string) => void) | undefined;
  private readonly colo: (() => string | null) | undefined;
  private readonly onSaved: ((raceId: string, minutesBefore: 5 | 10) => Promise<void>) | undefined;

  constructor(deps: OddsSnapshotStageDeps) {
    this.store = deps.store;
    this.now = deps.now;
    this.onWarn = deps.onWarn;
    this.sink = deps.sink;
    this.fetcher = deps.fetcher;
    this.cache = deps.cache;
    this.onInfo = deps.onInfo;
    this.colo = deps.colo;
    this.onSaved = deps.onSaved;
  }

  /**
   * 予定(10 分前・5 分前の 2 行)を積む(計画の確定の同期区間から呼ぶ。中央のレースごと)。発走を過ぎていれば積まない(false)。**失敗は握って警告にする**(計画の確定を止めない)。
   * 既にある行は変えない(確定の再実行・救済で巻き戻さない)。
   */
  register(raceId: string, kaisaiDate: string, startMs: number): boolean {
    try {
      return this.store.register({ raceId, kaisaiDate, startMs, now: this.now() });
    } catch (error) {
      this.onWarn(`発走前のオッズの記録の予定を積めませんでした(${raceId})。計画は続けます: ${redactSecrets(errorMessage(error)).slice(0, 200)}`);
      return false;
    }
  }

  /** 1 レースの 1 回ぶん。例外は投げない。 */
  async runStep(row: OddsSnapshotTaskRow): Promise<OddsSnapshotStepOutcome> {
    const raceId = row.race_id;
    const leadMin = row.lead_min;
    const now = this.now();
    this.store.markFired(raceId, leadMin, now);
    const outcome = (result: "ok" | "retry" | "failed", reason: OddsSnapshotReason | null): OddsSnapshotStepOutcome => ({ kind: "ran", raceId, leadMin, mode: "odds-snapshot", step: "record", result, reason });

    let payload = row.payload_json === null ? null : parseOddsSnapshotPayload(row.payload_json);
    if (payload === null) {
      const computed = await this.compute(row, now);
      if (computed.kind === "retry") {
        this.store.markFetchRetry(raceId, leadMin, computed.attempts, computed.nextTryAt);
        return outcome("retry", null);
      }
      payload = computed.payload;
      this.store.setAttempts(raceId, leadMin, payload.attempts);
      this.store.setPayload(raceId, leadMin, JSON.stringify(payload));
      if (payload.status !== "ok") {
        this.onWarn(`発走前のオッズを記録できませんでした(${raceId}。${leadMin} 分前): ${payload.status} ${payload.reason ?? ""}`);
      }
    }
    try {
      await this.sink.save(payload);
    } catch (error) {
      const saveAttempts = row.save_attempts + 1;
      if (saveAttempts >= ODDS_SNAPSHOT_SAVE_MAX_ATTEMPTS) {
        this.store.markAbandoned(raceId, leadMin, saveAttempts);
        this.onWarn(`発走前のオッズの保存を諦めました(${raceId}。${leadMin} 分前。試行 ${saveAttempts} 回): ${redactSecrets(errorMessage(error)).slice(0, 200)}`);
        return outcome("failed", payload.reason);
      }
      this.store.markSaveRetry(raceId, leadMin, saveAttempts, now + ODDS_SNAPSHOT_SAVE_RETRY_DELAY_MS);
      return outcome("retry", null);
    }
    this.store.markDone(raceId, leadMin);
    // 別の Worker への依頼(Issue #796)。保存と markDone の後。10 分前・5 分前の ok の記録だけ。失敗は結果に影響させない。
    if (this.onSaved !== undefined && payload.status === "ok" && (leadMin === 5 || leadMin === 10)) {
      try {
        await this.onSaved(raceId, leadMin);
      } catch {
        // 握る(依頼の口は投げない作りだが、念のため)。
      }
    }
    return payload.status === "ok" ? outcome("ok", null) : outcome("failed", payload.reason);
  }

  /** 結果を決める(取得、または行わない・失敗の判断)。 */
  private async compute(
    row: OddsSnapshotTaskRow,
    now: number,
  ): Promise<{ readonly kind: "payload"; readonly payload: OddsSnapshotPayload } | { readonly kind: "retry"; readonly attempts: number; readonly nextTryAt: number }> {
    const base = { raceId: row.race_id, leadMin: row.lead_min, kaisaiDate: row.kaisai_date, startMs: row.start_ms, dueMs: row.due_ms };
    const empty = { takenAtMs: now, officialDatetime: null, oddsStatus: null, horses: null, combos: null };
    // この時点の取得が意味を持つ最後の時刻(10 分前は 5 分前の時刻、5 分前は発走)以降に起きた(積んだあとの遅れ)。取りに行かない。
    const supersedeAt = oddsSnapshotSupersedeMs(row.start_ms, row.lead_min, row.kaisai_date);
    if (now >= supersedeAt) {
      return { kind: "payload", payload: { ...base, ...empty, status: "skipped", reason: "too-late", attempts: row.attempts } };
    }
    const attempts = row.attempts + 1;
    const startedAt = now;
    const capture: FailureCapture = { failure: null };
    const page = await this.fetchPage(row, startedAt, supersedeAt, capture);
    if (page !== null) {
      return { kind: "payload", payload: { ...base, ...page, status: "ok", reason: null, attempts } };
    }
    const failedAt = this.now();
    const retryAt = failedAt + ODDS_SNAPSHOT_FETCH_RETRY_DELAY_MS;
    if (attempts < ODDS_SNAPSHOT_FETCH_MAX_ATTEMPTS && retryAt < supersedeAt) {
      return { kind: "retry", attempts, nextTryAt: retryAt };
    }
    // 失敗の詳細は最後の試行のぶんだけ(取れなかった理由が、頁か開催選択のどちらか分からないときは unknown)。
    const failInfo = capture.failure?.failInfo;
    const failDetail = buildFailDetail({ page: capture.failure?.page ?? "tanpuku", kind: failInfo?.kind ?? "unknown", http: failInfo?.http ?? null, colo: this.colo?.() ?? null });
    return { kind: "payload", payload: { ...base, ...empty, takenAtMs: failedAt, status: "failed", reason: "fetch-failed", attempts, failDetail } };
  }

  /**
   * 頁を取って全頭の値を返す。取れなかった・読めなかったときは null(投げない)。
   * 単勝・複勝の頁(必須)を先に取り、取れたあとで馬連 → 枠連 → ワイド → 3連複の頁を 1 本ずつ取る(#751。組が少ない頁から先。組合せは任意: 失敗は頁ごとに {err} にして、単勝・複勝の記録は落とさない。組合せの再試行はしない)。
   * 単勝・複勝が取れなかったときは組合せには出ない(再試行の回に取り直す)。
   */
  private async fetchPage(
    row: OddsSnapshotTaskRow,
    startedAt: number,
    stopAt: number,
    capture: FailureCapture,
  ): Promise<{
    readonly takenAtMs: number;
    readonly officialDatetime: string | null;
    readonly oddsStatus: string;
    readonly horses: NonNullable<OddsSnapshotPayload["horses"]>;
    readonly combos: OddsSnapshotCombos | null;
  } | null> {
    try {
      // 5 頁で 1 つの session を使う(session の中の本数と間隔の数え方が、今までの 1 頁の取得と同じ連続になる)。
      let session: JraOddsSession | null = null;
      const fetcher: JraOddsFetcher = { open: () => (session ??= this.fetcher.open()) };
      const winPlace = await this.fetchWinPlace(fetcher, row, startedAt, stopAt, capture);
      if (winPlace === null) {
        return null;
      }
      // 組合せを取るのは 10・5 分前だけ。それ以外(前日の夜〈-1〉・当日の朝〈-2〉〈#787〉・発走の 2 分前〈#824〉)は単勝・複勝だけ(combos_json は NULL)。
      // 時点が増えても、組合せに出ない側に倒れるよう「取る側」を列挙する。
      if (row.lead_min !== 10 && row.lead_min !== 5) {
        return { ...winPlace, combos: null };
      }
      // 小さい頁から(時間切れや失敗のときに、手前の頁が残るように)。どの頁の失敗も、ほかの頁と単勝・複勝を落とさない。
      const umaren = await this.fetchComboPage(fetcher, row, "umaren", startedAt, stopAt);
      const wakuren = await this.fetchComboPage(fetcher, row, "wakuren", startedAt, stopAt);
      const wide = await this.fetchWidePage(fetcher, row, startedAt, stopAt);
      const sanrenpuku = await this.fetchComboPage(fetcher, row, "sanrenpuku", startedAt, stopAt);
      // 馬単は 10 分前・5 分前の両方、三連単は 5 分前だけ(#794。ユーザー決定。D1 の増えを抑える)。三連単は最後の頁(頁が大きく、メモリのピークを最後に回す)。
      const umatan = await this.fetchComboPage(fetcher, row, "umatan", startedAt, stopAt);
      if (row.lead_min !== 5) {
        return { ...winPlace, combos: { umaren, wakuren, wide, sanrenpuku, umatan } };
      }
      const sanrentan = await this.fetchComboPage(fetcher, row, "sanrentan", startedAt, stopAt);
      return { ...winPlace, combos: { umaren, wakuren, wide, sanrenpuku, umatan, sanrentan } };
    } catch {
      return null; // 文面は残さない(URL・cname が入りうる)
    }
  }

  /** 1 頁だけを取る段(取得キャッシュに JSON を置く)。呼び出しごとに新しい進み具合(締切の再計算と同じ部品)。 */
  private async runPage(
    fetcher: JraOddsFetcher,
    row: OddsSnapshotTaskRow,
    page: "tanpuku" | "umaren" | "wakuren" | "wide" | "sanrenpuku" | "umatan" | "sanrentan",
    stopAt: number,
    onWarn: (message: string) => void,
    onPageFailure?: (failure: JraOddsPageFailure) => void,
  ): Promise<void> {
    const stage = new JraOddsStage({
      store: new MemoryJraOddsStageStore([page]),
      fetcher,
      cache: this.cache,
      now: this.now,
      onWarn,
      onInfo: this.onInfo,
      onPageFailure,
    });
    await stage.run(row.race_id, 0, row.kaisai_date, { stopAt });
  }

  private async fetchWinPlace(
    fetcher: JraOddsFetcher,
    row: OddsSnapshotTaskRow,
    startedAt: number,
    stopAt: number,
    capture: FailureCapture,
  ): Promise<{ readonly takenAtMs: number; readonly officialDatetime: string | null; readonly oddsStatus: string; readonly horses: NonNullable<OddsSnapshotPayload["horses"]> } | null> {
    await this.runPage(fetcher, row, "tanpuku", stopAt, this.onWarn, (failure) => {
      capture.failure = failure; // 最後の失敗が残る(たどり直しの後の失敗など)
    });
    const entry = this.cache.get(jraOddsCacheKey(row.race_id, "tanpuku"));
    if (entry === undefined || entry.fetchedAt < startedAt) {
      return null; // 取れていない(古い JSON は、取れなかった記録の代わりに使わない)
    }
    const snapshot = await createJraOddsOverride({ cache: this.cache, raceId: row.race_id, oddsSince: startedAt }).winPlace!();
    if (snapshot === null || Object.keys(snapshot.win).length === 0) {
      return null;
    }
    return { takenAtMs: entry.fetchedAt, officialDatetime: snapshot.officialDatetime, oddsStatus: snapshot.oddsStatus, horses: horsesOfSnapshot(snapshot, horseIdsOf(entry.value)) };
  }

  /**
   * 組合せの 1 頁。取れなければ {err}(投げない)。理由は固定の語だけ(段が構造化して渡す失敗の語から、読み取りの失敗だけを引き継ぎ、それ以外は fetch-failed)。
   * `read` は取得キャッシュの JSON から頁を作る関数(馬連・枠連・3連複は下限だけの単一値、ワイドは幅)。
   */
  private async fetchPageWith<P extends object>(
    fetcher: JraOddsFetcher,
    row: OddsSnapshotTaskRow,
    page: "umaren" | "wakuren" | "wide" | "sanrenpuku" | "umatan" | "sanrentan",
    startedAt: number,
    stopAt: number,
    read: (json: string, fetchedAt: number) => P | null,
  ): Promise<P | { readonly err: OddsSnapshotComboErr }> {
    let err: OddsSnapshotComboErr = "fetch-failed";
    try {
      if (this.isNotSold(row, page)) {
        return { err: "not-sold" }; // 発売の無い券種(枠連が無いレースなど。Issue #817)。JRA に取りに行かない
      }
      await this.runPage(fetcher, row, page, stopAt, this.onWarn, (failure) => {
        // 段が渡す失敗の語(構造化)から、読み取りの失敗だけを引き継ぐ。警告の文面は読まない(#756)。それ以外は fetch-failed のまま。
        if (failure.kind === "parse-failed" && (failure.word === "unavailable" || failure.word === "parse-error")) {
          err = failure.word;
        }
      });
      const entry = this.cache.get(jraOddsCacheKey(row.race_id, page));
      if (entry === undefined || entry.fetchedAt < startedAt) {
        return { err }; // 取れていない(古い JSON は使わない)
      }
      return read(entry.value, entry.fetchedAt) ?? { err: "parse-error" };
    } catch {
      return { err: "fetch-failed" };
    }
  }

  /**
   * そのレースの式別の頁に発売が無いか(単勝・複勝の段が取得キャッシュに置いたレース選択のリンクに、その式別の cname が無い)。
   * リンクが読めない・別のレースのものなら false(取りに行く。取れなければ fetch-failed のまま)。
   */
  private isNotSold(row: OddsSnapshotTaskRow, page: "umaren" | "wakuren" | "wide" | "sanrenpuku" | "umatan" | "sanrentan"): boolean {
    try {
      const entry = this.cache.get(jraLinksCacheKey(row.race_id));
      const parsed: unknown = entry === undefined ? null : JSON.parse(entry.value);
      return linksMatch(parsed, row.race_id, row.kaisai_date) && parsed.cnames[page] === undefined;
    } catch {
      return false;
    }
  }

  private fetchComboPage(fetcher: JraOddsFetcher, row: OddsSnapshotTaskRow, page: "umaren" | "wakuren" | "sanrenpuku" | "umatan" | "sanrentan", startedAt: number, stopAt: number): Promise<OddsSnapshotComboPage> {
    return this.fetchPageWith(fetcher, row, page, startedAt, stopAt, comboPageOfCache) as Promise<OddsSnapshotComboPage>;
  }

  private fetchWidePage(fetcher: JraOddsFetcher, row: OddsSnapshotTaskRow, startedAt: number, stopAt: number): Promise<OddsSnapshotWidePage> {
    return this.fetchPageWith(fetcher, row, "wide", startedAt, stopAt, widePageOfCache) as Promise<OddsSnapshotWidePage>;
  }
}
