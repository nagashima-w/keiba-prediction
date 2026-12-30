/**
 * 日単位の Durable Object `RaceDay`(SQLite バックエンド。`idFromName(kaisaiDate)`。Issue #177〈#164-b〉)。
 *
 * ロジックは `RaceDayCore`(純ロジック。Node でテストできる)にあり、ここは本物の `ctx.storage.sql`・時計・`setAlarm`・ゲート(`NetkeibaGate` の RPC)を
 * 配線するだけの薄いラッパ(`cloudflare:workers` を持つため、テストでは import できない)。
 *
 * 呼び出す入口は、手動の `POST /api/analyses/run`(#180)と、cron の `scheduled`(#206。`requestPlan`)、結果の取り込みの依頼(#208。`requestResultImport`。cron の `scheduled` と手動の `POST /api/results/import` が `dispatchResultImports` 経由で呼ぶ)。この DO は `worker.ts` から export される(wrangler が binding のクラスを要求する)。
 * **朝のタスクは、分析の結果(prior)を D1・R2 に書かない**(DO のストレージにだけ置く)。朝のタスクが D1 に触れるのは、設定の読み出し(#218)・
 * 騎手の成績の保存先 `jockey_results`(#226)・調教師の成績の保存先 `trainer_results`(#354)・各馬の戦績の蓄積 `horse_runs`(#256 段階A)だけで、R2 には触れない。分析履歴(D1 の要約と R2 の詳細)を保存するのは
 * 発走前の分析(`pre_race`。#178)だけ。結果の取り込み(#208)は D1 に結果を保存する(`D1ResultStore`。取得は gate 経由・キャッシュなし)。
 *
 * クラス名は migration(wrangler.toml の `new_sqlite_classes`。タグ v2)に固定される。
 */
import { doStub, type DoGetOptions } from "./do-stub";
import { DurableObject } from "cloudflare:workers";
import { D1AnalysisStore, type AnalysisBucket, type AnalysisDb } from "./analysis-repository";
import { createAnalysisSink } from "./analysis-sink";
import { D1BabaStore } from "./baba-repository";
import { D1JockeyNamesStore } from "./jockey-names-repository";
import { D1KaisaiDaysStore } from "./kaisai-days-repository";
import { D1TrainerNamesStore } from "./trainer-names-repository";
import { createNarOddsFetcher, isNarOddsDisabled } from "./nar-odds-fetch";
import { D1OddsSnapshotStore } from "./odds-snapshot-repository";
import { createJraEntriesFetcher } from "./jra-entries-fetch";
import { fetchTraceColo } from "./jra-colo";
import { JRA_FETCH_PROXY_NAME, resolveJraFetch, type ProxyStubLike } from "./jra-fetch-proxy-core";
import { createJraFetchers } from "./jra-fetchers";
import { isJraOddsDisabled } from "./race-day-jra-odds";
import { D1JraEntriesStore } from "./jra-entries-repository";
import { createCloudLlm } from "./llm-sender";
import { createDiscordNotifier, webhookStatus } from "./notify-send";
import { resolveAppBaseUrl } from "./notify-link";
import { withPutTimeout } from "./bucket-timeout";
import { createModelHook } from "./model-hook";
import type { GateStatus } from "./gate-core";
import type { GateLike } from "./gate-fetch";
import { RaceDayCore, type AutoRunResults, type Board, type NotificationRecord, type MorningPrior, type PlanProgress, type RaceListResult, type RaceListVenue, type RequestPlanResult, type RequestResultImportResult, type ResultImportProgress, type ScheduleInput, type ScheduleManyInput, type ScheduleManyResult, type ScheduleResult } from "./race-day-core";
import { DAILY_REPORT_NAME, isRequestSettled, type RequestReportResult } from "./daily-report-core";
import { createPersonStatsStores } from "./person-year-stats-store";
import { D1HorseRunsStore } from "./horse-runs-repository";
import { D1RaceConditionsStore } from "./race-conditions-repository";
import { D1RaceEntriesStore } from "./race-entries-repository";
import { D1ResultStore } from "./result-repository";
import { getTargetsLedgerWire, type TargetsLedgerWire } from "./targets-ledger";
import { D1TargetsStore } from "./targets-repository";
import { loadSettings } from "./settings";

/** netkeiba への取得の出口(NetkeibaGate)の固定名。handler.ts の GATE_NAME と同じ(全取得をこの1つのインスタンスに通す)。 */
const GATE_NAME = "gate";

/** R2 の put の上限時間(ミリ秒)。超えたら例外にして、ストアが再試行する(Issue #178)。 */
export const R2_PUT_TIMEOUT_MS = 15_000;

/**
 * RaceDay が使う binding。NetkeibaGate の名前空間(取得)と、**発走前の分析(`pre_race`)の保存先・設定の D1・R2**(Issue #178)。
 * 朝のタスクは、この保存先(分析履歴の D1・R2)を呼ばない(`RaceDayCore` が朝のタスクでは `save` を呼ばない)。朝のタスクが D1 に触れるのは、設定の読み出し・騎手の成績・調教師の成績・各馬の戦績だけ(上の冒頭の説明)。
 */
export interface RaceDayEnv {
  /** 中央の騎手・調教師の年度別成績を自前の集計から読むか(Issue #729 段階 B)。文字列 "1" のときだけ。 */
  PERSON_YEAR_READ_ENABLED?: string;
  DB: AnalysisDb & Pick<D1Database, "prepare">;
  ANALYSIS_DETAIL: AnalysisBucket;
  /**
   * 発走前の分析の LLM の API キー(Worker の secret。**ユーザーがダッシュボードまたは wrangler で登録する**。値はリポジトリ・チャットに書かない)。
   * 未登録・空白だけなら、LLM を使わず統計のみで保存し、理由を残す(Issue #194)。
   */
  ANTHROPIC_API_KEY?: string;
  /**
   * 通知(Discord。Issue #205)の Webhook URL(Worker の secret。**ユーザーがダッシュボードまたは wrangler で登録する**。値はリポジトリ・チャットに書かない)。
   * 未登録・形式不正なら通知の仕組み全体を無効にする(材料も行も積まず、通知のためのアラームも張らない)。URL は `createDiscordNotifier` のクロージャの中にだけあり、`RaceDayCore` には渡らない。
   */
  DISCORD_WEBHOOK_URL?: string;
  /**
   * 通知のタイトルのリンク(分析画面)の基点(Issue #230。Worker の secret。**ユーザーがダッシュボードまたは wrangler で登録する**。サイトの URL はリポジトリ・チャットに書かない)。
   * https のオリジンだけ有効。未登録・形式不正ならリンクを付けない(通知は送る)。検証済みの値だけを `RaceDayCore` に渡し、材料(`payload_json`)には入れない(送信の直前に足す)。値はログに出さない。
   */
  APP_BASE_URL?: string;
  /**
   * 中央の発走前の分析で JRA のオッズを使うか(Worker の var。Issue #675。`wrangler.toml` の [vars])。**文字列 `"0"` だけ**が無効(未設定・それ以外は使う)。
   * 無効のときは JRA に出ず、計算も netkeiba のオッズだけを使う(今までと同じ動き。D1 の取得元の記録も付かない)。判定は {@link isJraOddsDisabled}。
   */
  JRA_ODDS_ENABLED?: string;
  /**
   * 地方の発走前の単勝・複勝のオッズを、地方競馬情報サイトの当日ファイルから記録するか(Worker の var。Issue #919。`wrangler.toml` の [vars])。**文字列 `"0"` だけ**が無効。判定は {@link isNarOddsDisabled}。
   */
  NAR_ODDS_ENABLED?: string;
  /**
   * JRA への取得(馬場・発走前のオッズ・拠点の確認)を中継の DO(`JRA_FETCH_PROXY`)経由にするか(Worker の var。Issue #815。`wrangler.toml` の [vars])。**文字列 `"1"` のときだけ**中継を使う。
   * 未設定・`"0"`・それ以外は今までどおり直接 fetch する。`"1"` でも binding が無い構成では直接 fetch する(警告 1 行)。判定は {@link isJraFetchViaProxy}。
   */
  JRA_FETCH_VIA_PROXY?: string;
  /** JRA への取得の中継の DO(`JraFetchProxy`。Issue #815)。単一インスタンス(固定名 `JRA_FETCH_PROXY_NAME`)。 */
  JRA_FETCH_PROXY?: {
    idFromName(name: string): any;
    get(id: any, options?: DoGetOptions): ProxyStubLike;
  };
  /**
   * 別の Worker(service binding。Issue #796)。分析・オッズの記録を保存した後に、計算を頼む(`createModelHook`。応答は見ない。失敗は警告 1 行で握る)。
   * **無い構成では何もしない**。wrangler.toml にはまだ足していない(相手の Worker が先にデプロイされてから別に足す)。
   */
  MODEL?: Fetcher;
  NETKEIBA_GATE: {
    idFromName(name: string): any;
    get(id: any, options?: DoGetOptions): Required<GateLike> & { status(): Promise<GateStatus> };
  };
  /**
   * 日報の DO(`DailyReportDO`。Issue #235)。その日が静かになったとき(`isDayQuiet`)、`RaceDayCore` が `requestReport` を 1 回呼ぶ。無い構成(binding の設定漏れ)では依頼しない。
   * 日報の DO は単一インスタンス(固定名 `main`)。
   */
  DAILY_REPORT?: {
    idFromName(name: string): any;
    get(id: any, options?: DoGetOptions): { requestReport(input: { readonly kaisaiDate: string; readonly mode: "auto" }): Promise<RequestReportResult> };
  };
}


export class RaceDay extends DurableObject<RaceDayEnv> {
  private readonly core: RaceDayCore;

  constructor(ctx: DurableObjectState, env: RaceDayEnv) {
    super(ctx, env);
    const gate = doStub(env.NETKEIBA_GATE, GATE_NAME);
    if (webhookStatus(env.DISCORD_WEBHOOK_URL) === "invalid") {
      console.warn("DISCORD_WEBHOOK_URL の形式が Discord の Webhook ではないため、通知は送りません(値は出しません)");
    }
    const appBase = resolveAppBaseUrl(env.APP_BASE_URL);
    if (appBase.status === "invalid") {
      console.warn("APP_BASE_URL の形式が https のオリジン(パス・クエリ・認証情報なし)ではないため、通知にリンクは付けません(値は出しません)");
    }
    // 日報の作成の依頼(Issue #235)。その日が静かになったとき、`RaceDayCore` が 1 回だけ呼ぶ。作成済み・進行中は日報の DO が断る(それも完了として扱う)。
    const reportNamespace = env.DAILY_REPORT;
    const requestReport =
      reportNamespace === undefined
        ? undefined
        : async (kaisaiDate: string): Promise<void> => {
            const result = await doStub(reportNamespace, DAILY_REPORT_NAME).requestReport({ kaisaiDate, mode: "auto" });
            // 受理・作成済み・進行中・古すぎる日(too-old)は完了として扱う。日付が不正・未来のとき(日付の食い違い)だけは失敗として扱う(依頼済みにしない)。
            if (!isRequestSettled(result)) {
              throw new Error("日報の依頼が断られました");
            }
          };
    // JRA の取得口(馬場・オッズ)。同じ間隔の部品を共有する(Issue #680)。var JRA_ODDS_ENABLED が "0" のときはオッズを渡さない(今までの動き)。
    // 開催日の DO の JRA への取得(馬場・オッズ・拠点の確認)の fetch。var JRA_FETCH_VIA_PROXY が "1" なら、アジア太平洋の中継の DO 経由(Issue #815)。間隔・タイムアウト・分類はここ(開催日の DO)で動く。
    const jraFetch = resolveJraFetch({
      viaProxyVar: env.JRA_FETCH_VIA_PROXY,
      namespace: env.JRA_FETCH_PROXY,
      makeStub: (ns) => doStub(ns, JRA_FETCH_PROXY_NAME),
      direct: (target, init) => fetch(target, init),
      warn: (message) => console.warn(message),
    }).fetch;
    const jraFetchers = createJraFetchers({ oddsEnabled: !isJraOddsDisabled(env.JRA_ODDS_ENABLED), fetch: jraFetch });
    // 地方の当日オッズファイルの取得(Issue #919)。keiba.go.jp に直接出る(netkeiba の窓口も、JRA の中継も通さない)。URL と User-Agent は取得口の中にだけある。
    const narOddsStore = isNarOddsDisabled(env.NAR_ODDS_ENABLED) ? undefined : new D1OddsSnapshotStore({ db: env.DB });
    const modelHook = createModelHook(env.MODEL, (message) => console.warn(message));
    this.core = new RaceDayCore({
      sql: ctx.storage.sql,
      now: () => Date.now(),
      gate: { fetchRaw: (url) => gate.fetchRaw(url), postRaw: (request) => gate.postRaw(request) },
      setAlarm: (at) => ctx.storage.setAlarm(at),
      onWarn: (message) => console.warn(message),
      // 発走前の分析の保存先(D1 の要約 + R2 の詳細。R2 の put には上限時間を掛ける)と、設定(D1 の1行)。
      sink: createAnalysisSink(new D1AnalysisStore({ db: env.DB, bucket: withPutTimeout(env.ANALYSIS_DETAIL, R2_PUT_TIMEOUT_MS) })),
      // 発走前の分析の LLM(Issue #194)。キーが未登録なら undefined(LLM なしで保存し、理由を残す)。朝のタスクでは使わない。
      llm: createCloudLlm(env.ANTHROPIC_API_KEY),
      // 通知(Issue #205)。Webhook が未登録・形式不正なら undefined(通知は無効)。
      notifier: createDiscordNotifier(env.DISCORD_WEBHOOK_URL),
      // 通知のリンクの基点(Issue #230)。検証済みのオリジンだけを渡す(未登録・形式不正は undefined = リンクなしで通知する)。
      appBaseUrl: appBase.status === "valid" ? appBase.origin : undefined,
      // 結果の取り込み(Issue #208)。D1 に結果を保存する（exe の AnalysisStore.saveResult と同じ 4 表。1 レース 1 batch・最大 6 文）。
      resultStore: new D1ResultStore({ db: env.DB }),
      // 騎手・調教師の年ごとの成績の保存先。中央は自前の集計(D1 の person_year。Issue #729 段階 B)、地方は netkeiba から取って D1(jockey_results・trainer_results。#226・#354)に置く。
      // 地方の netkeiba の保存先は、取得日時から 7 日以内(調教師はレースの年の 1 月 1 日以降)なら netkeiba に出ない。読み書きの失敗は取得へフォールバックする(分析は止めない)。
      // var PERSON_YEAR_READ_ENABLED が "1" でなければ、中央も netkeiba の保存先を使う(戻し用)。
      ...createPersonStatsStores(env.DB, env.PERSON_YEAR_READ_ENABLED),
      // 各馬の戦績の蓄積先(Issue #256 段階A。D1 の horse_runs・horse_run_saves〈migration 0014〉)。事前分析の計算ステップの末尾だけで保存する(取得は増やさない)。
      // 失敗は握って警告にする(分析は止めない)ので、migration の適用前に Worker が先に出ても動く。
      horseRunsStore: new D1HorseRunsStore({ db: env.DB }),
      // 出馬表の保存先(Issue #799。D1 の race_entry_races・race_entry_horses〈migration 0050〉)。事前分析の計算ステップの末尾で 1 レース 3 文書く(保存するだけ)。
      raceEntriesStore: new D1RaceEntriesStore({ db: env.DB }),
      // レースの条件(負担重量の種別・牝馬限定)の記録先(Issue #421 段階 1。D1 の race_conditions〈migration 0022〉)。朝・発走前の取得ステップで、出馬表を読んだ直後に 1 回書く(取得は増やさない)。
      // 失敗は握って警告にする(取得ステップを止めない)ので、migration の適用前に Worker が先に出ても動く。
      raceConditionsStore: new D1RaceConditionsStore({ db: env.DB }),
      // 馬場の取得(Issue #294。Issue #478 で取得先を JRA のページに替えた)。secret は要らない(JRA のページは素の fetch で届く〈#488〉)。URL は取得口の中にだけあり、core には渡らない。保存先は D1(baba_fetches・baba_conditions〈migration 0017〉)。
      fetchBaba: jraFetchers.fetchBaba,
      // Cloudflare の拠点(Issue #804)。JRA の取得の失敗の詳細に付ける。cdn-cgi/trace を 1 日 1 回、その日の最初の JRA の取得の前に取る(JRA には出ない。取れなくても取得は止めない)。「その日の最初の取得のときの拠点」。
      fetchColo: () => fetchTraceColo(jraFetch),
      babaStore: new D1BabaStore({ db: env.DB }),
      // 貯めた当日の馬場の値の読み出し(Issue #295)。発走前の分析が、そのレースの開催日 × 場コードの 1 行を D1 から読む(表が無い間は読み出しが失敗して値なしで続ける)。
      babaReader: new D1BabaStore({ db: env.DB }),
      // JRA の出馬表の取得(Issue #639)。中央の開催日の朝(07:00 JST 以降)に、馬の血統・馬主・生産者とレースごとのブリンカー・減量・マルガイを JRA の詳細ページから取り、D1 に保存する(保存するだけ。分析・プロンプト・画面には使わない)。
      // secret は要らない(JRA のページは素の fetch で届く)。URL は取得口の中にだけあり、core には渡らない。保存先は D1(horse_profiles・horse_owner_history・race_horse_entries・jra_entry_fetches〈migration 0038〉)。
      // 表が無い間(migration の適用前に Worker が先に出た場合)は、claim が失敗して取得が止まるだけで、分析は止まらない。
      fetchJraEntries: createJraEntriesFetcher(),
      // JRA のオッズの取得(Issue #675。#668-D)。中央の発走前の分析で、取得ステップの後に別のアラームで頁を取り、計算が券種ごとに JRA を優先する(使えない券種は netkeiba のまま)。secret は要らない。
      // URL は取得口の中にだけある。JRA への 1.5 秒の間隔は、この DO の中で馬場の取得口と共有する(pacer。`jra-fetchers.ts`。Issue #680。出馬表の取得口には渡さない=その動きは変えない)。var JRA_ODDS_ENABLED が "0" のときは渡さない(今までの動き)。
      ...(jraFetchers.fetchJraOdds === undefined ? {} : { fetchJraOdds: jraFetchers.fetchJraOdds }),
      // 発走 10 分前・5 分前の単勝・複勝の全頭のオッズの保存先(Issue #732。D1 の odds_snapshots〈migration 0046〉。追記だけ)。上の `fetchJraOdds` があるときだけ動く(var JRA_ODDS_ENABLED が "0" のときは何もしない)。
      // 表が無い間(migration の適用前に Worker が先に出た場合)は、保存が失敗して再試行のあと諦めるだけで、分析は止まらない。
      oddsSnapshotSink: new D1OddsSnapshotStore({ db: env.DB }),
      // 地方の発走 10 分前・5 分前の単勝・複勝の記録(Issue #919)。保存先は中央と同じ odds_snapshots。var NAR_ODDS_ENABLED が "0" のときは渡さない。
      ...(narOddsStore === undefined ? {} : { fetchNarOdds: createNarOddsFetcher({ fetch: (url, init) => fetch(url, init) }), narOddsSnapshotSink: narOddsStore }),
      // 別の Worker への依頼(Issue #796)。MODEL が無い構成では渡さない(何もしない)。
      ...(modelHook === undefined ? {} : { modelHook }),
      jraEntriesStore: new D1JraEntriesStore({ db: env.DB }),
      onInfo: (message) => console.log(message),
      // 開催日ごとの記録(Issue #519。D1 の kaisai_days〈migration 0027〉)。発走前の計算が、中央のレースごとに書き、芝の開催進行の通算・柵の日数を数える過去の行を読む。
      // 書き込み・読み出しの失敗は握って警告にする(分析は止めない)ので、migration の適用前に Worker が先に出ても動く。
      kaisaiDaysStore: new D1KaisaiDaysStore({ db: env.DB }),
      // 出馬表の騎手名と騎手 ID の組(Issue #526 段階 1b。D1 の jockey_names〈migration 0028〉)。発走前の計算が、レースごとに全馬の組を書く(統計モデル用の書き出しが騎手 ID を名前から埋める材料)。
      // 書き込みの失敗は握って警告にする(分析は止めない)ので、migration の適用前に Worker が先に出ても動く。
      jockeyNamesStore: new D1JockeyNamesStore({ db: env.DB }),
      // 出馬表の調教師名と調教師 ID の組(Issue #540。D1 の trainer_names〈migration 0030〉)。騎手の組と同じ場面で書く(統計モデル用の書き出しが調教師 ID を名前から埋める材料)。
      // 書き込みの失敗は握って警告にする(分析は止めない)ので、migration の適用前に Worker が先に出ても動く。
      trainerNamesStore: new D1TrainerNamesStore({ db: env.DB }),
      // 日報の作成の依頼(Issue #235)。DAILY_REPORT が無い構成では渡さない(依頼しない)。
      ...(requestReport === undefined ? {} : { requestReport }),
      loadSettings: async () => {
        const loaded = await loadSettings(env.DB);
        if (loaded.source === "invalid") {
          console.warn("設定の行(cloud_settings)が JSON として読めないので、既定値で続けます");
        }
        return loaded.settings;
      },
    });
  }

  /** レースの事前分析を予約する(RPC。予約だけをして戻る)。 */
  schedule(input: ScheduleInput): Promise<ScheduleResult> {
    return this.core.schedule(input);
  }

  /**
   * 同じ開催日の複数のレースに、同じ種類のタスクを一括で予約する(RPC。Issue #251。予約だけをして戻る。1 日の上限は全か無か)。
   * 呼ぶのは `POST /api/analyses/run/bulk`(handler.ts の `handleRunBulk`)だけ。
   */
  scheduleMany(input: ScheduleManyInput): Promise<ScheduleManyResult> {
    return this.core.scheduleMany(input);
  }

  /**
   * 事前分析(旧「朝の準備」)の計画を依頼する(RPC。Issue #203。依頼だけをして戻る。2回目以降は `already-planned`で、アラームだけ状態から張り直す〈Issue #206 G-E2〉)。
   * `rescue: true`(Issue #249。23 時の再実行)は、21 時に失敗した一覧・事前分析を **1 回だけ** 救済し、救済の後の失敗の判定・通知を有効にする(2 回目以降は何も変えない)。
   * 呼ぶのは cron の `scheduled`(scheduled.ts。Issue #206)だけ。
   */
  requestPlan(input: { readonly kaisaiDate: string; readonly rescue?: boolean }): Promise<RequestPlanResult> {
    return this.core.requestPlan(input);
  }

  /**
   * 結果の取り込みを依頼する(RPC。Issue #208。依頼だけをして戻る。冪等)。呼ぶのは `dispatchResultImports`（result-dispatch.ts）だけ。
   * 今日以降の開催日・無効な入力は例外（RPC 越しは型が落ちる）。
   */
  requestResultImport(input: { readonly kaisaiDate: string; readonly raceIds: readonly string[]; readonly winOddsOnly?: boolean }): Promise<RequestResultImportResult> {
    return this.core.requestResultImport(input);
  }

  /** 結果の取り込みの観測（RPC。Issue #208 `GET /api/plan` が使う。状態は変えない。固定の語と数値だけ）。 */
  getResultImportProgress(): ResultImportProgress {
    return this.core.getResultImportProgress();
  }

  /**
   * 「今日の狙い目」の収支の途中経過の計算(RPC。Issue #361 `GET /api/targets` が使う。**読み取りだけ**: 状態を変えない・netkeiba・R2・LLM・通知に出ない)。
   * Worker Free の CPU 10ms に収まらない計算(core の検証と同じ関数をレースごとと合計で呼ぶ)をここで行う。この DO の計画・結果の取り込み状態と、D1 の分析・配分・結果を読む。
   * 計画のどのレースも発走していなければ null(`getTargetsLedgerWire`)。D1 の失敗は例外(Worker が収支なしにする)。
   */
  getTargetsLedger(input: { readonly kaisaiDate: string; readonly nowMs: number }): Promise<TargetsLedgerWire | null> {
    return getTargetsLedgerWire(
      {
        plan: () => this.core.getPlanProgress().rows,
        importProgress: () => this.core.getResultImportProgress().races,
        readRows: async (kaisaiDate) => (await new D1TargetsStore({ db: this.env.DB }).readLedger(kaisaiDate)).rows,
      },
      input,
    );
  }

  /** 事前分析の計画の読み取り(RPC。Issue #206 `GET /api/plan` が使う。状態は変えない)。 */
  getPlanProgress(): PlanProgress {
    return this.core.getPlanProgress();
  }

  /** 自動実行の各レースの結果(RPC。Issue #204。#205 の通知が状態から作るための読み取り。状態は変えない)。 */
  getAutoRunResults(): AutoRunResults {
    return this.core.getAutoRunResults();
  }

  /** 通知の一覧(RPC。Issue #205。送信の失敗が状態から読める。URL・例外の文面は含まない。状態は変えない)。 */
  getNotifications(): NotificationRecord[] {
    return this.core.getNotifications();
  }

  /** その日のレースの状態(RPC)。 */
  getBoard(includeColo = false): Board {
    return this.core.getBoard(includeColo);
  }

  /** 朝の prior(RPC。無ければ null)。 */
  getMorningPrior(raceId: string): MorningPrior | null {
    return this.core.getMorningPrior(raceId);
  }

  /** 開催日のレース一覧(RPC。Issue #183。想定内の失敗は例外にせず `{ ok: false, reason }`)。 */
  getRaceList(kaisaiDate: string, venue: RaceListVenue): Promise<RaceListResult> {
    return this.core.getRaceList(kaisaiDate, venue);
  }

  /** アラーム: 次のステップを1つ実行する(例外は握らずに投げ直さない: 失敗は状態に記録される。インフラ例外のときだけ DO のアラームが再実行される)。 */
  async alarm(): Promise<void> {
    await this.core.runNextStep();
  }
}
