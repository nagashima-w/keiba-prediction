/**
 * 地方の発走 10 分前・5 分前の単勝・複勝の全頭のオッズの記録の段(Issue #919)。`RaceDayCore.runNextStep` が、動けるとき(`runnable`)に 1 ステップ呼ぶ。定数・DO の表は `race-day-nar-odds-snapshot.ts`。
 * **純ロジック**: `cloudflare:workers` を import しない。時計・警告の出口・保存先・取得口・最後の取得時刻の置き場は注入。
 *
 * ## 1 ステップ
 *  1. 時刻が来た行を集める。結果を持つ行は保存だけする。最後の時刻(10 分前は 5 分前の時刻、5 分前は発走)以降の行は skipped(`too-late`)。
 *  2. 残りがあり、前の取得から 125 秒以上たっていれば、当日ファイルを **1 本だけ** 取って、それらの行をまとめて埋める(取りに行く前に最後の取得時刻を書く)。125 秒未満なら、その行はそのまま待つ。
 *  3. 取れなかった・そのレースがファイルに無い行は、試行が 4 回未満で、125 秒後が最後の時刻より前なら再試行。それ以外は failed(`fetch-failed`。詳細は `fail_detail` の p = "nar")。
 *  4. 結果は保存の前に DO に書き、D1 にまとめて 1 回で保存する。失敗したら 20 秒後に保存だけをやり直す(3 回で諦める。取り直さない)。
 * 例外は投げない。警告は固定の語と race_id だけ。通知はしない。別の Worker への依頼(モデルの計算)もしない(中央だけが対象)。
 */
import { buildFailDetail, type JraFailKind } from "./jra-fail-detail";
import { redactSecrets } from "./llm-run";
import type { NarOddsFetcher } from "./nar-odds-fetch";
import { NarOddsZipError, parseNarOddsZip, type NarOddsFile } from "./nar-odds-parse";
import type { NarOddsSnapshotSink } from "./odds-snapshot-repository";
import {
  ODDS_SNAPSHOT_FETCH_MAX_ATTEMPTS,
  ODDS_SNAPSHOT_SAVE_MAX_ATTEMPTS,
  ODDS_SNAPSHOT_SAVE_RETRY_DELAY_MS,
  oddsSnapshotSupersedeMs,
  parseOddsSnapshotPayload,
  type OddsSnapshotPayload,
} from "./race-day-odds-snapshot";
import { NAR_ODDS_FETCH_INTERVAL_MS, type NarOddsSnapshotStore, type NarOddsTaskRow } from "./race-day-nar-odds-snapshot";
import { errorMessage } from "./race-day-support";

export interface NarOddsStepOutcome {
  readonly kind: "ran";
  readonly raceId: "nar";
  readonly mode: "nar-odds-snapshot";
  readonly step: "record";
  /** `retry` = 再試行待ちが残った / `failed` = 失敗・skipped の行があった / `ok` = 扱った行はすべて ok で保存した。 */
  readonly result: "ok" | "retry" | "failed";
}

export interface NarOddsSnapshotStageDeps {
  readonly store: NarOddsSnapshotStore;
  readonly now: () => number;
  readonly onWarn: (message: string) => void;
  readonly fetcher: NarOddsFetcher;
  readonly sink: NarOddsSnapshotSink;
  /** 最後に取りに行った時刻の置き場(DO の `race_day_meta`)。 */
  readonly lastFetch: { readonly get: () => number | null; readonly set: (ms: number) => void };
  /** 失敗の詳細に付ける拠点(取れていなければ null)。 */
  readonly colo?: () => string | null;
}

/** ファイル名の UNIX 秒 → `YYYY-MM-DD HH:MM:SS`(JST)。中央の `official_datetime`(JRA の頁の時刻)に相当する。 */
function jstDatetime(epochSec: number | null): string | null {
  return epochSec === null ? null : new Date(epochSec * 1000 + 9 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

type Fetched =
  | { readonly ok: true; readonly file: NarOddsFile; readonly officialDatetime: string | null; readonly at: number }
  | { readonly ok: false; readonly kind: JraFailKind; readonly http: number | null; readonly at: number };

export class NarOddsSnapshotStage {
  constructor(private readonly deps: NarOddsSnapshotStageDeps) {}

  /** 予定を積む(計画の確定の同期区間から呼ぶ)。発走を過ぎていれば積まない。失敗は握って警告にする(確定を止めない)。 */
  register(raceId: string, kaisaiDate: string, startMs: number): boolean {
    try {
      return this.deps.store.register({ raceId, kaisaiDate, startMs, now: this.deps.now() });
    } catch (error) {
      this.deps.onWarn(`地方の発走前のオッズの記録の予定を積めませんでした(${raceId})。計画は続けます: ${redactSecrets(errorMessage(error)).slice(0, 200)}`);
      return false;
    }
  }

  /** 次に起こす時刻(pending が無ければ null)。取得が要る行は、前の取得の 125 秒後より前にしない。 */
  nextAtMs(): number | null {
    const last = this.deps.lastFetch.get();
    return this.deps.store.nextAtMs(last === null ? 0 : last + NAR_ODDS_FETCH_INTERVAL_MS);
  }

  runnable(): boolean {
    const at = this.nextAtMs();
    return at !== null && at <= this.deps.now();
  }

  async runStep(): Promise<NarOddsStepOutcome> {
    const now = this.deps.now();
    const last = this.deps.lastFetch.get();
    const cooling = last !== null && now < last + NAR_ODDS_FETCH_INTERVAL_MS;
    const ready: { row: NarOddsTaskRow; payload: OddsSnapshotPayload }[] = [];
    const toFetch: NarOddsTaskRow[] = [];
    let retrying = false;
    for (const row of this.deps.store.dueRows(now)) {
      const stored = row.payload_json === null ? null : parseOddsSnapshotPayload(row.payload_json);
      if (stored !== null) {
        ready.push({ row, payload: stored });
      } else if (now >= oddsSnapshotSupersedeMs(row.start_ms, row.lead_min, row.kaisai_date)) {
        const payload: OddsSnapshotPayload = { ...this.base(row), takenAtMs: now, officialDatetime: null, oddsStatus: null, status: "skipped", reason: "too-late", attempts: row.attempts, horses: null, combos: null };
        this.keep(row, payload, ready);
      } else if (!cooling) {
        toFetch.push(row);
      } else {
        retrying = true;
      }
    }
    if (toFetch.length > 0) {
      const fetched = await this.fetchFile(toFetch[0]!.kaisai_date);
      for (const row of toFetch) {
        const attempts = row.attempts + 1;
        const horses = fetched.ok ? fetched.file.races.get(row.race_id) : undefined;
        if (fetched.ok && horses !== undefined) {
          const payload: OddsSnapshotPayload = { ...this.base(row), takenAtMs: fetched.at, officialDatetime: fetched.officialDatetime, oddsStatus: null, status: "ok", reason: null, attempts, horses, combos: null };
          this.keep(row, payload, ready);
          continue;
        }
        const retryAt = fetched.at + NAR_ODDS_FETCH_INTERVAL_MS;
        if (attempts < ODDS_SNAPSHOT_FETCH_MAX_ATTEMPTS && retryAt < oddsSnapshotSupersedeMs(row.start_ms, row.lead_min, row.kaisai_date)) {
          this.deps.store.markFetchRetry(row.race_id, row.lead_min, attempts, retryAt);
          retrying = true;
          continue;
        }
        const failDetail = buildFailDetail({ page: "nar", kind: fetched.ok ? "not-listed" : fetched.kind, http: fetched.ok ? null : fetched.http, colo: this.deps.colo?.() ?? null });
        const payload: OddsSnapshotPayload = { ...this.base(row), takenAtMs: fetched.at, officialDatetime: null, oddsStatus: null, status: "failed", reason: "fetch-failed", attempts, horses: null, combos: null, failDetail };
        this.keep(row, payload, ready);
        this.deps.onWarn(`地方の発走前のオッズを記録できませんでした(${row.race_id}。${row.lead_min} 分前): ${fetched.ok ? "not-listed" : fetched.kind}`);
      }
    }
    const saved = await this.save(ready, now);
    const bad = ready.some((r) => r.payload.status !== "ok");
    return { kind: "ran", raceId: "nar", mode: "nar-odds-snapshot", step: "record", result: retrying || !saved ? "retry" : bad ? "failed" : "ok" };
  }

  private base(row: NarOddsTaskRow): Pick<OddsSnapshotPayload, "raceId" | "leadMin" | "kaisaiDate" | "startMs" | "dueMs"> {
    return { raceId: row.race_id, leadMin: row.lead_min, kaisaiDate: row.kaisai_date, startMs: row.start_ms, dueMs: row.due_ms };
  }

  /** 結果を保存の前に DO に書いて、保存の列に入れる。 */
  private keep(row: NarOddsTaskRow, payload: OddsSnapshotPayload, ready: { row: NarOddsTaskRow; payload: OddsSnapshotPayload }[]): void {
    this.deps.store.setResult(row.race_id, row.lead_min, payload.attempts, JSON.stringify(payload));
    ready.push({ row, payload });
  }

  private async fetchFile(kaisaiDate: string): Promise<Fetched> {
    this.deps.lastFetch.set(this.deps.now()); // 取りに行く前に書く(途中で落ちても間隔を守る)
    const response = await this.deps.fetcher.fetch();
    const at = this.deps.now();
    if (!response.ok) {
      return { ok: false, kind: response.kind, http: response.http, at };
    }
    try {
      const file = await parseNarOddsZip(response.bytes, kaisaiDate);
      if (file.unknownVenues.length > 0) {
        this.deps.onWarn(`地方の当日オッズファイルに、対応表に無い場があります(${file.unknownVenues.length} 件)。読み飛ばしました`);
      }
      return { ok: true, file, officialDatetime: jstDatetime(response.fileEpochSec), at };
    } catch (error) {
      return { ok: false, kind: error instanceof NarOddsZipError ? error.kind : "bad-zip", http: null, at };
    }
  }

  /** まとめて 1 回で保存する。失敗したら保存の再試行待ち(上限で諦める)。成功なら true。 */
  private async save(ready: readonly { row: NarOddsTaskRow; payload: OddsSnapshotPayload }[], now: number): Promise<boolean> {
    if (ready.length === 0) {
      return true;
    }
    try {
      await this.deps.sink.saveMany(ready.map((r) => r.payload));
    } catch (error) {
      for (const { row } of ready) {
        const saveAttempts = row.save_attempts + 1;
        if (saveAttempts >= ODDS_SNAPSHOT_SAVE_MAX_ATTEMPTS) {
          this.deps.store.markAbandoned(row.race_id, row.lead_min, saveAttempts);
          this.deps.onWarn(`地方の発走前のオッズの保存を諦めました(${row.race_id}。${row.lead_min} 分前。試行 ${saveAttempts} 回): ${redactSecrets(errorMessage(error)).slice(0, 200)}`);
        } else {
          this.deps.store.markSaveRetry(row.race_id, row.lead_min, saveAttempts, now + ODDS_SNAPSHOT_SAVE_RETRY_DELAY_MS);
        }
      }
      return false;
    }
    for (const { row } of ready) {
      this.deps.store.markDone(row.race_id, row.lead_min);
    }
    return true;
  }
}
