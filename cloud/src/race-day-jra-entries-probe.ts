/**
 * 日単位の DO(`RaceDayCore`)の、**JRA の出馬表の前夜の試し読み**(Issue #874)。開催日の前夜に、翌日の出馬表を 1 レース分だけ今の道具(開催の選択 → レースの選択 → 詳細)で取り、読めるかを確かめる。
 * 読めなければ、その時点で Discord に知らせる材料を積む(失敗の語と、どの本で失敗したか)。朝の本番の取得(`race-day-jra-entries.ts`)が失敗する日を、前夜のうちに知るため(#872 では 12/12・12/13 が全場で失敗していたのに、誰も気づかなかった)。
 * **純ロジック**: `cloudflare:workers`・`fetch`・D1 を import しない(取得口・試しの記録の先・通知の口は注入)。URL はここには来ない(取得口の中だけ)。
 *
 * ## 何も保存しない
 * 出馬表・`horse_profiles` などは書かない(`saveRaces` は呼ばない。静的ガード `cloud/test/jra-entries-isolation.test.ts` が固定)。残すのは、試しの記録(`jra_entry_fetches` に場コード
 * {@link JRA_ENTRIES_PROBE_VENUE} = `99`。本物の場ではない)と、DO の meta の状態だけ。
 *
 * ## いつ動くか({@link JraEntriesProbeStage.dueAtMs})
 * 取得口・試しの記録の先・**通知の口**があり、開催日が固定されて計画が確定し、中央の一覧が 1 件以上ある日(= 翌日が JRA の開催日)。
 * 窓は**開催日の前日 21:00 JST から開催日の 00:00 JST の手前まで**(cron が翌日の計画を依頼する時刻から。深夜の通知を避ける)。確定が 00:00 を過ぎたら、その夜は試さない(朝の通知に任せる)。
 * `RaceDayCore.runNextStep` での順序は、朝の出馬表の取得の次(同じ最低の優先度。タスクが無く計画の段が終わっているときだけ)。
 * 通知が無効(webhook なし)なら、試す意味が無いので動かない(JRA にも出ない)。
 *
 * ## 1 回の試し = JRA への 3 本
 * 開催の選択(1)→ 計画の場と開催の選択の交わりの先頭の場のレースの選択(1)→ その R の先頭(R1)の詳細(1)。詳細が読めた(馬が 1 頭以上・日付・場・R が合う)なら成功。
 * 本の間隔(1.5 秒)は取得口の session が守る。前夜のページは馬番確定前の形(`drl00`)なので、当日の朝にだけ変わる形の違いは拾えないことがある(朝の段の通知が拾う)。
 *
 * ## 失敗の扱い({@link classifyJraFailure})
 * 構造的(`shape-mismatch` `race-mismatch` `param-error` `too-large` `http-4xx` ほか)は、取り直しても同じなので、すぐ知らせて止める。
 * 一時的(`timeout` `network` `redirect` `http-5xx` `no-venues`)は、{@link JRA_PROBE_RETRY_MS} 後に取り直し、{@link JRA_PROBE_MAX_ATTEMPTS} 回で使い切ったら知らせる
 * (次の取り直しが窓の外になるなら、その時点で知らせる)。通知は 1 日に高々 1 通(通知の表のキーが主キー。`putReady` は 2 回目を無視する)。
 *
 * ## 二重に試さない
 * JRA に出る**前に**、D1 の `jra_entry_fetches` に (開催日, 99, 試行番号) を `claim` し、続けて試行の回数を DO の meta に**同期で**書く。結果が何であっても、同じ試行は再試行しない。
 * 試みの記録(D1)が失敗したら JRA には出ず、試行を 1 回使って取り直す(使い切っても JRA の失敗ではないので、通知は積まず警告だけ)。
 * {@link JraEntriesProbeStage.run} は例外を投げない。警告は固定の文と分類だけ(例外の文面・URL・応答の本文は出さない)。
 */
import { startTimeEpochMs } from "./pre-race-time";
import type { SqlLike } from "./sql-like";
import type { JraEntriesFetcher, JraEntriesSession } from "./jra-entries-fetch";
import type { JraEntriesFinish, JraEntriesStoreLike } from "./jra-entries-repository";
import { buildJraEntriesFailureEmbed } from "./notify-embeds";
import { classifyJraFailure, sanitizeJraFailureWord, type JraFailureNotifier, type JraFailureStep } from "./jra-entries-failure";
import { JRA_ENTRIES_PROBE_VENUE, type JraEntriesFacts } from "./race-day-jra-entries";

/** 窓の始まり: 開催日の 00:00 JST の、この時間前(= 前日 21:00 JST)。 */
export const JRA_PROBE_START_BEFORE_MS = 3 * 60 * 60_000;
/** 一時的な失敗の取り直しの間隔。 */
export const JRA_PROBE_RETRY_MS = 20 * 60_000;
/** 1 夜の試しの上限。 */
export const JRA_PROBE_MAX_ATTEMPTS = 3;
/** 通知の表のキー。 */
export const JRA_PROBE_NOTIFY_KEY = "jra-entries-probe";
/** DO の meta のキー: 試行の回数・次に動ける時刻・済んだ印(JSON)。 */
export const JRA_PROBE_META_STATE = "jra_probe_state";

export interface JraProbeStageDeps {
  readonly sql: SqlLike;
  readonly now: () => number;
  /** 取得口(本番は常にある)。 */
  readonly fetcher: JraEntriesFetcher | undefined;
  /** 試しの記録の先(`claim`・`finish` だけを使う。`saveRaces` は呼ばない)。 */
  readonly store: JraEntriesStoreLike | undefined;
  /** 通知の材料を積む口。webhook が無効なら undefined(段は動かない)。 */
  readonly notify: JraFailureNotifier | undefined;
  readonly onWarn: (message: string) => void;
  readonly onInfo?: (message: string) => void;
  readonly facts: () => JraEntriesFacts;
}

/** 前夜の試しの結果(`StepOutcome` の 1 種)。`raceId` は開催日。`ok` は読めた、`failed` は読めなかった(取り直し・通知は段が決める)、`retry` は動けない・試みの記録の失敗。 */
export interface JraProbeStepOutcome {
  readonly kind: "ran";
  readonly raceId: string;
  readonly mode: "jra-entries-probe";
  readonly step: "probe";
  readonly result: "ok" | "retry" | "failed";
}

interface ProbeState {
  attempts: number;
  /** 次に動ける時刻(エポックミリ秒)。 */
  nextAt: number;
  /** もう動かない(読めた・知らせた・使い切った)。 */
  done: boolean;
}

const freshState = (): ProbeState => ({ attempts: 0, nextAt: 0, done: false });

function parseState(text: string | null): ProbeState | null {
  if (text === null) {
    return null;
  }
  try {
    const o: unknown = JSON.parse(text);
    if (typeof o !== "object" || o === null) {
      return null;
    }
    const r = o as Record<string, unknown>;
    return typeof r["attempts"] === "number" && typeof r["nextAt"] === "number" && typeof r["done"] === "boolean" ? { attempts: r["attempts"], nextAt: r["nextAt"], done: r["done"] } : null;
  } catch {
    return null;
  }
}

/** 試しの結果。失敗は、どの本でどの語か(場は分かっていれば)。 */
type ProbeResult = { readonly ok: true; readonly requests: number } | { readonly ok: false; readonly step: JraFailureStep; readonly word: string; readonly venue?: string; readonly requests: number };

export class JraEntriesProbeStage {
  private inFlight = false;

  constructor(private readonly deps: JraProbeStageDeps) {}

  private metaGet(key: string): string | null {
    const rows = this.deps.sql.exec("SELECT value FROM race_day_meta WHERE key = ?", key).toArray() as { value: string }[];
    return rows[0]?.value ?? null;
  }

  private metaSet(key: string, value: string): void {
    this.deps.sql.exec("INSERT INTO race_day_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  private load(): ProbeState {
    return parseState(this.metaGet(JRA_PROBE_META_STATE)) ?? freshState();
  }

  private save(state: ProbeState): void {
    this.metaSet(JRA_PROBE_META_STATE, JSON.stringify(state));
  }

  /** 窓: [開催日の前日 21:00, 開催日の 00:00)。 */
  private window(date: string): { readonly start: number; readonly end: number } {
    const end = startTimeEpochMs(date, "00:00");
    return { start: end - JRA_PROBE_START_BEFORE_MS, end };
  }

  /** 次の試しの期限(アラームの候補。エポックミリ秒)。動けない構成・状態なら null。窓の前は窓の始まり(過去は now として扱うのは呼び出し側)。 */
  dueAtMs(): number | null {
    const { fetcher, store, notify } = this.deps;
    if (fetcher === undefined || store === undefined || notify === undefined) {
      return null;
    }
    const facts = this.deps.facts();
    if (facts.kaisaiDate === null || !facts.planFinalized || !facts.centralListed) {
      return null;
    }
    const state = this.load();
    if (state.done) {
      return null;
    }
    const { start, end } = this.window(facts.kaisaiDate);
    if (this.deps.now() >= end) {
      return null;
    }
    const due = Math.max(start, state.nextAt);
    return due >= end ? null : due;
  }

  /** いま動けるか: 実行中でなく、期限が来ている。 */
  runnable(): boolean {
    if (this.inFlight) {
      return false;
    }
    const due = this.dueAtMs();
    return due !== null && this.deps.now() >= due;
  }

  /** 1 回の試しを行う。動けないときは何もしない(`retry`)。**例外を投げない。** 手順は冒頭。 */
  async run(): Promise<JraProbeStepOutcome> {
    const date = this.deps.facts().kaisaiDate ?? "";
    const outcome = (result: JraProbeStepOutcome["result"]): JraProbeStepOutcome => ({ kind: "ran", raceId: date, mode: "jra-entries-probe", step: "probe", result });
    if (!this.runnable()) {
      return outcome("retry");
    }
    this.inFlight = true;
    try {
      return outcome(await this.runOnce(date));
    } catch {
      this.deps.onWarn("JRA の出馬表の前夜の試し読み: 想定外の失敗が起きたため、この回は中止しました(分類: other)");
      try {
        const state = this.load();
        state.nextAt = this.deps.now() + JRA_PROBE_RETRY_MS;
        this.save(state);
      } catch {
        // meta も書けないときは何もしない(例外は投げない)
      }
      return outcome("failed");
    } finally {
      this.inFlight = false;
    }
  }

  private async runOnce(date: string): Promise<JraProbeStepOutcome["result"]> {
    const { store, fetcher } = this.deps;
    const state = this.load();
    const startedAt = this.deps.now();
    const attempt = state.attempts + 1;
    const exhausted = attempt >= JRA_PROBE_MAX_ATTEMPTS;

    // 1. 試みを先に記録する(D1)。ここまでは JRA に何も送っていない。
    let claim: "claimed" | "exists" | "done";
    try {
      claim = await (store as JraEntriesStoreLike).claim(date, JRA_ENTRIES_PROBE_VENUE, attempt, startedAt);
    } catch {
      state.attempts = attempt;
      state.nextAt = this.deps.now() + JRA_PROBE_RETRY_MS;
      state.done = exhausted;
      this.save(state);
      this.deps.onWarn(`JRA の出馬表の前夜の試し読み: 試みの記録(D1)に失敗しました(試行=${attempt}。JRA には送っていません。${exhausted ? "試行を使い切ったため、これ以上取り直しません" : `${JRA_PROBE_RETRY_MS / 60_000} 分後に取り直します`})`);
      return "retry";
    }

    // 2. DO の印を、同期で、JRA に出る前に書く。
    state.attempts = attempt;
    state.nextAt = startedAt + JRA_PROBE_RETRY_MS;
    if (claim === "done") {
      state.done = true;
      this.save(state);
      return "ok";
    }
    if (claim === "exists") {
      state.done = exhausted;
      this.save(state);
      this.deps.onWarn(`JRA の出馬表の前夜の試し読み: この試みは既に行われています(試行=${attempt}。JRA には送っていません)`);
      return "failed";
    }
    this.save(state);

    // 3. 試す。取得口は投げない契約だが、どんな例外でも分類だけを残す。
    let result: ProbeResult;
    let requests = 0;
    try {
      const session = (fetcher as JraEntriesFetcher).open();
      result = await this.probe(session, date);
      requests = session.requestCount;
    } catch {
      result = { ok: false, step: "venues", word: "other", requests: 0 };
    }

    // 4. 結果の記録。失敗しても続ける。
    const finish: JraEntriesFinish = {
      finishedAt: this.deps.now(),
      result: result.ok ? "ok" : result.word,
      racesTotal: 1,
      racesSaved: 0,
      horsesSkipped: 0,
      requests,
      elapsedMs: Math.max(0, this.deps.now() - startedAt),
      complete: result.ok,
    };
    try {
      await (store as JraEntriesStoreLike).finish(date, JRA_ENTRIES_PROBE_VENUE, attempt, finish);
    } catch {
      this.deps.onWarn(`JRA の出馬表の前夜の試し読み: 結果(${finish.result})を D1 に記録できませんでした(試行=${attempt})`);
    }
    this.deps.onInfo?.(`JRA の出馬表の前夜の試し読み: 試行=${attempt} 結果=${finish.result} 本数=${requests} 所要=${finish.elapsedMs}ms`);
    if (result.ok) {
      state.done = true;
      this.save(state);
      return "ok";
    }

    // 5. 失敗: 構造的ならすぐ、一時的なら使い切るか次の取り直しが窓の外になるときに知らせる。
    const word = sanitizeJraFailureWord(result.word);
    const nextAt = this.deps.now() + JRA_PROBE_RETRY_MS;
    const final = classifyJraFailure(word) === "structural" || exhausted || nextAt >= this.window(date).end;
    state.nextAt = nextAt;
    state.done = final;
    this.save(state);
    this.deps.onWarn(`JRA の出馬表の前夜の試し読み: 読めませんでした(試行=${attempt} 本=${result.step} 分類: ${word}。${final ? "これ以上取り直しません" : `${JRA_PROBE_RETRY_MS / 60_000} 分後に取り直します`})`);
    if (final) {
      this.notifyFailure(date, { step: result.step, word, ...(result.venue === undefined ? {} : { venue: result.venue }) });
    }
    return "failed";
  }

  /** 通知の材料を積む(例外は握る。1 日 1 通は通知の表のキーが守る)。 */
  private notifyFailure(date: string, item: { readonly step: JraFailureStep; readonly word: string; readonly venue?: string }): void {
    try {
      const embed = buildJraEntriesFailureEmbed({ kaisaiDate: date, phase: "eve", items: [item] });
      (this.deps.notify as JraFailureNotifier).putReady(JRA_PROBE_NOTIFY_KEY, JSON.stringify(embed), this.deps.now());
    } catch {
      this.deps.onWarn("JRA の出馬表の前夜の試し読み: 通知の材料を積めませんでした");
    }
  }

  /** 3 本: 開催の選択 → 先頭の場のレースの選択 → その先頭のレースの詳細。 */
  private async probe(session: JraEntriesSession, date: string): Promise<ProbeResult> {
    const facts = this.deps.facts();
    const venues = await session.listVenues(date);
    if (venues.status !== "ok") {
      return { ok: false, step: "venues", word: venues.status, requests: session.requestCount };
    }
    const wanted = venues.value.filter((v) => v.venueCode !== JRA_ENTRIES_PROBE_VENUE && v.venueCode !== "00").filter((v) => facts.venueCodes.length === 0 || facts.venueCodes.includes(v.venueCode));
    const pick = wanted[0];
    if (pick === undefined) {
      return { ok: false, step: "venues", word: "no-venues", requests: session.requestCount };
    }
    const races = await session.listRaces(pick.drlCname, date, pick.venueCode);
    if (races.status !== "ok") {
      return { ok: false, step: "races", word: races.status, venue: pick.venueCode, requests: session.requestCount };
    }
    const detail = await session.fetchRace(races.value[0]!);
    if (detail.status !== "ok") {
      return { ok: false, step: "race", word: detail.status, venue: pick.venueCode, requests: session.requestCount };
    }
    return { ok: true, requests: session.requestCount };
  }
}
