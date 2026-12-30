import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

/**
 * Issue #161(#21-C): クラウド版(cloud/)の設定と、公開リポジトリに載せてはいけない値の混入の静的検査。
 *
 * 限界: wrangler.toml は正規表現で行を見るだけ(TOML パーサは使わない)。値の混入の検査は「文書用でない
 * メールアドレス・チーム名の形」だけを見る(実在の値そのものは知り得ない)。
 */

// Issue #445(#426-a の記録 5): cloud/ 配下の全ファイルを走査する検査(#332・#333 の .ts の走査と、メール・チーム名・AUD の混入の検査)は、
// 並列実行で CPU・ディスクが混むと既定の 5000ms を超えて落ちることがあった(単独では 1 秒未満)。判定は変えずに、
// (1) 同じファイルの読み込みを 1 回に共有し(検査ごとに全ファイルを読み直していた)、(2) このファイルのテストの時間切れを明示する。
vi.setConfig({ testTimeout: 30_000 });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** 読んだファイルの内容(LF に正規化済み)。このファイルの中でファイルは書き換えないので、読み込みは 1 回に共有する。 */
const textCache = new Map<string, string>();
function readTextLf(...segments: string[]): string {
  const file = path.join(ROOT, ...segments);
  let text = textCache.get(file);
  if (text === undefined) {
    text = readFileSync(file, "utf-8").replace(/\r\n/g, "\n");
    textCache.set(file, text);
  }
  return text;
}

/**
 * 日単位の DO(RaceDay)を構成するソース = cloud/src の `race-day-*.ts` 全部。**ディレクトリから導出する**(Issue #445)。
 * 手書きの一覧だと、Issue #399 の R-9 で切り出した段階のファイル(`race-day-close-stage.ts` など)が入らず、
 * 「他の DO を参照しない」検査(否定参照)がそのファイルを素通しする。新しい `race-day-*.ts` は自動で対象になる。
 */
const RACE_DAY_FILES = readdirSync(path.join(ROOT, "cloud", "src"))
  .filter((f) => /^race-day-.+\.ts$/.test(f))
  .sort();

const toml = readTextLf("cloud", "wrangler.toml");
const tomlCode = toml
  .split("\n")
  .filter((l) => !l.trim().startsWith("#"))
  .join("\n");

/** コメント(ブロック・行)を除いたコード。文字列中の `//`(URL)を壊さないよう、`:` の直後の `//` は除かない。 */
function stripCode(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/**
 * Issue #397(R-4): GET の入口の `Sec-Fetch-Site` の検査は、handler.ts の `crossSiteRejection(request)` に集約した(9 ルートが共有。Issue #488 で GET /api/jra/check が加わり 8 → 9)。
 * 各ハンドラの本体には、この呼び出しと「結果を返す」形が**1 回だけ**あり、**D1・DO・gate に触れる記述より前**にあることを検査する(旧版は本体の `sec-fetch-site` の文字列の位置で検査していた)。
 * 検査の中身(`sec-fetch-site`・`same-origin`・`"none"`・`origin-mismatch`・403)はヘルパー自体の検査(下の「crossSiteRejection」のテスト)が持つ。
 */
const CROSS_SITE_CALL = "crossSiteRejection(request)";
const CROSS_SITE_RETURNS = /const crossSite = crossSiteRejection\(request\);\s*if \(crossSite !== null\) \{\s*return crossSite;\s*\}/;
function expectCrossSiteCheckFirst(name: string, body: string, touches: readonly string[]): void {
  const at = body.indexOf(CROSS_SITE_CALL);
  expect(at, `${name} に ${CROSS_SITE_CALL} がある`).toBeGreaterThan(-1);
  expect((body.match(/crossSiteRejection\(/g) ?? []).length, `${name} の呼び出しは 1 回`).toBe(1);
  expect(body, `${name} は検査の結果を返す`).toMatch(CROSS_SITE_RETURNS);
  expect(touches.length, `${name}: 順序の検査の対象がある(空振りでない)`).toBeGreaterThan(0);
  for (const touch of touches) {
    expect(body, `${name} に ${touch} がある(前提)`).toContain(touch);
    expect(at, `別サイトの検査は ${touch} より前(${name})`).toBeLessThan(body.indexOf(touch));
  }
}

describe("wrangler.toml", () => {
  it("workers.dev に出し、独自ドメイン・routes・Version/Preview URL は使わない", () => {
    expect(tomlCode).toMatch(/^workers_dev = true$/m);
    expect(tomlCode).toMatch(/^preview_urls = false$/m);
    expect(tomlCode).not.toMatch(/^\s*routes?\s*=/m);
    expect(tomlCode).not.toMatch(/^\[\[?routes\]?\]/m);
  });

  it("Issue #460: wrangler 4.150 で、未設定のときの upload_source_maps の既定が true に変わった。従来どおり source map をアップロードしないよう、最上位に upload_source_maps = false を置く", () => {
    // 最上位のキーは最初の [テーブル] より前になければならない(後ろに置くとそのテーブルのキーになる)。前提: 最初のテーブルが見つかり、その手前が空でない
    const firstTable = tomlCode.search(/^\[/m);
    expect(firstTable, "最初の [テーブル] が見つかる(前提)").toBeGreaterThan(0);
    const topLevel = tomlCode.slice(0, firstTable);
    expect(topLevel, "最上位に name がある(前提。最上位を正しく切り出せている)").toMatch(/^name = "keiba-cloud"$/m);
    expect(topLevel).toMatch(/^upload_source_maps = false$/m);
    // true や別の指定が混ざっていない(全体で 1 行だけ)
    expect(tomlCode.match(/^\s*upload_source_maps\s*=/gm) ?? []).toHaveLength(1);
  });

  it("DO は SQLite バックエンド(new_sqlite_classes)だけで、KV バックエンド(new_classes。Paid のみ)を使わない", () => {
    expect(tomlCode).toMatch(/^new_sqlite_classes = \["NetkeibaGate"\]$/m);
    expect(tomlCode).not.toMatch(/new_classes\s*=/);
    expect(tomlCode).toMatch(/^name = "NETKEIBA_GATE"$/m);
    expect(tomlCode).toMatch(/^class_name = "NetkeibaGate"$/m);
  });

  it("Issue #177・#216・#217・#219・#235・#266・#279・#402・#554: 日単位の DO(RACE_DAY・RaceDay)は migration v2、結果の補完の DO(RESULT_BACKFILL・ResultBackfill)は migration v4、検証の集計の DO(VERIFY_REPORT・VerifyReportDO)は migration v5、日報の DO(DAILY_REPORT・DailyReportDO)は migration v6、統計モデル用の書き出しの DO(PRIOR_EXPORT・PriorExportDO)は migration v7、月報の DO(MONTHLY_REPORT・MonthlyReportDO)は migration v8、配分の再計算用の書き出しの DO(ALLOCATION_EXPORT・AllocationExportDO。Issue #463)は migration v10、過去の結果の取得の DO(RACE_ARCHIVE_FETCH・RaceArchiveFetchDO。Issue #554)は migration v11 で追加するだけ。v1(NetkeibaGate)は無変更。移行の DO(CloudMigration)は v3 で作られ、v9 の deleted_classes で削除される(Issue #402。binding は #394 で廃止済み)。それ以外のクラスの削除・new_classes・renamed・transferred は使わない", () => {
    // migration のブロック(コメント除去済みの tomlCode から、[[migrations]] ごとに本体を取る)
    const blocks = [...tomlCode.matchAll(/^\[\[migrations\]\]\n((?:(?!\[)[^\n]*\n?)*)/gm)].map((m) => m[1]!);
    const field = (body: string, key: string): string | null => new RegExp(`^${key} = \\[([^\\]]*)\\]$`, "m").exec(body)?.[1] ?? null;
    const tagOf = (body: string): string | null => /^tag = "(v\d+)"$/m.exec(body)?.[1] ?? null;
    // 前提: migration を実際に読めている(空振りでない)。v1〜v15 の 15 ブロック
    expect(blocks.length, "migration ブロックの数(v1〜v19)").toBe(19);
    expect(blocks.map(tagOf)).toEqual(["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11", "v12", "v13", "v14", "v15", "v16", "v17", "v18", "v19"]);
    // 追加(new_sqlite_classes)は v1〜v8・v10〜v13 の各 1 クラス。v3 の CloudMigration は残す(v9 の deleted_classes が指す先行の migration。wrangler が同じ toml 内で存在を検査する)
    expect(blocks.map((b) => field(b, "new_sqlite_classes"))).toEqual([
      '"NetkeibaGate"',
      '"RaceDay"',
      '"CloudMigration"',
      '"ResultBackfill"',
      '"VerifyReportDO"',
      '"DailyReportDO"',
      '"PriorExportDO"',
      '"MonthlyReportDO"',
      null,
      '"AllocationExportDO"',
      '"RaceArchiveFetchDO"',
      '"RaceArchiveRunsDO"',
      '"RaceMarketEdgeDO"',
      '"JraHorseBackfillDO"',
      '"JraBlinkerBackfillDO"',
      '"RaceArchiveNarFetchDO"',
      '"RaceOikiriFetchDO"',
      '"JraBabaPastBackfillDO"',
      '"JraFetchProxy"',
    ]);
    // 削除(deleted_classes)は v9 の 1 回だけで、中身は CloudMigration ちょうど 1 クラス。他のクラスの削除は禁じる
    expect(blocks.map((b) => field(b, "deleted_classes"))).toEqual([null, null, null, null, null, null, null, null, '"CloudMigration"', null, null, null, null, null, null, null, null, null, null]);
    expect((tomlCode.match(/deleted_classes/g) ?? []).length, "deleted_classes は toml 全体で 1 回").toBe(1);
    // v9 は削除だけ(同じブロックに追加・改名・移管を混ぜない)
    expect(blocks[8]!.trim().split("\n")).toEqual(['tag = "v9"', 'deleted_classes = ["CloudMigration"]']);
    // コメントを除いたとき、CloudMigration が出るのは v3 の追加と v9 の削除の 2 行だけ(binding・その他の参照は無い)
    expect(tomlCode.split("\n").filter((l) => l.includes("CloudMigration"))).toEqual(['new_sqlite_classes = ["CloudMigration"]', 'deleted_classes = ["CloudMigration"]']);
    expect(tomlCode).toMatch(/^name = "RACE_DAY"$/m);
    expect(tomlCode).toMatch(/^class_name = "RaceDay"$/m);
    // Issue #394・#402: CloudMigration の binding は無い(クラスの殻も無い。migration は v3 の追加と v9 の削除だけ)
    expect(tomlCode).not.toMatch(/CLOUD_MIGRATION/);
    expect(tomlCode).not.toMatch(/^class_name = "CloudMigration"$/m);
    expect(tomlCode).toMatch(/^name = "RESULT_BACKFILL"$/m);
    expect(tomlCode).toMatch(/^class_name = "ResultBackfill"$/m);
    expect(tomlCode).toMatch(/^name = "VERIFY_REPORT"$/m);
    expect(tomlCode).toMatch(/^class_name = "VerifyReportDO"$/m);
    expect(tomlCode).toMatch(/^name = "DAILY_REPORT"$/m);
    expect(tomlCode).toMatch(/^class_name = "DailyReportDO"$/m);
    expect(tomlCode).toMatch(/^name = "PRIOR_EXPORT"$/m);
    expect(tomlCode).toMatch(/^class_name = "PriorExportDO"$/m);
    expect(tomlCode).toMatch(/^name = "MONTHLY_REPORT"$/m);
    expect(tomlCode).toMatch(/^class_name = "MonthlyReportDO"$/m);
    expect(tomlCode).toMatch(/^name = "ALLOCATION_EXPORT"$/m);
    expect(tomlCode).toMatch(/^class_name = "AllocationExportDO"$/m);
    expect(tomlCode).toMatch(/^name = "RACE_ARCHIVE_FETCH"$/m);
    expect(tomlCode).toMatch(/^class_name = "RaceArchiveFetchDO"$/m);
    expect(tomlCode).toMatch(/^name = "RACE_ARCHIVE_FETCH_NAR"$/m); // Issue #635: 地方の交流重賞の取得の DO
    expect(tomlCode).toMatch(/^class_name = "RaceArchiveNarFetchDO"$/m);
    expect(tomlCode).toMatch(/^name = "RACE_ARCHIVE_FETCH_OIKIRI"$/m); // Issue #731: 追い切りの取得の DO
    expect(tomlCode).toMatch(/^class_name = "RaceOikiriFetchDO"$/m);
    expect(tomlCode).toMatch(/^name = "RACE_ARCHIVE_RUNS"$/m);
    expect(tomlCode).toMatch(/^class_name = "RaceArchiveRunsDO"$/m);
    expect(tomlCode).toMatch(/^name = "RACE_MARKET_EDGE"$/m);
    expect(tomlCode).toMatch(/^class_name = "RaceMarketEdgeDO"$/m);
    expect(tomlCode).toMatch(/^name = "JRA_HORSE_BACKFILL"$/m);
    expect(tomlCode).toMatch(/^class_name = "JraHorseBackfillDO"$/m);
    expect(tomlCode).toMatch(/^name = "JRA_BLINKER_BACKFILL"$/m);
    expect(tomlCode).toMatch(/^class_name = "JraBlinkerBackfillDO"$/m);
    expect(tomlCode).toMatch(/^name = "JRA_BABA_PAST_BACKFILL"$/m); // Issue #769: 過去の馬場の埋め戻しの DO
    expect(tomlCode).toMatch(/^class_name = "JraBabaPastBackfillDO"$/m);
    expect(tomlCode).toMatch(/^name = "JRA_FETCH_PROXY"\nclass_name = "JraFetchProxy"$/m); // Issue #815
    expect(tomlCode).not.toMatch(/^(renamed_classes|transferred_classes|new_classes)\s*=/m);
    // DO のバインディングはちょうど14(NETKEIBA_GATE・RACE_DAY・RESULT_BACKFILL・VERIFY_REPORT・DAILY_REPORT・PRIOR_EXPORT・MONTHLY_REPORT・ALLOCATION_EXPORT・RACE_ARCHIVE_FETCH〈Issue #554〉・RACE_ARCHIVE_RUNS〈Issue #590〉・RACE_MARKET_EDGE〈Issue #642〉・JRA_HORSE_BACKFILL〈Issue #697〉・JRA_BLINKER_BACKFILL〈Issue #698〉。Issue #394 で CLOUD_MIGRATION を外し、Issue #463 で ALLOCATION_EXPORT を足した)
    expect((tomlCode.match(/^\[\[durable_objects\.bindings\]\]$/gm) ?? []).length).toBe(17); // Issue #815: 17 本目 = JRA_FETCH_PROXY。以前の注記: // Issue #635: 14 本目 = RACE_ARCHIVE_FETCH_NAR / Issue #731: 15 本目 = RACE_ARCHIVE_FETCH_OIKIRI / Issue #769: 16 本目 = JRA_BABA_PAST_BACKFILL
    // v10 は追加だけ(同じブロックに削除・改名・移管を混ぜない)
    expect(blocks[9]!.trim().split("\n")).toEqual(['tag = "v10"', 'new_sqlite_classes = ["AllocationExportDO"]']);
    // v11 も追加だけ(Issue #554。過去の結果の取得の DO)
    expect(blocks[10]!.trim().split("\n")).toEqual(['tag = "v11"', 'new_sqlite_classes = ["RaceArchiveFetchDO"]']);
    // v12 も追加だけ(Issue #590。過去の結果の毎晩の変換の DO)
    expect(blocks[11]!.trim().split("\n")).toEqual(['tag = "v12"', 'new_sqlite_classes = ["RaceArchiveRunsDO"]']);
    // v13 も追加だけ(Issue #642。騎手・調教師の指標の DO)
    expect(blocks[12]!.trim().split("\n")).toEqual(['tag = "v13"', 'new_sqlite_classes = ["RaceMarketEdgeDO"]']);
    // v14 も追加だけ(Issue #697。馬ごとの頁の埋め戻しの DO)
    expect(blocks[13]!.trim().split("\n")).toEqual(['tag = "v14"', 'new_sqlite_classes = ["JraHorseBackfillDO"]']);
    // v15 も追加だけ(Issue #698。過去のレースのブリンカー着用の埋め戻しの DO)
    expect(blocks[14]!.trim().split("\n")).toEqual(['tag = "v15"', 'new_sqlite_classes = ["JraBlinkerBackfillDO"]']);
    // v16 も追加だけ(Issue #635。地方の交流重賞の過去の結果の取得の DO)
    expect(blocks[15]!.trim().split("\n")).toEqual(['tag = "v16"', 'new_sqlite_classes = ["RaceArchiveNarFetchDO"]']);
    // v17 も追加だけ(Issue #731。過去のレースの追い切りの評価の取得の DO)
    expect(blocks[16]!.trim().split("\n")).toEqual(['tag = "v17"', 'new_sqlite_classes = ["RaceOikiriFetchDO"]']);
    // v18 も追加だけ(Issue #769。過去の馬場の公表値の埋め戻しの DO)
    expect(blocks[17]!.trim().split("\n")).toEqual(['tag = "v18"', 'new_sqlite_classes = ["JraBabaPastBackfillDO"]']);
    // v19 も追加だけ(Issue #815。JRA への取得の中継の DO)
    expect(blocks[18]!.trim().split("\n")).toEqual(['tag = "v19"', 'new_sqlite_classes = ["JraFetchProxy"]']);
  });

  it("Issue #206・#249: cron はちょうど2本で `0 12 * * *`(UTC 12:00 = JST 21:00)と `0 14 * * *`(UTC 14:00 = JST 23:00)。朝 9 時の定時実行は無い。止め方(`crons = []`)をコメントに残す。キューの consumer・producer は無い", () => {
    // 前提: [triggers] を実際に読めている(空振りでない)
    expect((tomlCode.match(/^\[triggers\]$/gm) ?? []).length).toBe(1);
    const crons = [...tomlCode.matchAll(/^crons\s*=\s*\[([^\]]*)\]\s*$/gm)];
    expect(crons).toHaveLength(1);
    const entries = crons[0]![1]!.split(",").map((e) => e.trim()).filter((e) => e !== "");
    expect(entries).toEqual(['"0 12 * * *"', '"0 14 * * *"']);
    // 朝 9 時(UTC 0:00)の cron は無い
    expect(entries).not.toContain('"0 0 * * *"');
    // [triggers] の中身は crons だけ(他の種類のトリガを足していない)
    const triggersBlock = /^\[triggers\]\n((?:(?!\[)[^\n]*\n?)*)/m.exec(tomlCode)?.[1] ?? "";
    expect(triggersBlock.trim()).toBe('crons = ["0 12 * * *", "0 14 * * *"]');
    // キュー: consumer も producer も無い
    expect(tomlCode).not.toMatch(/^\[\[queues\./m);
    expect(tomlCode).not.toMatch(/^\[queues/m);
    // 止め方(`[triggers]` を消すだけでは止まらない)がコメントに書いてある
    expect(toml).toContain("crons = []");
    expect(toml).toContain("消すだけでは止まらない");
    // 検出の確認(空振りでない): 3本目や別の式は拾う形
    expect('[triggers]\ncrons = ["0 12 * * *", "0 14 * * *", "30 0 * * *"]\n'.match(/^crons\s*=\s*\[([^\]]*)\]\s*$/m)![1]!.split(",")).toHaveLength(3);
  });

  it("Issue #249: toml の cron の時刻(UTC → JST に直した時)は、scheduled の判別が使う定数(auto-run-plan.ts の FIRST_RUN_JST_HOUR・RETRY_RUN_JST_HOUR)と一致する。再実行の判別の境界(RETRY_RUN_FROM_JST_HOUR)は 2 本の間にある", () => {
    const plan = readTextLf("cloud", "src", "auto-run-plan.ts");
    const constant = (name: string): number => {
      const m = new RegExp(`export const ${name} = (\\d+);`).exec(plan);
      expect(m, `${name} を auto-run-plan.ts から読めた`).not.toBeNull();
      return Number(m![1]);
    };
    const first = constant("FIRST_RUN_JST_HOUR");
    const retry = constant("RETRY_RUN_JST_HOUR");
    const from = constant("RETRY_RUN_FROM_JST_HOUR");
    const crons = [...tomlCode.matchAll(/^crons\s*=\s*\[([^\]]*)\]\s*$/gm)][0]![1]!.split(",").map((e) => e.trim().replace(/"/g, "")).filter((e) => e !== "");
    // cron は「分 時 * * *」の形で、分は 0。UTC の時 + 9 = JST の時(夏時間なし。24 を超えない時刻だけを使う)
    const jstHours = crons.map((c) => {
      const m = /^0 (\d{1,2}) \* \* \*$/.exec(c);
      expect(m, `cron ${c} は「0 時 * * *」の形`).not.toBeNull();
      return Number(m![1]) + 9;
    });
    expect(jstHours).toEqual([first, retry]);
    expect(first).toBe(21);
    expect(retry).toBe(23);
    expect(first).toBeLessThan(from);
    expect(from).toBeLessThanOrEqual(retry);
    // 21 時と 23 時は同じ JST の日(日付をまたがない): 計画する翌日が同じになる前提
    expect(jstHours.every((h) => h < 24)).toBe(true);
  });

  it("Issue #180・#183・#206・#208・#251: netkeiba への取得の起点は、手動の 4 つ(POST の予約・POST の一括の予約・GET の一覧・GET の確認。認証の後ろ)と、定時の 1 つ(scheduled の requestPlan)の呼び出し箇所 5 つに、結果の取り込みの依頼の呼び出し箇所 1 つ(result-dispatch.ts。cron と手動 POST が共有)を加えた計 6 つだけ", () => {
    const worker = readTextLf("cloud", "src", "worker.ts");
    const workerCode = stripCode(worker);
    expect(worker.length).toBeGreaterThan(100); // 前提: 読めている
    // scheduled は worker.ts に 1 経路だけで、scheduled.ts の runScheduled に委譲する(netkeiba にも DO にも直接出ない)
    expect((workerCode.match(/\bscheduled\s*\(/g) ?? []).length).toBe(1);
    expect((workerCode.match(/\brunScheduled\(/g) ?? []).length).toBe(1);
    expect(workerCode).not.toMatch(/\bqueue\b\s*\(/);
    for (const forbidden of ["NETKEIBA_GATE", "RACE_DAY", "fetch(", ".fetchRaw(", ".getRaceList(", ".schedule(", ".scheduleMany(", ".requestPlan("]) {
      // `fetch(` は export default の fetch ハンドラ(`async fetch(`)だけ: 呼び出しの形(`.fetch(` や `await fetch(`)を禁じる
      const pattern = forbidden === "fetch(" ? /(\.|await\s+)fetch\(/ : new RegExp(forbidden.replace(/[.()]/g, "\\$&"));
      expect(workerCode, `worker.ts に ${forbidden} が無い`).not.toMatch(pattern);
    }
    // scheduled.ts: DO の RPC は requestPlan の 1 つだけ。取得・予約・一覧の呼び出しを持たない
    const scheduledCode = stripCode(readTextLf("cloud", "src", "scheduled.ts"));
    expect(scheduledCode.length).toBeGreaterThan(500); // 前提: コメント除去で本文を消していない
    expect((scheduledCode.match(/\.requestPlan\(/g) ?? []).length).toBe(1);
    for (const forbidden of [".schedule(", ".scheduleMany(", ".getRaceList(", ".fetchRaw(", ".getBoard(", ".requestResultImport(", "NETKEIBA_GATE", "ANTHROPIC"]) {
      expect(scheduledCode, `scheduled.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // Issue #249(利用者の決定): scheduled.ts は Discord を参照しない、という従来の制約を、「**送信の部品を使うのは、23 時の再実行で計画の依頼が 3 回とも失敗したときの失敗通知の 1 箇所だけ**」に改めた。
    // (DO に届かない状況では、DO の状態から通知を作れないため。first〈21 時〉の失敗では送らない。)
    //  - DISCORD の語は、Worker の secret の名前 DISCORD_WEBHOOK_URL だけ(型の宣言 1 + 読む 1 の計 2 箇所)
    expect(scheduledCode.match(/DISCORD\w*/g)).toEqual(["DISCORD_WEBHOOK_URL", "DISCORD_WEBHOOK_URL"]);
    expect((scheduledCode.match(/\benv\.DISCORD_WEBHOOK_URL\b/g) ?? []).length).toBe(1);
    //  - 送信の部品(createDiscordNotifier)の呼び出しは 1 箇所、送信(`.send(`)も 1 箇所
    expect((scheduledCode.match(/(?<!function\s)\bcreateDiscordNotifier\(/g) ?? []).length).toBe(1);
    expect((scheduledCode.match(/\.send\(/g) ?? []).length).toBe(1);
    //  - その入口(notifyPlanRequestFailed)の呼び出しは 1 箇所で、retry のときの失敗(!planned)の中だけ
    expect((scheduledCode.match(/(?<!function\s)\bnotifyPlanRequestFailed\(/g) ?? []).length).toBe(1);
    expect(scheduledCode).toMatch(/if \(!planned\) \{[\s\S]*?if \(isRetry\) \{\s*await notifyPlanRequestFailed\(/);
    //  - 固定文の embed だけを送る(日単位の DO の embed・分析の embed は使わない)
    expect(scheduledCode).toContain("buildPlanRequestFailedEmbed(");
    expect(scheduledCode).not.toMatch(/buildSummaryEmbed|buildAnalysisNotificationEmbed|buildFailureEmbed/);
    // 対照(検出の確認。空振りでない): 余計な送信を足した本文は拾う
    expect(("await x.send(y); await z.send(w);").match(/\.send\(/g)).toHaveLength(2);
    // Issue #208: 結果の依頼は dispatchResultImports に委譲する(1 箇所)。D1 は結果の未取込の列挙(D1ResultStore)にだけ使う(env.DB は 1 箇所)
    expect((scheduledCode.match(/\bdispatchResultImports\(/g) ?? []).length).toBe(1);
    // Issue #235: 日報の取り残しの列挙（D1ReportStore。読み取り 1 クエリ）にも env.DB を渡す。計 2 箇所（結果の未取込の列挙・日報の取り残しの列挙）。
    expect((scheduledCode.match(/\benv\.DB\b/g) ?? []).length).toBe(2);
    expect(scheduledCode).toContain("CRON_RESULT_MAX_DAYS");
    expect(scheduledCode).toContain("resultWindowFor(");
    expect(scheduledCode).not.toMatch(/(\.|await\s+)fetch\(/);
    expect(scheduledCode).toContain("jstKaisaiDate(");
    // 手動の入口は、認証の後ろの POST /api/analyses/run だけ(handler.ts)。ここから日単位の DO の schedule を呼ぶ
    const handler = readTextLf("cloud", "src", "handler.ts");
    expect(handler).toContain('"/api/analyses/run"');
    expect(handler).toContain("originAllowed(request)");
    // Issue #183: GET の一覧(`/api/races`)も netkeiba に出うる。handler.ts から netkeiba に届く呼び出し(DO の予約・一覧・gate の取得)は、
    // **呼び出し箇所の数で固定する**(コメント除去後。新しい取得口を足すと、この数が変わってここで落ちる)。
    const code = stripCode(handler);
    expect(code.length).toBeGreaterThan(1000); // 前提: コメント除去で本文を消していない
    const count = (pattern: RegExp): number => (code.match(pattern) ?? []).length;
    expect(count(/\.schedule\(/g)).toBe(1); // handleRun(POST)
    expect(count(/\.scheduleMany\(/g)).toBe(1); // handleRunBulk(POST /api/analyses/run/bulk。Issue #251)
    expect(count(/\.getRaceList\(/g)).toBe(1); // handleRaces(GET。Sec-Fetch-Site・検証の後)
    expect(count(/\.fetchRaw\(/g)).toBe(1); // handleCheck(GET /api/netkeiba/check)
    expect(count(/\.requestPlan\(/g)).toBe(0); // 計画の依頼は cron(scheduled.ts)だけ。手動の入口は呼ばない
    expect(count(/\.requestResultImport\(/g)).toBe(0); // 結果の依頼は result-dispatch.ts の 1 箇所だけ(handler.ts は dispatchResultImports に委譲する)
    expect(handler).toContain('"/api/races"');
    // 一覧の入口は、DO を呼ぶ前に Sec-Fetch-Site を見る
    expect(code.indexOf("sec-fetch-site")).toBeGreaterThan(-1);
    expect(code.indexOf("sec-fetch-site")).toBeLessThan(code.indexOf(".getRaceList("));
    // 起点の総数(呼び出し箇所): handler.ts(手動 4)+ scheduled.ts(定時 1)+ result-dispatch.ts(結果の依頼 1。cron と手動 POST が共有)= 6。worker.ts は 0
    const originCalls = (c: string): number => (c.match(/\.(schedule|scheduleMany|getRaceList|fetchRaw|requestPlan|requestResultImport)\(/g) ?? []).length;
    const dispatchCode = stripCode(readTextLf("cloud", "src", "result-dispatch.ts"));
    expect(dispatchCode.length).toBeGreaterThan(1000); // 前提: 読めている
    expect(originCalls(code)).toBe(4);
    expect(originCalls(scheduledCode)).toBe(1);
    expect(originCalls(workerCode)).toBe(0);
    expect(originCalls(dispatchCode)).toBe(1);
    expect((dispatchCode.match(/\.requestResultImport\(/g) ?? []).length).toBe(1);
    expect(originCalls(code) + originCalls(scheduledCode) + originCalls(workerCode) + originCalls(dispatchCode)).toBe(6);
    // 結果の依頼(`.requestResultImport(`)を持つファイルは、cloud/src で result-dispatch.ts(呼び出し 1)と race-day-do.ts(DO の RPC が core に委譲する 1)だけ
    const srcDir = path.join(ROOT, "cloud", "src");
    const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && f !== "client-bundle.generated.ts");
    const resultCallSites: Record<string, number> = {};
    const dispatchCallSites: Record<string, number> = {};
    for (const f of srcFiles) {
      const c = stripCode(readTextLf("cloud", "src", f));
      const n = (c.match(/\.requestResultImport\(/g) ?? []).length;
      if (n > 0) resultCallSites[f] = n;
      // dispatchResultImports の呼び出し(関数の宣言 `function dispatchResultImports(` は数えない)
      const d = (c.match(/(?<!function\s)\bdispatchResultImports\(/g) ?? []).length;
      if (d > 0) dispatchCallSites[f] = d;
    }
    expect(resultCallSites).toEqual({ "race-day-do.ts": 1, "result-dispatch.ts": 1 });
    // dispatchResultImports の呼び出し箇所は 3 つだけ: cron(scheduled.ts)・手動 POST(handler.ts)・結果の補完(result-backfill-core.ts。Issue #217。列挙だけを補完用に差し替えて同じ関数に委譲する)
    expect(dispatchCallSites).toEqual({ "handler.ts": 1, "result-backfill-core.ts": 1, "scheduled.ts": 1 });
    // 対照(検出の確認。空振りでない): 取得口を1つ足した本文では、数が変わる
    expect(((code + "\ngate.fetchRaw(x);").match(/\.fetchRaw\(/g) ?? []).length).toBe(2);
    expect(originCalls(scheduledCode + "\nstub.getRaceList(a, b);")).toBe(2);
    expect(originCalls(scheduledCode + "\nstub.requestResultImport(a);")).toBe(2);
    expect(originCalls(scheduledCode + "\nstub.scheduleMany(a);")).toBe(2); // 一括の予約口も数える(`.schedule(` の正規表現だけでは、`.scheduleMany(` が数えられずにすり抜ける)
    expect(("await dispatchResultImports(x);\nexport async function dispatchResultImports(i) {}").match(/(?<!function\s)\bdispatchResultImports\(/g)).toHaveLength(1);
  });

  it("Issue #208・#251・#394・#396・#554: 手動の POST を受けるルートは 11 つだけ(/api/settings・/api/settings/prompt-preview〈Issue #396〉・/api/analyses/run・/api/analyses/run/bulk・/api/results/import・/api/reports/run・/api/monthly-reports/run〈Issue #280〉・/api/race-archive/resume〈Issue #554〉・/api/race-archive/nar/resume〈Issue #635〉・/api/race-archive/oikiri/resume〈Issue #731〉・/api/race-archive/runs/kick。/api/migration/upload は Issue #394 で廃止)。結果の取り込みの POST は、run と同じ守り(readJsonObjectBody)を通り、D1 の列挙 → 日ごとの依頼を dispatchResultImports に任せる", () => {
    const code = stripCode(readTextLf("cloud", "src", "handler.ts"));
    expect(code.length).toBeGreaterThan(1000); // 前提: 読めている
    // POST の分岐は 8 つ(`method === "POST"`。下の path つきの 7 つと、`/api/settings` の pathname の分岐の中で method を見る 1 つ)
    expect((code.match(/method === "POST"/g) ?? []).length).toBe(11);
    const routes = [...code.matchAll(/method === "POST" && new URL\(request\.url\)\.pathname === "([^"]+)"/g)].map((m) => m[1]);
    expect(routes).toEqual(["/api/settings/prompt-preview", "/api/analyses/run", "/api/analyses/run/bulk", "/api/results/import", "/api/reports/run", "/api/monthly-reports/run", "/api/race-archive/resume", "/api/race-archive/nar/resume", "/api/race-archive/oikiri/resume", "/api/race-archive/runs/kick"]); // settings は pathname の分岐の中で method を見る
    expect(code).toMatch(/pathname === "\/api\/settings"/);
    // Issue #396: handlePromptPreview は守りの後で純関数 buildPreviewText を呼ぶだけ。env・D1・DO・R2・netkeiba・LLM・Discord に触れない
    const previewStart = code.indexOf("async function handlePromptPreview(");
    expect(previewStart).toBeGreaterThan(-1);
    const previewBody = code.slice(previewStart, code.indexOf("\n}\n", previewStart));
    expect(previewBody.length).toBeGreaterThan(300); // 前提: 本体を実際に読めている(空振りでない)
    expect(previewBody).toContain("readJsonObjectBody(request, PROMPT_PREVIEW_BODY_MAX_BYTES)");
    expect(previewBody.indexOf("readJsonObjectBody(")).toBeLessThan(previewBody.indexOf("buildPreviewText(")); // 守りが先
    expect(previewBody).toContain("buildPreviewText(");
    for (const forbidden of ["env", ".DB", ".schedule", ".requestPlan(", ".getRaceList(", ".fetchRaw(", ".requestResultImport(", "NETKEIBA_GATE", "ANALYSIS_DETAIL", "ANTHROPIC", "DISCORD", "fetch("]) {
      expect(previewBody, `handlePromptPreview に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect((previewBody + "\nawait env.DB.prepare(x);").includes("env")).toBe(true); // 対照(検出の確認。空振りでない)
    // Issue #554: handleRaceArchiveResume は守り(readJsonObjectBody)の後で、取得の DO の resume だけを呼ぶ。netkeiba・gate・日単位の DO・D1・R2・LLM・Discord に触れない
    const resumeStart = code.indexOf("async function handleRaceArchiveResume(");
    expect(resumeStart).toBeGreaterThan(-1);
    const resumeBody = code.slice(resumeStart, code.indexOf("\n}\n", resumeStart));
    expect(resumeBody.length).toBeGreaterThan(400); // 前提: 本体を実際に読めている(空振りでない)
    expect(resumeBody).toContain("readJsonObjectBody(request, RACE_ARCHIVE_RESUME_BODY_MAX_BYTES)");
    expect(resumeBody.indexOf("readJsonObjectBody(")).toBeLessThan(resumeBody.indexOf(".resume(")); // 守りが先
    expect(resumeBody).toContain(".resume(");
    for (const forbidden of [".fetchRaw(", ".kick(", ".getStatus(", ".schedule", ".requestPlan(", ".getRaceList(", ".requestResultImport(", "NETKEIBA_GATE", "RACE_DAY", "env.DB", "ANALYSIS_DETAIL", "ANTHROPIC", "DISCORD", "fetch("]) {
      expect(resumeBody, `handleRaceArchiveResume に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // handleResultsImport の本体
    const start = code.indexOf("async function handleResultsImport(");
    expect(start).toBeGreaterThan(-1);
    const end = code.indexOf("\n}\n", start);
    const body = code.slice(start, end);
    expect(body.length).toBeGreaterThan(800); // 前提: 本体を実際に読めている(空振りでない)
    expect(body).toContain("readJsonObjectBody(request");
    expect(body.indexOf("readJsonObjectBody(")).toBeLessThan(body.indexOf("dispatchResultImports(")); // 守りが先
    expect(body).toContain("dispatchResultImports(");
    expect(body).toContain("MANUAL_RESULT_MAX_DAYS");
    expect(body).toContain("jstKaisaiDate(");
    for (const forbidden of [".schedule(", ".scheduleMany(", ".requestPlan(", ".getRaceList(", ".fetchRaw(", ".requestResultImport(", "NETKEIBA_GATE", "ANALYSIS_DETAIL", "ANTHROPIC", "DISCORD", "fetch("]) {
      expect(body, `handleResultsImport に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 対照(検出の確認。空振りでない)
    expect((body + "\nstub.requestResultImport(a);").includes(".requestResultImport(")).toBe(true);
  });

  it("Issue #251: 一括の手動起動(POST /api/analyses/run/bulk)は、単独の run と同じ守り(readJsonObjectBody)の後で、日単位の DO の scheduleMany を 1 回だけ呼ぶ。scheduleMany を呼ぶ箇所は handler.ts と DO の委譲の 2 つだけ。netkeiba・LLM・D1・Discord には触れない", () => {
    const code = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = code.indexOf("async function handleRunBulk(");
    expect(start).toBeGreaterThan(-1);
    const end = code.indexOf("\n}\n", start);
    const body = code.slice(start, end);
    expect(body.length).toBeGreaterThan(800); // 前提: 本体を実際に読めている(空振りでない)
    expect(body).toContain("readJsonObjectBody(request, BULK_BODY_MAX_BYTES)");
    expect(body.indexOf("readJsonObjectBody(")).toBeLessThan(body.indexOf("parseBulkBody(")); // 守りが先
    expect(body.indexOf("parseBulkBody(")).toBeLessThan(body.indexOf(".scheduleMany(")); // 検証が先(検証を通ったものだけが DO に届く)
    expect((body.match(/\.scheduleMany\(/g) ?? []).length).toBe(1);
    for (const forbidden of [".schedule(", ".requestPlan(", ".getRaceList(", ".fetchRaw(", ".requestResultImport(", "NETKEIBA_GATE", "ANALYSIS_DETAIL", "env.DB", "ANTHROPIC", "DISCORD", "fetch("]) {
      expect(body, `handleRunBulk に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 入力の検証(parseBulkBody)は、単独の run と同じ検証関数を使い、件数の上限は共有の定数を使う
    const parseStart = code.indexOf("function parseBulkBody(");
    expect(parseStart).toBeGreaterThan(-1);
    const parseBody = code.slice(parseStart, code.indexOf("\n}\n", parseStart));
    expect(parseBody).toContain("validateRaceId(");
    expect(parseBody).toContain("checkRaceDate(");
    expect(parseBody).toContain("MAX_BULK_RACES");
    // scheduleMany の呼び出し(`.scheduleMany(`)を持つファイルは、handler.ts(1)と race-day-do.ts(DO の RPC が core に委譲する 1)だけ
    const srcDir = path.join(ROOT, "cloud", "src");
    const sites: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((name) => name.endsWith(".ts") && name !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(/\.scheduleMany\(/g) ?? []).length;
      if (n > 0) sites[f] = n;
    }
    expect(sites).toEqual({ "handler.ts": 1, "race-day-do.ts": 1 });
    // 対照(検出の確認。空振りでない)
    expect(((body + "\nstub.scheduleMany(a);").match(/\.scheduleMany\(/g) ?? []).length).toBe(2);
  });

  it("Issue #208: 結果のページは、DO の中で gate 経由・キャッシュなしの HttpClient 1 本だけで取る(グローバルの fetch・bypassCache・CachedFetcher 経由では取らない)。D1 に出るのは 1 レースぶんの saveResult だけ", () => {
    const core = stripCode(readTextLf("cloud", "src", "race-day-core.ts"));
    expect(core.length).toBeGreaterThan(5000); // 前提: 読めている
    const count = (pattern: RegExp): number => (core.match(pattern) ?? []).length;
    expect(count(/createGateHttpClient\(/g)).toBe(1); // 取得のクライアントは 1 つ(gate 経由)
    expect(count(/serializeGate\(deps\.gate\)/g)).toBe(1); // 直列化した gate は 1 つ(キャッシュ付きの取得と結果の取得が同じ待ち行列を使う)
    // 【Issue #399(R-9d)で改訂】旧: `this.httpClient.fetchText(` が race-day-core.ts にちょうど 1 件(結果のページの取得は 1 箇所)。結果の取り込みの段階を `race-day-result-stage.ts` に切り出したので、
    // core には 0 件になり、1 件は段階のファイルに移った(cloud/src 全体でも 1 件のまま)。
    // 保証していたことは変わらない: (1) 結果のページの取得は cloud/src 全体で 1 箇所(段階の `runStep`) (2) その取得口は、本体が gate 経由で作った `httpClient` そのもの(キャッシュを通る取得口ではない)。
    // (2) は、段階を作る箇所(`new ResultStage({ ... })`)に何を渡すかの検査(下の「配線」)で守る: 切り出しによって、取得口を差し替える余地が配線に移ったため。
    expect(count(/this\.httpClient\.fetchText\(/g)).toBe(0);
    const fetchTextSites: Record<string, number> = {};
    for (const f of readdirSync(path.join(ROOT, "cloud", "src")).filter((name) => name.endsWith(".ts") && name !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(/this\.httpClient\.fetchText\(/g) ?? []).length;
      if (n > 0) fetchTextSites[f] = n;
    }
    expect(fetchTextSites).toEqual({ "race-day-result-stage.ts": 1 });
    expect(count(/(\.|await\s+)fetch\(/g)).toBe(0); // グローバルの fetch に出ない
    // 【Issue #283で改訂】旧: `bypassCache` が race-day-core.ts に 0 件(結果のページを、キャッシュを通す取得〈CachedFetcher〉の bypassCache では取らない)。
    // 地方三連単の段階(`runNarTrifectaStep`)が、オッズの軸の本文をキャッシュに積むために `{ bypassCache: true }` で CachedFetcher を呼ぶので、1 件になった。
    // 保証していたことは変わらない: 結果のページの取得(runResultStep)に `bypassCache` は無く(下の本体の検査)、この 1 件は runNarTrifectaStep の中にだけある。
    // 【Issue #338で改訂】旧: 1 件(runNarTrifectaStep の中だけ)。締切の直前の再計算の取得口(`closeFetcher`)が、オッズの URL だけ `{ ...options, bypassCache: true }` で CachedFetcher を呼ぶので、2 件になった。
    // 保証していたことは変わらない: 結果のページの取得(runResultStep)に `bypassCache` は無く(下の本体の検査)、2 件は runNarTrifectaStep と closeFetcher の中にだけある(どちらもオッズ。それ以外の URL は cacheOnly)。
    // 【Issue #399(R-9a)で改訂】旧: `bypassCache` が race-day-core.ts に 2 件(runNarTrifectaStep と closeFetcher)。締切の再計算の段階を `race-day-close-stage.ts` に切り出したので、
    // core には runNarTrifectaStep の 1 件だけが残り、closeFetcher の 1 件は段階のファイルに移った(合計は 2 件のまま)。
    // 保証していたことは変わらない: (1) 結果のページの取得(`runResultStep`。R-9d で `ResultStage.runStep` に移った)に `bypassCache` は無い(下の本体の検査) (2) `bypassCache` があるのはオッズの取得 2 箇所
    // (core の runNarTrifectaStep と段階の closeFetcher)だけで、cloud/src の他のファイルには無い (3) 締切の取得口の形(オッズの URL だけ bypassCache・それ以外はキャッシュ専用)は段階のファイルで同じ検査をする。
    expect(count(/bypassCache/g)).toBe(1);
    const closeStage = stripCode(readTextLf("cloud", "src", "race-day-close-stage.ts"));
    expect(closeStage.length).toBeGreaterThan(3000); // 前提: 段階のファイルを読めている
    expect((closeStage.match(/bypassCache/g) ?? []).length).toBe(1);
    const bypassSites: Record<string, number> = {};
    for (const f of readdirSync(path.join(ROOT, "cloud", "src")).filter((name) => name.endsWith(".ts") && name !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(/\bbypassCache\b/g) ?? []).length;
      if (n > 0) bypassSites[f] = n;
    }
    expect(bypassSites).toEqual({ "race-day-core.ts": 1, "race-day-close-stage.ts": 1 });
    const stageStart = core.indexOf("private async runNarTrifectaStep(");
    expect(stageStart).toBeGreaterThan(-1);
    const stageEnd = core.indexOf("\n  }\n", stageStart);
    expect(core.slice(stageStart, stageEnd)).toContain("bypassCache");
    const closeStart = closeStage.indexOf("private closeFetcher(");
    expect(closeStart).toBeGreaterThan(-1);
    const closeBody = closeStage.slice(closeStart, closeStage.indexOf("\n  }\n", closeStart));
    expect(closeBody.length).toBeGreaterThan(500); // 前提: 本体を実際に読めている
    expect(closeBody).toContain("ODDS_URL_PATTERN.test(url)"); // オッズの URL だけ
    expect(closeBody).toContain("bypassCache: true");
    expect(closeBody).toContain("this.cacheOnly.fetchText("); // それ以外(出馬表・戦績・調教)はキャッシュ専用=ネットワークに出ない
    expect(count(/this\.setAlarm\(/g)).toBe(1); // アラームを張るのは rearm の 1 箇所だけ
    // 【Issue #399(R-9d)で改訂】旧: core の `private async runResultStep(` の本体を検査していた。結果の取り込みの段階を `race-day-result-stage.ts` に切り出したので、
    // 同じ検査(`toContain` の 4 項目・`forbidden` の全項目・本体長)を、段階の `async runStep(` の本体に対して行う。項目は 1 つも減らしていない。
    // 保証していたことは変わらない: 結果のステップの本体は、キャッシュ付きの取得(networkFetcher・cacheOnly)を使わず、D1 は saveResult の 1 経路だけ。
    // 加えて、段階を作る配線(core の `new ResultStage({ ... })`)に、取得口として `httpClient: this.httpClient` が渡り、キャッシュ系・分析の保存先が渡らないことを検査する(切り出しで新たに必要になった保証)。
    const stage = stripCode(readTextLf("cloud", "src", "race-day-result-stage.ts"));
    expect(stage.length).toBeGreaterThan(3000); // 前提: 段階のファイルを読めている
    const start = stage.indexOf("async runStep(");
    expect(start).toBeGreaterThan(-1);
    const end = stage.indexOf("\n  }\n", start);
    const body = stage.slice(start, end);
    expect(body.length).toBeGreaterThan(1500); // 前提: 本体を実際に読めている
    const wireStart = core.indexOf("new ResultStage({");
    expect(wireStart).toBeGreaterThan(-1);
    expect(core.indexOf("new ResultStage({", wireStart + 1)).toBe(-1); // 段階を作る箇所は 1 つ
    const wireEnd = core.indexOf("\n    });", wireStart);
    expect(wireEnd).toBeGreaterThan(wireStart);
    const wiring = core.slice(wireStart, wireEnd);
    expect(wiring.length).toBeGreaterThan(100); // 前提: 配線を実際に読めている
    expect(wiring).toContain("httpClient: this.httpClient,"); // 取得口は gate 経由・キャッシュなしの HttpClient そのもの
    for (const forbidden of ["this.cache", "cacheOnly", "networkFetcher", "this.sink"]) {
      expect(wiring, `ResultStage の配線に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect(body).toContain("this.httpClient.fetchText(");
    expect(body).toContain("importRaceResult(");
    expect(body).toContain("this.resultStore!.saveResult(");
    expect(body).toContain("winPayouts.length === 0"); // 払戻のテーブルが出てから保存する
    expect(body).not.toContain("bypassCache"); // 結果の取得は、キャッシュを通す取得の bypassCache では取らない(旧: ファイル全体で 0 件)
    for (const forbidden of ["networkFetcher", "cacheOnly", "this.cache", "this.sink", "loadSettings", "fetch("]) {
      expect(body.replace(/this\.httpClient\.fetchText\(/g, ""), `ResultStage.runStep に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 結果のステップを動かす条件(resultsRunnable)を、アラームの候補(rearm)と実行(runNextStep)の両方が使う
    expect(count(/this\.resultsRunnable\(\)/g)).toBe(2);
  });

  it("Issue #399(R-9e e2): 計画の昇格の段階(race-day-promote-stage.ts)は、アラーム・取得口・キャッシュ・保存に触れない。段階を作る配線(core の new PromoteStage)も、取得口・キャッシュ・アラームを渡さない", () => {
    // 昇格は D1 に手動の分析の有無を問い合わせる(findRecentByRace)だけで、netkeiba に出ず、D1 に書かず、アラームも張らない(張り直しは本体の armAlarm)。
    // 切り出しによって、取得口やアラームを段階に渡せる余地が配線に移ったため、段階の本文と配線の両方を検査する。
    const stage = stripCode(readTextLf("cloud", "src", "race-day-promote-stage.ts"));
    expect(stage.length).toBeGreaterThan(3000); // 前提: 段階のファイルを読めている
    expect(stage).toContain(".findRecentByRace("); // 前提: 段階が使う保存先の窓口はこれ(読み取りだけ)
    const stageForbidden = ["setAlarm(", "rearm(", "armAlarm(", "fetch(", "networkFetcher", "cacheOnly", "httpClient", ".save(", "saveClose("];
    const found = (text: string): string[] => stageForbidden.filter((f) => text.includes(f));
    expect(found(stage)).toEqual([]);
    // 対照(検出の確認。空振りでない): 禁止の文字列を含む本文は検出する
    expect(found(`${stage}\nthis.setAlarm(1);\nthis.sink.save(x);`)).toEqual(["setAlarm(", ".save("]);
    const core = stripCode(readTextLf("cloud", "src", "race-day-core.ts"));
    const wireStart = core.indexOf("new PromoteStage({");
    expect(wireStart).toBeGreaterThan(-1);
    expect(core.indexOf("new PromoteStage({", wireStart + 1)).toBe(-1); // 段階を作る箇所は 1 つ
    const wireEnd = core.indexOf("\n    });", wireStart);
    expect(wireEnd).toBeGreaterThan(wireStart);
    const wiring = core.slice(wireStart, wireEnd);
    expect(wiring.length).toBeGreaterThan(200); // 前提: 配線を実際に読めている
    expect(wiring).toContain("plan: this.plan,"); // 前提: 配線の中身を読めている(計画の表)
    expect(wiring).toContain("sink: this.sink,"); // 保存先は本体の sink(段階の型が findRecentByRace だけに狭める)
    for (const forbidden of ["setAlarm", "this.cache", "httpClient", "cacheOnly", "networkFetcher"]) {
      expect(wiring, `PromoteStage の配線に ${forbidden} が無い`).not.toContain(forbidden);
    }
  });

  it("Issue #399(R-9e e1): 計画の一覧と確定の段階(race-day-plan-stage.ts)は、アラーム・取得口・キャッシュに触れず、一覧の取得は注入された getRaceList だけを通る。段階を作る配線(core の new PlanStage)も、取得口・キャッシュ・アラームを渡さない", () => {
    // 一覧と確定は、一覧の取得を本体の getRaceList(gate 経由のキャッシュ・合流・掃除のアラームを持つ)に任せ、計画の表・タスクの表(注入された関数)・結果の行(注入された関数)を書くだけで、
    // netkeiba に直接出ず、アラームも張らない(張り直しは本体の armAlarm)。切り出しによって、取得口やアラームを段階に渡せる余地が配線に移ったため、段階の本文と配線の両方を検査する。
    const stage = stripCode(readTextLf("cloud", "src", "race-day-plan-stage.ts"));
    expect(stage.length).toBeGreaterThan(3000); // 前提: 段階のファイルを読めている
    expect(stage).toContain("this.getRaceList(kaisaiDate, venue)"); // 前提: 一覧の取得の窓口はこれ(注入された本体の getRaceList)
    expect(stage).toContain("this.enqueueSameDayResults(kaisaiDate, nowMs)"); // 前提: 結果の行を積む窓口はこれ(注入された本体の関数)
    const stageForbidden = ["setAlarm(", "rearm(", "armAlarm(", "fetch(", "networkFetcher", "cacheOnly", "httpClient"];
    const found = (text: string): string[] => stageForbidden.filter((f) => text.includes(f));
    expect(found(stage)).toEqual([]);
    // 対照(検出の確認。空振りでない): 禁止の文字列を含む本文は検出する
    expect(found(`${stage}\nthis.setAlarm(1);\nthis.httpClient.get(x);`)).toEqual(["setAlarm(", "httpClient"]);
    const core = stripCode(readTextLf("cloud", "src", "race-day-core.ts"));
    const wireStart = core.indexOf("new PlanStage({");
    expect(wireStart).toBeGreaterThan(-1);
    expect(core.indexOf("new PlanStage({", wireStart + 1)).toBe(-1); // 段階を作る箇所は 1 つ
    const wireEnd = core.indexOf("\n    });", wireStart);
    expect(wireEnd).toBeGreaterThan(wireStart);
    const wiring = core.slice(wireStart, wireEnd);
    expect(wiring.length).toBeGreaterThan(400); // 前提: 配線を実際に読めている
    expect(wiring).toContain("plan: this.plan,"); // 前提: 配線の中身を読めている(計画の表)
    expect(wiring).toContain("getRaceList: (kaisaiDate, venue) => this.getRaceList(kaisaiDate, venue),"); // 一覧の取得は本体の getRaceList だけ(gate の取得口を直接渡さない)
    for (const forbidden of ["setAlarm", "this.cache", "httpClient", "cacheOnly", "networkFetcher"]) {
      expect(wiring, `PlanStage の配線に ${forbidden} が無い`).not.toContain(forbidden);
    }
  });

  it("Issue #399(R-9e e3): 救済の段階(race-day-rescue-stage.ts)は、アラーム・取得口・キャッシュに触れず、通知は材料を積むだけで送らない。段階を作る配線(core の new RescueStage)も、取得口・キャッシュ・アラームを渡さず、notifier そのものは渡さない(有無の boolean だけ)", () => {
    // 救済は、計画の表(会場・タスク)と判定の永続化(meta)と通知の材料(race_day_notify の ready の行)を書くだけで、netkeiba に直接出ず、アラームも張らず、Discord にも送らない
    // (張り直しは本体の armAlarm、送るのは NotifyStage)。切り出しによって、取得口・アラーム・送信の口を段階に渡せる余地が配線に移ったため、段階の本文と配線の両方を検査する。
    const stage = stripCode(readTextLf("cloud", "src", "race-day-rescue-stage.ts"));
    expect(stage.length).toBeGreaterThan(3000); // 前提: 段階のファイルを読めている
    expect(stage).toContain("this.notifyStore.putReady("); // 前提: 通知は材料を積む窓口(putReady)だけ
    expect(stage).toContain("this.enqueueTask(row.race_id,"); // 前提: タスクを積む窓口はこれ(注入された本体の関数)
    const stageForbidden = ["setAlarm(", "rearm(", "armAlarm(", "fetch(", "networkFetcher", "cacheOnly", "httpClient", "notifier.send"];
    const found = (text: string): string[] => stageForbidden.filter((f) => text.includes(f));
    expect(found(stage)).toEqual([]);
    // 対照(検出の確認。空振りでない): 禁止の文字列を含む本文は検出する
    expect(found(`${stage}\nthis.setAlarm(1);\nthis.notifier.send(x);`)).toEqual(["setAlarm(", "notifier.send"]);
    const core = stripCode(readTextLf("cloud", "src", "race-day-core.ts"));
    const wireStart = core.indexOf("new RescueStage({");
    expect(wireStart).toBeGreaterThan(-1);
    expect(core.indexOf("new RescueStage({", wireStart + 1)).toBe(-1); // 段階を作る箇所は 1 つ
    const wireEnd = core.indexOf("\n    });", wireStart);
    expect(wireEnd).toBeGreaterThan(wireStart);
    const wiring = core.slice(wireStart, wireEnd);
    expect(wiring.length).toBeGreaterThan(300); // 前提: 配線を実際に読めている
    expect(wiring).toContain("plan: this.plan,"); // 前提: 配線の中身を読めている(計画の表)
    expect(wiring).toContain("notifierEnabled: this.notifier !== undefined,"); // 送信の口は渡さず、有無だけを値で渡す
    for (const forbidden of ["setAlarm", "this.cache", "httpClient", "cacheOnly", "networkFetcher"]) {
      expect(wiring, `RescueStage の配線に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // notifier オブジェクトそのものを渡さない: this.notifier の出現は `this.notifier !== undefined` の形だけ
    const notifierRefs = wiring.match(/this\.notifier\b(?!\s*!==\s*undefined)/g) ?? [];
    expect(notifierRefs, "RescueStage の配線に notifier そのもの(this.notifier の !== undefined 以外の参照)が無い").toEqual([]);
    // 対照(検出の確認。空振りでない): notifier そのものを渡す配線は検出する
    expect(`${wiring}\n      notifier: this.notifier,`.match(/this\.notifier\b(?!\s*!==\s*undefined)/g) ?? []).toEqual(["this.notifier"]);
  });

  it("Issue #206: binding の使用箇所を概念で走査する(cloud/src の全ファイル)。env.RACE_DAY・env.NETKEIBA_GATE に触れるファイルと回数が固定で、新しい経路は赤になる", () => {
    const srcDir = path.join(ROOT, "cloud", "src");
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && f !== "client-bundle.generated.ts");
    expect(files.length).toBeGreaterThan(30); // 前提: 走査が空振りしていない
    const found: Record<string, { RACE_DAY: number; NETKEIBA_GATE: number }> = {};
    for (const f of files) {
      const c = stripCode(readTextLf("cloud", "src", f));
      const race = (c.match(/\benv\.RACE_DAY\b/g) ?? []).length;
      const gate = (c.match(/\benv\.NETKEIBA_GATE\b/g) ?? []).length;
      if (race + gate > 0) {
        found[f] = { RACE_DAY: race, NETKEIBA_GATE: gate };
      }
    }
    expect(found).toEqual({
      // 手動の入口: raceDayStub の 1 行(doStub の 1 回)+ 確認用・health の gate(2 箇所 × 1 回)。Issue #811 で `get`+`idFromName` の 2 回から `doStub(ns, name)` の 1 回になった
      "handler.ts": { RACE_DAY: 1, NETKEIBA_GATE: 2 },
      // 定時の入口: DO の stub を 1 行で引く(get と idFromName の 2 回)。NETKEIBA_GATE には触れない
      "scheduled.ts": { RACE_DAY: 1, NETKEIBA_GATE: 0 },
      // DO の中: 取得の出口(gate)を引く 1 行(get と idFromName の 2 回)
      "race-day-do.ts": { RACE_DAY: 0, NETKEIBA_GATE: 1 },
      // 結果の補完の DO(Issue #217): 日単位の DO を引く 1 行・gate の状態(status)を読む 1 行(それぞれ get と idFromName の 2 回)。取得(fetchRaw・postRaw)は呼ばない(下の専用の検査)
      "result-backfill-do.ts": { RACE_DAY: 1, NETKEIBA_GATE: 1 },
      // 過去の結果の取得の DO(Issue #554): 日単位の DO を引く 1 行(`getPlanProgress` の読み取りだけ)・gate を引く 1 行(`status()` と `fetchRaw()`。それぞれ get と idFromName の 2 回)。専用の検査は下の「Issue #554」
      "race-archive-fetch-do.ts": { RACE_DAY: 1, NETKEIBA_GATE: 1 },
    });
    // 対照(検出の確認。空振りでない): 余計な経路を足した本文は拾う
    expect(("const s = env.RACE_DAY.get(x);").match(/\benv\.RACE_DAY\b/g)).toHaveLength(1);
  });

  it("Issue #206 G-E3: GET /api/plan の関数(handlePlan)は読み取りの RPC だけを呼ぶ。取得・予約・計画の依頼・gate・D1・R2・LLM・Webhook に触れない", () => {
    const code = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = code.indexOf("async function handlePlan(");
    expect(start).toBeGreaterThan(-1);
    const end = code.indexOf("\n}\n", start);
    const body = code.slice(start, end);
    expect(body.length).toBeGreaterThan(500); // 前提: 本体を実際に読めている(空振りでない)
    expect(body).toContain(".getPlanProgress(");
    expect(body).toContain(".getAutoRunResults(");
    expect(body).toContain(".getNotifications(");
    expect(body).toContain(".getResultImportProgress("); // Issue #208: 結果の取り込みの観測(読み取り)
    expectCrossSiteCheckFirst("handlePlan", body, ["raceDayStub(", ".getPlanProgress("]);
    expect(body).toContain("raceDayStub(");
    for (const forbidden of [".schedule(", ".scheduleMany(", ".requestPlan(", ".requestResultImport(", "dispatchResultImports(", "D1ResultStore", ".getRaceList(", ".fetchRaw(", ".getBoard(", "NETKEIBA_GATE", "env.DB", "ANALYSIS_DETAIL", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "webhook", "fetch("]) {
      expect(body, `handlePlan に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // DISCORD_WEBHOOK_URL を読むのは /api/health の「登録の有無」の 1 箇所だけ(値は返さない)
    expect((code.match(/env\.DISCORD_WEBHOOK_URL/g) ?? []).length).toBe(1);
    // 対照(検出の確認。空振りでない): 取得口を足した本文は拾う
    expect((body + "\nstub.getRaceList(a, b);").includes(".getRaceList(")).toBe(true);
  });

  it("Issue #336・#361: GET /api/targets の関数(handleTargets)と、その部品(targets-repository.ts・targets-view.ts・targets-ledger.ts)は読み取りだけ。D1 の集計と DO の getPlanProgress・getTargetsLedger(どちらも読み取り)の 2 つ以外は呼ばない。収支の計算は Worker でしない。R2・netkeiba・gate・LLM・Webhook に触れない", () => {
    const code = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = code.indexOf("async function handleTargets(");
    expect(start).toBeGreaterThan(-1);
    const end = code.indexOf("\n}\n", start);
    const body = code.slice(start, end);
    expect(body.length).toBeGreaterThan(500); // 前提: 本体を実際に読めている(空振りでない)
    for (const required of [".getPlanProgress(", ".getTargetsLedger(", "raceDayStub(", "D1TargetsStore", "env.DB"]) {
      expect(body, `handleTargets に ${required} がある`).toContain(required);
    }
    expectCrossSiteCheckFirst("handleTargets", body, ["env.DB", "D1TargetsStore", "raceDayStub("]);
    // DO の RPC は getPlanProgress と getTargetsLedger(Issue #361。収支の途中経過の計算。読み取りだけ。下の専用の検査)の 2 つだけ(`.get〇〇(` の出現を数える。時刻の `.getTime(` は DO ではないので除く)
    expect((body.match(/\.get(?!Time\()[A-Z][A-Za-z]*\(/g) ?? []).sort()).toEqual([".getPlanProgress(", ".getTargetsLedger("]);
    for (const forbidden of [".schedule(", ".scheduleMany(", ".requestPlan(", ".requestResultImport(", "dispatchResultImports(", ".getRaceList(", ".fetchRaw(", ".getBoard(", ".getAutoRunResults(", ".getNotifications(", ".getResultImportProgress(", "readLedger(", "buildTargetsLedger(", "computeVerifyReport", "NETKEIBA_GATE", "ANALYSIS_DETAIL", "D1AnalysisStore", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "webhook", "fetch("]) {
      expect(body, `handleTargets に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 部品(D1 の読み取りと整形)も、R2・取得・LLM・通知を import も参照もしない
    for (const file of ["targets-repository.ts", "targets-view.ts", "targets-ledger.ts"]) {
      const part = stripCode(readTextLf("cloud", "src", file));
      expect(part.length, file).toBeGreaterThan(500); // 前提: 実際に読めている
      for (const forbidden of ["R2", "bucket", "Bucket", "gate", "Gate", "netkeiba", "anthropic", "Anthropic", "webhook", "Webhook", "fetch(", "cloudflare:workers"]) {
        expect(part, `${file} に ${forbidden} が無い`).not.toContain(forbidden);
      }
    }
    // 対照(検出の確認。空振りでない): 取得口・R2 を足した本文は拾う
    expect((body + "\nstub.getRaceList(a, b);").includes(".getRaceList(")).toBe(true);
    expect(("const b = env.ANALYSIS_DETAIL;").includes("ANALYSIS_DETAIL")).toBe(true);
  });

  it("Issue #361: 日単位の DO の RPC getTargetsLedger(収支の途中経過の計算)は読み取りだけ。状態を変えず、netkeiba・gate・R2・LLM・通知に出ない。Worker Free の CPU 10ms に収まらない計算なので、Worker ではなくここで行う", () => {
    const code = stripCode(readTextLf("cloud", "src", "race-day-do.ts"));
    const start = code.indexOf("getTargetsLedger(input");
    expect(start).toBeGreaterThan(-1);
    const end = code.indexOf("\n  }\n", start);
    const body = code.slice(start, end);
    expect(body.length).toBeGreaterThan(200); // 前提: 本体を実際に読めている(空振りでない)
    for (const required of ["getTargetsLedgerWire(", "this.core.getPlanProgress()", "this.core.getResultImportProgress()", "D1TargetsStore", "readLedger("]) {
      expect(body, `getTargetsLedger に ${required} がある`).toContain(required);
    }
    // 状態を変える・外に出る経路を呼ばない(this.core の呼び出しは、読み取りの 2 つだけ)
    expect((body.match(/this\.core\.[A-Za-z]+\(/g) ?? []).sort()).toEqual(["this.core.getPlanProgress(", "this.core.getResultImportProgress("]);
    for (const forbidden of ["schedule", "requestPlan", "requestResultImport", "fetchRaw", "postRaw", "NETKEIBA_GATE", "ANALYSIS_DETAIL", "ANTHROPIC", "DISCORD", "webhook", "fetch(", "setAlarm", "storage", ".put(", "D1ResultStore", "D1AnalysisStore", ".run(", ".exec("]) {
      expect(body, `getTargetsLedger に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 計算の本体(targets-ledger.ts)が呼ぶ DO・D1 は、渡された読み取り口だけ(自分では何にも触れない)。D1 の読み取り(targets-repository.ts)の SQL は SELECT だけ
    const ledger = stripCode(readTextLf("cloud", "src", "targets-ledger.ts"));
    expect(ledger).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE)\b/);
    const repo = stripCode(readTextLf("cloud", "src", "targets-repository.ts"));
    const verifyRead = stripCode(readTextLf("cloud", "src", "verify-read.ts"));
    for (const [file, source] of [["targets-repository.ts", repo], ["verify-read.ts", verifyRead]] as const) {
      expect(source, `${file} に書き込みの SQL が無い`).not.toMatch(/\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM|REPLACE INTO)\b/);
    }
    // 対照(検出の確認。空振りでない): 書き込み・取得を足した本文は拾う
    expect(("this.core.requestPlan(x);").match(/this\.core\.[A-Za-z]+\(/g)).toEqual(["this.core.requestPlan("]);
    expect(/\b(INSERT INTO|UPDATE \w+ SET)\b/.test("UPDATE analyses SET a = 1")).toBe(true);
  });

  it("Issue #184: 静的アセット([assets])を使わない。クライアントの JS は Worker が認証の後ろで配る(run_worker_first を付け忘れると認証を素通りする配信の経路ができるため、そもそも置かない)", () => {
    expect(tomlCode).not.toMatch(/^\[assets\]/m);
    expect(tomlCode).not.toMatch(/^\s*run_worker_first\s*=/m);
    expect(tomlCode).not.toMatch(/^\s*assets\s*=/m);
    // 検出の確認(空振りでない): 書かれていれば拾える形
    expect('[assets]\ndirectory = "./public"\n').toMatch(/^\[assets\]/m);
  });

  it("設定値(チーム名・AUD・メール)を [vars] に置かず、secrets.required も使わない(未設定は Worker が 403 で受ける)", () => {
    // Issue #655: [vars] に置いてよいのは過去の結果の取得の時間帯・間隔の 3 つと、#642 の 1 晩の上限(Issue #669)と、JRA のオッズを使うか(Issue #675)の 5 つだけ(下のテストが中身を固定する)。それ以外のキーは置かない
    const varsBody = /^\[vars\]\n((?:[^\[\n][^\n]*\n|\n)*)/m.exec(tomlCode)?.[1] ?? "";
    const varKeys = [...varsBody.matchAll(/^([A-Z_]+)\s*=/gm)].map((m) => m[1]);
    expect(varKeys.sort()).toEqual(["JRA_BABA_PAST_BACKFILL_ENABLED", "JRA_BLINKER_BACKFILL_ENABLED", "JRA_FETCH_VIA_PROXY", "JRA_ODDS_ENABLED", "NAR_ODDS_ENABLED", "PERSON_STATS_ENABLED", "PERSON_YEAR_READ_ENABLED", "RACE_ARCHIVE_MIN_INTERVAL_MS", "RACE_ARCHIVE_NAR_NIGHTLY_LIMIT", "RACE_ARCHIVE_OIKIRI_MIN_INTERVAL_MS", "RACE_ARCHIVE_OIKIRI_NIGHTLY_LIMIT", "RACE_ARCHIVE_SKIP_RACE_DAY", "RACE_ARCHIVE_WINDOW_END_MIN", "RACE_MARKET_EDGE_NIGHTLY_LIMIT"]); // Issue #635: 地方の交流重賞の取得の 1 晩の上限(RACE_ARCHIVE_NAR_NIGHTLY_LIMIT)を足した
    expect(tomlCode).not.toMatch(/ACCESS_(TEAM_NAME|AUD|ALLOWED_EMAIL)/);
    expect(tomlCode).not.toMatch(/^\[secrets\]/m);
    expect(tomlCode).not.toMatch(/keep_vars/);
  });

  it("Issue #729 段階 B: 開催日の DO は、騎手・調教師の成績の保存先を var PERSON_YEAR_READ_ENABLED で切り替えて作る(本番の値は \"1\"。\"0\" で netkeiba に戻す)", () => {
    const src = readTextLf("cloud", "src", "race-day-do.ts");
    expect(src).toMatch(/\.\.\.createPersonStatsStores\(env\.DB, env\.PERSON_YEAR_READ_ENABLED\),/);
    expect(src).not.toMatch(/new D1(Jockey|Trainer)ResultsStore/);
  });

  it("Issue #655・#669: 過去の結果の取得の本番の値は、時間帯の終わり 1440(終日)・開催日も取る(\"0\")・間隔 20000 ミリ秒(2026-11-15 の #745 で一度 30000 に広げ、2026-11-16 に #670 で 1 レースあたりの書き込みが減ったので 20000 に戻した)(書き込みが Free の 1 日 10 万行に迫ったため5000 から広げた)。#642 の 1 晩の上限は 1〜20000 未満の数(止める \"0\" ではない)。取得の止める・件数・行数の上限の var は置かない。コードの既定(8:30・休む・5000)は変えない", () => {
    expect(tomlCode).toMatch(/^\[vars\]\nRACE_ARCHIVE_WINDOW_END_MIN = "1440"\nRACE_ARCHIVE_SKIP_RACE_DAY = "0"\nRACE_ARCHIVE_MIN_INTERVAL_MS = "20000"\nRACE_ARCHIVE_NAR_NIGHTLY_LIMIT = "1000"\nRACE_ARCHIVE_OIKIRI_NIGHTLY_LIMIT = "8000"\nRACE_ARCHIVE_OIKIRI_MIN_INTERVAL_MS = "10000"\nRACE_MARKET_EDGE_NIGHTLY_LIMIT = "10000"\nJRA_ODDS_ENABLED = "1"\nJRA_BLINKER_BACKFILL_ENABLED = "1"\nPERSON_STATS_ENABLED = "1"\nPERSON_YEAR_READ_ENABLED = "1"\nJRA_BABA_PAST_BACKFILL_ENABLED = "1"\nJRA_FETCH_VIA_PROXY = "1"\nNAR_ODDS_ENABLED = "1"$/m);
    // Issue #669: #642 の上限は、止める "0" ではなく、既定(20000)より小さい正の整数。取得の間隔は parseArchiveMinIntervalMs の範囲(1500〜60000)内
    const edgeLimit = Number(/^RACE_MARKET_EDGE_NIGHTLY_LIMIT = "(\d+)"$/m.exec(tomlCode)?.[1]);
    expect(edgeLimit).toBeGreaterThanOrEqual(1);
    expect(edgeLimit).toBeLessThan(20_000);
    const intervalMs = Number(/^RACE_ARCHIVE_MIN_INTERVAL_MS = "(\d+)"$/m.exec(tomlCode)?.[1]);
    expect(intervalMs).toBeGreaterThanOrEqual(1500);
    expect(intervalMs).toBeLessThanOrEqual(60_000);
    expect(tomlCode).not.toMatch(/^RACE_ARCHIVE_(NIGHTLY_LIMIT|NIGHTLY_ROWS_LIMIT)\s*=/m);
    // 変換の行数の上限と時間帯の終わりは、コードの既定(60,000 行・8:30)で動かす。2026-11-18 の一時の上書き(80,000・1230)は 11/21 の開催の前に外した。DO が var を読む配線は別のテストが固定する
    expect(tomlCode).not.toMatch(/^RACE_ARCHIVE_RUNS_NIGHTLY_LIMIT\s*=/m);
    expect(tomlCode).not.toMatch(/^RACE_ARCHIVE_RUNS_WINDOW_END_MIN\s*=/m);
    // Issue #635: 地方の交流重賞の取得の 1 晩の上限は、止める "0" ではなく正の整数(本番の値は 1000。2026-11-16 に 150 から上げた)。時間帯・間隔の地方用の var は置かず、コードの既定(0:00〜8:30・20 秒)で動く
    expect(Number(/^RACE_ARCHIVE_NAR_NIGHTLY_LIMIT = "(\d+)"$/m.exec(tomlCode)?.[1])).toBe(1000);
    expect(tomlCode).not.toMatch(/^RACE_ARCHIVE_NAR_(WINDOW_END_MIN|MIN_INTERVAL_MS|NIGHTLY_ROWS_LIMIT)\s*=/m);
    // Issue #731: 追い切りの取得の 1 晩の上限は、止める "0" ではなく正の整数(本番の値は 4000。30 で始め、1000 を経て、2026-11-11 に 4000 へ上げた。ユーザーの指示で地方より追い切りを優先)。時間帯・間隔の追い切り用の var は置かず、コードの既定(終日・20 秒)で動く
    expect(Number(/^RACE_ARCHIVE_OIKIRI_NIGHTLY_LIMIT = "(\d+)"$/m.exec(tomlCode)?.[1])).toBe(8000);
    // 2026-11-12: 追い切りの取得の間隔だけ var で 10 秒にする(ユーザーの指示「ブリンカーより追い切り優先」)。parseArchiveMinIntervalMs の範囲(1500〜60000)内。時間帯・行数の上限の var は置かない
    expect(Number(/^RACE_ARCHIVE_OIKIRI_MIN_INTERVAL_MS = "(\d+)"$/m.exec(tomlCode)?.[1])).toBe(10_000);
    expect(tomlCode).not.toMatch(/^RACE_ARCHIVE_OIKIRI_(WINDOW_END_MIN|NIGHTLY_ROWS_LIMIT)\s*=/m);
    // Issue #675: JRA のオッズを使う(既定は使う。"0" だけが無効)。DO のラッパは var を見て取得口を渡すかを決め、無効なら渡さない
    expect(Number(/^JRA_ODDS_ENABLED = "(\d+)"$/m.exec(tomlCode)?.[1])).toBe(1);
    const raceDayDo = readTextLf("cloud", "src", "race-day-do.ts");
    expect(raceDayDo).toContain("isJraOddsDisabled(env.JRA_ODDS_ENABLED)");
    // #680: 取得口の組み立ては jra-fetchers.ts(馬場とオッズが同じ間隔を共有する)。無効のときは fetchJraOdds が無く、DO は無いときは渡さない
    expect(raceDayDo).toMatch(/createJraFetchers\(\{ oddsEnabled: !isJraOddsDisabled\(env\.JRA_ODDS_ENABLED\), fetch: jraFetch \}\)/);
    expect(raceDayDo).toMatch(/\.\.\.\(jraFetchers\.fetchJraOdds === undefined \? \{\} : \{ fetchJraOdds: jraFetchers\.fetchJraOdds \}\)/);
    // Issue #919: 地方の当日オッズファイルの記録(既定は動く。"0" だけが無効)。DO のラッパは var を見て取得口と保存先を渡すかを決め、無効なら渡さない
    expect(Number(/^NAR_ODDS_ENABLED = "(\d+)"$/m.exec(tomlCode)?.[1])).toBe(1);
    expect(raceDayDo).toContain("isNarOddsDisabled(env.NAR_ODDS_ENABLED)");
    expect(raceDayDo).toMatch(/\.\.\.\(narOddsStore === undefined \? \{\} : \{ fetchNarOdds: createNarOddsFetcher\(/);
    // 検出の確認(空振りでない): 止める値が書かれていれば拾える形
    expect('RACE_ARCHIVE_NIGHTLY_LIMIT = "0"\n').toMatch(/^RACE_ARCHIVE_(NIGHTLY_LIMIT|NIGHTLY_ROWS_LIMIT|RUNS_NIGHTLY_LIMIT)\s*=/m);
    const code = readTextLf("cloud", "src", "race-archive-fetch-core.ts");
    expect(code).toMatch(/export const ARCHIVE_WINDOW_END_MIN = 8 \* 60 \+ 30;/);
    const doCode = readTextLf("cloud", "src", "race-archive-fetch-do.ts");
    expect(doCode).toContain("this.env.RACE_ARCHIVE_WINDOW_END_MIN");
    expect(doCode).toContain("this.env.RACE_ARCHIVE_SKIP_RACE_DAY");
    expect(doCode).toContain("this.env.RACE_ARCHIVE_MIN_INTERVAL_MS");
    expect(code).toMatch(/export const ARCHIVE_REQUEST_INTERVAL_MS = 5000;/);
  });

  it("本番の main は src/worker.ts で、smoke 専用エントリ(偽ソケット。smoke.ts が一時設定でだけ指す)を指さない", () => {
    expect(tomlCode).toMatch(/^main = "src\/worker\.ts"$/m);
    expect(tomlCode).not.toMatch(/smoke/i);
    const smoke = readTextLf("cloud", "smoke.ts");
    expect(smoke).toContain('main = "smoke-worker.ts"');
    expect(existsSync(path.join(ROOT, "cloud", "smoke-worker.ts"))).toBe(true);
  });

  it("Issue #217: smoke は結果の補完を止めて動かす(CI の smoke が補完の窓〈JST 1:00〜6:00〉に当たっても、netkeiba に出ない)。設定を持つ(--config)すべての構成が vars() を通り、vars() が RESULT_BACKFILL_NIGHTLY_LIMIT:0 を渡す", () => {
    const smoke = stripCode(readTextLf("cloud", "smoke.ts"));
    expect(smoke.length).toBeGreaterThan(5000); // 前提: 読めている
    const start = smoke.indexOf("function vars(");
    expect(start).toBeGreaterThan(-1);
    const body = smoke.slice(start, smoke.indexOf("\n}\n", start));
    expect(body).toContain('"--var", "RESULT_BACKFILL_NIGHTLY_LIMIT:0"');
    // Issue #554: 過去の結果の取得も、すべての構成で止めて動かす(取得の時間帯〈JST 0:00〜8:30〉に当たっても、本番のクラスが netkeiba に出ない)
    expect(body).toContain('"--var", "RACE_ARCHIVE_NIGHTLY_LIMIT:0"');
    // Issue #635・#731: 地方の交流重賞の取得・追い切りの取得も、すべての構成で止めて動かす(本番の値は [vars] の 150・4000 で、--var が 0 に上書きする。止め忘れると smoke が本番のクラスで netkeiba に出うる)
    expect(body).toContain('"--var", "RACE_ARCHIVE_NAR_NIGHTLY_LIMIT:0"');
    expect(body).toContain('"--var", "RACE_ARCHIVE_OIKIRI_NIGHTLY_LIMIT:0"');
    // Issue #642: 騎手・調教師の指標の毎晩の計算も、すべての構成で止めて動かす(計算の時間帯〈JST 3:00〜8:30〉に当たっても、本番のクラスが D1 に書かない)
    expect(body).toContain('"--var", "RACE_MARKET_EDGE_NIGHTLY_LIMIT:0"');
    // Issue #729: 騎手・調教師の年ごとの集計の取り込み(人の段)も、すべての構成で止めて動かす(本番の toml も "0")
    expect(body).toContain('"--var", "PERSON_STATS_ENABLED:0"');
    // Issue #697: 馬ごとの頁の埋め戻しも、すべての構成で止めて動かす(時間帯〈JST 18:00〜翌 8:00〉に当たっても、本番のクラスが JRA の公式サイトに出ない)
    expect(body).toContain('"--var", "JRA_HORSE_BACKFILL_ENABLED:0"');
    // Issue #590: 過去の結果の毎晩の変換も、すべての構成で止めて動かす(変換の時間帯〈JST 1:00〜8:30〉に当たっても、本番のクラスが D1 に書かない)
    expect(body).toContain('"--var", "RACE_ARCHIVE_RUNS_NIGHTLY_LIMIT:0"');
    // Issue #675: JRA のオッズも、すべての構成で使わない(中央の発走前の分析で、本物の JRA に出ない)
    expect(body).toContain('"--var", "JRA_ODDS_ENABLED:0"');
    // Issue #815: JRA への取得の中継も、すべての構成で使わない(本番の toml は "1"。smoke の開催日の DO が中継の DO 経由で本物の JRA・cloudflare に出ない)
    expect(body).toContain('"--var", "JRA_FETCH_VIA_PROXY:0"');
    // Issue #919: 地方の当日オッズファイルの記録も、すべての構成で使わない(smoke が keiba.go.jp に出ない)
    expect(body).toContain('"--var", "NAR_ODDS_ENABLED:0"');
    // runConfig(Issue #762 で、設定の選択を挟んだ withWorker の呼び出し)の呼び出しのうち、設定ファイル(--config)を使うもの(認証の設定を持つ構成)は、すべて ...vars( を含む
    const calls = [...smoke.matchAll(/await runConfig\([^\n]*\n/g)].map((m) => m[0]);
    const withConfig = calls.filter((c) => c.includes("--config"));
    expect(calls.length).toBe(12); // 前提: 検出が空振りでない(構成は 1 つの無設定 + 11 の設定つき。Issue #762)
    expect(withConfig.length).toBe(calls.length - 1);
    for (const c of withConfig) {
      expect(c, c.trim()).toContain("...vars(");
    }
    // 無設定の構成(認証の設定が無く、全リクエストが 403)は DO に届かない
    expect(calls.filter((c) => !c.includes("--config"))).toHaveLength(1);
    // Issue #676: 無設定の構成にも JRA を使わない指定を付ける(将来この構成から DO に届くようになっても本物の JRA に出ない)
    expect(calls.find((c) => !c.includes("--config")), "無設定の構成").toContain('"--var", "JRA_ODDS_ENABLED:0"');
    expect(calls.find((c) => !c.includes("--config")), "無設定の構成(Issue #815)").toContain('"--var", "JRA_FETCH_VIA_PROXY:0"');
    expect(calls.find((c) => !c.includes("--config")), "無設定の構成(Issue #919)").toContain('"--var", "NAR_ODDS_ENABLED:0"');
    // 対照(検出の確認。空振りでない)
    expect(("await runConfig(\"X\", 1, [\"--config\", P], async () => {\n").includes("...vars(")).toBe(false);
  });

  it("本番の設定に [access.dev](ローカルの ctx.access 注入)を置かない。注入はスモークが一時ファイルで行う", () => {
    expect(tomlCode).not.toMatch(/^\[access/m);
    expect(readTextLf("cloud", "smoke.ts")).toContain("[access.dev]");
  });
});

/** `[[d1_databases]]` テーブルの本文(次のテーブルの直前まで。コメント除去済みの tomlCode から)。 */
function d1Block(): string {
  const m = /^\[\[d1_databases\]\]\n((?:(?!\[)[^\n]*\n?)*)/m.exec(tomlCode);
  return m?.[1] ?? "";
}

const PLACEHOLDER_D1_ID = "00000000-0000-0000-0000-000000000000";

describe("D1(Issue #171。AC-a7: wrangler.toml の設定)", () => {
  it("[[d1_databases]] はちょうど1つで、binding は DB・database_name は keiba-cloud-db・migrations_dir は migrations", () => {
    expect((tomlCode.match(/^\[\[d1_databases\]\]$/gm) ?? []).length).toBe(1);
    const block = d1Block();
    // 前提: ブロックを実際に読めている(空振りでない)
    expect(block).not.toBe("");
    expect(block).toMatch(/^binding = "DB"$/m);
    expect(block).toMatch(/^database_name = "keiba-cloud-db"$/m);
    expect(block).toMatch(/^migrations_dir = "migrations"$/m);
  });

  it("database_id は UUID の形で、仮の値(ゼロ UUID)ではない(ダッシュボードで作成した実際の D1。公開してよい値)", () => {
    const id = /^database_id = "([^"]*)"$/m.exec(d1Block())?.[1];
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(id).not.toBe(PLACEHOLDER_D1_ID);
  });

  it("remote = true を使わない(ローカルのテスト・開発が本番の D1 に繋がってしまう)。preview_database_id も使わない", () => {
    expect(tomlCode).not.toMatch(/^\s*remote\s*=/m);
    expect(tomlCode).not.toMatch(/preview_database_id/);
    // 検出の確認(空振りでない): 書かれていれば拾える形
    expect('[[d1_databases]]\nremote = true\n').toMatch(/^\s*remote\s*=/m);
  });

  it("migrations_dir が指すディレクトリがあり、migration が入っている", () => {
    expect(readdirSync(path.join(ROOT, "cloud", "migrations")).filter((f) => f.endsWith(".sql")).length).toBeGreaterThanOrEqual(2);
  });
});

/** `[[r2_buckets]]` テーブルの本文(次のテーブルの直前まで。コメント除去済みの tomlCode から)。 */
function r2Block(): string {
  const m = /^\[\[r2_buckets\]\]\n((?:(?!\[)[^\n]*\n?)*)/m.exec(tomlCode);
  return m?.[1] ?? "";
}

describe("R2(Issue #174〈#172-a〉: wrangler.toml の設定)", () => {
  it("[[r2_buckets]] はちょうど1つで、binding は ANALYSIS_DETAIL・bucket_name は keiba-cloud-r2", () => {
    expect((tomlCode.match(/^\[\[r2_buckets\]\]$/gm) ?? []).length).toBe(1);
    const block = r2Block();
    // 前提: ブロックを実際に読めている(空振りでない)
    expect(block).not.toBe("");
    expect(block).toMatch(/^binding = "ANALYSIS_DETAIL"$/m);
    expect(block).toMatch(/^bucket_name = "keiba-cloud-r2"$/m);
  });

  it("bucket_name は R2 のバケット名の規則(小文字・数字・ハイフンの 3〜63 文字)に合う(CI の権限確認が URL に使う値なので、記号を許さない)", () => {
    const name = /^bucket_name = "([^"]*)"$/m.exec(r2Block())?.[1];
    expect(name).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  });

  it("remote = true・preview_bucket_name・jurisdiction を使わない(ローカルのテスト・開発が本番のバケットに繋がらない。管轄の指定は無い前提=既定)", () => {
    // 前提: ブロックを実際に読めている(読めていないと、下の「無い」が自明に成立する)
    expect(r2Block()).not.toBe("");
    expect(tomlCode).not.toMatch(/^\s*remote\s*=/m);
    expect(tomlCode).not.toMatch(/preview_bucket_name/);
    expect(r2Block()).not.toMatch(/jurisdiction/);
    // 検出の確認(空振りでない): 書かれていれば拾える形
    expect('[[r2_buckets]]\njurisdiction = "eu"\n').toMatch(/jurisdiction/);
    expect('[[r2_buckets]]\npreview_bucket_name = "x"\n').toMatch(/preview_bucket_name/);
  });
});

/** `[[services]]` テーブルの本文(次のテーブルの直前まで。コメント除去済みの tomlCode から)。 */
function servicesBlock(): string {
  const m = /^\[\[services\]\]\n((?:(?!\[)[^\n]*\n?)*)/m.exec(tomlCode);
  return m?.[1] ?? "";
}

describe("別の Worker への service binding(Issue #796: wrangler.toml の設定)", () => {
  it("[[services]] はちょうど1つで、binding は MODEL・service は keiba-model・entrypoint は ModelApi", () => {
    expect((tomlCode.match(/^\[\[services\]\]$/gm) ?? []).length).toBe(1);
    const block = servicesBlock();
    // 前提: ブロックを実際に読めている(空振りでない)
    expect(block).not.toBe("");
    expect(block).toMatch(/^binding = "MODEL"$/m);
    expect(block).toMatch(/^service = "keiba-model"$/m);
    expect(block).toMatch(/^entrypoint = "ModelApi"$/m);
  });

  it("remote・environment・namespace を付けない(ローカルのテスト・開発が本番の別の Worker に繋がらない。同じアカウントの既定の環境を向く)", () => {
    expect(servicesBlock()).not.toBe("");
    expect(servicesBlock()).not.toMatch(/^\s*(remote|environment|namespace)\s*=/m);
    // 検出の確認(空振りでない): 書かれていれば拾える形
    expect('[[services]]\nremote = true\n').toMatch(/^\s*(remote|environment|namespace)\s*=/m);
  });
});

/** コメント(`--` から行末)を除いた SQL。 */
function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

/** 破壊的な文(データ・列・表を壊す)の検出。文の先頭(`;` の直後か先頭)にあるものだけを見る(外部キーの `ON DELETE` 句は見ない)。 */
function destructiveStatements(sql: string): string[] {
  const code = stripSqlComments(sql);
  const found: string[] = [];
  for (const stmt of code.split(";")) {
    const text = stmt.trim();
    if (/^(DROP|DELETE|UPDATE|TRUNCATE|REPLACE)\b/i.test(text) || /^INSERT\s+OR\s+REPLACE\b/i.test(text) || /^ALTER\s+TABLE\s+\S+\s+(DROP|RENAME)\b/i.test(text)) {
      found.push(text.split("\n")[0]!);
    }
  }
  return found;
}

describe("D1 の migration は追加のみ(Issue #171。AC-a7: 静的ガード)", () => {
  const dir = path.join(ROOT, "cloud", "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

  /**
   * 番号が 1 から欠番なく連続しているか。ただし `reserved` に挙げた番号は、まだこの枝に無くてよい(別の Issue が使う予約。あれば普通に連続の一部)。
   * 予約: 0011(#259)・0012(#226)・0013(#72)は 2026-10-12 の公開でそろったので、予約は空にした。番号を決め打ちで先に使う Issue があるときは、ここに予約を足す。
   */
  const isContinuousExceptReserved = (numbers: readonly number[], reserved: ReadonlySet<number>): boolean => {
    let expected = 1;
    for (const n of numbers) {
      while (reserved.has(expected) && expected !== n) {
        expected += 1;
      }
      if (n !== expected) {
        return false;
      }
      expected += 1;
    }
    return true;
  };
  const RESERVED_NUMBERS: ReadonlySet<number> = new Set<number>();

  it("ファイル名は NNNN_名前.sql(小文字・数字・アンダースコア)で、番号は 0001 から欠番なく連続している(予約は今は無い)", () => {
    expect(files.length).toBeGreaterThan(0);
    files.forEach((f) => {
      expect(f, `${f} の名前`).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    });
    expect(isContinuousExceptReserved(files.map((f) => Number(f.slice(0, 4))), RESERVED_NUMBERS), files.join(",")).toBe(true);
  });

  it("検出の確認(空振りでない): 欠番・重複・順序の乱れを拾う(予約が無いので、0011〜0014 のどれが欠けても拾う)", () => {
    const ok = (nums: number[]): boolean => isContinuousExceptReserved(nums, RESERVED_NUMBERS);
    expect(ok([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])).toBe(true); // 今の枝(0014 は #256 の horse_runs)
    expect(ok([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14])).toBe(false); // 0013 の欠番
    expect(ok([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(true);
    expect(ok([1, 2, 4])).toBe(false); // 欠番
    expect(ok([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13])).toBe(false); // 0011・0012 の欠番
    expect(ok([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13])).toBe(false); // 0012 の欠番
    // 予約の仕組み自体の検出力(予約した番号だけは無くてよく、予約を理由に後ろの番号を飛ばしてはいけない)
    expect(isContinuousExceptReserved([1, 3], new Set([2]))).toBe(true);
    expect(isContinuousExceptReserved([1, 4], new Set([2]))).toBe(false);
    expect(ok([2, 3])).toBe(false); // 0001 から始まらない
    expect(ok([1, 2, 2])).toBe(false); // 重複
    expect(ok([1, 3, 2])).toBe(false); // 順序の乱れ
  });

  it("破壊的な文(DROP・DELETE・UPDATE・TRUNCATE・REPLACE・ALTER TABLE の DROP/RENAME)が1つも無い", () => {
    for (const f of files) {
      expect(destructiveStatements(readTextLf("cloud", "migrations", f)), `${f}`).toEqual([]);
    }
  });

  it("検出の確認(空振りでない): 破壊的な文は拾い、追加の文・外部キーの句・コメントの中の語は拾わない", () => {
    for (const bad of [
      "DROP TABLE analyses;",
      "drop index idx_x;",
      "DELETE FROM analyses;",
      "UPDATE analyses SET model = 'x';",
      "TRUNCATE TABLE analyses;",
      "REPLACE INTO analyses VALUES (1);",
      "INSERT OR REPLACE INTO analyses VALUES (1);",
      "ALTER TABLE analyses DROP COLUMN model;",
      "ALTER TABLE analyses RENAME TO x;",
      "CREATE TABLE t (a INTEGER);\nDROP TABLE t;",
    ]) {
      expect(destructiveStatements(bad), bad).toHaveLength(1);
    }
    for (const ok of [
      "CREATE TABLE t (a INTEGER, FOREIGN KEY (a) REFERENCES u (id) ON DELETE CASCADE ON UPDATE CASCADE);",
      "ALTER TABLE analyses ADD COLUMN detail_key TEXT;",
      "CREATE INDEX i ON analyses (race_id);",
      "-- DROP TABLE analyses;\nCREATE TABLE t (a INTEGER);",
    ]) {
      expect(destructiveStatements(ok), ok).toEqual([]);
    }
  });
});

describe("core の取り込み(Issue #162 段階2。alias の3か所の対応)", () => {
  // Issue #193(#179-a): `@anthropic-ai/sdk` を足した(core の anthropic-client.ts・model-selection.ts が値で import する。cheerio と同じく、cloud/node_modules へ向ける)。
  const ALIAS_KEYS = ["undici", "iconv-lite", "cheerio", "@anthropic-ai/sdk"];
  /** TOML の素のキーは英数字・`_`・`-` だけ。`@`・`/` を含むキーは引用符が要る。 */
  const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : `"${key}"`);
  /**
   * Issue #176(#164-a): runAnalysis(app)が import する core のサブパス。wrangler の alias は完全一致なので1行ずつ要る。
   * 行き先は packages/core/src の実ファイル(依存の行き先〈cloud/node_modules・スタブ〉とは違い、リポジトリに入っているソース。CI にも在る)。
   * tsconfig.json の paths は `@keiba/core/*` の前方一致、vitest.config.ts の alias は `@keiba/core` の前方一致。
   */
  // Issue #193: `llm`(LLM 用の狭い入口。analyze-race・anthropic-client・model-selection)を足した。
  // Issue #286(#285 の段階A): runAnalysis が packages/core/src/analysis/ へ移り、core の中で相対 import になったため、cloud/src が直接 import するサブパスは `pipeline`・`llm` の2つになった
  // (旧: `scorer/snapshot-filter`・`ev/bet-allocation`・`ev/combo-bet-allocation` も alias に要った)。cloud/test/import-guard.test.ts が、閉包が使うサブパスとこの行の一致を検査する。
  const CORE_SUBPATHS = ["pipeline", "llm"];

  it("nodejs_compat を有効にしている(core の HttpClient・iconv-lite が Buffer を使う)", () => {
    expect(tomlCode).toMatch(/^compatibility_flags = \["nodejs_compat"\]$/m);
  });

  it("wrangler.toml の [alias]・tsconfig.json の paths・vitest.config.ts の alias が、同じ4つの依存を同じ行き先へ向ける(CI にだけ効く設定の書き忘れを防ぐ)", () => {
    const aliasBlock = /^\[alias\]\n((?:[^\n[]+\n?)+)/m.exec(tomlCode)?.[1] ?? "";
    // 前提: [alias] を実際に読めている(空振りではない)
    expect(aliasBlock).not.toBe("");
    const tsconfig = readTextLf("cloud", "tsconfig.json");
    const vitestConfig = readTextLf("cloud", "vitest.config.ts");
    const target: Record<string, string> = {
      undici: "./src/undici-stub.ts",
      "iconv-lite": "./node_modules/iconv-lite",
      cheerio: "./node_modules/cheerio",
      "@anthropic-ai/sdk": "./node_modules/@anthropic-ai/sdk",
    };
    for (const key of ALIAS_KEYS) {
      expect(aliasBlock, `[alias] に ${key}`).toContain(`${tomlKey(key)} = "${target[key]}"`);
      expect(tsconfig, `tsconfig の paths に ${key}`).toContain(`"${key}": ["${target[key]}"]`);
      expect(vitestConfig, `vitest の alias に ${key}`).toMatch(new RegExp(`"?${key}"?: here\\("${target[key]!.replace(/[./]/g, "\\$&")}"\\)`));
    }
    // Issue #176: core のサブパス(完全一致の1行ずつ)。tsconfig の paths・vitest の alias は前方一致で、同じ行き先(packages/core/src)を向く
    for (const sub of CORE_SUBPATHS) {
      expect(aliasBlock, `[alias] に @keiba/core/${sub}`).toContain(`"@keiba/core/${sub}" = "../packages/core/src/${sub}.ts"`);
    }
    expect(tsconfig, "tsconfig の paths に @keiba/core/*").toContain('"@keiba/core/*": ["../packages/core/src/*"]');
    expect(vitestConfig, "vitest の alias に @keiba/core").toMatch(/"@keiba\/core": here\("\.\.\/packages\/core\/src"\)/);
    // バレル(`@keiba/core` そのもの)は、どこにも向けていない(better-sqlite3 を巻き込む)
    expect(aliasBlock).not.toMatch(/^"@keiba\/core"\s*=/m);
    expect(tsconfig).not.toContain('"@keiba/core":');
    // [alias] に余計な行き先が無い(依存4つ + core のサブパス)
    expect(aliasBlock.trim().split("\n")).toHaveLength(ALIAS_KEYS.length + CORE_SUBPATHS.length);
  });

  it("alias の行き先は cloud/ の中の相対パス(`..` で外へ出ない。packages/core/node_modules は CI に無い)で、スタブは実在する", () => {
    const aliasBlock = /^\[alias\]\n((?:[^\n[]+\n?)+)/m.exec(tomlCode)?.[1] ?? "";
    const targets = [...aliasBlock.matchAll(/^(?!"@keiba\/core\/)[^\n=]+= "([^"]+)"/gm)].map((m) => m[1]!);
    // 前提: 行き先を実際に読めている(空振りではない)
    expect(targets).toHaveLength(ALIAS_KEYS.length);
    for (const target of targets) {
      expect(target, `行き先 ${target}`).toMatch(/^\.\/(?!.*\.\.)/);
    }
    // Issue #176: core のサブパスの行き先は packages/core/src の実在するファイルだけ(cloud/ の外へ出るのは、この4行だけ)
    const coreTargets = [...aliasBlock.matchAll(/^"@keiba\/core\/[^"]+" = "([^"]+)"/gm)].map((m) => m[1]!);
    expect(coreTargets).toHaveLength(CORE_SUBPATHS.length);
    for (const target of coreTargets) {
      expect(target, `行き先 ${target}`).toMatch(/^\.\.\/packages\/core\/src\/[a-z/-]+\.ts$/);
      expect(existsSync(path.join(ROOT, "cloud", target)), `実在 ${target}`).toBe(true);
    }
    expect(existsSync(path.join(ROOT, "cloud", "src", "undici-stub.ts"))).toBe(true);
  });

  it("cheerio・iconv-lite・@anthropic-ai/sdk は固定版で、追加理由が //deps にある", () => {
    const pkg = JSON.parse(readTextLf("cloud", "package.json")) as {
      dependencies: Record<string, string>;
      "//deps": Record<string, string>;
    };
    for (const name of ["cheerio", "iconv-lite", "@anthropic-ai/sdk"]) {
      expect(pkg.dependencies[name], `${name} の版`).toMatch(/^\d+\.\d+\.\d+$/);
      expect(pkg["//deps"][name], `${name} の理由`).toBeTruthy();
    }
  });

  /** importers の `specifier: X` と `version: X`(pnpm の添え字 `(…)` は許す)を照合する正規表現。 */
  const lockPinRegExp = (name: string, version: string): RegExp => {
    const escaped = version.replace(/\./g, "\\.");
    const key = name.replace(/[/@]/g, (c) => `\\${c}`);
    return new RegExp(`\n {6}'?${key}'?:\n\\s+specifier: ${escaped}\n\\s+version: ${escaped}(?:\\([^)\n]*\\))?\n`);
  };

  // Issue #324: 以前は SDK だけを検査していた。Dependabot が core 側だけを上げて cloud を上げなかった(#321)ので、core と cloud が版を揃えている 3 つ全部を同じ形で検査する。
  it.each(["@anthropic-ai/sdk", "iconv-lite", "cheerio"])(
    "%s は core と同じ版(core の範囲 `^X.Y.Z` の X.Y.Z)で、cloud/pnpm-lock.yaml にその版で固定されている(CI の --frozen-lockfile が通る前提)",
    (name) => {
      const cloudPkg = JSON.parse(readTextLf("cloud", "package.json")) as { dependencies: Record<string, string> };
      const corePkg = JSON.parse(readTextLf("packages", "core", "package.json")) as { dependencies: Record<string, string> };
      const version = cloudPkg.dependencies[name] ?? "";
      // 前提(空振り防止): 両方の版を実際に読めている
      expect(version, `cloud の ${name}`).toMatch(/^\d+\.\d+\.\d+$/);
      expect(corePkg.dependencies[name], `core の ${name}`).toMatch(/^\^\d+\.\d+\.\d+$/);
      expect(corePkg.dependencies[name]).toBe(`^${version}`);
      const lock = readTextLf("cloud", "pnpm-lock.yaml");
      expect(lock).toMatch(lockPinRegExp(name, version));
    },
  );

  // Issue #886: optional peer(zod)が lockfile に入ると、pnpm は `version: 1.20.0(zod@4.6.6)` と添え字を付ける。添え字だけを許し、版の取り違え(1.20.01 など)は許さない。
  it.each([
    { version: "1.20.0", line: "1.20.0", ok: true },
    { version: "1.20.0", line: "1.20.0(zod@4.6.6)", ok: true },
    { version: "1.20.0", line: "1.20.01", ok: false },
    { version: "1.20.0", line: "1.20.0x", ok: false },
    { version: "1.20.0", line: "1.20.0(zod@4.6.6", ok: false },
    { version: "1.20.0", line: "1.19.0(zod@4.6.6)", ok: false },
  ])("lockfile の版の照合: version 行 `$line` は $ok", ({ version, line, ok }) => {
    const lock = `\n      '@anthropic-ai/sdk':\n        specifier: ${version}\n        version: ${line}\n`;
    expect(lockPinRegExp("@anthropic-ai/sdk", version).test(lock)).toBe(ok);
  });
});

describe("cloud/ はワークスペースの外(既存の CI のインストールを重くしない)", () => {
  it("pnpm-workspace.yaml は packages/* だけで、cloud を含まない", () => {
    const workspace = readTextLf("pnpm-workspace.yaml");
    expect(workspace).toContain("packages/*");
    expect(workspace).not.toMatch(/cloud/);
  });

  it("Issue #324: cloud/pnpm-workspace.yaml は空のワークスペース(`packages: []`)。Dependabot の pnpm が親(ルート)のワークスペースを更新せず、cloud の lockfile を更新するための目印", () => {
    // 背景: Dependabot は `cloud/` で `pnpm update … -r` を実行するが、`--ignore-workspace` は渡せない。cloud/ に pnpm-workspace.yaml が無いと、
    // pnpm が親のルートの pnpm-workspace.yaml を見つけて「ルート+packages/core」を更新し、cloud/pnpm-lock.yaml は更新されなかった(#321 の実ログ: `Scope: all 2 workspace projects`)。
    // 空のワークスペースを置くと cloud/ 自身がルートになる。`pnpm install --ignore-workspace` はそのまま使える(CI・deploy-cloud.yml)。
    expect(existsSync(path.join(ROOT, "cloud", "pnpm-workspace.yaml"))).toBe(true);
    const code = readTextLf("cloud", "pnpm-workspace.yaml")
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"))
      .map((l) => l.trim());
    expect(code).toEqual(["packages: []"]);
    // ルート側は変えない(packages/* だけ)。cloud/ をメンバーにすると、既存の CI のインストールが重くなる
    expect(readTextLf("pnpm-workspace.yaml")).not.toMatch(/cloud/);
  });

  it("依存は固定され(jose・wrangler・workers-types は ^ ~ なし)、jose の追加理由が //deps にある", () => {
    const pkg = JSON.parse(readTextLf("cloud", "package.json")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      "//deps": Record<string, string>;
    };
    expect(pkg.dependencies["jose"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies["wrangler"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies["@cloudflare/workers-types"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg["//deps"]["jose"]).toBeTruthy();
    expect(existsSync(path.join(ROOT, "cloud", "pnpm-lock.yaml"))).toBe(true);
  });

  it("Issue #332: @types/node のメジャーは CI の Node(node-version)のメジャーと同じ。Node を上げるときは両方を手で上げる(Dependabot は @types/node の semver-major を提案しない)", () => {
    const pkg = JSON.parse(readTextLf("cloud", "package.json")) as { devDependencies: Record<string, string> };
    const typesMajor = /^\^?(\d+)\./.exec(pkg.devDependencies["@types/node"] ?? "")?.[1];
    expect(typesMajor, "cloud/package.json の @types/node の範囲からメジャーが読める").toBeDefined();
    const nodeMajors = new Set<string>();
    let count = 0;
    for (const wf of ["audit.yml", "ci.yml", "deploy-cloud.yml", "research.yml"]) {
      for (const m of readTextLf(".github", "workflows", wf).matchAll(/^\s*node-version: (\d+)(?:\.\d+\.\d+)?\s*$/gm)) {
        nodeMajors.add(m[1]!);
        count++;
      }
    }
    expect(count, "node-version の指定を実際に読めている(空振り防止)").toBeGreaterThanOrEqual(5);
    expect([...nodeMajors], "ワークフローの node-version は全部同じメジャー").toHaveLength(1);
    expect([...nodeMajors][0]).toBe(typesMajor);
  });

  it("Issue #441: ワークフローの node-version は、2026-12-07 のセキュリティリリースの修正版(24.24.0)以上に固定されている(`24` だけだとランナーのツールキャッシュにある修正前の版が使われる)", () => {
    const MIN = [24, 24, 0] as const;
    const versions: string[] = [];
    for (const wf of ["audit.yml", "ci.yml", "deploy-cloud.yml", "research.yml"]) {
      for (const m of readTextLf(".github", "workflows", wf).matchAll(/^\s*node-version: (\S+)\s*$/gm)) versions.push(m[1]!);
    }
    expect(versions.length, "node-version の指定を実際に読めている(空振り防止。audit 2 + ci 2 + deploy-cloud 4〈check・test・smoke・deploy。Issue #762〉 + research 1)").toBe(9);
    for (const v of versions) {
      const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
      expect(parts, `node-version: ${v} は major.minor.patch の正確な版(メジャーだけだとキャッシュの修正前の版になる)`).not.toBeNull();
      const [maj, min, pat] = [Number(parts![1]), Number(parts![2]), Number(parts![3])];
      expect(maj, `node-version: ${v} のメジャーは 24`).toBe(MIN[0]);
      const atLeast = min > MIN[1] || (min === MIN[1] && pat >= MIN[2]);
      expect(atLeast, `node-version: ${v} は 24.24.0 以上`).toBe(true);
    }
  });

  it("Issue #476: ルートの engines.node は、Brotli の脆弱性(CVE-2026-111497)の修正版(22.24.0・24.24.0・26.15.0)以上に限る。cloud と packages/core には engines を置かない", () => {
    const rootPkg = JSON.parse(readTextLf("package.json")) as { engines?: { node?: string } };
    expect(rootPkg.engines?.node).toBe("^22.24.0 || ^24.24.0 || >=26.15.0");
    // engines を足す先を増やしたときに、この検査の対象も見直す(本番は Workers で Node は動かず、engines は束に入らない)
    for (const segments of [["cloud", "package.json"], ["packages", "core", "package.json"]]) {
      const pkg = JSON.parse(readTextLf(...segments)) as { engines?: unknown };
      expect(pkg.engines, `${segments.join("/")} に engines は無い`).toBeUndefined();
    }
  });

  it("Issue #332: cloud の .ts は `fileURLToPath(new URL(…))` と書かない(グローバルの URL は workers-types のもので、@types/node 24 以上では node:url の URL と型が合わず TS2345)。test/meta-path.ts の pathFromMeta を使う", () => {
    const helper = readTextLf("cloud", "test", "meta-path.ts");
    expect(helper).toMatch(/new URL\(relative, metaUrl\)\.href/); // 文字列で渡す
    // 変換ヘルパ自身は `.href` で文字列にして渡す形で、上で固定済み。それ以外の .ts を検査する
    const tsFiles = scanTargets().filter((f) => f.startsWith("cloud/") && f.endsWith(".ts") && f !== "cloud/test/meta-path.ts");
    expect(tsFiles.length, "走査した .ts が十分ある(空振り防止)").toBeGreaterThan(100);
    const offenders = tsFiles.filter((f) => /fileURLToPath\(\s*new\s+URL\(/.test(readTextLf(...f.split("/"))));
    expect(offenders).toEqual([]);
  });

  it("Issue #333: cloud の .ts は `new URL(…, import.meta.url)` を URL のまま Node の API(readFileSync 等)へ渡さない(@types/node 24 以上では型が合わない: 呼び方によって TS2769(`readFileSync(URL, 'utf8')`・`readdirSync(URL)` など)または TS2345(`readFileSync(URL)`〈エンコーディング引数なし〉・`existsSync`・`fileURLToPath` など)になる。`.href` の文字列にするとファイルとして開けず実行時に落ちるので、test/meta-path.ts の pathFromMeta でファイルシステムのパスにして渡す)", () => {
    const tsFiles = scanTargets().filter((f) => f.startsWith("cloud/") && f.endsWith(".ts") && f !== "cloud/test/meta-path.ts");
    expect(tsFiles.length, "走査した .ts が十分ある(空振り防止)").toBeGreaterThan(100);
    // 走査関数の自己検査: 検出すべき形は検出し、許す形(`fileURLToPath(…).href`・meta URL を含まない `new URL`)は検出しない(これが無いと、空振りの走査で常に緑になる)
    const violations = findMetaUrlViolations;
    // 従来から検出していた形(単行。ダブルクォート・テンプレートリテラル)
    expect(violations('readFileSync(new URL("../a.sql", import.meta.url), "utf-8")')).toHaveLength(1);
    expect(violations("readFileSync(new URL(`../${x}`, import.meta.url), \"utf-8\")")).toHaveLength(1);
    // 従来は取りこぼしていた形(Issue #373)
    expect(violations('readFileSync(new URL(\n  "../a.sql",\n  import.meta.url\n), "utf-8")'), "複数行(import.meta.url の後ろに改行)").toHaveLength(1);
    expect(violations('readFileSync(new URL("../a.sql", import.meta.url,), "utf-8")'), "末尾のカンマ").toHaveLength(1);
    expect(violations('readFileSync(new URL(\n  "../a.sql",\n  import.meta.url,\n))'), "複数行 + 末尾のカンマ").toHaveLength(1);
    expect(violations("readFileSync(new URL(`../${name(x)}.sql`, import.meta.url))"), "引数の中の括弧").toHaveLength(1);
    expect(violations("readFileSync(new URL(`../${a(b(c))}.sql`, import.meta.url))"), "引数の中の括弧(入れ子)").toHaveLength(1);
    expect(violations('readFileSync(new URL("../a(1).sql", import.meta.url))'), "文字列リテラルの中の括弧(対応している)").toHaveLength(1);
    expect(violations('readFileSync(new URL("../a).sql", import.meta.url))'), "文字列リテラルの中の閉じ括弧だけ(対応していない)").toHaveLength(1);
    expect(violations("readFileSync(new URL(`../a).sql`, import.meta.url))"), "テンプレートリテラルの中の閉じ括弧だけ(対応していない)").toHaveLength(1);
    expect(violations('readFileSync(new URL("../a.sql", import.meta.url).href, "utf-8")'), "`.href` を fs の API へ直接渡す").toHaveLength(1);
    expect(violations('const u = new URL("../a.sql", import.meta.url).href;\nreadFileSync(u)'), "`.href` を fileURLToPath 以外へ渡す(変数に入れる)").toHaveLength(1);
    expect(violations('fileURLToPath(new URL("../a.sql", import.meta.url))'), "`.href` なしの fileURLToPath の引数").toHaveLength(1);
    expect(violations('a(new URL("x", import.meta.url));\nb(new URL("y", import.meta.url));'), "1 ファイルに 2 件").toHaveLength(2);
    // 検出してはいけない形
    expect(violations('fileURLToPath(new URL("../a.sql", import.meta.url).href)'), "fileURLToPath の直接の引数の `.href`(test/meta-path.ts と同じ形)").toHaveLength(0);
    expect(violations('fileURLToPath(\n  new URL("../a.sql", import.meta.url).href,\n)'), "同(複数行)").toHaveLength(0);
    expect(violations("const u = new URL(request.url);\nfoo(import.meta.url);"), "meta URL が別の文にあるだけ").toHaveLength(0);
    expect(violations('readFileSync(pathFromMeta("../a.sql", import.meta.url), "utf-8")'), "pathFromMeta を使う正しい形").toHaveLength(0);
    expect(violations('new URL("x", base)'), "meta URL を含まない new URL").toHaveLength(0);
    expect(violations('new URL(")" + y); foo(import.meta.url)'), "文字列の中の閉じ括弧に惑わされない").toHaveLength(0);
    expect(violations('new URL("(" + y); foo(import.meta.url)'), "文字列の中の開き括弧に惑わされない").toHaveLength(0);
    const offenders = tsFiles.filter((f) => findMetaUrlViolations(readTextLf(...f.split("/"))).length > 0);
    expect(offenders).toEqual([]);
  });

  it(".gitignore が node_modules・.wrangler・スモークの一時設定を除外する", () => {
    const gi = readTextLf("cloud", ".gitignore");
    for (const entry of ["node_modules/", ".wrangler/", "dist-dry/", "wrangler.smoke.generated.toml", "wrangler.smoke-fake.generated.toml", "wrangler.bundle-guard.generated.toml", "native-probe.generated.ts", "wrangler.native-probe.generated.toml"]) {
      expect(gi.split("\n")).toContain(entry);
    }
  });
});

/**
 * `new URL(…)` の引数に `import.meta.url` を含む呼び出しのうち、違反の形のものを(該当箇所の文字列で)返す(Issue #333・#373)。
 * 違反でないのは、`.href` の文字列にして **`fileURLToPath(` の直接の引数**に渡す形(test/meta-path.ts の形。`fileURLToPath(new URL(…))` と書く形は #332 の検査が別に禁じる)だけ。
 * 括弧の対応を数えて引数の範囲を決める(複数行・末尾のカンマ・引数の中の括弧に依らない)。文字列リテラル(' " `)の中の括弧は数えない。
 * 限界:
 *  - 正規表現ではなく字句の走査だが、構文解析ではない。テンプレートリテラルの `${…}` の中に別のテンプレートリテラル(入れ子のバッククォート)があると、閉じ括弧の位置を誤りうる。
 *  - データフロー(`const u = new URL(…, import.meta.url).href;` を作ってから fs の API に渡す)は追わない。`.href` は `fileURLToPath(` の直接の引数でなければ、その時点で違反とする(変数に入れた形も違反として検出する)。
 *    `.href` を fs 以外の用途(例: import() の指定)に使う正当な形は想定しない。必要になったら、この関数の許可条件を見直す。
 *  - **コメントの中の記述も違反として数える**(従来の正規表現と同じ挙動。コメント除去で本物の違反を隠すより、コメントを書き換える方を選ぶ)。
 */
function findMetaUrlViolations(source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(/new\s+URL\s*\(/g)) {
    const open = m.index! + m[0].length;
    let depth = 1;
    let i = open;
    let quote: string | null = null;
    while (i < source.length && depth > 0) {
      const c = source[i]!;
      if (quote !== null) {
        if (c === "\\") i++; // エスケープ(次の 1 字を飛ばす)
        else if (c === quote) quote = null;
      } else if (c === "'" || c === '"' || c === "`") {
        quote = c;
      } else if (c === "(") {
        depth++;
      } else if (c === ")") {
        depth--;
      }
      i++;
    }
    const args = source.slice(open, i - 1);
    if (!args.includes("import.meta.url")) continue;
    const href = /^\s*\.href\b/.test(source.slice(i));
    const wrapped = /fileURLToPath\(\s*$/.test(source.slice(0, m.index!));
    if (!(href && wrapped)) found.push(source.slice(m.index!, Math.min(source.length, i + 8)));
  }
  return found;
}

/**
 * 検査対象のファイル: cloud/ 配下の全ファイル(cloud/.gitignore が除外するもの、すなわち node_modules などの
 * 生成物は除く)と、デプロイのワークフロー。固定の一覧にしない(新しいファイル・README も自動で対象になる)。
 * 戻り値は ROOT からの相対パス(/ 区切り)。
 */
let scanTargetsCache: string[] | null = null;
function scanTargets(): string[] {
  scanTargetsCache ??= scanTargetsUncached();
  return [...scanTargetsCache];
}
function scanTargetsUncached(): string[] {
  const ignored = readTextLf("cloud", ".gitignore")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  const ignoredDirs = new Set(ignored.filter((l) => l.endsWith("/")).map((l) => l.slice(0, -1)));
  const ignoredFiles = new Set(ignored.filter((l) => !l.endsWith("/")));
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) {
          walk(next);
        }
      } else if (!ignoredFiles.has(entry.name)) {
        out.push(next);
      }
    }
  };
  walk("cloud");
  out.push(".github/workflows/deploy-cloud.yml");
  return out.sort();
}

const EMAIL_RE = /[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const TEAM_HOST_RE = /[A-Za-z0-9-]+\.cloudflareaccess\.com/g;
/** Access の AUD タグは 64 桁の 16 進。 */
const AUD_LIKE_RE = /\b[0-9a-f]{64}\b/gi;

describe("公開リポジトリへの値の混入(実在のメール・チーム名・AUD を cloud/ 配下の全ファイルとワークフローに書かない)", () => {
  const targets = scanTargets();
  /**
   * Issue #898: pnpm のパッチの指定(`domutils@4.1.2` と、そのパッチのファイル名)は、メールの形に一致する。
   * cloud/package.json の、この 2 つの完全一致だけを除く。
   */
  const PATCH_SPECS = new Set(["cloud/package.json: domutils@4.1.2", "cloud/package.json: domutils@4.1.2.patch"]);
  /**
   * Issue #898: pnpm は lockfile にパッチの sha256(64 桁の 16 進)を書く。cloud/pnpm-lock.yaml の中の、
   * cloud/patches のファイルから計算した値だけを除く(ほかの 64 桁は、lockfile の中でも引き続き赤になる)。
   */
  const patchHash = createHash("sha256")
    .update(readTextLf("cloud", "patches", "domutils@4.1.2.patch"))
    .digest("hex");
  /** pnpm-lock.yaml は生成物で `名前@版数` がメールの形に見えるため、メールの検査からだけ除く。 */
  const emailTargets = targets.filter((t) => t !== "cloud/pnpm-lock.yaml");

  it("検査が空振りしていない: 対象に期待するファイル(README・ソース・テスト・設定・ワークフロー)が含まれ、生成物は含まれない", () => {
    for (const expected of [
      "cloud/README.md",
      "cloud/wrangler.toml",
      "cloud/package.json",
      "cloud/smoke.ts",
      "cloud/smoke-worker.ts",
      "cloud/src/access-jwt.ts",
      "cloud/src/authenticate.ts",
      "cloud/src/handler.ts",
      "cloud/src/worker.ts",
      "cloud/src/d1-health.ts",
      "cloud/migrations/0001_init.sql",
      "cloud/migrations/0002_d1.sql",
      "cloud/migrations/0003_r2_ops.sql",
      "cloud/migrations/0004_settings.sql",
      "cloud/test/helpers.ts",
      "cloud/test/handler.test.ts",
      ".github/workflows/deploy-cloud.yml",
    ]) {
      expect(targets, `対象に ${expected} がある`).toContain(expected);
    }
    expect(targets.length).toBeGreaterThanOrEqual(19);
    expect(targets.filter((t) => t.includes("node_modules") || t.includes("dist-dry") || t.includes(".wrangler"))).toEqual([]);
  });

  it("メールアドレスの形は example.com のものだけ(全ファイル。README を含む)", () => {
    const found: string[] = [];
    for (const rel of emailTargets) {
      for (const m of readTextLf(...rel.split("/")).matchAll(EMAIL_RE)) {
        found.push(`${rel}: ${m[0]}`);
      }
    }
    // 前提: 検査が空振りしていない(テストのフィクスチャのメールを拾えている。検出の正規表現が実際にメールを拾う)
    expect(found.length).toBeGreaterThan(0);
    expect("someone@gmail.com".match(EMAIL_RE)).not.toBeNull();
    // 許可するドメイン: example.com と、部分一致の拒否テストが使う文書用のダミー2つ(example.com.evil / example.co)だけ
    const bad = found.filter((f) => !/@example\.(com|com\.evil|co)$/i.test(f) && !PATCH_SPECS.has(f));
    expect(bad).toEqual([]);
  });

  it("<リテラル>.cloudflareaccess.com の形は、テスト以外のファイルに無い(チーム名を書かない。README・ワークフローを含む)", () => {
    const bad: string[] = [];
    for (const rel of targets.filter((t) => !t.startsWith("cloud/test/") && t !== "cloud/pnpm-lock.yaml")) {
      for (const m of readTextLf(...rel.split("/")).matchAll(TEAM_HOST_RE)) {
        bad.push(`${rel}: ${m[0]}`);
      }
    }
    expect(bad).toEqual([]);
    // 前提: 検出の正規表現が、リテラルのチーム名を実際に拾える(テストのダミーで確認)
    expect(TEAM_HOST_RE.test("https://real-team.cloudflareaccess.com")).toBe(true);
    TEAM_HOST_RE.lastIndex = 0;
    expect(readTextLf("cloud", "test", "access-jwt.test.ts").match(TEAM_HOST_RE)).not.toBeNull();
  });

  it("AUD らしい 64 桁の 16 進の文字列が、どのファイルにも無い(ロックファイルを含む)", () => {
    const bad: string[] = [];
    for (const rel of targets) {
      for (const m of readTextLf(...rel.split("/")).matchAll(AUD_LIKE_RE)) {
        if (rel === "cloud/pnpm-lock.yaml" && m[0] === patchHash) continue;
        bad.push(`${rel}: ${m[0].slice(0, 8)}…`);
      }
    }
    expect(bad).toEqual([]);
    // 前提: 検出の正規表現が、64 桁の 16 進を拾い、63 桁・65 桁は拾わない
    const sample = "a".repeat(64);
    expect(`x ${sample} y`.match(AUD_LIKE_RE)).toEqual([sample]);
    expect(`x ${"a".repeat(63)} y`.match(AUD_LIKE_RE)).toBeNull();
    expect(`x ${"a".repeat(65)} y`.match(AUD_LIKE_RE)).toBeNull();
  });
});

describe("Issue #216・#394・#402: 移行の DO(CloudMigration)は削除済みで、殻のソースも export も無く、定時の自動実行(cron → RaceDay)と干渉しない", () => {
  it("殻のソース(src/migration-do.ts)は存在せず、本番の入口(worker.ts)とスモークの入口(smoke-worker.ts)は CloudMigration を export しない。src の他のファイルも CloudMigration・migration-do を参照しない", () => {
    expect(existsSync(path.join(ROOT, "cloud", "src", "migration-do.ts")), "migration-do.ts が無い").toBe(false);
    // 前提(空振り防止): 入口を読めていて、他の DO のクラスを export している
    for (const entry of [path.join("src", "worker.ts"), "smoke-worker.ts"]) {
      const code = stripCode(readTextLf("cloud", entry));
      expect(code, `${entry} を読めている(他の DO の export がある)`).toMatch(/export \{ ResultBackfill \} from/);
      expect(code, `${entry} は CloudMigration を参照しない`).not.toMatch(/CloudMigration|CLOUD_MIGRATION|migration-do/);
    }
    const srcDir = path.join(ROOT, "cloud", "src");
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    expect(files.length, "src の .ts を読めている").toBeGreaterThan(20);
    for (const f of files) {
      expect(stripCode(readTextLf("cloud", "src", f)), `${f} は移行の DO を参照しない`).not.toMatch(/CloudMigration|CLOUD_MIGRATION|migration-do/);
    }
  });

  it("cron の scheduled・RaceDay・result-dispatch は、移行の DO を呼ばない(CLOUD_MIGRATION・CloudMigration・migration-* を参照しない)", () => {
    for (const f of ["scheduled.ts", ...RACE_DAY_FILES, "result-dispatch.ts", "netkeiba-gate-do.ts"]) {
      const code = stripCode(readTextLf("cloud", "src", f));
      expect(code.length, `${f} を読めている`).toBeGreaterThan(500);
      expect(code, `${f} は移行を参照しない`).not.toMatch(/CLOUD_MIGRATION|CloudMigration|migration-core|migration-do/);
    }
  });

  it("Issue #217: 結果の補完は netkeiba に直接は出ない(取得は日単位の DO が行う)。補完の DO の呼び出し箇所は固定(kick は scheduled.ts の 1 つ、handler.ts は getStatus だけ)。補完のコードは gate の status() だけを読む", () => {
    const srcDir = path.join(ROOT, "cloud", "src");
    const core = stripCode(readTextLf("cloud", "src", "result-backfill-core.ts"));
    const doCode = stripCode(readTextLf("cloud", "src", "result-backfill-do.ts"));
    const scheduled = stripCode(readTextLf("cloud", "src", "scheduled.ts"));
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    for (const [name, code] of [["result-backfill-core.ts", core], ["result-backfill-do.ts", doCode]] as const) {
      expect(code.length, `${name} を読めている`).toBeGreaterThan(1500);
      // 取得口(gate の fetchRaw・postRaw・一覧・予約・計画の依頼)も、LLM・通知・R2 も持たない
      for (const forbidden of [".fetchRaw(", ".postRaw(", ".schedule(", ".scheduleMany(", ".getRaceList(", ".requestPlan(", ".requestResultImport(", "ANTHROPIC", "DISCORD", "ANALYSIS_DETAIL", "HttpClient", "CachedFetcher"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
    // 補完が日単位の DO に呼ぶのは、dispatchResultImports 経由の依頼と、進行の読み取り(getResultImportProgress)だけ
    expect((core.match(/\.getResultImportProgress\(/g) ?? []).length).toBe(1);
    expect((core.match(/(?<!function\s)\bdispatchResultImports\(/g) ?? []).length).toBe(1);
    // DO の中: gate は status() を 1 回読むだけ(Issue #394: 移行の DO は読まない。CLOUD_MIGRATION を参照しない)
    expect((doCode.match(/\.status\(\)/g) ?? []).length).toBe(1);
    expect(doCode).not.toMatch(/CLOUD_MIGRATION|CloudMigration|MIGRATION_NAME|migrationState/);
    expect(core).not.toMatch(/MigrationState|migrationState|waiting-migration/);
    expect(doCode).not.toMatch(/\.start\(/); // 移行の取り込みを始めさせない
    // 補完の DO の呼び出し箇所(cloud/src の全ファイルを概念で走査)
    const kickSites: Record<string, number> = {};
    const bindingSites: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const c = stripCode(readTextLf("cloud", "src", f));
      const k = (c.match(/\.kick\(\)/g) ?? []).length;
      if (k > 0) kickSites[f] = k;
      const b = (c.match(/\benv\.RESULT_BACKFILL\b/g) ?? []).length;
      if (b > 0) bindingSites[f] = b;
    }
    // kick を呼ぶのは scheduled.ts(毎日の起動)と result-backfill-do.ts(DO 自身が getStatus・kick の RPC から core に委譲する 2 つ)だけ
    expect(kickSites).toEqual({ "market-edge-do.ts": 2, "race-archive-fetch-do.ts": 2, "race-archive-runs-core.ts": 1, "race-archive-runs-do.ts": 2, "result-backfill-do.ts": 2, "jra-horse-backfill-do.ts": 1, "jra-blinker-backfill-do.ts": 1, "jra-baba-past-backfill-do.ts": 1, "scheduled.ts": 9 }); // 変換の core の kickNow(時間帯の外のとき、自身の kick に委譲する 1 つ)。Issue #769: 過去の馬場の埋め戻しの kick を足して 8 → 9(DO の 1 つ)。Issue #731: 追い切りの取得の kick を足して 7 → 8。Issue #635: 地方の交流重賞の取得の kick を足して 6 → 7(`grep -o "\.kick()" cloud/src/scheduled.ts | wc -l`)。以下は元の注記: scheduled.ts の 4 つ = 結果の補完(23 時のみ)+ 過去の結果の取得(Issue #554。21 時・23 時)+ 過去の結果の毎晩の変換(Issue #590。21 時・23 時)+ 騎手・調教師の指標(Issue #642。21 時・23 時)+ 馬ごとの頁の埋め戻し(Issue #697。21 時・23 時。DO 自身は kick を RPC から core に委譲する 1 つ)+ 過去のブリンカーの埋め戻し(Issue #698。同じ)
    // env.RESULT_BACKFILL に触れるのは scheduled.ts(有無の確認・doStub の 2 回。Issue #811 前は get・idFromName で 3 回)と handler.ts(namespace 変数への代入の 1 回)だけ
    expect(bindingSites).toEqual({ "handler.ts": 1, "scheduled.ts": 2 });
    // handler.ts: 補完の DO は getStatus だけ(kick・start は呼ばない)。GET /api/results/backfill の 1 本
    const start = handler.indexOf("async function handleBackfillStatus(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(300); // 前提: 本体を実際に読めている
    expect(body).toContain(".getStatus()");
    for (const forbidden of [".kick(", ".start(", ".requestResultImport(", "dispatchResultImports(", "NETKEIBA_GATE", "RACE_DAY", "env.DB", "ANALYSIS_DETAIL", "fetch("]) {
      expect(body, `handleBackfillStatus に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // scheduled.ts は kick だけ(getStatus・start を呼ばない)
    expect(scheduled).not.toMatch(/\.getStatus\(/);
    // 対照(検出の確認。空振りでない)
    expect(("a.kick();\nb.kick();".match(/\.kick\(\)/g) ?? []).length).toBe(2);
    expect((core + "\nstub.fetchRaw(x);").includes(".fetchRaw(")).toBe(true);
  });

  it("Issue #394: 移行の DO は呼ばれない(handler.ts に migrationStub・CLOUD_MIGRATION・/api/migration が無い)。stub.start( の呼び出しも無い", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    expect(handler.length).toBeGreaterThan(1000); // 前提: 読めている
    expect(handler).not.toMatch(/migrationStub|CLOUD_MIGRATION|MigrationStubLike|\/api\/migration/);
    expect((handler.match(/\bstub\.start\(/g) ?? []).length).toBe(0);
    // 検出の確認(空振りでない)
    expect(("a stub.start(x);\nb stub.start(y);".match(/\bstub\.start\(/g) ?? []).length).toBe(2);
  });
});

describe("Issue #554: 過去の結果の毎晩の取得(RaceArchiveFetchDO)は、netkeiba へ gate の fetchRaw だけで出て、本番の取得を巻き込まないための関所が固定されている", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const core = stripCode(readTextLf("cloud", "src", "race-archive-fetch-core.ts"));
  const doCode = stripCode(readTextLf("cloud", "src", "race-archive-fetch-do.ts"));
  const smokeWorker = stripCode(readTextLf("cloud", "smoke-worker.ts"));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };

  it("前提: 純ロジックと DO を読めている", () => {
    expect(core.length).toBeGreaterThan(5000);
    expect(doCode.length).toBeGreaterThan(1500);
  });

  it("純ロジックは cloudflare:* も socket・グローバルの fetch・HttpClient も持たない(取得は依存の gate.fetchRaw だけ)。fetchRaw の呼び出しは 1 箇所、gate の status() も 1 箇所", () => {
    expect(core).not.toMatch(/cloudflare:/);
    for (const forbidden of ["socket", "HttpClient", "CachedFetcher", "createGateHttpClient", "postRaw", "ANTHROPIC", "DISCORD", "RACE_DAY", "NETKEIBA_GATE", "env."]) {
      expect(core, `race-archive-fetch-core.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect((core.match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(0);
    expect((core.match(/\.fetchRaw\(/g) ?? []).length).toBe(1);
    expect((core.match(/\.gate\.status\(\)/g) ?? []).length).toBe(1);
  });

  it("gate の出口を使うファイルは cloud/src で固定: fetchRaw( を呼ぶのは、既存の 5 ファイルと、この取得の純ロジック・DO の 2 つだけ。DO は gate の fetchRaw を委譲するだけで 1 箇所", () => {
    const callers = sites(/\.fetchRaw\(/g);
    // 新しい経路が足されたら赤になる(Issue #554 の時点: gate-fetch.ts・handler.ts〈確認用〉・netkeiba-gate-do.ts〈gate の RPC の定義の呼び出し〉・race-day-core.ts・race-day-do.ts と、この取得の 2 つ)
    expect(callers).toEqual({
      "gate-fetch.ts": 1,
      "handler.ts": 1,
      "netkeiba-gate-do.ts": 1,
      "race-archive-fetch-core.ts": 1,
      "race-archive-fetch-do.ts": 1,
      "race-day-core.ts": 1,
      "race-day-do.ts": 1,
    });
  });

  it("DO の日単位の DO への呼び出しは getPlanProgress だけ。gate は status・fetchRaw だけ。postRaw・requestPlan・requestResultImport・schedule は呼ばない", () => {
    expect((doCode.match(/\.getPlanProgress\(/g) ?? []).length).toBe(1);
    for (const forbidden of [".postRaw(", ".requestPlan(", ".requestResultImport(", ".schedule(", ".scheduleMany(", ".getRaceList(", "socket", "createGateHttpClient", "HttpClient", "ANTHROPIC", "createCloudLlm"]) {
      expect(doCode, `race-archive-fetch-do.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect((doCode.match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(0);
    expect((doCode.match(/\.status\(\)/g) ?? []).length).toBe(1);
    expect((doCode.match(/\.fetchRaw\(/g) ?? []).length).toBe(1);
  });

  it("取得を止める var(RACE_ARCHIVE_NIGHTLY_LIMIT=0)は文字列 \"0\" の完全一致だけ。binding の名前と衝突しない(var の名前が DO の binding の名前と同じだと、env の値が上書きされる)。開始時刻 2026-11-04 0:00 JST の定数が固定されている", () => {
    expect(core).toContain("export const ARCHIVE_NOT_BEFORE_MS = Date.UTC(2026, 10, 3, 15, 0, 0);");
    expect(core).toMatch(/value\.trim\(\) === "0"/);
    expect(doCode).toContain("isArchiveFetchDisabled(this.env.RACE_ARCHIVE_NIGHTLY_LIMIT)");
    // ★var の名前が binding の名前(RACE_ARCHIVE_FETCH)と同じでない: DO の env の型に、文字列の RACE_ARCHIVE_FETCH が無い・smoke の var にも無い
    expect(doCode).not.toMatch(/RACE_ARCHIVE_FETCH\?:\s*string/);
    expect(stripCode(readTextLf("cloud", "smoke.ts"))).not.toMatch(/"--var",\s*"RACE_ARCHIVE_FETCH[:=]/);
  });

  it("本番の入口(worker.ts)は本番のクラスだけを export し、smoke 専用のサブクラス(RaceArchiveSmokeDO)を import しない。smoke 専用のサブクラスは smoke-worker.ts にだけある", () => {
    const worker = stripCode(readTextLf("cloud", "src", "worker.ts"));
    expect(worker).toMatch(/export \{ RaceArchiveFetchDO, RaceArchiveNarFetchDO, RaceOikiriFetchDO \} from/); // Issue #635: 地方用の子クラスも本番のクラスとして export する
    expect(worker).not.toContain("RaceArchiveSmokeDO");
    expect(smokeWorker).toContain("class RaceArchiveSmokeDO extends RealRaceArchiveFetchDO");
    expect(sites(/RaceArchiveSmokeDO/g)).toEqual({});
    // 本番の toml に smoke 専用の binding・migration は無い
    expect(tomlCode).not.toMatch(/RACE_ARCHIVE_SMOKE|RaceArchiveSmokeDO/);
  });
});

describe("Issue #590: 過去の結果の毎晩の変換(RaceArchiveRunsDO)は、netkeiba にも gate にも出ず、DO の SQLite の起床の経路で表の全部を読まない", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const core = stripCode(readTextLf("cloud", "src", "race-archive-runs-core.ts"));
  const doCode = stripCode(readTextLf("cloud", "src", "race-archive-runs-do.ts"));
  const runs = stripCode(readTextLf("cloud", "src", "race-archive-runs.ts"));
  const smokeWorker = stripCode(readTextLf("cloud", "smoke-worker.ts"));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };

  it("前提: 純ロジック・DO・変換の部品を読めている", () => {
    expect(core.length).toBeGreaterThan(5000);
    expect(doCode.length).toBeGreaterThan(1500);
    expect(runs.length).toBeGreaterThan(1500);
  });

  it("純ロジック・DO・変換の部品に、netkeiba の取得口(gate・fetchRaw・日単位の DO)・socket・グローバルの fetch・LLM がない。純ロジックは cloudflare:* と env. を持たない", () => {
    expect(core).not.toMatch(/cloudflare:/);
    expect(core).not.toContain("env.");
    for (const [name, code] of [["race-archive-runs-core.ts", core], ["race-archive-runs-do.ts", doCode], ["race-archive-runs.ts", runs]] as const) {
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "RESULT_BACKFILL", "createGateHttpClient", "HttpClient", "socket", "ANTHROPIC", "createCloudLlm", ".requestPlan(", ".getPlanProgress("]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
    // gate の出口を使うファイルに、変換の部品が加わっていない(fetchRaw を呼ぶ箇所は #554 の時点のまま)
    expect(Object.keys(sites(/\.fetchRaw\(/g)).filter((f) => f.startsWith("race-archive-runs"))).toEqual([]);
  });

  it("DO の SQLite に流す SQL は、起床の経路では主キーの引きと、メタ・失敗・拒否の記録の読み書きだけ。表の全部を数える SQL(GROUP BY・COUNT(*) の範囲指定)は状態の読み取り(getStatus)にだけある", () => {
    const stepBody = core.slice(core.indexOf("private async step("), core.indexOf("async getStatus("));
    expect(stepBody.length).toBeGreaterThan(3000); // 前提: 起床の経路の本体を読めている
    expect(stepBody).not.toMatch(/GROUP BY|ORDER BY|COUNT\(\*\)|DISTINCT/);
    const statusBody = core.slice(core.indexOf("async getStatus("));
    expect(statusBody).toMatch(/GROUP BY class/); // 前提: 数え上げは getStatus にある(検査が空振りでない)
    expect(statusBody).toMatch(/COUNT\(\*\)/);
  });

  it("変換を止める var(RACE_ARCHIVE_RUNS_NIGHTLY_LIMIT=0)は文字列 \"0\" の完全一致だけ。var の名前が DO の binding の名前(RACE_ARCHIVE_RUNS)と同じでない", () => {
    expect(core).toMatch(/value\.trim\(\) === "0"/);
    expect(doCode).toContain("isArchiveRunsDisabled(this.env.RACE_ARCHIVE_RUNS_NIGHTLY_LIMIT)");
    expect(doCode).toContain("parseArchiveRunsWindowEndMin(this.env.RACE_ARCHIVE_RUNS_WINDOW_END_MIN)");
    expect(doCode).toContain("{ windowEndMin }"); // 読んだ値を core の options に渡している // 時間帯の終わりの上書きを DO が読む
    expect(doCode).not.toMatch(/RACE_ARCHIVE_RUNS\?:\s*string/);
    expect(stripCode(readTextLf("cloud", "smoke.ts"))).not.toMatch(/"--var",\s*"RACE_ARCHIVE_RUNS[:=]/);
  });

  it("本番の入口(worker.ts)は本番のクラスだけを export し、smoke 専用のサブクラス(RaceArchiveRunsSmokeDO)を import しない。smoke 専用のサブクラスは smoke-worker.ts にだけある。本番の toml に smoke 専用の binding は無い", () => {
    const worker = stripCode(readTextLf("cloud", "src", "worker.ts"));
    expect(worker).toMatch(/export \{ RaceArchiveRunsDO \} from/);
    expect(worker).not.toContain("RaceArchiveRunsSmokeDO");
    expect(smokeWorker).toContain("class RaceArchiveRunsSmokeDO extends RealRaceArchiveRunsDO");
    expect(sites(/RaceArchiveRunsSmokeDO/g)).toEqual({});
    expect(tomlCode).not.toMatch(/RACE_ARCHIVE_RUNS_SMOKE|RaceArchiveRunsSmokeDO/);
  });

  it("変換を呼ぶのは変換の DO だけ(convertRaceArchives の呼び出し箇所)。cron は kick だけで、変換の本体を直接呼ばない", () => {
    expect(sites(/(?<!function\s)\bconvertRaceArchives\(/g)).toEqual({ "race-archive-runs-do.ts": 1 });
    expect(Object.keys(sites(/RACE_ARCHIVE_RUNS\b/g)).sort()).toEqual(["handler.ts", "scheduled.ts"]); // binding に触れるのは handler.ts(状態の読み取り)と scheduled.ts(kick)だけ
  });
});

describe("Issue #642: 騎手・調教師の指標の毎晩の計算(RaceMarketEdgeDO)は、netkeiba にも gate にも出ず、DO の SQLite の起床の経路で表の全部を読まず、D1 の SQL は集計の部品とリポジトリだけにある", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const core = stripCode(readTextLf("cloud", "src", "market-edge-core.ts"));
  const doCode = stripCode(readTextLf("cloud", "src", "market-edge-do.ts"));
  const calc = stripCode(readTextLf("cloud", "src", "market-edge-calc.ts"));
  const aggregate = stripCode(readTextLf("cloud", "src", "market-edge-aggregate.ts"));
  const repo = stripCode(readTextLf("cloud", "src", "market-edge-repository.ts"));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };

  it("前提: 純ロジック・DO・純関数・集計・リポジトリを読めている", () => {
    expect(core.length).toBeGreaterThan(5000);
    expect(doCode.length).toBeGreaterThan(1000);
    expect(calc.length).toBeGreaterThan(3000);
    expect(aggregate.length).toBeGreaterThan(1000);
    expect(repo.length).toBeGreaterThan(5000);
  });

  it("5 つのソースに、netkeiba の取得口(gate・fetchRaw・日単位の DO)・socket・グローバルの fetch・LLM がない。純ロジック・純関数・集計は cloudflare:* と env. を持たない", () => {
    for (const [name, code] of [["market-edge-core.ts", core], ["market-edge-calc.ts", calc], ["market-edge-aggregate.ts", aggregate]] as const) {
      expect(code, `${name} に cloudflare:* が無い`).not.toMatch(/cloudflare:/);
      expect(code, `${name} に env. が無い`).not.toContain("env.");
    }
    for (const [name, code] of [["market-edge-core.ts", core], ["market-edge-do.ts", doCode], ["market-edge-calc.ts", calc], ["market-edge-aggregate.ts", aggregate], ["market-edge-repository.ts", repo]] as const) {
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "RESULT_BACKFILL", "createGateHttpClient", "HttpClient", "socket", "ANTHROPIC", "createCloudLlm", ".requestPlan(", ".getPlanProgress("]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
    expect(Object.keys(sites(/\.fetchRaw\(/g)).filter((f) => f.startsWith("market-edge"))).toEqual([]);
  });

  it("DO の SQLite に流す SQL は、起床の経路では主キーの引きと、メタ・失敗の記録の読み書きだけ。表の全部を数える SQL(COUNT(*))は状態の読み取り(getStatus)にだけある", () => {
    const stepBody = core.slice(core.indexOf("private async step("), core.indexOf("async getStatus("));
    expect(stepBody.length).toBeGreaterThan(3000); // 前提: 起床の経路の本体を読めている
    expect(stepBody).not.toMatch(/GROUP BY|ORDER BY|COUNT\(\*\)|DISTINCT/);
    const statusBody = core.slice(core.indexOf("async getStatus("));
    expect(statusBody).toMatch(/COUNT\(\*\)/); // 前提: 数え上げは getStatus にある(検査が空振りでない)
  });

  it("D1 の SQL(prepare)は market-edge-repository.ts にだけある。コア・DO・集計・純関数は D1 の SQL を持たない", () => {
    expect((repo.match(/\.prepare\(/g) ?? []).length).toBeGreaterThan(8); // 前提: リポジトリの読み書きを数えられている
    for (const [name, code] of [["market-edge-core.ts", core], ["market-edge-do.ts", doCode], ["market-edge-calc.ts", calc], ["market-edge-aggregate.ts", aggregate]] as const) {
      expect(code, `${name} に prepare( が無い`).not.toMatch(/\.prepare\(/);
    }
  });

  it("計算を止める var(RACE_MARKET_EDGE_NIGHTLY_LIMIT=0)は文字列 \"0\" の完全一致だけ。var の名前が DO の binding の名前(RACE_MARKET_EDGE)と同じでない", () => {
    expect(core).toMatch(/value\.trim\(\) === "0"/);
    expect(doCode).toContain("isMarketEdgeDisabled(this.env.RACE_MARKET_EDGE_NIGHTLY_LIMIT)");
    expect(doCode).not.toMatch(/RACE_MARKET_EDGE\?:\s*string/);
    expect(stripCode(readTextLf("cloud", "smoke.ts"))).not.toMatch(/"--var",\s*"RACE_MARKET_EDGE[:=]/);
  });

  it("Issue #729: 人の段を動かす var(PERSON_STATS_ENABLED)は文字列 \"1\" の完全一致だけが有効(向きは市場の段の止める var と逆)。本番の toml は \"1\"(2026-11-23 から)。var の名前が DO の binding の名前と同じでない", () => {
    expect(core).toMatch(/value\.trim\(\) === "1"/); // 判定は core の isPersonStatsEnabled(単体テストは market-edge-core-person.test.ts)
    expect(doCode).toContain("isPersonStatsEnabled(this.env.PERSON_STATS_ENABLED)");
    expect(tomlCode).toMatch(/^PERSON_STATS_ENABLED = "1"$/m); // 2026-11-23: #745 の変換が終わったので "1"(初回の埋め戻しが動く)
    expect(tomlCode).not.toMatch(/^PERSON_STATS_ENABLED = "0"$/m);
    expect(tomlCode).not.toMatch(/name = "PERSON_STATS/); // binding の名前にしない(var と衝突する)
  });

  it("本番の入口(worker.ts)は本番のクラスを export し、smoke の入口(smoke-worker.ts)も同じ本番のクラスを export する(サブクラスにしない)。binding に触れるのは scheduled.ts(kick)だけ", () => {
    const worker = stripCode(readTextLf("cloud", "src", "worker.ts"));
    expect(worker).toMatch(/export \{ RaceMarketEdgeDO \} from "\.\/market-edge-do"/);
    expect(stripCode(readTextLf("cloud", "smoke-worker.ts"))).toMatch(/export \{ RaceMarketEdgeDO \} from "\.\/src\/market-edge-do"/);
    expect(Object.keys(sites(/\bRACE_MARKET_EDGE\b/g)).sort()).toEqual(["handler.ts", "scheduled.ts"]);
  });

  it("D1 の集計用の表(race_market_rows・market_edge・market_edge_meta)に触れるのは market-edge-repository.ts と、目録の UPSERT(race-archive-repository.ts の market_version のリセット)だけ", () => {
    expect(Object.keys(sites(/\b(race_market_rows|market_edge_meta|market_edge)\b/g)).sort()).toEqual(["market-edge-repository.ts"]);
    expect(Object.keys(sites(/\bmarket_version\b/g)).sort()).toEqual(["market-edge-repository.ts", "race-archive-repository.ts"]);
  });

  it("Issue #893: 統計モデルの並走の表(analysis_shadow_horses・analysis_shadow_probs)に触れる cloud/src のファイルは 0(記録を止めた。表と過去の行は残す)", () => {
    const pattern = /\b(analysis_shadow_horses|analysis_shadow_probs)\b/g;
    // 対照(空振り防止): 同じ正規表現が、表を作る migration には当たる。
    expect(readTextLf("cloud", "migrations", "0040_analysis_shadow.sql").match(pattern)?.length ?? 0).toBeGreaterThan(1);
    expect(Object.keys(sites(pattern))).toEqual([]);
  });
});

describe("Issue #697: 馬ごとの頁の埋め戻し(JraHorseBackfillDO)は、netkeiba にも gate にも出ず、JRA への取得口は 1 箇所で、DO の SQLite の起床の経路で表の全部を読まず、D1 の SQL はリポジトリだけにある", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const core = stripCode(readTextLf("cloud", "src", "jra-horse-backfill-core.ts"));
  const doCode = stripCode(readTextLf("cloud", "src", "jra-horse-backfill-do.ts"));
  const fetcher = stripCode(readTextLf("cloud", "src", "jra-horse-fetch.ts"));
  const repo = stripCode(readTextLf("cloud", "src", "jra-horse-repository.ts"));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };

  it("前提: 純ロジック・DO・取得口・リポジトリを読めている", () => {
    expect(core.length).toBeGreaterThan(4000);
    expect(doCode.length).toBeGreaterThan(1000);
    expect(fetcher.length).toBeGreaterThan(500);
    expect(repo.length).toBeGreaterThan(1500);
  });

  it("4 つのソースに、netkeiba の取得口(gate・fetchRaw・日単位の DO)・socket・LLM・馬主の表がない。純ロジックは cloudflare:* と env. を持たない", () => {
    for (const [name, code] of [["jra-horse-backfill-core.ts", core], ["jra-horse-backfill-do.ts", doCode], ["jra-horse-fetch.ts", fetcher], ["jra-horse-repository.ts", repo]] as const) {
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "RESULT_BACKFILL", "createGateHttpClient", "HttpClient", "socket", "ANTHROPIC", "createCloudLlm", "horse_owner_history", "race_horse_entries", "ANALYSIS_DETAIL"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
    }
    expect(core).not.toMatch(/cloudflare:/);
    expect(core).not.toContain("env.");
  });

  it("グローバルの fetch を呼ぶのは jra-horse-fetch.ts の 1 箇所(注入できる既定)だけ。本文の上限は出馬表と同じ 1MB を渡す", () => {
    expect((fetcher.match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1);
    for (const [name, code] of [["jra-horse-backfill-core.ts", core], ["jra-horse-backfill-do.ts", doCode], ["jra-horse-repository.ts", repo]] as const) {
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
    expect(fetcher).toContain("JRA_ENTRY_MAX_BODY_BYTES");
    expect(Object.keys(sites(/\bcreateJraHorseFetcher\(/g)).sort()).toEqual(["jra-horse-backfill-do.ts", "jra-horse-fetch.ts"]);
  });

  it("D1 の SQL(prepare)は jra-horse-repository.ts にだけある。DO の SQLite の起床の経路(step)に GROUP BY・ORDER BY・COUNT(*)・DISTINCT が無い", () => {
    expect((repo.match(/\.prepare\(/g) ?? []).length).toBe(3);
    for (const [name, code] of [["jra-horse-backfill-core.ts", core], ["jra-horse-backfill-do.ts", doCode], ["jra-horse-fetch.ts", fetcher]] as const) {
      expect(code, `${name} に prepare( が無い`).not.toMatch(/\.prepare\(/);
    }
    const stepBody = core.slice(core.indexOf("private async step("));
    expect(stepBody.length).toBeGreaterThan(2000); // 前提: 起床の経路の本体を読めている
    expect(stepBody).not.toMatch(/GROUP BY|ORDER BY|COUNT\(\*\)|DISTINCT/);
  });

  it("書くのは horse_profiles だけ(INSERT は 1 文で、ON CONFLICT DO NOTHING。出馬表の行を上書きしない)", () => {
    expect((repo.match(/INSERT INTO/g) ?? []).length).toBe(1);
    expect(repo).toMatch(/INSERT INTO horse_profiles[\s\S]*ON CONFLICT \(horse_id\) DO NOTHING/);
    expect(repo).not.toMatch(/\b(UPDATE|DELETE)\b/);
  });

  it("止める var(JRA_HORSE_BACKFILL_ENABLED=\"0\")は完全一致だけ。var の名前が DO の binding の名前(JRA_HORSE_BACKFILL)と同じでない。[vars] には置かない(既定は動く)", () => {
    expect(core).toMatch(/value\.trim\(\) === "0"/);
    expect(doCode).toContain("isJraHorseBackfillDisabled(this.env.JRA_HORSE_BACKFILL_ENABLED)");
    expect(doCode).not.toMatch(/JRA_HORSE_BACKFILL\?:\s*string/);
    expect(stripCode(readTextLf("cloud", "smoke.ts"))).not.toMatch(/"--var",\s*"JRA_HORSE_BACKFILL[:=]/);
    expect(tomlCode).not.toMatch(/^JRA_HORSE_BACKFILL_/m);
  });

  it("本番の入口(worker.ts)は本番のクラスを export し、smoke の入口(smoke-worker.ts)も同じ本番のクラスを export する。binding に触れるのは handler.ts(型)と scheduled.ts(kick)だけ", () => {
    expect(stripCode(readTextLf("cloud", "src", "worker.ts"))).toMatch(/export \{ JraHorseBackfillDO \} from "\.\/jra-horse-backfill-do"/);
    expect(stripCode(readTextLf("cloud", "smoke-worker.ts"))).toMatch(/export \{ JraHorseBackfillDO \} from "\.\/src\/jra-horse-backfill-do"/);
    expect(Object.keys(sites(/\bJRA_HORSE_BACKFILL\b/g)).sort()).toEqual(["handler.ts", "scheduled.ts"]);
  });

  it("馬の頁の間隔は 3 秒以上、1 回の起床は 40 頭以下、1 日の書き込みの上限は 15,000 行以下、時間帯は終日(JST 0:00〜24:00。2026-11-11 のユーザーの指示)", () => {
    const num = (name: string): number => Number(new RegExp(`export const ${name} = ([\\d_]+);`).exec(core)?.[1]?.replaceAll("_", ""));
    expect(num("HORSE_BACKFILL_GAP_MS")).toBeGreaterThanOrEqual(3000);
    expect(num("HORSE_BACKFILL_PER_WAKE")).toBeLessThanOrEqual(40);
    expect(num("HORSE_BACKFILL_DAILY_ROWS_MAX")).toBeLessThanOrEqual(15000);
    expect(core).toMatch(/HORSE_BACKFILL_WINDOW_START_MIN = 0;/);
    expect(core).toMatch(/HORSE_BACKFILL_WINDOW_END_MIN = 24 \* 60;/);
  });
});

describe("Issue #698: 過去のブリンカーの埋め戻し(JraBlinkerBackfillDO)は、netkeiba にも gate にも出ず、JRA への取得口は 1 箇所で、DO の SQLite の起床の経路で表の全部を読まず、D1 の SQL はリポジトリだけにある。止めて公開する", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const core = stripCode(readTextLf("cloud", "src", "jra-blinker-backfill-core.ts"));
  const doCode = stripCode(readTextLf("cloud", "src", "jra-blinker-backfill-do.ts"));
  const fetcher = stripCode(readTextLf("cloud", "src", "jra-result-fetch.ts"));
  const repo = stripCode(readTextLf("cloud", "src", "past-blinker-repository.ts"));
  const parse = stripCode(readTextLf("cloud", "src", "jra-result-parse.ts"));
  const links = stripCode(readTextLf("cloud", "src", "jra-result-links.ts"));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };
  const all = [["jra-blinker-backfill-core.ts", core], ["jra-blinker-backfill-do.ts", doCode], ["jra-result-fetch.ts", fetcher], ["past-blinker-repository.ts", repo], ["jra-result-parse.ts", parse], ["jra-result-links.ts", links]] as const;

  it("前提: 純ロジック・DO・取得口・リポジトリ・パーサ・リンクの拾い方を読めている", () => {
    expect(core.length).toBeGreaterThan(5000);
    expect(doCode.length).toBeGreaterThan(1000);
    expect(fetcher.length).toBeGreaterThan(500);
    expect(repo.length).toBeGreaterThan(1500);
    expect(parse.length).toBeGreaterThan(800);
    expect(links.length).toBeGreaterThan(1500);
  });

  it("6 つのソースに、netkeiba の取得口(gate・fetchRaw・日単位の DO)・socket・LLM・出馬表の表(race_horse_entries・horse_profiles)がない。純ロジックは cloudflare:* と env. を持たない", () => {
    for (const [name, code] of all) {
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "RESULT_BACKFILL", "createGateHttpClient", "HttpClient", "socket", "ANTHROPIC", "createCloudLlm", "race_horse_entries", "horse_profiles", "horse_owner_history", "ANALYSIS_DETAIL"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
    }
    expect(core).not.toMatch(/cloudflare:/);
    expect(core).not.toContain("env.");
  });

  it("グローバルの fetch を呼ぶのは jra-result-fetch.ts の 1 箇所(注入できる既定)だけ。本文の上限は既定(256KB)のまま渡さない。取得口を作るのは DO だけ", () => {
    expect((fetcher.match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1);
    for (const [name, code] of all.filter(([n]) => n !== "jra-result-fetch.ts")) {
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
    expect(fetcher).not.toContain("MAX_BODY_BYTES"); // 既定の上限を使う(引数を省く)
    expect(fetcher).toContain('method: "POST"');
    expect(Object.keys(sites(/\bcreateJraResultFetcher\(/g)).sort()).toEqual(["jra-blinker-backfill-do.ts", "jra-result-fetch.ts"]);
  });

  it("D1 の SQL(prepare)は past-blinker-repository.ts にだけある(3 本)。DO の SQLite の起床の経路(step)に GROUP BY・COUNT(*)・DISTINCT が無く、ORDER BY は主キー ord だけ", () => {
    expect((repo.match(/\.prepare\(/g) ?? []).length).toBe(3);
    for (const [name, code] of all.filter(([n]) => n !== "past-blinker-repository.ts")) {
      expect(code, `${name} に prepare( が無い`).not.toMatch(/\.prepare\(/);
    }
    const start = core.indexOf("private nextUnit(");
    const stepBody = core.slice(start);
    expect(stepBody.length).toBeGreaterThan(4000); // 前提: 起床の経路の本体を読めている
    expect(stepBody).not.toMatch(/GROUP BY|COUNT\(\*\)|DISTINCT/);
    const orderBys = stepBody.match(/ORDER BY \w+/g) ?? [];
    expect(orderBys.length).toBe(2);
    expect(orderBys.every((o) => o === "ORDER BY ord")).toBe(true);
  });

  it("書くのは past_blinker_races・past_blinker_horses の 2 表だけ(INSERT は 2 文で、どちらも ON CONFLICT DO NOTHING)。書き込みは 1 つの batch。更新・削除をしない", () => {
    expect((repo.match(/INSERT INTO/g) ?? []).length).toBe(2);
    expect(repo).toMatch(/INSERT INTO past_blinker_horses[\s\S]*ON CONFLICT \(race_id, horse_id\) DO NOTHING/);
    expect(repo).toMatch(/INSERT INTO past_blinker_races[\s\S]*ON CONFLICT \(race_id\) DO NOTHING/);
    expect(repo).not.toMatch(/\b(UPDATE|DELETE)\b/);
    expect((repo.match(/\.batch\(/g) ?? []).length).toBe(1);
  });

  it("止める var(JRA_BLINKER_BACKFILL_ENABLED=\"0\")は完全一致だけ。var の名前が DO の binding の名前(JRA_BLINKER_BACKFILL)と同じでない。本番の toml の [vars] は \"1\"(2026-11-12 に #697 の取得の完了を確かめて動かし、追い切りを優先して同日 \"0\" にし、11/14 に追い切りの完了を確かめて \"1\" に戻し、11/15 から #745 の間 \"0\" にし、11/23 に \"1\" に戻した)。smoke は引き続き --var で止める", () => {
    expect(core).toMatch(/value\.trim\(\) === "0"/);
    expect(doCode).toContain("isJraBlinkerBackfillDisabled(this.env.JRA_BLINKER_BACKFILL_ENABLED)");
    expect(doCode).not.toMatch(/JRA_BLINKER_BACKFILL\?:\s*string/);
    expect(tomlCode).toMatch(/^JRA_BLINKER_BACKFILL_ENABLED = "1"$/m); // 2026-11-23: 2016〜2020 の変換(Issue #745)が終わったので "1" に戻した(2026-11-15 から止めていた)
    expect(tomlCode).not.toMatch(/^JRA_BLINKER_BACKFILL_ENABLED = "0"$/m);
    expect((tomlCode.match(/^JRA_BLINKER_BACKFILL_ENABLED\b/gm) ?? []).length).toBe(1);
    expect(stripCode(readTextLf("cloud", "smoke.ts"))).toContain('"--var", "JRA_BLINKER_BACKFILL_ENABLED:0"');
  });

  it("本番の入口(worker.ts)は本番のクラスを export し、smoke の入口(smoke-worker.ts)も同じ本番のクラスを export する。binding に触れるのは handler.ts(型)と scheduled.ts(kick)だけ", () => {
    expect(stripCode(readTextLf("cloud", "src", "worker.ts"))).toMatch(/export \{ JraBlinkerBackfillDO \} from "\.\/jra-blinker-backfill-do"/);
    expect(stripCode(readTextLf("cloud", "smoke-worker.ts"))).toMatch(/export \{ JraBlinkerBackfillDO \} from "\.\/src\/jra-blinker-backfill-do"/);
    expect(Object.keys(sites(/\bJRA_BLINKER_BACKFILL\b/g)).sort()).toEqual(["handler.ts", "scheduled.ts"]);
  });

  it("頁の間隔は 3 秒以上、1 回の起床は 40 本以下・取得と D1 の合計 48 以下、1 日の書き込みの上限は 14,000 行以下、時間帯は JST 18:00〜翌 8:00。範囲は 2021-01 から、日は 2026-11-06 までと名指しの取り直しの日だけ", () => {
    const num = (name: string): number => Number(new RegExp(`export const ${name} = ([\\d_]+);`).exec(core)?.[1]?.replaceAll("_", ""));
    expect(num("BLINKER_BACKFILL_GAP_MS")).toBeGreaterThanOrEqual(3000);
    expect(num("BLINKER_BACKFILL_PER_WAKE")).toBeLessThanOrEqual(40);
    expect(num("BLINKER_BACKFILL_SUBREQUEST_MAX")).toBeLessThanOrEqual(48);
    expect(num("BLINKER_BACKFILL_DAILY_ROWS_MAX")).toBeLessThanOrEqual(14000);
    expect(core).toMatch(/BLINKER_BACKFILL_WINDOW_START_MIN = 18 \* 60;/);
    expect(core).toMatch(/BLINKER_BACKFILL_WINDOW_END_MIN = 8 \* 60;/);
    expect(core).toContain('BLINKER_BACKFILL_FIRST_MONTH = "202101"');
    expect(core).toContain('BLINKER_BACKFILL_LAST_DATE = "20261106"');
    // Issue #911: 範囲の外で取るのは、名指しした開催日だけ。月の上限はその日から決まる(直接の値は core のテストが固定する)
    expect(core).toContain('BLINKER_BACKFILL_REOPEN = { mark: "911", dates: ["20261128", "20261212", "20261213"] } as const;');
    expect(core).toContain("BLINKER_BACKFILL_LAST_MONTH: string = [BLINKER_BACKFILL_LAST_DATE.slice(0, 6), ...REOPEN_MONTHS].sort().at(-1)!;");
    expect(core).toContain("if (d.date > BLINKER_BACKFILL_LAST_DATE && !REOPEN_DATES.has(d.date)) continue;");
  });
});

describe("Issue #769: 過去の馬場の埋め戻し(JraBabaPastBackfillDO)は、netkeiba にも gate にも出ず、JRA への取得口は 1 箇所で、DO の SQLite の起床の経路で表の全部を読まず、D1 の SQL はリポジトリだけにある。止めて公開する", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const core = stripCode(readTextLf("cloud", "src", "jra-baba-past-backfill-core.ts"));
  const doCode = stripCode(readTextLf("cloud", "src", "jra-baba-past-backfill-do.ts"));
  const fetcher = stripCode(readTextLf("cloud", "src", "jra-baba-past-fetch.ts"));
  const repo = stripCode(readTextLf("cloud", "src", "baba-past-repository.ts"));
  const pdf = stripCode(readTextLf("cloud", "src", "jra-baba-past-pdf.ts"));
  const links = stripCode(readTextLf("cloud", "src", "jra-baba-past-links.ts"));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };
  const all = [["jra-baba-past-backfill-core.ts", core], ["jra-baba-past-backfill-do.ts", doCode], ["jra-baba-past-fetch.ts", fetcher], ["baba-past-repository.ts", repo], ["jra-baba-past-pdf.ts", pdf], ["jra-baba-past-links.ts", links]] as const;

  it("前提: 純ロジック・DO・取得口・リポジトリ・PDF の読み取り・リンクの拾い方を読めている", () => {
    expect(core.length).toBeGreaterThan(5000);
    expect(doCode.length).toBeGreaterThan(1000);
    expect(fetcher.length).toBeGreaterThan(500);
    expect(repo.length).toBeGreaterThan(2000);
    expect(pdf.length).toBeGreaterThan(8000);
    expect(links.length).toBeGreaterThan(800);
  });

  it("6 つのソースに、netkeiba の取得口(gate・fetchRaw・日単位の DO)・socket・LLM・出馬表の表がない。R2 の名前(ANALYSIS_DETAIL)を持つのは DO だけ。純ロジックは cloudflare:* と env. を持たない", () => {
    for (const [name, code] of all) {
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "RESULT_BACKFILL", "createGateHttpClient", "HttpClient", "socket", "ANTHROPIC", "createCloudLlm", "race_horse_entries", "horse_profiles", "horse_owner_history"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      if (name !== "jra-baba-past-backfill-do.ts") expect(code, `${name} に ANALYSIS_DETAIL が無い`).not.toContain("ANALYSIS_DETAIL");
    }
    expect(doCode).toContain("ANALYSIS_DETAIL");
    for (const [name, code] of [["core", core], ["pdf", pdf], ["links", links]] as const) {
      expect(code, `${name} は cloudflare:* を持たない`).not.toMatch(/cloudflare:/);
      expect(code, `${name} は env. を持たない`).not.toContain("env.");
    }
  });

  it("グローバルの fetch を呼ぶのは jra-baba-past-fetch.ts の 1 箇所(注入できる既定)だけ。取得口を作るのは DO だけ。URL(jra.go.jp)は jra-http.ts にだけある(取得口は URL の組み立てを呼ぶだけ)", () => {
    expect((fetcher.match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1);
    for (const [name, code] of all.filter(([n]) => n !== "jra-baba-past-fetch.ts")) {
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
    expect(Object.keys(sites(/\bcreateJraBabaPastFetcher\(/g)).sort()).toEqual(["jra-baba-past-backfill-do.ts", "jra-baba-past-fetch.ts"]);
    expect(fetcher).not.toContain("jra.go.jp");
    expect(fetcher).toContain("BABA_PAST_MAX_PDF_BYTES"); // PDF は専用の上限(1MB)。年の頁は既定の上限
    expect(fetcher).not.toMatch(/method:\s*"POST"/); // GET だけ
  });

  it("D1 の SQL(prepare)は baba-past-repository.ts にだけある(7 本)。DO の SQLite の起床の経路(nextUnit 以降)に GROUP BY・COUNT(*)・DISTINCT が無く、ORDER BY は主キー ord だけ", () => {
    expect((repo.match(/\.prepare\(/g) ?? []).length).toBe(7); // #769 の続き: 年の頁の控えの r2_ops の加算を足して 6 → 7
    for (const [name, code] of all.filter(([n]) => n !== "baba-past-repository.ts")) {
      expect(code, `${name} に prepare( が無い`).not.toMatch(/\.prepare\(/);
    }
    const start = core.indexOf("private nextUnit(");
    const stepBody = core.slice(start);
    expect(stepBody.length).toBeGreaterThan(3000); // 前提: 起床の経路の本体を読めている
    expect(stepBody).not.toMatch(/GROUP BY|COUNT\(\*\)|DISTINCT/);
    const orderBys = stepBody.match(/ORDER BY \w+/g) ?? [];
    expect(orderBys).toEqual(["ORDER BY ord"]);
  });

  it("書くのは baba_past・baba_past_pdfs・r2_ops の 3 表だけ(INSERT は 3 文)。DELETE をしない。UPDATE は ON CONFLICT DO UPDATE だけ。書き込みは 1 つの batch。R2 は put 1 箇所と、読み直し用の get 1 箇所(#789 の getPdf)だけ(list・head・delete を使わない)", () => {
    expect((repo.match(/INSERT INTO/g) ?? []).length).toBe(3);
    expect(repo).toMatch(/INSERT INTO baba_past \([^)]*\)[\s\S]*ON CONFLICT \(kaisai_date, venue_code\) DO UPDATE/);
    expect(repo).toMatch(/INSERT INTO baba_past_pdfs[\s\S]*ON CONFLICT \(source_pdf\) DO UPDATE/);
    expect(repo).toMatch(/INSERT INTO r2_ops/);
    expect(repo).not.toMatch(/\bDELETE\b/);
    expect(repo).not.toMatch(/(?<!DO )\bUPDATE\b/);
    expect((repo.match(/\.batch\(/g) ?? []).length).toBe(1);
    expect((repo.match(/\.put\(/g) ?? []).length).toBe(1);
    // R2 の get は読み直し(#789)の getPdf の 1 箇所だけ(`baba-past/` の控えを読む。書かない)
    expect((repo.match(/\.get\(/g) ?? []).length).toBe(1);
    expect(repo).toMatch(/bucket\.get\(`\$\{BABA_PAST_R2_PREFIX\}\$\{path\}`\)/);
    for (const forbidden of [".list(", ".head(", ".delete("]) expect(repo, `repo に R2 の ${forbidden} が無い`).not.toContain(forbidden);
    expect(repo).toContain("withPutTimeout(");
    expect(repo).toContain("isWriteAllowed(");
  });

  it("止める var(JRA_BABA_PAST_BACKFILL_ENABLED)は **\"1\" だけが動かす**(完全一致)。var の名前が DO の binding の名前(JRA_BABA_PAST_BACKFILL)と同じでない。本番の toml の [vars] は \"1\"(2026-11-17 に止めたまま公開して確かめたあと動かした)。smoke は --var で止める", () => {
    expect(core).toMatch(/value\.trim\(\) === "1"/);
    expect(doCode).toContain("isJraBabaPastBackfillEnabled(this.env.JRA_BABA_PAST_BACKFILL_ENABLED)");
    expect(doCode).not.toMatch(/JRA_BABA_PAST_BACKFILL\?:\s*string/);
    expect(tomlCode).toMatch(/^JRA_BABA_PAST_BACKFILL_ENABLED = "1"$/m); // 2026-11-17: 止めたまま公開(43303d62。表が 0 行でできたことを確認)したあと、"1" にした。smoke は引き続き止める側
    expect((tomlCode.match(/^JRA_BABA_PAST_BACKFILL_ENABLED\b/gm) ?? []).length).toBe(1);
    expect(stripCode(readTextLf("cloud", "smoke.ts"))).toContain('"--var", "JRA_BABA_PAST_BACKFILL_ENABLED:0"');
  });

  it("本番の入口(worker.ts)は本番のクラスを export し、smoke の入口(smoke-worker.ts)も同じ本番のクラスを export する。binding に触れるのは handler.ts(型・読み取り)と scheduled.ts(kick)だけ", () => {
    expect(stripCode(readTextLf("cloud", "src", "worker.ts"))).toMatch(/export \{ JraBabaPastBackfillDO \} from "\.\/jra-baba-past-backfill-do"/);
    expect(stripCode(readTextLf("cloud", "smoke-worker.ts"))).toMatch(/export \{ JraBabaPastBackfillDO \} from "\.\/src\/jra-baba-past-backfill-do"/);
    expect(Object.keys(sites(/\bJRA_BABA_PAST_BACKFILL\b/g)).sort()).toEqual(["handler.ts", "scheduled.ts"]);
  });

  it("管理者の読み取り口(handleBabaPast)は、読み取りだけ(status と listBabaPastPdfsByYear)。kick・保存・取得・R2・netkeiba・LLM に触れない。D1 に触れる前に Sec-Fetch-Site を見る", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = handler.indexOf("async function handleBabaPast(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(900);
    expect((body.match(/\.status\(\)/g) ?? []).length).toBe(1);
    expect((body.match(/listBabaPastPdfsByYear\(env\.DB/g) ?? []).length).toBe(1);
    expectCrossSiteCheckFirst("handleBabaPast", body, ["env.DB", ".status()"]);
    for (const forbidden of [".kick(", ".savePdf(", ".prepare(", ".batch(", ".run(", "ANALYSIS_DETAIL", "NETKEIBA_GATE", "RACE_DAY", "fetch(", "INSERT", "UPDATE", "DELETE", "ANTHROPIC", "DISCORD_WEBHOOK_URL"]) {
      expect(body, `handleBabaPast に ${forbidden} が無い`).not.toContain(forbidden);
    }
  });

  it("間隔は 3 秒以上、1 日の書き込みの上限は 500 行以下、1 PDF の最大は 62 行、取る年の既定は 2018〜2025。時間帯は JST 18:00〜翌 8:00(ブリンカーの埋め戻しと同じ関数)", () => {
    const num = (name: string): number => Number(new RegExp(`export const ${name} = ([\\d_]+);`).exec(core)?.[1]?.replaceAll("_", ""));
    expect(num("BABA_PAST_GAP_MS")).toBeGreaterThanOrEqual(3000);
    expect(num("BABA_PAST_DAILY_ROWS_MAX")).toBeLessThanOrEqual(500);
    expect(num("BABA_PAST_ROWS_PER_PDF_MAX")).toBe(62);
    expect(num("BABA_PAST_FIRST_YEAR")).toBe(2018);
    expect(num("BABA_PAST_LAST_YEAR")).toBe(2025);
    expect(core).toContain("inBlinkerBackfillWindow");
    expect(core).toContain("nextBlinkerBackfillStart");
  });
});

describe("Issue #219: 検証の集計(VerifyReportDO)は netkeiba にも LLM にも出ず、他の DO・cron と干渉せず、Worker は D1・R2 に触れない", () => {
  const verifySources = ["verify-core.ts", "verify-do.ts", "verify-store.ts", "verify-read.ts", "verify-breakdown.ts"].map((f) => [f, stripCode(readTextLf("cloud", "src", f))] as const);

  it("検証のソース(5 ファイル。Issue #384 で verify-breakdown.ts を足した)に、netkeiba の取得口・RaceDay・LLM・Discord・グローバルの fetch・他の DO が無い", () => {
    expect(verifySources).toHaveLength(5);
    for (const [name, code] of verifySources) {
      expect(code.length, `${name} を読めている`).toBeGreaterThan(500);
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "CLOUD_MIGRATION", "RESULT_BACKFILL", "ANTHROPIC", "DISCORD", "createCloudLlm", "createDiscordNotifier", "createGateHttpClient", "socket"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
  });

  it("D1・R2 の読み書きは verify-store.ts だけ。R2 は get だけ(put・list・head・delete を使わない)、D1 の書き込みは analyses.start_time の補完と r2_ops の Class B の加算の 2 文だけ", () => {
    const store = verifySources.find(([n]) => n === "verify-store.ts")![1];
    expect(store).toContain("this.bucket.get(");
    for (const forbidden of [".put(", ".list(", ".head(", ".delete(", "DELETE FROM", "INSERT INTO analyses", "INSERT INTO race_", "UPDATE race_", "UPDATE analysis_"]) {
      expect(store, `verify-store.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect((store.match(/UPDATE analyses SET start_time/g) ?? []).length).toBe(1);
    expect((store.match(/INSERT INTO r2_ops/g) ?? []).length).toBe(1);
    // 型 VerifyBucket は get だけを許す
    expect(store).toMatch(/type VerifyBucket = Pick<R2Bucket, "get">/);
    // ほかの検証のソースは D1・R2 に直接触れない(core は注入された窓口だけを使う)
    for (const [name, code] of verifySources.filter(([n]) => n === "verify-core.ts" || n === "verify-read.ts" || n === "verify-breakdown.ts")) {
      for (const forbidden of ["env.DB", "ANALYSIS_DETAIL", ".prepare(", ".batch("]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
    }
  });

  it("Issue #267: GET /api/netkeiba/check の関数(handleCheck)は、ゲートに触れる前に Sec-Fetch-Site を見て、request を受け取る(別サイトからの取得を起こさせない)", () => {
    const code = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = code.indexOf("async function handleCheck(");
    expect(start).toBeGreaterThan(-1);
    const body = code.slice(start, code.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(500); // 前提: 本体を実際に読めている(空振りでない)
    // 前提: ゲートに触れる呼び出し(binding・取得・POST・状態)が本体にある。順序の検査が空振りにならない
    const gateTouches = ["NETKEIBA_GATE", ".fetchRaw(", ".postRaw(", ".status("];
    for (const touch of gateTouches) {
      expect(body, `handleCheck に ${touch} がある(前提)`).toContain(touch);
    }
    expectCrossSiteCheckFirst("handleCheck", body, gateTouches);
    // ヘッダを見るには request が要る(url だけを受け取る形に戻すと、検査を書けない)
    expect(code.slice(start, code.indexOf("{", start))).toMatch(/\(\s*request\s*:\s*Request\s*,\s*env\s*:\s*Env\s*\)/);
    // 呼び出しは 1 箇所だけで、request を渡す
    expect((code.match(/\bhandleCheck\(/g) ?? []).length).toBe(2); // 定義 1 + 呼び出し 1
    expect(code).toContain("handleCheck(request, env)");
    // 対照(検出の確認。空振りでない): 検査より後にゲートに触れる本体は「前」の検査を満たさない
    const bad = 'async function handleCheck(request: Request, env: Env) {\n  const g = env.NETKEIBA_GATE;\n  const crossSite = crossSiteRejection(request);\n  if (crossSite !== null) {\n    return crossSite;\n  }\n}';
    expect(bad.indexOf(CROSS_SITE_CALL) < bad.indexOf("NETKEIBA_GATE")).toBe(false);
    expect(() => expectCrossSiteCheckFirst("bad", bad, ["NETKEIBA_GATE"])).toThrow(); // 検出器が悪い例を実際に拒否する(空振りでない)
  });

  it("Issue #397(R-4): 別サイトからの GET の拒否は crossSiteRejection の 1 つに集約されている。ヘルパーは Sec-Fetch-Site が none・same-origin 以外なら 403 origin-mismatch。呼び出しは 8 ルート(関数名の一覧つき)で、各ルートは D1・DO・gate に触れる前に呼ぶ。インラインの検査が戻っていない", () => {
    const code = stripCode(readTextLf("cloud", "src", "handler.ts"));
    expect(code.length).toBeGreaterThan(1000); // 前提: 読めている
    const bodyOf = (signature: string): string => {
      const start = code.indexOf(signature);
      expect(start, `${signature} がある`).toBeGreaterThan(-1);
      return code.slice(start, code.indexOf("\n}\n", start));
    };
    // ヘルパー自体: 定義は 1 つ。ヘッダ名・none・same-origin を見て、拒否なら originMismatch() の応答、通すなら null
    expect((code.match(/\bfunction crossSiteRejection\(/g) ?? []).length).toBe(1);
    const helper = bodyOf("function crossSiteRejection(");
    for (const needle of ['"sec-fetch-site"', '"same-origin"', '"none"', "originMismatch()", "null"]) {
      expect(helper, `crossSiteRejection に ${needle} がある`).toContain(needle);
    }
    expect(helper).toMatch(/site !== null && site !== "same-origin" && site !== "none"/); // 3 値のうち「ヘッダなし・same-origin・none」だけを通す
    // 拒否の応答: 固定の本文の 403
    const mismatch = bodyOf("function originMismatch(");
    expect(mismatch).toContain('{ ok: false, error: { type: "origin-mismatch" } }, 403');
    // Sec-Fetch-Site を読む関数は、このヘルパーと POST の Origin の確認(originAllowed。別物)の 2 つだけ(インラインの検査が戻っていない)
    const functionStarts = [...code.matchAll(/^(?:async )?function (\w+)\(/gm)].map((m) => ({ name: m[1]!, index: m.index! }));
    const enclosing = (index: number): string => functionStarts.filter((f) => f.index <= index).at(-1)!.name;
    const siteReaders = [...code.matchAll(/"sec-fetch-site"/g)].map((m) => enclosing(m.index!));
    expect(siteReaders.sort()).toEqual(["crossSiteRejection", "originAllowed"]);
    // 【Issue #644で改訂】旧: 10 つ(handleMarketEdges を含まない)。騎手・調教師の指標の一覧 GET /api/market-edges が加わり 11 になった。保証していたことは変わらない(一覧が完全に固定で、検査なしの入口が増えると赤になる)。
    // 呼び出し箇所: 11 つで、関数名の一覧が固定(handleRaces を含む)
    // 【Issue #463で改訂】旧: 9 つ(handleAllocationExport を含まない)。配分の再計算用の書き出し GET /api/export/allocation-dataset が加わり 10 になった。保証していたことは変わらない
    // (一覧が完全に固定で、検査なしの入口が増えると赤になる)。D1 に触れる前の順序は、下の Issue #463 のテストが持つ。
    // 【Issue #488で改訂】旧: 8 つ(handleJraCheck を含まない)。JRA への到達の確認 GET /api/jra/check が加わり 9 つになった。保証していたことは変わらない
    // (呼び出し箇所の関数名の一覧が完全に固定で、新しい入口が検査なしに増えると赤になる)。handleJraCheck の順序(取得より前)は下の Issue #488 のテストが持つ。
    const callers = [...code.matchAll(/\bcrossSiteRejection\(request\)/g)].map((m) => enclosing(m.index!));
    expect(callers.sort()).toEqual(["handleAllocationExport", "handleBabaFetch", "handleBabaPast", "handleCheck", "handleHorseRuns", "handleJraCheck", "handleMarketEdges", "handleModelForward", "handlePlan", "handlePriorExport", "handleRaces", "handleTargets", "handleVerify"]);
    expect(callers).toHaveLength(13); // Issue #769: handleBabaPast を足して 11 → 12。Issue #827: handleModelForward を足して 12 → 13
    // handleRaces(GET が netkeiba に出る): DO を呼ぶ前に検査する(他の 9 つは各ハンドラの検査が持つ)
    expectCrossSiteCheckFirst("handleRaces", bodyOf("async function handleRaces("), ["raceDayStub(", ".getRaceList("]);
    // 対照(検出の確認。空振りでない): 呼び出しを足した本文は 14 に数える(旧: 13。Issue #827 で handleModelForward を足して 12 → 13)。インラインの検査は「sec-fetch-site を読む関数」に数えられる
    expect(((code + "\nasync function handleX(request: Request) {\n  crossSiteRejection(request);\n}").match(/\bcrossSiteRejection\(request\)/g) ?? []).length).toBe(14);
    expect([...(code + '\nfunction handleY(request: Request) {\n  request.headers.get("sec-fetch-site");\n}').matchAll(/"sec-fetch-site"/g)]).toHaveLength(3);
    expect(() => expectCrossSiteCheckFirst("結果を返さない", "async function f(request: Request) {\n  crossSiteRejection(request);\n  env.DB;\n}", ["env.DB"])).toThrow();
  });

  it("Issue #256: GET /api/horse-runs の関数(handleHorseRuns)は、D1 に触れる前に Sec-Fetch-Site を見て、request を受け取る。読み取り(readHorseRunsStatus)だけで、取得・LLM・Webhook・DO・R2・書き込みに触れない", () => {
    const code = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = code.indexOf("async function handleHorseRuns(");
    expect(start).toBeGreaterThan(-1);
    const body = code.slice(start, code.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(800); // 前提: 本体を実際に読めている(空振りでない)
    expect(body).toContain("readHorseRunsStatus(env.DB");
    expectCrossSiteCheckFirst("handleHorseRuns", body, ["env.DB"]); // Sec-Fetch-Site の検査は D1 に触れるより前
    for (const forbidden of ["NETKEIBA_GATE", "RACE_DAY", "RESULT_BACKFILL", "CLOUD_MIGRATION", "VERIFY_REPORT", "PRIOR_EXPORT", "ANALYSIS_DETAIL", ".fetchRaw(", ".prepare(", ".batch(", ".run(", "INSERT", "UPDATE", "DELETE", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "fetch("]) {
      expect(body, `handleHorseRuns に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // ヘッダを見るには request が要る。呼び出しは 1 箇所だけで、request を渡す
    expect(code.slice(start, code.indexOf("{", start))).toMatch(/\(\s*request\s*:\s*Request\s*,\s*env\s*:\s*Env\s*,/);
    expect((code.match(/\bhandleHorseRuns\(/g) ?? []).length).toBe(2); // 定義 1 + 呼び出し 1
    expect(code).toContain("handleHorseRuns(request, env,");
    // 対照(検出の確認。空振りでない): 検査より後に D1 に触れる本体は「前」の検査を満たさない
    const bad = 'async function handleHorseRuns(request: Request, env: Env) {\n  await readHorseRunsStatus(env.DB, {});\n  const crossSite = crossSiteRejection(request);\n  if (crossSite !== null) {\n    return crossSite;\n  }\n}';
    expect(bad.indexOf(CROSS_SITE_CALL) < bad.indexOf("env.DB")).toBe(false);
    expect(() => expectCrossSiteCheckFirst("bad", bad, ["env.DB"])).toThrow(); // 検出器が悪い例を実際に拒否する(空振りでない)
  });

  it("GET /api/verify の関数(handleVerify)は、検証の DO の getReport だけを呼ぶ。D1・R2・取得・LLM・Webhook に触れない", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = handler.indexOf("async function handleVerify(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(800); // 前提: 本体を実際に読めている
    expect(body).toContain(".getReport(");
    expectCrossSiteCheckFirst("handleVerify", body, ["env.VERIFY_REPORT", ".getReport("]);
    for (const forbidden of ["env.DB", "ANALYSIS_DETAIL", "NETKEIBA_GATE", "RACE_DAY", "RESULT_BACKFILL", "CLOUD_MIGRATION", ".kick(", ".start(", ".fetchRaw(", ".prepare(", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "fetch("]) {
      expect(body, `handleVerify に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 検証の DO の binding に触れるのは handler.ts の 1 行(namespace 変数への代入)だけ(cloud/src の全ファイルを概念で走査)
    const srcDir = path.join(ROOT, "cloud", "src");
    const sites: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(/\benv\.VERIFY_REPORT\b|\bVerifyReportDO\b|\bVERIFY_REPORT\b/g) ?? []).length;
      if (n > 0) sites[f] = n;
    }
    // handler.ts(Env の型・env.VERIFY_REPORT・binding なしのエラー文)・worker.ts(export の VerifyReportDO)・verify-do.ts(クラス定義の VerifyReportDO)だけ
    // + scheduled.ts(Issue #723。週 1 回の突き合わせの依頼 `requestWeeklyCheck` を出す 1 箇所。下の「cron の scheduled…」の検査が、それ以外を呼ばないことを固定する)
    expect(Object.keys(sites).sort()).toEqual(["handler.ts", "scheduled.ts", "verify-do.ts", "worker.ts"]);
    expect((handler.match(/\benv\.VERIFY_REPORT\b/g) ?? []).length).toBe(1);
  });

  it("Issue #263: 閲覧者の検証の要求は集計のやり直しを起こさない。handleVerify は管理者の分岐でだけ getReport を呼び、閲覧者は getViewerReport。VerifyCore.getViewerReport は store・アラーム・kv の書き込み・再計算・柵に触れない同期関数", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = handler.indexOf("async function handleVerify(");
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(800); // 前提: 本体を実際に読めている
    const admin = body.indexOf('role === "admin"');
    const getReport = body.indexOf(".getReport(");
    const viewer = body.indexOf(".getViewerReport(");
    expect(admin).toBeGreaterThan(-1);
    expect(admin).toBeLessThan(getReport); // 管理者の分岐の中(役割の判定が先)
    expect(getReport).toBeLessThan(viewer); // 閲覧者の側は別の呼び出し
    expect((body.match(/\.getReport\(/g) ?? []).length).toBe(1);
    expect((body.match(/\.getViewerReport\(/g) ?? []).length).toBe(1);
    // DO のラッパは core の getViewerReport だけを呼ぶ(getReport・store を経由しない)
    const doCode = stripCode(readTextLf("cloud", "src", "verify-do.ts"));
    const doStart = doCode.indexOf("getViewerReport(venue");
    expect(doStart).toBeGreaterThan(-1);
    const doBody = doCode.slice(doStart, doCode.indexOf("\n  }\n", doStart));
    expect(doBody).toContain("this.core.getViewerReport(");
    expect(doBody).not.toContain("getReport(");
    // core の getViewerReport: 同期(async・await なし)で、D1・R2・アラーム・書き込み・再計算・柵に触れない
    const core = stripCode(readTextLf("cloud", "src", "verify-core.ts"));
    const coreStart = core.indexOf("  getViewerReport(venue");
    expect(coreStart).toBeGreaterThan(-1);
    const coreBody = core.slice(coreStart, core.indexOf("\n  }\n", coreStart));
    expect(coreBody.length).toBeGreaterThan(300); // 前提: 本体を実際に読めている
    expect(coreBody).toContain("this.readCache()");
    expect(coreBody).not.toContain("async");
    for (const forbidden of ["await", "store", "setAlarm", "getAlarm", "kv.put", "recompute", "gate(", "inflight", "armBackfill", "getReport", "readAll", "refresh"]) {
      expect(coreBody, `getViewerReport に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect(core.slice(Math.max(0, coreStart - 8), coreStart)).not.toContain("async");
  });

  it("cron の scheduled・RaceDay・result-dispatch・他の DO は、検証の DO を参照しない", () => {
    for (const f of [...RACE_DAY_FILES, "result-dispatch.ts", "netkeiba-gate-do.ts", "result-backfill-do.ts", "result-backfill-core.ts"]) {
      const code = stripCode(readTextLf("cloud", "src", f));
      expect(code.length, `${f} を読めている`).toBeGreaterThan(500);
      expect(code, `${f} は検証を参照しない`).not.toMatch(/VERIFY_REPORT|VerifyReport|verify-core|verify-do|verify-store/);
    }
    // Issue #723: cron の scheduled だけが、検証の DO の binding に触れる。呼ぶのは `requestWeeklyCheck` の 1 箇所だけ(集計・閲覧・コア・ストアには触れない)。
    const scheduled = stripCode(readTextLf("cloud", "src", "scheduled.ts"));
    expect(scheduled).not.toMatch(/VerifyReport|verify-core|verify-do|verify-store|\.getReport\(|\.getViewerReport\(/);
    expect((scheduled.match(/\.requestWeeklyCheck\??\.?\(/g) ?? []).length).toBe(1);
    expect((scheduled.match(/\bdoStub\(env\.VERIFY_REPORT,/g) ?? []).length).toBe(1);
  });
});

describe("Issue #235: 日報(DailyReportDO)は netkeiba に出ず、LLM・Discord を使う場所と、依頼の呼び出し箇所が固定されている", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && f !== "client-bundle.generated.ts");
  const reportSources = ["daily-report-core.ts", "daily-report-digest.ts", "daily-report-bets.ts", "daily-report-prompt.ts", "daily-report-embed.ts", "daily-report-repository.ts", "daily-report-do.ts", "day-quiet.ts", "period-stats.ts", "report-job-support.ts"].map(
    (f) => [f, stripCode(readTextLf("cloud", "src", f))] as const,
  );
  /** コメントを除いた cloud/src の全ファイルで、パターンの出現数をファイルごとに数える(関数の宣言は数えない呼び出しの走査用)。 */
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of srcFiles) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };

  it("日報のソース(10 ファイル。Issue #264 で period-stats.ts が、Issue #399 で日報・月報が共有する report-job-support.ts が加わった)に、netkeiba の取得口・日単位の DO・他の DO・グローバルの fetch・socket が無い", () => {
    expect(reportSources).toHaveLength(10);
    for (const [name, code] of reportSources) {
      expect(code.length, `${name} を読めている`).toBeGreaterThan(300);
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "CLOUD_MIGRATION", "RESULT_BACKFILL", "VERIFY_REPORT", "createGateHttpClient", "socket"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
  });

  it("LLM の依存(createCloudLlm)を作るのは、発走前の分析の DO(race-day-do.ts)・日報の DO(daily-report-do.ts)・月報の DO(monthly-report-do.ts。Issue #280)の 3 箇所だけ。Discord の送信(createDiscordNotifier)は、この 3 箇所と、scheduled.ts の失敗通知の 1 箇所(Issue #249)と、過去の結果の取得の DO(race-archive-fetch-do.ts。Issue #554)の停止の通知の 1 箇所だけ", () => {
    expect(sites(/(?<!function\s)\bcreateCloudLlm\(/g)).toEqual({ "daily-report-do.ts": 1, "monthly-report-do.ts": 1, "race-day-do.ts": 1 });
    // Issue #249: scheduled.ts の 1 箇所が加わった(23 時の再実行で計画の依頼が 3 回とも失敗したときの固定文の通知だけ。上の scheduled.ts の検査が固定する)
    expect(sites(/(?<!function\s)\bcreateDiscordNotifier\(/g)).toEqual({ "daily-report-do.ts": 1, "monthly-report-do.ts": 1, "race-archive-fetch-do.ts": 1, "race-archive-runs-do.ts": 1, "race-day-do.ts": 1, "scheduled.ts": 1 });
  });

  it("日報の作成の依頼(.requestReport( の呼び出し)の箇所: 手動 POST(handler.ts)・取り残しの補完(scheduled.ts)・日単位の DO の配線(race-day-do.ts)・その中の呼び出し(race-day-core.ts)・DO の RPC の委譲(daily-report-do.ts)だけ", () => {
    expect(sites(/\.requestReport\(/g)).toEqual({ "daily-report-do.ts": 1, "handler.ts": 1, "race-day-core.ts": 1, "race-day-do.ts": 1, "scheduled.ts": 1 });
    // 日報の DO の binding に触れるファイル: handler.ts（手動 POST・進行状況）・scheduled.ts（補完）・race-day-do.ts（日単位の DO の配線）・worker.ts（export）・daily-report-do.ts（クラス）
    expect(Object.keys(sites(/\bDAILY_REPORT\b|\bDailyReportDO\b/g)).sort()).toEqual(["daily-report-do.ts", "handler.ts", "race-day-do.ts", "scheduled.ts", "worker.ts"]);
    // 依頼の mode は 4 種類（auto は日単位の DO・catchup は cron・manual と regenerate は手動 POST〈regenerate は本文の `regenerate: true`。Issue #268〉）で、呼び出し側が固定している。
    // 自動で作り直す経路は無い（auto・catchup のファイルに "regenerate" が出ない）
    expect(stripCode(readTextLf("cloud", "src", "race-day-do.ts"))).toContain('mode: "auto"');
    expect(stripCode(readTextLf("cloud", "src", "scheduled.ts"))).toContain('mode: "catchup"');
    expect(stripCode(readTextLf("cloud", "src", "handler.ts"))).toContain('mode: regenerate ? "regenerate" : "manual"');
    for (const f of [...RACE_DAY_FILES, "scheduled.ts"]) {
      expect(stripCode(readTextLf("cloud", "src", f)), `${f} は作り直しを依頼しない`).not.toContain("regenerate");
    }
    // 日単位の DO は、依頼の結果の「完了」の判定を isRequestSettled に任せる（too-old を完了として扱う。個別の条件を持たない）
    expect(stripCode(readTextLf("cloud", "src", "race-day-do.ts"))).toContain("isRequestSettled(result)");
  });

  it("Issue #268: 日報の Discord への送信は daily-report-core.ts の 1 箇所だけ（runNotify）。作り直しの save は通知の段階を書かない（作り直しは Discord に送らない）", () => {
    const core = reportSources.find(([n]) => n === "daily-report-core.ts")![1];
    expect((core.match(/notifier\.send\(/g) ?? []).length).toBe(1);
    expect((core.match(/\.send\(/g) ?? []).length).toBe(1);
    // 通知の段階（phase: "notify"）を書くのは runSave の通常の保存の 1 箇所だけで、作り直しの分岐（mode === "regenerate"）より後ろにある
    expect((core.match(/phase: "notify"/g) ?? []).length).toBe(1);
    expect(core.indexOf('job.mode === "regenerate"')).toBeGreaterThan(-1);
    expect(core.indexOf('job.mode === "regenerate"')).toBeLessThan(core.indexOf('phase: "notify"'));
    // 作り直しの他のファイル（通知の埋め込み・DO）が、通知を足していない
    for (const f of ["daily-report-embed.ts", "daily-report-do.ts"]) {
      expect(reportSources.find(([n]) => n === f)![1], `${f} に regenerate の送信が無い`).not.toContain("regenerate");
    }
  });

  it("Issue #399: 日報・月報が共有するジョブ機構の部品(report-job-support.ts)は、Discord への送信・通知の段階・D1 への保存を持たない(通知に入る経路と保存の呼び出しは、各 core の 1 箇所に残る)。葉のモジュールで、日報・月報の core を import しない", () => {
    const shared = reportSources.find(([n]) => n === "report-job-support.ts")![1];
    expect(shared.length, "report-job-support.ts を読めている").toBeGreaterThan(1000);
    for (const forbidden of [".send(", 'phase: "notify"', "replaceReport", "saveReport"]) {
      expect(shared, `report-job-support.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect(shared).not.toMatch(/daily-report-core|monthly-report-core/);
    // 日報・月報の core は、この部品を使っている(重複した実装に戻っていない)
    for (const core of ["daily-report-core.ts", "monthly-report-core.ts"]) {
      const code = stripCode(readTextLf("cloud", "src", core));
      expect(code, `${core} が report-job-support.ts を使う`).toContain('from "./report-job-support"');
      expect(code, `${core} に LLM を直接呼ぶ実装(AnthropicLlmClient)が無い`).not.toContain("AnthropicLlmClient");
    }
  });

  it("日報の D1 の書き込みは daily-report-repository.ts の 2 文だけ: 通常の保存の INSERT OR IGNORE INTO daily_reports(上書きしない)と、作り直し(Issue #268)の UPSERT 1 文(INSERT INTO daily_reports … ON CONFLICT(kaisai_date) DO UPDATE。文章のある前の日報を文章の無い記録で潰さない WHERE つき)。削除・他の表への書き込みが無い。Worker の GET は読むだけ", () => {
    const repo = reportSources.find(([n]) => n === "daily-report-repository.ts")![1];
    expect((repo.match(/INSERT OR IGNORE INTO daily_reports/g) ?? []).length).toBe(1);
    // 作り直しの UPSERT: 書き込みの文は 1 つ(INSERT INTO 1・ON CONFLICT 1・DO UPDATE 1)で、対象は daily_reports だけ。上書きを許す条件(WHERE)を持つ
    expect((repo.match(/INSERT INTO daily_reports/g) ?? []).length).toBe(1);
    expect((repo.match(/INSERT INTO/g) ?? []).length).toBe(1);
    expect((repo.match(/ON CONFLICT\(kaisai_date\) DO UPDATE SET/g) ?? []).length).toBe(1);
    expect((repo.match(/UPDATE /g) ?? []).length).toBe(1); // 上の DO UPDATE SET だけ（単独の UPDATE 文は無い）
    expect(repo).toContain("WHERE excluded.model IS NOT NULL OR daily_reports.model IS NULL");
    for (const forbidden of ["DELETE FROM", "REPLACE INTO", "DROP ", "ALTER "]) {
      expect(repo, `daily-report-repository.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    for (const fn of ["handleReportList", "handleReportDetail"]) {
      const start = handler.indexOf(`async function ${fn}(`);
      expect(start, `${fn} がある`).toBeGreaterThan(-1);
      const body = handler.slice(start, handler.indexOf("\n}\n", start));
      expect(body.length, `${fn} の本体を読めている`).toBeGreaterThan(300);
      for (const forbidden of [".saveReport(", ".requestReport(", "ANALYSIS_DETAIL", "NETKEIBA_GATE", "RACE_DAY", "ANTHROPIC", "DISCORD", "fetch(", ".prepare("]) {
        expect(body, `${fn} に ${forbidden} が無い`).not.toContain(forbidden);
      }
    }
  });

  it("手動の作成（handleReportRun）は run と同じ守り(readJsonObjectBody)を先に通り、日報の DO の requestReport だけを呼ぶ。D1・R2・LLM・取得に触れない", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = handler.indexOf("async function handleReportRun(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(800);
    expect(body.indexOf("readJsonObjectBody(")).toBeGreaterThan(-1);
    expect(body.indexOf("readJsonObjectBody(")).toBeLessThan(body.indexOf(".requestReport("));
    for (const forbidden of ["env.DB", "ANALYSIS_DETAIL", "NETKEIBA_GATE", "RACE_DAY", "ANTHROPIC", "DISCORD", "fetch(", ".prepare("]) {
      expect(body, `handleReportRun に ${forbidden} が無い`).not.toContain(forbidden);
    }
  });

  it("cron の行は 1 行のまま(日報のために cron を足していない。Issue #249 で 21 時・23 時の 2 本になったが、日報は 23 時の再実行が補完する)。起動は日単位の DO のイベント（静かになったとき）と、23 時の cron の補完・手動", () => {
    expect((tomlCode.match(/^crons\s*=\s*\[[^\]]*\]\s*$/gm) ?? []).length).toBe(1);
    expect(tomlCode).toContain('crons = ["0 12 * * *", "0 14 * * *"]');
  });
});

/** Issue #495: 2 つの書き出し(統計モデル用・配分用)が共有する部品。状態機械と、R2 への流し込み。 */
const EXPORT_SHARED_FILES = ["export-job-core.ts", "export-r2-stream.ts"] as const;

/**
 * Issue #495: R2 の put を呼ぶのは共有の流し込み(export-r2-stream.ts)の 1 箇所だけ。書き出しのストアは `this.bucket.put(` を持たず、`putStreamToR2(` を 1 回呼ぶ。
 * 流し込みの側は、put 以外の R2 の操作(get・list・head・delete)と D1 に触れない。状態機械(export-job-core.ts)は put を持たない(窓口の putFileStream に任せる)。
 */
function expectR2PutOnlyInSharedStream(store: string, shared: ReadonlyArray<readonly [string, string]>): void {
  const stream = shared.find(([n]) => n === "export-r2-stream.ts")![1];
  const job = shared.find(([n]) => n === "export-job-core.ts")![1];
  expect(stream.length, "export-r2-stream.ts を読めている").toBeGreaterThan(500);
  expect(job.length, "export-job-core.ts を読めている").toBeGreaterThan(500);
  expect((stream.match(/\bbucket\.put\(/g) ?? []).length, "流し込みの put は 1 箇所").toBe(1);
  expect((store.match(/\bbucket\.put\(/g) ?? []).length, "ストアは put を直接呼ばない").toBe(0);
  expect((store.match(/putStreamToR2\(/g) ?? []).length, "ストアは流し込みを 1 回呼ぶ").toBe(1);
  for (const forbidden of ["bucket.get(", ".list(", ".head(", ".delete(", ".prepare(", ".batch(", "env.DB", "ANALYSIS_DETAIL"]) {
    expect(stream, `export-r2-stream.ts に ${forbidden} が無い`).not.toContain(forbidden);
  }
  for (const forbidden of ["bucket.put(", "bucket.get(", ".prepare(", ".batch("]) {
    expect(job, `export-job-core.ts に ${forbidden} が無い`).not.toContain(forbidden);
  }
  // 共有の部品は、どちらの書き出しの名前も知らない(種別ごとの差は spec と窓口で差し込む)
  for (const [name, code] of shared) {
    expect(code, `${name} は書き出しの種別の名前を持たない`).not.toMatch(/PRIOR_EXPORT|PriorExport|ALLOCATION_EXPORT|AllocationExport|allocation-export/);
  }
}

describe("Issue #266: 統計モデル用の書き出し(PriorExportDO)は netkeiba にも LLM にも出ず、他の DO・cron と干渉せず、R2 への書き込みは 1 箇所、Worker は D1 に触れない", () => {
  const exportSources = ["prior-export-core.ts", "prior-export-do.ts", "prior-export-store.ts", "prior-export-format.ts"].map((f) => [f, stripCode(readTextLf("cloud", "src", f))] as const);
  /** Issue #495: 2 つの書き出しが共有する状態機械(export-job-core.ts)と R2 への流し込み(export-r2-stream.ts)。同じ検査を受ける。 */
  const sharedSources = EXPORT_SHARED_FILES.map((f) => [f, stripCode(readTextLf("cloud", "src", f))] as const);

  it("書き出しのソース(4 ファイル)と共有の部品(2 ファイル)に、netkeiba の取得口・RaceDay・LLM・Discord・グローバルの fetch・他の DO が無い", () => {
    expect(exportSources).toHaveLength(4);
    expect(sharedSources).toHaveLength(2);
    for (const [name, code] of [...exportSources, ...sharedSources]) {
      expect(code.length, `${name} を読めている`).toBeGreaterThan(500);
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "CLOUD_MIGRATION", "RESULT_BACKFILL", "VERIFY_REPORT", "ANTHROPIC", "DISCORD", "createCloudLlm", "createDiscordNotifier", "createGateHttpClient", "socket"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
  });

  it("D1・R2 の読み書きは prior-export-store.ts だけ。R2 の put は共有の流し込み(export-r2-stream.ts)の 1 箇所で、このストアの putFileStream が 1 回呼ぶ。get は詳細の読みの 1 箇所(list・head・delete は使わない)。D1 の書き込みは r2_ops の 2 文(Class B の加算・Class A の加算)だけ", () => {
    const store = exportSources.find(([n]) => n === "prior-export-store.ts")![1];
    expectR2PutOnlyInSharedStream(store, sharedSources);
    expect((store.match(/this\.bucket\.get\(/g) ?? []).length).toBe(1);
    for (const forbidden of [".list(", ".head(", ".delete(", "DELETE FROM", "UPDATE analyses", "UPDATE analysis_", "UPDATE race_", "UPDATE daily_", "UPDATE cloud_", "INSERT INTO analyses", "INSERT INTO race_", "INSERT INTO daily_", "INSERT INTO cloud_"]) {
      expect(store, `prior-export-store.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect((store.match(/INSERT INTO r2_ops/g) ?? []).length).toBe(2);
    // 型 PriorExportBucket は get と put だけを許す
    expect(store).toMatch(/type PriorExportBucket = Pick<R2Bucket, "get" \| "put">/);
    // ほかの書き出しのソースは D1・R2 に直接触れない(core は注入された窓口だけを使う)。共有の状態機械(export-job-core.ts)も同じ
    for (const [name, code] of [...exportSources.filter(([n]) => n === "prior-export-core.ts" || n === "prior-export-format.ts"), ...sharedSources.filter(([n]) => n === "export-job-core.ts")]) {
      for (const forbidden of ["env.DB", "ANALYSIS_DETAIL", ".prepare(", ".batch(", ".put(\"exports"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
    }
  });

  it("GET /api/export/prior-dataset の関数(handlePriorExport)は、DO の request を呼び、R2 は完成したファイルの get 1 回だけ。D1・取得・LLM・Webhook・R2 の書き込みに触れない。Refresh ヘッダの遷移先は定数のパスだけ(?refresh=1 を含めない)", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = handler.indexOf("async function handlePriorExport(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(1500); // 前提: 本体を実際に読めている
    expect(body).toContain(".request(mode)");
    expectCrossSiteCheckFirst("handlePriorExport", body, ["env.PRIOR_EXPORT", "env.ANALYSIS_DETAIL", ".request(mode)"]);
    expect((body.match(/env\.ANALYSIS_DETAIL\.get\(PRIOR_EXPORT_KEY\)/g) ?? []).length).toBe(1);
    expect((body.match(/env\.ANALYSIS_DETAIL/g) ?? []).length).toBe(1);
    expect(body).toContain("url=${PRIOR_EXPORT_PATH}");
    expect(body).not.toContain("refresh=1}");
    for (const forbidden of ["env.DB", "NETKEIBA_GATE", "RACE_DAY", "RESULT_BACKFILL", "CLOUD_MIGRATION", "VERIFY_REPORT", ".kick(", ".start(", ".fetchRaw(", ".prepare(", ".put(", ".list(", ".delete(", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "fetch("]) {
      expect(body, `handlePriorExport に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 書き出しの DO の binding・クラスに触れるファイルは、概念で走査して固定(cloud/src の全ファイル)
    const srcDir = path.join(ROOT, "cloud", "src");
    const sites: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(/\bPRIOR_EXPORT\b|\bPriorExportDO\b/g) ?? []).length;
      if (n > 0) sites[f] = n;
    }
    // handler.ts(Env の型・env.PRIOR_EXPORT)・worker.ts(export)・prior-export-do.ts(クラス定義・上書きの var 名の型)だけ
    expect(Object.keys(sites).sort()).toEqual(["handler.ts", "prior-export-do.ts", "worker.ts"]);
    expect((handler.match(/\benv\.PRIOR_EXPORT\b/g) ?? []).length).toBe(1);
  });

  it("cron の scheduled・RaceDay・result-dispatch・他の DO は、書き出しの DO を参照しない。route-policy は管理者専用の行を持つ", () => {
    for (const f of ["scheduled.ts", ...RACE_DAY_FILES, "result-dispatch.ts", "netkeiba-gate-do.ts", "result-backfill-do.ts", "result-backfill-core.ts", "verify-do.ts", "verify-core.ts", "verify-store.ts", "daily-report-do.ts"]) {
      const code = stripCode(readTextLf("cloud", "src", f));
      expect(code.length, `${f} を読めている`).toBeGreaterThan(500);
      expect(code, `${f} は書き出しを参照しない`).not.toMatch(/PRIOR_EXPORT|PriorExport|prior-export/);
    }
    expect(stripCode(readTextLf("cloud", "src", "route-policy.ts"))).toContain('exact("/api/export/prior-dataset", ADMIN_ONLY)');
  });
});

describe("Issue #463: 配分の再計算用の書き出し(AllocationExportDO)は netkeiba にも LLM にも出ず、他の DO・cron と干渉せず、R2 への書き込みは 1 箇所、Worker は D1 に触れない", () => {
  const exportSources = ["allocation-export-core.ts", "allocation-export-do.ts", "allocation-export-store.ts", "allocation-export-format.ts"].map((f) => [f, stripCode(readTextLf("cloud", "src", f))] as const);
  /** Issue #495: 2 つの書き出しが共有する状態機械(export-job-core.ts)と R2 への流し込み(export-r2-stream.ts)。同じ検査を受ける。 */
  const sharedSources = EXPORT_SHARED_FILES.map((f) => [f, stripCode(readTextLf("cloud", "src", f))] as const);

  it("書き出しのソース(4 ファイル)と共有の部品(2 ファイル)に、netkeiba の取得口・RaceDay・LLM・Discord・グローバルの fetch・他の DO が無い", () => {
    expect(exportSources).toHaveLength(4);
    expect(sharedSources).toHaveLength(2);
    for (const [name, code] of [...exportSources, ...sharedSources]) {
      expect(code.length, `${name} を読めている`).toBeGreaterThan(500);
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "CLOUD_MIGRATION", "RESULT_BACKFILL", "VERIFY_REPORT", "ANTHROPIC", "DISCORD", "createCloudLlm", "createDiscordNotifier", "createGateHttpClient", "socket"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
  });

  it("D1・R2 の読み書きは allocation-export-store.ts だけ。R2 の put は共有の流し込み(export-r2-stream.ts)の 1 箇所で、このストアの putFileStream が 1 回呼ぶ。get は詳細の読みの 1 箇所(list・head・delete は使わない)。D1 の書き込みは r2_ops の 2 文(Class B の加算・Class A の加算。SQL は prior-export-store.ts の定数を使う)だけ", () => {
    const store = exportSources.find(([n]) => n === "allocation-export-store.ts")![1];
    expectR2PutOnlyInSharedStream(store, sharedSources);
    expect((store.match(/this\.bucket\.get\(/g) ?? []).length).toBe(1);
    for (const forbidden of [".list(", ".head(", ".delete(", "DELETE FROM", "UPDATE ", "INSERT INTO", "REPLACE INTO", "DROP ", "ALTER "]) {
      expect(store, `allocation-export-store.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 書き込みの SQL は、統計モデル用の書き出しのストアと共有する 2 本(COUNT_READS_SQL・COUNT_WRITE_SQL)だけ
    expect((store.match(/COUNT_READS_SQL|COUNT_WRITE_SQL/g) ?? []).length).toBe(4); // import 1 行に 2 つ + 使う 2 か所
    expect((store.match(/\.run\(\)/g) ?? []).length).toBe(2);
    // 型 AllocationExportBucket は get と put だけを許す
    expect(store).toMatch(/type AllocationExportBucket = Pick<R2Bucket, "get" \| "put">/);
    // 読みの SQL は自由文・大きな列に触れない
    for (const forbidden of ["race_snapshot_json", "raw_response", "contributions_json", "additional_instruction", "highlights_json", "concerns_json"]) {
      expect(store, `allocation-export-store.ts が ${forbidden} を読まない`).not.toContain(forbidden);
    }
    // ほかの書き出しのソースは D1・R2 に直接触れない(core は注入された窓口だけを使う)。共有の状態機械(export-job-core.ts)も同じ
    for (const [name, code] of [...exportSources.filter(([n]) => n === "allocation-export-core.ts" || n === "allocation-export-format.ts"), ...sharedSources.filter(([n]) => n === "export-job-core.ts")]) {
      for (const forbidden of ["env.DB", "ANALYSIS_DETAIL", ".prepare(", ".batch(", ".put(\"exports"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
    }
  });

  it("GET /api/export/allocation-dataset の関数(handleAllocationExport)は、別サイトの検査が先で、DO の request を呼び、R2 は完成したファイルの get 1 回だけ。D1・取得・LLM・Webhook・R2 の書き込みに触れない。Refresh ヘッダの遷移先は定数のパスだけ(?refresh=1 を含めない)", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = handler.indexOf("async function handleAllocationExport(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(1500); // 前提: 本体を実際に読めている
    expect(body).toContain(".request(mode)");
    expectCrossSiteCheckFirst("handleAllocationExport", body, ["env.ALLOCATION_EXPORT", "env.ANALYSIS_DETAIL", ".request(mode)"]);
    expect((body.match(/env\.ANALYSIS_DETAIL\.get\(ALLOCATION_EXPORT_KEY\)/g) ?? []).length).toBe(1);
    expect((body.match(/env\.ANALYSIS_DETAIL/g) ?? []).length).toBe(1);
    expect(body).toContain("url=${ALLOCATION_EXPORT_PATH}");
    expect(body).not.toContain("refresh=1}");
    for (const forbidden of ["env.DB", "NETKEIBA_GATE", "RACE_DAY", "RESULT_BACKFILL", "CLOUD_MIGRATION", "VERIFY_REPORT", "PRIOR_EXPORT", ".kick(", ".start(", ".fetchRaw(", ".prepare(", ".put(", ".list(", ".delete(", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "fetch("]) {
      expect(body, `handleAllocationExport に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 書き出しの DO の binding・クラスに触れるファイルは、概念で走査して固定(cloud/src の全ファイル)
    const srcDir = path.join(ROOT, "cloud", "src");
    const sites: Record<string, number> = {};
    for (const f of readdirSync(srcDir).filter((x) => x.endsWith(".ts") && x !== "client-bundle.generated.ts")) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(/\bALLOCATION_EXPORT\b|\bAllocationExportDO\b/g) ?? []).length;
      if (n > 0) sites[f] = n;
    }
    // handler.ts(Env の型・env.ALLOCATION_EXPORT)・worker.ts(export)・allocation-export-do.ts(クラス定義)だけ
    expect(Object.keys(sites).sort()).toEqual(["allocation-export-do.ts", "handler.ts", "worker.ts"]);
    expect((handler.match(/\benv\.ALLOCATION_EXPORT\b/g) ?? []).length).toBe(1);
  });

  it("cron の scheduled・RaceDay・result-dispatch・他の DO は、この書き出しを参照しない。route-policy は管理者専用の行を持つ。統計モデル用の書き出しとは、DO のクラスもファイルも共有しない", () => {
    for (const f of ["scheduled.ts", ...RACE_DAY_FILES, "result-dispatch.ts", "netkeiba-gate-do.ts", "result-backfill-do.ts", "result-backfill-core.ts", "verify-do.ts", "verify-core.ts", "verify-store.ts", "daily-report-do.ts", "prior-export-do.ts", "prior-export-core.ts"]) {
      const code = stripCode(readTextLf("cloud", "src", f));
      expect(code.length, `${f} を読めている`).toBeGreaterThan(500);
      expect(code, `${f} はこの書き出しを参照しない`).not.toMatch(/ALLOCATION_EXPORT|AllocationExport|allocation-export/);
    }
    expect(stripCode(readTextLf("cloud", "src", "route-policy.ts"))).toContain('exact("/api/export/allocation-dataset", ADMIN_ONLY)');
  });
});

describe("Issue #279・#280: 月報(MonthlyReportDO)は netkeiba に出ず、LLM・Discord の配線は DO だけで、他の DO・cron と干渉せず、D1 の書き込みは 2 文、Worker の GET は読むだけ(進行状況は管理者だけ)", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && f !== "client-bundle.generated.ts");
  /** 純ロジックの 8 ファイル(LLM・Discord の本物に触れない。core は注入された口だけを使う。Issue #399 で日報と共有の report-job-support.ts が加わった)と、配線の DO。 */
  const pureNames = ["monthly-month.ts", "monthly-stats.ts", "monthly-report-core.ts", "monthly-report-plan.ts", "monthly-report-repository.ts", "monthly-report-prompt.ts", "monthly-report-embed.ts", "report-job-support.ts"];
  const monthlySources = [...pureNames, "monthly-report-do.ts"].map((f) => [f, stripCode(readTextLf("cloud", "src", f))] as const);
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of srcFiles) {
      const n = (stripCode(readTextLf("cloud", "src", f)).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };
  const coreCode = monthlySources.find(([n]) => n === "monthly-report-core.ts")![1];

  it("月報のソース(9 ファイル)に、netkeiba の取得口・日単位の DO・他の DO・グローバルの fetch・socket が無い。LLM・Discord の本物(secret・作る関数)に触れるのは DO だけ", () => {
    expect(monthlySources).toHaveLength(9);
    for (const [name, code] of monthlySources) {
      expect(code.length, `${name} を読めている`).toBeGreaterThan(300);
      for (const forbidden of ["NETKEIBA_GATE", "fetchRaw", "postRaw", "RACE_DAY", "RaceDay", "CLOUD_MIGRATION", "RESULT_BACKFILL", "VERIFY_REPORT", "DAILY_REPORT", "PRIOR_EXPORT", "createGateHttpClient", "socket"]) {
        expect(code, `${name} に ${forbidden} が無い`).not.toContain(forbidden);
      }
      expect((code.match(/(^|[^.\w])fetch\(/g) ?? []).length, `${name} にグローバルの fetch が無い`).toBe(0);
    }
    for (const [name, code] of monthlySources.filter(([n]) => n !== "monthly-report-do.ts")) {
      for (const forbidden of ["ANTHROPIC", "DISCORD_WEBHOOK", "createCloudLlm", "createDiscordNotifier"]) {
        expect(code, `${name} に ${forbidden} が無い(本物の LLM・Discord への配線は DO だけ。DISCORD_COLORS は帯の色の定数)`).not.toContain(forbidden);
      }
    }
    const doCode = monthlySources.find(([n]) => n === "monthly-report-do.ts")![1];
    expect((doCode.match(/createCloudLlm\(/g) ?? []).length).toBe(1);
    expect((doCode.match(/createDiscordNotifier\(/g) ?? []).length).toBe(1);
    expect(doCode).toContain("ANTHROPIC_API_KEY");
    expect(doCode).toContain("DISCORD_WEBHOOK_URL");
  });

  it("月報の依頼(.requestMonthlyReport( の呼び出し)の箇所は cron(scheduled.ts)と管理者の手動の入口(handler.ts の handleMonthlyRun)の 2 箇所だけ。月報の DO の binding に触れるファイルは固定", () => {
    expect(sites(/\.requestMonthlyReport\(/g)).toEqual({ "handler.ts": 1, "scheduled.ts": 1 });
    // MONTHLY_REPORT・MonthlyReportDO に触れるファイル: handler.ts(Env の型・手動の入口・進行状況)・scheduled.ts(依頼)・worker.ts(export)・monthly-report-do.ts(クラス)
    expect(Object.keys(sites(/\bMONTHLY_REPORT\b|\bMonthlyReportDO\b/g)).sort()).toEqual(["handler.ts", "monthly-report-do.ts", "scheduled.ts", "worker.ts"]);
    // cron が出す mode は auto と catchup だけ(plan が決める)。cron の側に作り直し・手動は無い。自動で作り直す経路は無い
    const scheduled = stripCode(readTextLf("cloud", "src", "scheduled.ts"));
    expect(scheduled).not.toContain("regenerate");
    expect(scheduled).not.toContain('"manual"');
    const plan = monthlySources.find(([n]) => n === "monthly-report-plan.ts")![1];
    expect(plan).toContain('mode: "auto"');
    expect(plan).toContain('mode: "catchup"');
    expect(plan).not.toContain('"manual"');
    expect(plan).not.toContain("regenerate");
    // 手動の入口が出す mode は、本文の `regenerate: true` で決まる manual と regenerate だけ
    expect(stripCode(readTextLf("cloud", "src", "handler.ts"))).toContain('mode: regenerate ? "regenerate" : "manual"');
  });

  it("新しい cron は足していない(月報の依頼は 21:00・23:00 の既存の実行が出す)。cron の行は 1 行のまま", () => {
    expect((tomlCode.match(/^crons\s*=\s*\[[^\]]*\]\s*$/gm) ?? []).length).toBe(1);
    expect(tomlCode).toContain('crons = ["0 12 * * *", "0 14 * * *"]');
  });

  it('月報の Discord への送信は monthly-report-core.ts の 1 箇所だけ(runNotify)。通知の段階(phase: "notify")を書くのは runSave の自動・補完の経路の 1 箇所だけで、作り直し・手動の作成の分岐より後ろにある(送るのは auto・catchup だけ)', () => {
    expect((coreCode.match(/notifier\.send\(/g) ?? []).length).toBe(1);
    expect((coreCode.match(/\.send\(/g) ?? []).length).toBe(1);
    expect((coreCode.match(/phase: "notify"/g) ?? []).length).toBe(1);
    const notifyAt = coreCode.indexOf('phase: "notify"');
    expect(coreCode.indexOf('job.mode === "regenerate"')).toBeGreaterThan(-1);
    expect(coreCode.indexOf('job.mode === "regenerate"')).toBeLessThan(notifyAt);
    expect(coreCode.indexOf('job.mode === "manual"')).toBeGreaterThan(-1);
    expect(coreCode.indexOf('job.mode === "manual"')).toBeLessThan(notifyAt);
    // 通知の他のファイル(embed・DO・repository・prompt)に送信が無い
    for (const f of ["monthly-report-embed.ts", "monthly-report-do.ts", "monthly-report-repository.ts", "monthly-report-prompt.ts"]) {
      expect(monthlySources.find(([n]) => n === f)![1], `${f} に送信が無い`).not.toMatch(/\.send\(/);
    }
  });

  it("月報の D1 の書き込みは monthly-report-repository.ts の 2 文だけ: 通常の保存の INSERT OR IGNORE INTO monthly_reports(上書きしない)と、作り直しの UPSERT 1 文(INSERT INTO monthly_reports … ON CONFLICT(month) DO UPDATE。文章のある前の月報を文章の無い記録で潰さない WHERE つき)。削除・他の表への書き込みが無い", () => {
    const repo = monthlySources.find(([n]) => n === "monthly-report-repository.ts")![1];
    expect((repo.match(/INSERT OR IGNORE INTO monthly_reports/g) ?? []).length).toBe(1);
    expect((repo.match(/INSERT INTO monthly_reports/g) ?? []).length).toBe(1);
    expect((repo.match(/INSERT /g) ?? []).length).toBe(2);
    expect((repo.match(/ON CONFLICT\(month\) DO UPDATE SET/g) ?? []).length).toBe(1);
    expect((repo.match(/UPDATE /g) ?? []).length).toBe(1); // 上の DO UPDATE SET だけ(単独の UPDATE 文は無い)
    expect(repo).toContain("WHERE excluded.model IS NOT NULL OR monthly_reports.model IS NULL");
    for (const forbidden of ["DELETE FROM", "REPLACE INTO", "DROP ", "ALTER "]) {
      expect(repo, `monthly-report-repository.ts に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // 月報の他のソースは D1 に直接触れない(core は注入された窓口だけを使う)
    for (const [name, code] of monthlySources.filter(([n]) => n !== "monthly-report-repository.ts")) {
      expect(code, `${name} は D1 に直接触れない`).not.toMatch(/\.prepare\(|\.batch\(|\.exec\(/);
    }
  });

  it("Worker の GET(handleMonthlyList・handleMonthlyDetail)は読むだけ: D1MonthlyStore の読み出しと、(詳細だけ)管理者のときの月報の DO の getStatus 以外の DO・R2・取得・LLM・Webhook・書き込みに触れない。閲覧者は DO に触れない。route-policy は GET の行だけを閲覧者に開く", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const bodyOf = (fn: string): string => {
      const start = handler.indexOf(`async function ${fn}(`);
      expect(start, `${fn} がある`).toBeGreaterThan(-1);
      const body = handler.slice(start, handler.indexOf("\n}\n", start));
      expect(body.length, `${fn} の本体を読めている`).toBeGreaterThan(300);
      return body;
    };
    const forbiddenAlways = [".saveReport(", ".replaceReport(", ".requestMonthlyReport(", "DAILY_REPORT", "ANALYSIS_DETAIL", "NETKEIBA_GATE", "RACE_DAY", "ANTHROPIC", "DISCORD", "fetch(", ".prepare(", ".batch("];
    const list = bodyOf("handleMonthlyList");
    for (const forbidden of [...forbiddenAlways, "MONTHLY_REPORT", ".getStatus("]) {
      expect(list, `handleMonthlyList に ${forbidden} が無い`).not.toContain(forbidden);
    }
    const detail = bodyOf("handleMonthlyDetail");
    for (const forbidden of forbiddenAlways) {
      expect(detail, `handleMonthlyDetail に ${forbidden} が無い`).not.toContain(forbidden);
    }
    // DO に触れるのは getStatus の 1 箇所だけで、管理者のときにしか呼ばれない(閲覧者は DO に触れない)
    expect((detail.match(/\.getStatus\(/g) ?? []).length).toBe(1);
    expect((detail.match(/readJob\(\)/g) ?? []).length).toBe(1);
    expect(detail).toContain('role === "admin" ? await readJob() : { job: null, jobStatus: "ok" as const }');
    const policy = stripCode(readTextLf("cloud", "src", "route-policy.ts"));
    expect(policy).toContain('exact("/api/monthly-reports", GET)');
    expect(policy).toContain('path: "/api/monthly-reports/{month}"');
    expect(policy).toContain('exact("/api/monthly-reports/run", ADMIN_ONLY)');
  });

  it("手動の作成・作り直し(handleMonthlyRun)は run と同じ守り(readJsonObjectBody)を先に通り、月報の DO の requestMonthlyReport だけを呼ぶ。D1・R2・LLM・取得に触れない", () => {
    const handler = stripCode(readTextLf("cloud", "src", "handler.ts"));
    const start = handler.indexOf("async function handleMonthlyRun(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(800);
    expect(body.indexOf("readJsonObjectBody(")).toBeGreaterThan(-1);
    expect(body.indexOf("readJsonObjectBody(")).toBeLessThan(body.indexOf(".requestMonthlyReport("));
    for (const forbidden of ["env.DB", "ANALYSIS_DETAIL", "NETKEIBA_GATE", "RACE_DAY", "DAILY_REPORT", "ANTHROPIC", "DISCORD", "fetch(", ".prepare(", ".getStatus("]) {
      expect(body, `handleMonthlyRun に ${forbidden} が無い`).not.toContain(forbidden);
    }
  });

  it("他の DO(日報・検証・日単位・結果の補完・移行・書き出し)と日報のソースは、月報を参照しない(干渉しない。アラームは DO ごとに 1 つ)", () => {
    for (const f of ["daily-report-core.ts", "daily-report-do.ts", ...RACE_DAY_FILES, "result-dispatch.ts", "netkeiba-gate-do.ts", "result-backfill-do.ts", "result-backfill-core.ts", "verify-do.ts", "verify-core.ts", "verify-store.ts", "prior-export-do.ts"]) {
      const code = stripCode(readTextLf("cloud", "src", f));
      expect(code.length, `${f} を読めている`).toBeGreaterThan(500);
      expect(code, `${f} は月報を参照しない`).not.toMatch(/MONTHLY_REPORT|MonthlyReport|monthly-report/);
    }
  });

  it("月報のプロンプト・embed・core のソースは、クライアントの束(cloud/client)から import されない(プロンプトの文面が束に入って肥大しない)", () => {
    const clientDir = path.join(ROOT, "cloud", "client");
    const files = readdirSync(clientDir).filter((n) => n.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(10); // 前提: 走査の対象を読めている
    const offenders = files.filter((f) => /monthly-report-(prompt|embed|core)/.test(readTextLf("cloud", "client", f)));
    expect(offenders).toEqual([]);
  });
});

/**
 * 【Issue #478で改訂】旧(#294): 外部の API の URL を secret の 1 箇所(race-day-do.ts)だけで読み、取得口は baba-fetch.ts の 1 ファイル。
 * 新: 取得先は JRA のページで、secret は無い。保証していた「取得口を作るのは race-day-do.ts の 1 箇所だけ」「グローバルの fetch を呼ぶのは取得口の 1 箇所(注入できる既定)だけで、
 * core・段階・純ロジック・保存先には外向きの通信が無い」「リダイレクトを追わない・再試行の仕組みが無い」「馬場のソースに URL のリテラルが無い〈宛先は取得の部品〉」「D1 の書き込みは 3 文だけ」〈Issue #480 で 5 文に〉
 * 「取得の段階を使うのは core だけ」「他の DO・cron は参照しない」は、対象を新しいファイル(jra-http.ts・jra-baba-fetch.ts・jra-baba-parse.ts)に替えて維持する。
 * 旧 `BABA_API_URL` の検査は「どのソースにも現れない」に反転した(secret を外した後に配線が戻らないことを固定する)。
 */
describe("Issue #294・#478: 馬場の取得は JRA のページから、取得口は日単位の DO の 1 箇所だけで作り、core・純ロジックは外向きの通信も URL も持たず、D1 の書き込みは 5 文だけ(#480 で 3 文から)", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && f !== "client-bundle.generated.ts");
  const code = (f: string): string => stripCode(readTextLf("cloud", "src", f));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of srcFiles) {
      const n = (code(f).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };
  /** 馬場の API に関わるソース(取得の部品・純ロジック・保存先・段階)。 */
  const babaSources = ["baba-conditions.ts", "jra-baba-parse.ts", "jra-baba-fetch.ts", "baba-repository.ts", "race-day-baba.ts"];

  it("前提: 馬場のソースと core を実際に読めている(以降の検査が空振りでない)", () => {
    for (const f of [...babaSources, "jra-http.ts", "race-day-core.ts", "race-day-do.ts"]) {
      expect(code(f).length, `${f} を読めている`).toBeGreaterThan(500);
    }
  });

  it("外部の API の secret BABA_API_URL は、cloud/src のどのファイルにも現れない。wrangler.toml の [vars] にも、deploy-cloud.yml にも置かない。取得口の配線の行は race-day-do.ts の 1 行(#680 で、組み立ては jra-fetchers.ts の createJraFetchers に移した)", () => {
    expect(sites(/\bBABA_API_URL\b/g)).toEqual({});
    expect(code("race-day-do.ts")).toContain("fetchBaba: jraFetchers.fetchBaba");
    expect(code("race-day-do.ts")).toContain("createJraFetchers(");
    expect((code("race-day-do.ts").match(/\bfetchBaba:/g) ?? []).length).toBe(1);
    expect(tomlCode).not.toMatch(/BABA(?!_PAST_BACKFILL)/); // Issue #769: 過去の馬場の埋め戻しの binding・var(JRA_BABA_PAST_BACKFILL・JRA_BABA_PAST_BACKFILL_ENABLED)は別の機能
    expect(readTextLf(".github", "workflows", "deploy-cloud.yml")).not.toMatch(/BABA/);
  });

  it("取得口を作る createJraBabaFetcher の呼び出しは jra-fetchers.ts の 1 箇所だけ(#680。馬場とオッズの間隔の共有のため DO から切り出した組み立て。createJraFetchers を呼ぶのは race-day-do.ts の 1 箇所だけ)。fetchBaba を使うのは core(段階へ渡す)と DO(配線)と、その組み立てだけ", () => {
    expect(sites(/(?<!function\s)\bcreateJraBabaFetcher\(/g)).toEqual({ "jra-fetchers.ts": 1 });
    expect(sites(/(?<!function\s)\bcreateJraFetchers\(/g)).toEqual({ "race-day-do.ts": 1 });
    expect(sites(/from\s*"\.\/jra-fetchers"/g)).toEqual({ "race-day-do.ts": 1 });
    expect(Object.keys(sites(/\bfetchBaba\b/g)).sort()).toEqual(["jra-fetchers.ts", "race-day-core.ts", "race-day-do.ts"]);
  });

  it("グローバルの fetch を呼ぶのは jra-baba-fetch.ts の 1 箇所(注入できる既定)だけ。jra-http.ts・core・段階・純ロジック・保存先には外向きの通信が無い", () => {
    expect((code("jra-baba-fetch.ts").match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1);
    for (const f of ["jra-http.ts", "baba-conditions.ts", "jra-baba-parse.ts", "baba-repository.ts", "race-day-baba.ts", "race-day-core.ts"]) {
      expect((code(f).match(/(^|[^.\w])fetch\(/g) ?? []).length, `${f} にグローバルの fetch が無い`).toBe(0);
      expect(code(f), `${f} に .fetch( が無い`).not.toMatch(/\.fetch\(/);
    }
  });

  it("各 1 回・再試行なし・リダイレクトを追わない・間を 1.5 秒以上あける・タイムアウト 10 秒: fetchFn の呼び出しは jra-http.ts の fetchOne の中の 1 箇所、fetchOne の呼び出しは jra-baba-fetch.ts の page() の中の 1 箇所、page() の呼び出しは 5 箇所で URL はどれも別", () => {
    const http = code("jra-http.ts");
    expect(http).toContain('redirect: "manual"');
    expect((http.match(/await fetchFn\(/g) ?? []).length).toBe(1);
    expect(http).not.toMatch(/retry|リトライ|attempt/i);
    expect(http).not.toMatch(/\b(for|while)\b[^\n]*fetchFn/);
    expect(Number(/export const JRA_GAP_MS = ([\d_]+);/.exec(http)?.[1]?.replaceAll("_", ""))).toBeGreaterThanOrEqual(1500);
    expect(/export const JRA_TIMEOUT_MS = ([\d_]+);/.exec(http)?.[1]?.replaceAll("_", "")).toBe("10000");
    const baba = code("jra-baba-fetch.ts");
    expect(baba).not.toMatch(/retry|リトライ|attempt/i);
    expect((baba.match(/(?<!function\s)\bfetchOne\(/g) ?? []).length).toBe(1);
    // 待ちは page() の中で、最初の 1 本を除く各本の前に 1 回。fetchOne より前にある
    const pageStart = baba.indexOf("const page = async");
    const waitAt = baba.indexOf("await wait(JRA_GAP_MS)", pageStart);
    const fetchAt = baba.indexOf("await fetchOne(", pageStart);
    expect(pageStart).toBeGreaterThan(-1);
    expect(waitAt).toBeGreaterThan(pageStart);
    expect(fetchAt).toBeGreaterThan(waitAt);
    expect((baba.match(/await wait\(/g) ?? []).length).toBe(1);
    // page() の呼び出し 5 箇所(クッション値・含水率・開催情報・コースの 1 本目・コースの 2 本目以降)。コースの 2 本目以降の繰り返しは、定数 3 本までの有限の for
    const calls = [...baba.matchAll(/await page\(([^,]+),/g)].map((m) => m[1]!.trim());
    expect(calls).toEqual(["JRA_CUSHION_URL", "JRA_MOIST_URL", "JRA_ACCESS_URL", "jraCourseUrl(1)", "jraCourseUrl(n)"]);
    expect(baba).toContain("const MAX_COURSE_PAGES = 3;");
    expect(baba).toContain("n <= count");
    expect(baba).toContain("Math.min(firstCourse.tabs.length, MAX_COURSE_PAGES)");
    expect((baba.match(/\b(for|while)\b/g) ?? []).length).toBe(1);
  });

  it("馬場のソースに URL のリテラル(http(s)://…)が無い。JRA の宛先は jra-http.ts にだけある", () => {
    for (const f of babaSources) {
      expect(code(f), `${f} に URL のリテラルが無い`).not.toMatch(/https?:\/\//);
    }
    for (const f of ["race-day-core.ts"]) {
      expect(code(f), `${f} に馬場の URL が無い`).not.toMatch(/baba[^\n]*https?:\/\//i);
    }
  });

  it("D1 の書き込みは baba-repository.ts の 5 文だけ(Issue #480 で 3 文から増えた: 枠の claim の INSERT・日の要約の claim の INSERT・枠の結果の UPDATE・日の要約の結果の UPDATE・競馬場の INSERT〈欠けを埋める upsert〉)。DELETE は無い", () => {
    const repo = code("baba-repository.ts");
    expect((repo.match(/INSERT INTO baba_fetch_attempts/g) ?? []).length).toBe(1);
    expect((repo.match(/UPDATE baba_fetch_attempts/g) ?? []).length).toBe(1);
    expect((repo.match(/INSERT INTO baba_fetches/g) ?? []).length).toBe(1);
    expect((repo.match(/UPDATE baba_fetches/g) ?? []).length).toBe(1);
    expect((repo.match(/INSERT INTO baba_conditions/g) ?? []).length).toBe(1);
    expect(repo).not.toMatch(/\bDELETE\b|\bREPLACE\b/);
    expect(repo).toContain("ON CONFLICT (kaisai_date) DO NOTHING");
    expect(repo).toContain("ON CONFLICT (kaisai_date, slot) DO NOTHING"); // 1 枠 1 回の保証
    // 競馬場の行は、欠けを埋めるときだけ更新する(WHERE つきの DO UPDATE。無条件の DO UPDATE で完全な行を潰さない)
    expect((repo.match(/ON CONFLICT \(kaisai_date, venue_code\) DO UPDATE SET/g) ?? []).length).toBe(1);
    expect(repo).not.toContain("ON CONFLICT (kaisai_date, venue_code) DO NOTHING");
    // 表を書くのはこのファイルだけ
    expect(sites(/\b(INSERT INTO|UPDATE|DELETE FROM)\s+baba_(fetch_attempts|fetches|conditions)\b/g)).toEqual({ "baba-repository.ts": 5 });
  });

  it("取得の段階(BabaStage)を使うのは race-day-core.ts だけ。runNextStep では通知の後・タスクの前に 1 箇所、アラームの合成で 1 箇所(期限の候補)", () => {
    expect(sites(/\bBabaStage\b/g)).toEqual({ "race-day-baba.ts": 1, "race-day-core.ts": 3 }); // core: import・フィールドの型・new
    const core = code("race-day-core.ts");
    expect((core.match(/this\.baba\.runnable\(\)/g) ?? []).length).toBe(1);
    expect((core.match(/this\.baba\.run\(\)/g) ?? []).length).toBe(1);
    expect((core.match(/this\.baba\.dueAtMs\(\)/g) ?? []).length).toBe(1);
    const notify = core.indexOf("const notice = this.notifyPlan().sendNow;");
    const baba = core.indexOf("this.baba.runnable()");
    const pick = core.indexOf("const next = this.pickNext();");
    expect(notify).toBeGreaterThan(-1);
    expect(baba).toBeGreaterThan(notify);
    expect(pick).toBeGreaterThan(baba);
  });

  it("他の DO・cron・日報・月報は、馬場の取得を参照しない(アラームは DO ごとに 1 つ。干渉しない)。入口(handler.ts)と ルートの表(route-policy.ts)は診断の入口 /api/baba-fetch だけが例外(次のテスト)", () => {
    for (const f of srcFiles.filter((n) => !babaSources.includes(n) && !["jra-http.ts", "jra-check.ts", "jra-entries-fetch.ts", "jra-horse-fetch.ts", "jra-result-fetch.ts", "jra-baba-past-fetch.ts", "jra-odds-fetch.ts", "jra-fetchers.ts", "jra-fetch-proxy-core.ts", "race-day-core.ts", "race-day-do.ts", "race-day-plan.ts", "handler.ts", "route-policy.ts"].includes(n))) {
      expect(code(f), `${f} は馬場の取得を参照しない`).not.toMatch(/baba-(conditions|fetch|repository)|jra-baba(?!-past)|jra-http|race-day-baba|BabaStage|BABA_API_URL|createJraBabaFetcher/);
    }
  });

  it("Issue #360: 診断の入口 GET /api/baba-fetch の関数(handleBabaFetch)は、D1 に触れる前に Sec-Fetch-Site を見る。baba-repository の読み出し(loadFetches)だけを使い、JRA・取得口・段階・取得・LLM・Webhook・DO・R2・書き込みに触れない。handler.ts と route-policy.ts が馬場について参照するのはこの入口だけ", () => {
    const handler = code("handler.ts");
    const start = handler.indexOf("async function handleBabaFetch(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(800); // 前提: 本体を実際に読めている(空振りでない)
    expect(body).toContain(".loadFetches(");
    expectCrossSiteCheckFirst("handleBabaFetch", body, ["env.DB", ".loadFetches("]); // Sec-Fetch-Site の検査は D1 に触れるより前
    for (const forbidden of ["NETKEIBA_GATE", "RACE_DAY", "RESULT_BACKFILL", "CLOUD_MIGRATION", "VERIFY_REPORT", "PRIOR_EXPORT", "ANALYSIS_DETAIL", "BABA_API_URL", ".fetchRaw(", ".prepare(", ".batch(", ".run(", ".claim(", ".finish(", "INSERT", "UPDATE", "DELETE", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "fetch("]) {
      expect(body, `handleBabaFetch に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect((handler.match(/\bhandleBabaFetch\(/g) ?? []).length).toBe(2); // 定義 1 + 呼び出し 1
    // handler.ts の馬場への参照は、baba-repository からの import(D1BabaStore・FETCH_LIST_LIMIT_DEFAULT)と、このルートの文字列だけ
    const imports = [...handler.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/baba-repository"/g)].map((m) => m[1]!.replace(/\s+/g, " ").trim());
    expect(imports).toEqual(["D1BabaStore, FETCH_LIST_LIMIT_DEFAULT"]);
    const strip = (text: string): string => text.replaceAll("/api/baba-fetch", "").replaceAll("baba-fetch-error", "").replaceAll("./baba-repository", "");
    expect(strip(handler), "handler.ts は、診断の入口(ルートの文字列・エラーの種類名・baba-repository の import)のほかに取得の部品を参照しない").not.toMatch(/baba-(conditions|fetch|repository)|jra-baba(?!-past)|jra-http|race-day-baba|BabaStage|BABA_API_URL|createJraBabaFetcher/);
    expect(strip(code("route-policy.ts")), "route-policy.ts は、ルートの文字列のほかに馬場を参照しない").not.toMatch(/baba-(conditions|fetch|repository)|jra-baba(?!-past)|jra-http|race-day-baba|BabaStage|BABA_API_URL/);
    // 対照(検出の確認。空振りでない): 検査より後に D1 に触れる本体は「前」の検査を満たさない
    const bad = 'async function handleBabaFetch(request: Request, env: Env) {\n  await new D1BabaStore({ db: env.DB });\n  const crossSite = crossSiteRejection(request);\n  if (crossSite !== null) {\n    return crossSite;\n  }\n}';
    expect(bad.indexOf(CROSS_SITE_CALL) < bad.indexOf("env.DB")).toBe(false);
    expect(() => expectCrossSiteCheckFirst("bad", bad, ["env.DB"])).toThrow(); // 検出器が悪い例を実際に拒否する(空振りでない)
  });

  it("migration 0017 は baba_fetches・baba_conditions の 2 表だけを作る", () => {
    const sql = readTextLf("cloud", "migrations", "0017_baba.sql")
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n");
    expect([...sql.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1])).toEqual(["baba_fetches", "baba_conditions"]);
  });
});

/**
 * 【Issue #478で改訂】旧(#488): JRA の URL を持つのは jra-check.ts だけ・jra-check 系を参照するのは jra-check.ts と handler.ts だけ・グローバルの fetch を呼ぶのは jra-check.ts の 1 箇所。
 * #478 で、取得の部品(1 本を取る・Shift_JIS を読む・URL)を `jra-http.ts` に切り出し、馬場の取得(`jra-baba-fetch.ts`)と共有した。保証していたこと
 * 〈確認口 runJraCheck の起点は handler.ts の 1 箇所だけ・cron と DO からは呼ばない・各 1 回/リダイレクト非追従/1.5 秒以上の間・確認口の入口の検査の順序・管理者専用〉は変えない。
 * 変わったのは、JRA の URL の置き場(jra-http.ts の 1 ファイルになり、馬場の取得も使う)と、「JRA の取得の起点」が 2 つになったこと:
 *   (1) handler.ts の確認口(管理者が開いたときだけ。runJraCheck)  (2) 日単位の DO の馬場の段階(開催日の 1 日 1 回。createJraBabaFetcher → BabaStage)。
 * どちらも、cron(scheduled)・worker.ts・他の DO からは参照しない。参照するファイルの一覧を固定して、起点が増えたら赤になるようにする。
 */
describe("Issue #488・#478: JRA のページの取得の起点は、管理者の確認口(handler.ts)と日単位の DO の馬場の段階だけ。取得の部品は jra-http.ts の 1 ファイルで、cron・他の DO からは呼ばない", () => {
  const srcDir = path.join(ROOT, "cloud", "src");
  const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && f !== "client-bundle.generated.ts");
  const code = (f: string): string => stripCode(readTextLf("cloud", "src", f));
  const sites = (pattern: RegExp): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of srcFiles) {
      const n = (code(f).match(pattern) ?? []).length;
      if (n > 0) out[f] = n;
    }
    return out;
  };

  it("前提: 取得の部品と入口を実際に読めている(以降の検査が空振りでない)", () => {
    expect(srcFiles.length).toBeGreaterThan(30);
    expect(code("jra-check.ts").length).toBeGreaterThan(2000);
    expect(code("jra-http.ts").length).toBeGreaterThan(2000);
    expect(code("jra-baba-fetch.ts").length).toBeGreaterThan(2000);
    expect(code("handler.ts")).toContain("async function handleJraCheck(");
  });

  it("JRA の URL(jra.go.jp)を持つ cloud/src のファイルは jra-http.ts だけ(取得先の URL 10 本: クッション値・含水率・開催情報・コースの情報と、出馬表の accessD〈#639〉・オッズの accessO〈#673〉・馬ごとの頁の accessU〈#697〉・過去の結果の accessS〈#698〉・過去の馬場の年の頁と PDF〈#769〉)", () => {
    expect(sites(/jra\.go\.jp/g)).toEqual({ "jra-http.ts": 10 });
  });

  it("確認口の部品(jra-check・runJraCheck・JRA_CHECK)を参照するのは jra-check.ts と handler.ts だけ。runJraCheck の呼び出し(定義は数えない)は handler.ts の 1 箇所だけ", () => {
    expect(Object.keys(sites(/jra-check|runJraCheck|JRA_CHECK/g)).sort()).toEqual(["handler.ts", "jra-check.ts"]);
    expect(sites(/from\s*"\.\/jra-check"/g)).toEqual({ "handler.ts": 1 });
    expect(sites(/(?<!function\s)\brunJraCheck\(/g)).toEqual({ "handler.ts": 1 });
  });

  it("JRA の取得に関わるモジュール(jra-http・jra-check・jra-baba-fetch・jra-baba-parse)を参照するのは、handler.ts・jra-fetchers.ts(#680。race-day-do.ts はその経由)と、それら自身だけ。scheduled・worker・他の DO・core・段階は参照しない", () => {
    // 出馬表の取得口(jra-entries-fetch.ts。#639)も jra-http.ts の部品を使う。それを使う側は race-day-do.ts と core(race-day-core.ts は取得口の型だけ)で、cloud/test/jra-entries-isolation.test.ts が固定している。
    expect(Object.keys(sites(/jra-(?:http|check|baba-fetch|baba-parse)/g)).sort()).toEqual(["handler.ts", "jra-baba-fetch.ts", "jra-baba-parse.ts", "jra-baba-past-fetch.ts", "jra-check.ts", "jra-entries-fetch.ts", "jra-fetch-proxy-core.ts", "jra-fetchers.ts", "jra-horse-fetch.ts", "jra-odds-fetch.ts", "jra-result-fetch.ts"]); // #680: race-day-do.ts は jra-fetchers.ts 経由で、これらを直接は参照しない
    // jra-http.ts を import するのは取得の 3 つと読み取りの型の 1 つ(順にその 1 回ずつ)
    expect(sites(/from\s*"\.\/jra-http"/g)).toEqual({ "jra-baba-fetch.ts": 1, "jra-baba-parse.ts": 1, "jra-baba-past-fetch.ts": 1, "jra-check.ts": 1, "jra-entries-fetch.ts": 1, "jra-fetch-proxy-core.ts": 1, "jra-horse-fetch.ts": 1, "jra-odds-fetch.ts": 1, "jra-result-fetch.ts": 1 });
    // jra-baba-fetch は race-day-do.ts だけが import する。jra-baba-parse は jra-baba-fetch だけが import する(保存の段階・core は読み取りに触れない)
    expect(sites(/from\s*"\.\/jra-baba-fetch"/g)).toEqual({ "jra-fetchers.ts": 1 }); // #680: race-day-do.ts は jra-fetchers.ts 経由
    expect(sites(/from\s*"\.\/jra-baba-parse"/g)).toEqual({ "jra-baba-fetch.ts": 1 });
    // jra-http の関数(fetchOne・jraCourseUrl)を呼ぶのは取得の 2 つだけ
    expect(Object.keys(sites(/\bfetchOne\(|\bjraCourseUrl\(/g)).sort()).toEqual(["jra-baba-fetch.ts", "jra-baba-past-fetch.ts", "jra-check.ts", "jra-entries-fetch.ts", "jra-horse-fetch.ts", "jra-http.ts", "jra-odds-fetch.ts", "jra-result-fetch.ts"]);
  });

  it("グローバルの fetch を呼ぶのは jra-check.ts の 1 箇所と jra-baba-fetch.ts の 1 箇所と jra-entries-fetch.ts の 1 箇所(#639。どれも注入できる既定)だけ。jra-http.ts・handler.ts は fetch( を呼ばない(注入された関数を渡すだけ)", () => {
    expect((code("jra-check.ts").match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1);
    expect((code("jra-baba-fetch.ts").match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1);
    expect((code("jra-entries-fetch.ts").match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1);
    expect((code("jra-odds-fetch.ts").match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(1); // #673。注入できる既定の 1 箇所
    expect((code("jra-http.ts").match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(0);
    expect((code("handler.ts").match(/(^|[^.\w])fetch\(/g) ?? []).length).toBe(0);
    expect(code("handler.ts")).not.toMatch(/\.fetch\(/);
  });

  it("確認口は 1 本ずつ 1 回(再試行しない)・リダイレクトを追わない・間をあける: fetchFn の呼び出しは jra-http.ts の fetchOne の中の 1 箇所、jra-check.ts の fetchOne の呼び出しは 2 回で、その間に wait(JRA_CHECK_GAP_MS) があり、間隔は 1.5 秒以上", () => {
    const http = code("jra-http.ts");
    expect(http).toContain('redirect: "manual"');
    expect((http.match(/await fetchFn\(/g) ?? []).length).toBe(1);
    const c = code("jra-check.ts");
    expect((c.match(/(?<!function\s)\bfetchOne\(/g) ?? []).length).toBe(2);
    const first = c.indexOf("await fetchOne(fetchFn, JRA_CUSHION_URL");
    const wait = c.indexOf("await wait(JRA_CHECK_GAP_MS)");
    const second = c.indexOf("fetchOne(", wait);
    expect(first).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(first);
    expect(second).toBeGreaterThan(wait);
    expect(c.slice(second, second + 60)).toContain("JRA_ACCESS_URL");
    expect(c).toContain("export const JRA_CHECK_GAP_MS = JRA_GAP_MS;"); // 値は jra-http.ts の JRA_GAP_MS(1.5 秒以上は上の馬場の検査が固定する)
    expect(Number(/export const JRA_GAP_MS = ([\d_]+);/.exec(http)?.[1]?.replaceAll("_", ""))).toBeGreaterThanOrEqual(1500);
    // 再試行の仕組みが無い
    expect(c).not.toMatch(/retry|リトライ|attempt/i);
  });

  it("入口 GET /api/jra/check の関数(handleJraCheck)は、取得より前に Sec-Fetch-Site とクエリ(受け付けない: NO_PARAMS)を検査する。D1・DO・R2・gate・netkeiba・LLM・Webhook・env に触れない", () => {
    const handler = code("handler.ts");
    const start = handler.indexOf("async function handleJraCheck(");
    expect(start).toBeGreaterThan(-1);
    const body = handler.slice(start, handler.indexOf("\n}\n", start));
    expect(body.length).toBeGreaterThan(400); // 前提: 本体を実際に読めている(空振りでない)
    expectCrossSiteCheckFirst("handleJraCheck", body, ["hasInvalidQueryKeys(", "runJraCheck("]);
    expect(body).toContain("hasInvalidQueryKeys(url, NO_PARAMS)");
    expect(body.indexOf("hasInvalidQueryKeys(")).toBeLessThan(body.indexOf("runJraCheck("));
    for (const forbidden of ["env", "NETKEIBA_GATE", "RACE_DAY", "RESULT_BACKFILL", "CLOUD_MIGRATION", "VERIFY_REPORT", "PRIOR_EXPORT", "ANALYSIS_DETAIL", ".DB", ".fetchRaw(", ".prepare(", ".batch(", "ANTHROPIC", "DISCORD_WEBHOOK_URL", "fetch("]) {
      expect(body, `handleJraCheck に ${forbidden} が無い`).not.toContain(forbidden);
    }
    expect((handler.match(/\bhandleJraCheck\(/g) ?? []).length).toBe(2); // 定義 1 + 呼び出し 1
    // 対照(検出の確認。空振りでない): 取得の後に検査する本体は「前」の検査を満たさない
    const bad = "async function handleJraCheck(request: Request, deps: HandlerDeps) {\n  await runJraCheck({});\n  const crossSite = crossSiteRejection(request);\n  if (crossSite !== null) {\n    return crossSite;\n  }\n  hasInvalidQueryKeys(x, NO_PARAMS);\n}";
    expect(() => expectCrossSiteCheckFirst("bad", bad, ["runJraCheck("])).toThrow();
  });

  it("ルートの表では管理者専用(閲覧者に開かない)。ルートの文字列は handler.ts と route-policy.ts に 1 つずつ", () => {
    expect((code("handler.ts").match(/"\/api\/jra\/check"/g) ?? []).length).toBe(1);
    expect((code("route-policy.ts").match(/exact\("\/api\/jra\/check", ADMIN_ONLY\)/g) ?? []).length).toBe(1);
  });
});

describe("Issue #445: 否定参照の検査(他の DO・機能を参照しない)の対象に、日単位の DO の段階のファイルが入っている", () => {
  it("RACE_DAY_FILES は cloud/src の race-day-*.ts 全部で、R-9 で切り出した段階(close・result・notify・plan・promote・report-hold・rescue)を含む。手書きの一覧にしない(新しいファイルの漏れを検出する)", () => {
    const onDisk = readdirSync(path.join(ROOT, "cloud", "src")).filter((f) => f.startsWith("race-day-") && f.endsWith(".ts"));
    expect(RACE_DAY_FILES).toEqual([...onDisk].sort());
    for (const f of [
      "race-day-core.ts",
      "race-day-do.ts",
      "race-day-close-stage.ts",
      "race-day-result-stage.ts",
      "race-day-notify-stage.ts",
      "race-day-plan-stage.ts",
      "race-day-promote-stage.ts",
      "race-day-report-hold-stage.ts",
      "race-day-rescue-stage.ts",
    ]) {
      expect(RACE_DAY_FILES, `対象に ${f} がある`).toContain(f);
    }
  });

  it("対象のファイルは、本当にそれぞれ読めている(中身が空でない。検査が空振りしない)", () => {
    for (const f of RACE_DAY_FILES) {
      expect(stripCode(readTextLf("cloud", "src", f)).length, `${f} を読めている`).toBeGreaterThan(500);
    }
  });
});

/**
 * Issue #451: ルートの `.gitignore` が、作業用の git worktree の置き場所 `.claude/worktrees/` だけを除外する(`.claude/` のほかのものは除外しない)。
 *
 * 判定は実際の `git check-ignore` で行う。リポジトリの外の一時ディレクトリで `git init` し、ルートの `.gitignore` だけをコピーして判定するので、
 * この検査を走らせている作業ツリー(worktree 自体が `.claude/worktrees/` の下にあることがある)の状態や、利用者の global の ignore 設定には左右されない。
 * 限界: `.gitignore` の他の行の妥当性は見ない(既存の行を変えていないことは、下の対照〈node_modules/ が除外される・.claude/agents/ が除外されない〉だけで確かめる)。
 */
describe("ルートの .gitignore(Issue #451)", () => {
  /** 一時リポジトリでパスの除外を判定する。0=除外される、1=除外されない。それ以外(128 など)は git の失敗なのでテストを落とす。 */
  function checkIgnore(files: readonly string[], target: string): 0 | 1 {
    const dir = mkdtempSync(path.join(tmpdir(), "keiba-gitignore-"));
    try {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      const git = (args: string[]) => spawnSync("git", args, { cwd: dir, env, encoding: "utf-8" });
      expect(git(["init", "-q"]).status, "git init が成功する").toBe(0);
      writeFileSync(path.join(dir, ".gitignore"), readTextLf(".gitignore"));
      // ディレクトリ専用の行(末尾が /)は、実在するディレクトリに対してだけ確実に効くので、実体を作る。
      for (const f of files) {
        mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        writeFileSync(path.join(dir, f), "");
      }
      const status = git(["check-ignore", "-q", "--no-index", target]).status;
      expect(status === 0 || status === 1, `git check-ignore が判定を返す(status=${status})`).toBe(true);
      return status as 0 | 1;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const FILES = [".claude/worktrees/work-1/package.json", ".claude/agents/code-reviewer.md", ".claude/settings.json", "node_modules/x/index.js"];

  it(".claude/worktrees/ の下(作業用 worktree)は除外される", () => {
    expect(checkIgnore(FILES, ".claude/worktrees/work-1/package.json")).toBe(0);
    expect(checkIgnore(FILES, ".claude/worktrees/work-1")).toBe(0);
  });

  it(".claude/ のほかのもの(agents/・settings.json)は除外されない", () => {
    expect(checkIgnore(FILES, ".claude/agents/code-reviewer.md")).toBe(1);
    expect(checkIgnore(FILES, ".claude/settings.json")).toBe(1);
  });

  it("対照: 既存の行(node_modules/)は除外される(判定の仕組みが生きている)", () => {
    expect(checkIgnore(FILES, "node_modules/x/index.js")).toBe(0);
  });
});

/**
 * Issue #483: 間接依存の undici 7 系を 7.30.1 以上に保つ指定(pnpm の overrides)の固定。
 *
 * 7.30.1 未満には high 1 件・moderate 2 件の脆弱性がある(GHSA-xjj6-f33q-929c・GHSA-4qv8-2p9j-2685・GHSA-f72v-6w45-q472。`pnpm audit`)。
 * ルートは packages/core → cheerio → undici(cheerio の指定は ^7.19.0)、cloud は wrangler → miniflare → undici(7.29.1 の固定)と cheerio → undici。
 * 上流が 7.30.1 以上を引くようになったら、指定とこの検査を外してよい。
 *
 * 限界: overrides が効いているかは、lockfile の `overrides:` の節と、`packages:` の undici の版(7 系はすべて 7.30.1 以上)で見る。
 * `pnpm audit` の実行はしない(ネットワークが要る)。lockfile を作り直したか(手で書き換えていないか)は見ない。
 */
describe("間接依存の undici 7 系の overrides(Issue #483)", () => {
  const OVERRIDE_VALUE = "^7.30.1";
  const MIN = [7, 30, 1] as const;

  type Pkg = { pnpm?: { overrides?: Record<string, string> }; [key: string]: unknown };

  /** lockfile の `packages:` の節に載っている undici の版(`undici@X.Y.Z:` の行。`undici-types@` は含まない)。 */
  function undiciVersions(lock: string): string[] {
    return [...lock.matchAll(/^ {2}undici@(\d+\.\d+\.\d+):$/gm)].map((m) => m[1] as string);
  }
  function atLeast(version: string, min: readonly number[]): boolean {
    const v = version.split(".").map(Number);
    for (let i = 0; i < min.length; i++) {
      if ((v[i] as number) !== (min[i] as number)) return (v[i] as number) > (min[i] as number);
    }
    return true;
  }
  /** lockfile の `overrides:` の節(トップレベルの `overrides:` から次のトップレベルの行まで)。 */
  function lockOverrides(lock: string): string {
    return /^overrides:\n((?: {2}.*\n)+)/m.exec(lock)?.[1] ?? "";
  }

  describe("ルート(packages/core → cheerio → undici)", () => {
    const pkg = JSON.parse(readTextLf("package.json")) as Pkg;
    const lock = readTextLf("pnpm-lock.yaml");

    it("package.json の pnpm.overrides が cheerio>undici を ^7.30.1 にし、undici 全体(core が直接使う 8 系)には当てない", () => {
      const overrides = pkg.pnpm?.overrides ?? {};
      expect(overrides["cheerio>undici"]).toBe(OVERRIDE_VALUE);
      // 親を付けない `undici` の指定は、core が直接使う 8 系も 7 系に引き戻す。
      expect(Object.keys(overrides).filter((k) => k === "undici" || k.startsWith("undici@"))).toEqual([]);
    });

    it("pnpm-lock.yaml の overrides の節に cheerio>undici があり、undici の 7 系はすべて 7.30.1 以上で、core の直接の 8 系は残る", () => {
      expect(lockOverrides(lock)).toContain(`  cheerio>undici: ${OVERRIDE_VALUE}\n`);
      const versions = undiciVersions(lock);
      const v7 = versions.filter((v) => v.startsWith("7."));
      expect(v7.length, "cheerio が引く 7 系が lock にある(空振りでない)").toBeGreaterThan(0);
      for (const v of v7) expect(atLeast(v, MIN), `undici@${v} は 7.30.1 以上`).toBe(true);
      expect(versions.filter((v) => v.startsWith("8.")).length, "core の直接の undici 8 系が lock に残る").toBeGreaterThan(0);
      const corePkg = JSON.parse(readTextLf("packages", "core", "package.json")) as { dependencies: Record<string, string> };
      expect(corePkg.dependencies["undici"]).toMatch(/^\^8\./);
    });

    it("理由が package.json の //pnpm.overrides にある", () => {
      const reason = (pkg["//pnpm"] as { overrides?: string } | undefined)?.overrides;
      expect(reason).toBeTruthy();
      expect(reason).toContain("#483");
    });
  });

  describe("cloud(wrangler → miniflare → undici と cheerio → undici)", () => {
    const pkg = JSON.parse(readTextLf("cloud", "package.json")) as Pkg;
    const lock = readTextLf("cloud", "pnpm-lock.yaml");

    it("package.json の pnpm.overrides が miniflare>undici と cheerio>undici を ^7.30.1 にする", () => {
      const overrides = pkg.pnpm?.overrides ?? {};
      expect(overrides["miniflare>undici"]).toBe(OVERRIDE_VALUE);
      // cheerio は miniflare とは別に undici を引く。miniflare だけだと cheerio 側が 7.29.1 のまま残る(2026-10-25 に実測)。
      expect(overrides["cheerio>undici"]).toBe(OVERRIDE_VALUE);
    });

    it("pnpm-lock.yaml の overrides の節に 2 つの指定があり、undici の版はすべて 7.30.1 以上", () => {
      const section = lockOverrides(lock);
      expect(section).toContain(`  miniflare>undici: ${OVERRIDE_VALUE}\n`);
      expect(section).toContain(`  cheerio>undici: ${OVERRIDE_VALUE}\n`);
      const versions = undiciVersions(lock);
      expect(versions.length, "undici が lock にある(空振りでない)").toBeGreaterThan(0);
      for (const v of versions) expect(atLeast(v, MIN), `undici@${v} は 7.30.1 以上`).toBe(true);
    });

    it("理由が //deps.undici にある", () => {
      const reasons = pkg["//deps"] as Record<string, string>;
      expect(reasons["undici"]).toBeTruthy();
      expect(reasons["undici"]).toContain("#483");
    });
  });
});

describe("間接依存の ws の overrides(Issue #849)", () => {
  type Pkg = { pnpm?: { overrides?: Record<string, string> }; [key: string]: unknown };
  const pkg = JSON.parse(readTextLf("cloud", "package.json")) as Pkg;
  const lock = readTextLf("cloud", "pnpm-lock.yaml");
  const OVERRIDE_VALUE = ">=8.23.0 <9";

  it("package.json の pnpm.overrides が ws を 8.23.0 以上 9 未満にする(GHSA-37g9-w4hg-h9qr。別のメジャーは巻き込まない)", () => {
    expect(pkg.pnpm?.overrides?.["ws"]).toBe(OVERRIDE_VALUE);
  });

  it("pnpm-lock.yaml の overrides の節に ws があり、ws の版はすべて 8.23.0 以上 9 未満", () => {
    const section = /^overrides:\n((?: {2}.*\n)+)/m.exec(lock)?.[1] ?? "";
    expect(section).toContain(`  ws: '${OVERRIDE_VALUE}'\n`);
    const versions = [...lock.matchAll(/^ {2}ws@(\d+)\.(\d+)\.(\d+):/gm)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const);
    expect(versions.length, "ws が lock にある(空振りでない)").toBeGreaterThan(0);
    for (const [major, minor] of versions) {
      expect(major, "8 系のまま").toBe(8);
      expect(minor, "8.23.0 以上").toBeGreaterThanOrEqual(23);
    }
  });

  it("理由が //deps.ws にあり、外してよい条件を書いている", () => {
    const reason = (pkg["//deps"] as Record<string, string>)["ws"];
    expect(reason).toBeTruthy();
    expect(reason).toContain("#849");
    expect(reason).toContain("GHSA-37g9-w4hg-h9qr");
    expect(reason).toContain("外してよい");
  });
});

describe("間接依存の css-what の overrides(Issue #862。ルートと cloud の両方)", () => {
  type Pkg = { pnpm?: { overrides?: Record<string, string> }; [key: string]: unknown };
  const OVERRIDE_VALUE = ">=8.1.0 <9";
  const targets = [
    { name: "ルート", dir: [] as string[], reasons: "//pnpm" },
    { name: "cloud", dir: ["cloud"], reasons: "//deps" },
  ];

  for (const t of targets) {
    const pkg = JSON.parse(readTextLf(...t.dir, "package.json")) as Pkg;
    const lock = readTextLf(...t.dir, "pnpm-lock.yaml");

    it(`${t.name}: package.json の pnpm.overrides が css-what を 8.1.0 以上 9 未満にする(GHSA-2xp8-p559-r942・GHSA-9j36-46c5-8qff・GHSA-4x64-245j-54h4。修正版は 8.1.0 から)`, () => {
      expect(pkg.pnpm?.overrides?.["css-what"]).toBe(OVERRIDE_VALUE);
    });

    it(`${t.name}: pnpm-lock.yaml の overrides の節に css-what があり、css-what の版はすべて 8.1.0 以上 9 未満`, () => {
      const section = /^overrides:\n((?: {2}.*\n)+)/m.exec(lock)?.[1] ?? "";
      expect(section).toContain(`  css-what: '${OVERRIDE_VALUE}'\n`);
      const versions = [...lock.matchAll(/^ {2}css-what@(\d+)\.(\d+)\.(\d+):/gm)].map((m) => [Number(m[1]), Number(m[2])] as const);
      expect(versions.length, "css-what が lock にある(空振りでない)").toBeGreaterThan(0);
      for (const [major, minor] of versions) {
        expect(major, "8 系のまま").toBe(8);
        expect(minor, "8.1.0 以上").toBeGreaterThanOrEqual(1);
      }
    });

    it(`${t.name}: 理由が ${t.reasons}.css-what にあり、外してよい条件を書いている`, () => {
      const reason = (pkg[t.reasons] as Record<string, string>)["css-what"];
      expect(reason).toBeTruthy();
      expect(reason).toContain("#862");
      expect(reason).toContain("GHSA-2xp8-p559-r942");
      expect(reason).toContain("外してよい");
    });
  }
});

describe("間接依存の domutils の overrides とパッチ(Issue #898。ルートと cloud の両方)", () => {
  type Pkg = {
    pnpm?: { overrides?: Record<string, string>; patchedDependencies?: Record<string, string> };
    [key: string]: unknown;
  };
  const VERSION = "4.1.2";
  const PATCH_PATH = `patches/domutils@${VERSION}.patch`;
  const EXPORT_LINE = '+export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from "domhandler";';
  const targets = [
    { name: "ルート", dir: [] as string[], reasons: "//pnpm" },
    { name: "cloud", dir: ["cloud"], reasons: "//deps" },
  ];

  for (const t of targets) {
    const pkg = JSON.parse(readTextLf(...t.dir, "package.json")) as Pkg;
    const lock = readTextLf(...t.dir, "pnpm-lock.yaml");

    it(`${t.name}: pnpm.overrides が domutils を ${VERSION} の完全一致にする(版がずれるとパッチが当たらない)`, () => {
      expect(pkg.pnpm?.overrides?.["domutils"]).toBe(VERSION);
    });

    it(`${t.name}: pnpm.patchedDependencies が domutils@${VERSION} のパッチを指し、lockfile にも記録される`, () => {
      expect(pkg.pnpm?.patchedDependencies?.[`domutils@${VERSION}`]).toBe(PATCH_PATH);
      const section = /^patchedDependencies:\n((?:(?: {2}.*)?\n)+?)(?=\S)/m.exec(lock)?.[1] ?? "";
      expect(section).toContain(`domutils@${VERSION}:`);
      expect(section).toContain(PATCH_PATH);
    });

    it(`${t.name}: lockfile の domutils は ${VERSION} の 1 版だけ`, () => {
      // `packages:` と `snapshots:` の両方の行を拾う(snapshots の行にはパッチのハッシュの添え字が付く)。
      const versions = [...lock.matchAll(/^ {2}domutils@(\d+\.\d+\.\d+)(?:\(.*\))?:$/gm)].map((m) => m[1]);
      expect(versions.length, "domutils が lock にある(空振りでない)").toBeGreaterThan(0);
      expect([...new Set(versions)]).toEqual([VERSION]);
    });

    it(`${t.name}: パッチが index.js と index.d.ts の両方に、6 つの export を domhandler から戻す`, () => {
      const patch = readTextLf(...t.dir, "patches", `domutils@${VERSION}.patch`);
      expect(patch).toContain("diff --git a/dist/index.js b/dist/index.js");
      expect(patch).toContain("diff --git a/dist/index.d.ts b/dist/index.d.ts");
      expect(patch.split("\n").filter((l) => l === EXPORT_LINE)).toHaveLength(2);
    });

    it(`${t.name}: 理由が ${t.reasons}.domutils にあり、外してよい条件を書いている`, () => {
      const reason = (pkg[t.reasons] as Record<string, string>)["domutils"];
      expect(reason).toBeTruthy();
      expect(reason).toContain("#898");
      expect(reason).toContain("GHSA-42h4-gpjh-8xhf");
      expect(reason).toContain("外してよい");
    });
  }

  it("ルートと cloud のパッチは同じ内容", () => {
    const name = `domutils@${VERSION}.patch`;
    expect(readTextLf("cloud", "patches", name)).toBe(readTextLf("patches", name));
  });
});

describe("Issue #815: JRA への取得の中継(JraFetchProxy)は、開催日の DO の馬場・オッズ・拠点の確認だけが通り、許可リストは JRA とトレースだけで、var で戻せる", () => {
  const raceDayDo = stripCode(readTextLf("cloud", "src", "race-day-do.ts"));
  const core = stripCode(readTextLf("cloud", "src", "jra-fetch-proxy-core.ts"));
  const doCode = stripCode(readTextLf("cloud", "src", "jra-fetch-proxy-do.ts"));

  it("本番の入口(worker.ts)と smoke の入口(smoke-worker.ts)が JraFetchProxy を export する。binding の名前(JRA_FETCH_PROXY)と var の名前(JRA_FETCH_VIA_PROXY)は別", () => {
    expect(stripCode(readTextLf("cloud", "src", "worker.ts"))).toMatch(/export \{ JraFetchProxy \} from "\.\/jra-fetch-proxy-do"/);
    expect(stripCode(readTextLf("cloud", "smoke-worker.ts"))).toMatch(/export \{ JraFetchProxy \} from "\.\/src\/jra-fetch-proxy-do"/);
    expect(tomlCode).toMatch(/^JRA_FETCH_VIA_PROXY = "1"$/m);
    expect((tomlCode.match(/^JRA_FETCH_VIA_PROXY\b/gm) ?? []).length).toBe(1);
    expect(tomlCode).not.toMatch(/^JRA_FETCH_PROXY\s*=/m);
  });

  it("開催日の DO は、var \"1\" のときだけ stub(doStub)の fetch を、馬場・オッズ(createJraFetchers)と拠点の確認(fetchTraceColo)の両方に渡す。直接の fetch は未設定・\"0\" の側にだけある", () => {
    expect(raceDayDo).toContain("viaProxyVar: env.JRA_FETCH_VIA_PROXY");
    expect(raceDayDo).toContain("namespace: env.JRA_FETCH_PROXY");
    expect(raceDayDo).toContain("makeStub: (ns) => doStub(ns, JRA_FETCH_PROXY_NAME)");
    expect(raceDayDo).toContain("fetchColo: () => fetchTraceColo(jraFetch)");
    expect(raceDayDo).toMatch(/fetch: jraFetch \}\)/);
    // 開催日の DO の中でグローバルの fetch を呼ぶのは、直接に戻す側の 1 箇所と出馬表の取得口(createJraEntriesFetcher。中継しない)だけ
    expect((raceDayDo.match(/(?<![\w.])fetch\(target, init\)/g) ?? []).length).toBe(1);
    expect(raceDayDo).toContain("direct: (target, init) => fetch(target, init)");
    expect(raceDayDo).toContain("createJraEntriesFetcher()");
  });

  it("中継の DO は許可リストの検査(handleProxyRequest)を通してだけ外へ出す。DO のファイルが fetch を呼ぶのはその 1 箇所。許可は www.jra.go.jp と www.cloudflare.com/cdn-cgi/trace だけ", () => {
    expect(doCode).toContain("handleProxyRequest(request, (url, init) => fetch(url, init))");
    expect((doCode.match(/=> fetch\(/g) ?? []).length).toBe(1);
    // ホストは既存の定数(JRA_CUSHION_URL・COLO_TRACE_URL)から取り、ホストの文字列を二重に書かない
    expect(core).toContain("new URL(JRA_CUSHION_URL).hostname");
    expect(core).toContain("new URL(COLO_TRACE_URL).hostname");
    expect(core).not.toMatch(/https?:\/\//);
    expect(core).toContain('redirect: "manual"');
  });
});

describe("間接依存の parse5 と周辺の overrides(Issue #892。ルートと cloud の両方)", () => {
  type Pkg = { pnpm?: { overrides?: Record<string, string> }; [key: string]: unknown };
  const PARSE5_VALUE = ">=8.1.1 <9";
  // adapter は 8.0.1 以降が domhandler 6 を要求し cheerio の domhandler 5 と食い違うため、8.0.0 に固定する
  const ADAPTER_VALUE = "8.0.0";
  const STREAM_VALUE = ">=8.1.1 <9";
  const targets = [
    { name: "ルート", dir: [] as string[], reasons: "//pnpm" },
    { name: "cloud", dir: ["cloud"], reasons: "//deps" },
  ];

  for (const t of targets) {
    const pkg = JSON.parse(readTextLf(...t.dir, "package.json")) as Pkg;
    const lock = readTextLf(...t.dir, "pnpm-lock.yaml");
    const lockVersions = (name: string) => [...lock.matchAll(new RegExp(`^ {2}${name}@([^:(]+):`, "gm"))].map((m) => m[1]!);
    const atLeast811 = (v: string) => {
      const [major, minor, patch] = v.split(".").map(Number) as [number, number, number];
      return major === 8 && (minor > 1 || (minor === 1 && patch >= 1));
    };

    it(`${t.name}: package.json の pnpm.overrides が parse5・adapter・stream を指定する(GHSA-wp8c-jm64-5g84。直った版は 8.1.1 から)`, () => {
      expect(pkg.pnpm?.overrides?.["parse5"]).toBe(PARSE5_VALUE);
      expect(pkg.pnpm?.overrides?.["parse5-htmlparser2-tree-adapter"]).toBe(ADAPTER_VALUE);
      expect(pkg.pnpm?.overrides?.["parse5-parser-stream"]).toBe(STREAM_VALUE);
    });

    it(`${t.name}: pnpm-lock.yaml の overrides の節に 3 つがあり、版は parse5・stream が 8.1.1 以上 9 未満、adapter は 8.0.0 だけ`, () => {
      const section = /^overrides:\n((?: {2}.*\n)+)/m.exec(lock)?.[1] ?? "";
      expect(section).toContain(`  parse5: '${PARSE5_VALUE}'\n`);
      expect(section).toContain(`  parse5-htmlparser2-tree-adapter: ${ADAPTER_VALUE}\n`);
      expect(section).toContain(`  parse5-parser-stream: '${STREAM_VALUE}'\n`);
      for (const name of ["parse5", "parse5-parser-stream"]) {
        const versions = lockVersions(name);
        expect(versions.length, `${name} が lock にある(空振りでない)`).toBeGreaterThan(0);
        for (const v of versions) expect(atLeast811(v), `${name}@${v} は 8.1.1 以上 9 未満`).toBe(true);
      }
      expect([...new Set(lockVersions("parse5-htmlparser2-tree-adapter"))]).toEqual([ADAPTER_VALUE]);
    });

    it(`${t.name}: 理由が ${t.reasons}.parse5 にあり、adapter を固定する理由・出力の差・外してよい条件を書いている`, () => {
      const reason = (pkg[t.reasons] as Record<string, string>)["parse5"];
      expect(reason).toBeTruthy();
      expect(reason).toContain("#892");
      expect(reason).toContain("GHSA-wp8c-jm64-5g84");
      expect(reason).toContain("domhandler");
      expect(reason).toContain("&gt;");
      expect(reason).toContain("払戻の値");
      expect(reason).toContain("外してよい");
    });
  }
});
