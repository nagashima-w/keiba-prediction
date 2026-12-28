# cloud/ — クラウド版(Cloudflare Worker)

Issue #161(#21-C)の土台と、#162(#21-D)段階2の netkeiba 取得の出口(ソケット・ゲート・確認ページ)、#171(#169-a)の D1(分析履歴)の土台(migration・binding・CI・health)、#174(#172-a)の R2(分析の詳細オブジェクト)の binding と権限確認、#175(#172-b)の分析履歴ストア(`D1AnalysisStore`)と読み取り専用の `GET /api/analyses`。分析の実行・保存の呼び出し元・画面は後続の Issue(#164〜)で載せる。**pnpm workspace の外**にあり、
独自の lockfile を持つ(既存の Windows CI のインストールを重くしないため)。

## 構成
- `src/handler.ts` — リクエスト処理の本体。**すべてのルートの前に認証**を掛ける(`GET /`・`GET /app.js`・`GET /check`・`GET /api/health` ほか)
- `src/access-jwt.ts` / `src/authenticate.ts` — Access の JWT の検証(署名・iss・aud・exp。**Issue #238 以降、検証に通ったアカウントはすべて閲覧者として受け入れ、secret `ADMIN_USER` に載ったアドレスだけが管理者**。役割の判定はここ 1 か所)。取得元はヘッダ → クッキー、**JWT がどちらにも無いときだけ** `ctx.access`(JWT が付いていて不正なら `ctx.access` では救わず拒否)
- `src/netkeiba-gate-do.ts` — **netkeiba への取得の出口**(SQLite バックエンドの Durable Object。#162 段階2a)。全取得を単一インスタンス(固定名)に通し、DO の中の TCP ソケットで取得する。`cloudflare:sockets` を import するのはここだけ(薄い配線)
- `src/gate-core.ts` — ゲートの中身(**純ロジック**。Node でテストできる)。取得先の許可リスト(https の race / db / nar.netkeiba.com だけ)・直列化(同時に1本。プロミスの連鎖)・最小間隔 2 秒(最後の開始時刻を `ctx.storage.kv` に永続化)・サーキットブレーカー(400/403/429 が2回連続で30分、すべての取得を接続せずに拒否。手動リセットなし)・待ち行列の上限(8)。**POST(`postRaw`。Issue #181。重賞の過去10年傾向の API だけ)**: 許可リスト(race / nar.netkeiba.com の `/race_api/`・本文の形・Referer と Origin の値まで固定)に合うものだけを通し、順番待ち(直列化・最小間隔・待ち行列の上限)は GET と同じ連鎖に入れる。ブレーカーは別系統で、**POST が拒否(400/403/429)されたら1回で、POST だけを30分止める**(`postBlockedUntil`。GET は止まらず、POST の結果は GET の連続回数を変えない)。GET のブレーカーが開いている間は POST も止まる
- `src/socket-fetch.ts` / `src/http1.ts` — ソケットで HTTP/1.1 を話す取得クライアント(`connect` を注入。送るヘッダは固定の4つ + `Host` + `Connection: close`(POST は、これに `Content-Type`・`X-Requested-With`・`Referer`・`Origin` と、`Connection: close` の後ろの `Content-Length`)、圧縮は要求しない、再試行・リダイレクト追従なし、サイズ上限 2 MiB・タイムアウト 20 秒)。調査(`spikes/cloudflare/`・`scripts/cloudflare-spike/`)の実装を本番用に作り直したもので、調査のコードは参照しない(調査のコードは Issue #290 で削除済み。コミット 668a7c5 に残る。記録は `docs/investigations/cloudflare-spike/`)
- `src/gate-fetch.ts` — ゲートの `fetchRaw`(RPC)を core の `HttpClient` の fetch 注入口へ繋ぐ(`createGateHttpClient`: 間隔 0・再試行 0。間隔制御はゲートだけが行う)。**Worker の `fetch` で netkeiba を取る経路は持ち込まない**(#160。CloudFront から HTTP 400 になる)
- `src/netkeiba-check.ts` / `src/page.ts` — 確認用エンドポイント `GET /api/netkeiba/check` の処理(race_id の検証・出馬表の取得とパース。`type=grade-winner` では POST を1本試して過去回の数を返す〈Issue #181〉)と、`/check` の確認フォーム(Issue #184 で `/` から移した。使い方は下の「確認ページの使い方」)
- `src/jra-check.ts` — 確認口 `GET /api/jra/check`(**管理者専用**。Issue #488〈#477-A1〉)の処理。Worker のグローバルの `fetch`(UA などのヘッダは付けない)で JRA の `GET https://www.jra.go.jp/keiba/baba/_data_cushion.html` と `POST https://www.jra.go.jp/JRADB/accessJ.html` を**開いたときだけ**1 回ずつ取り(間 1.5 秒以上・リダイレクトは追わない・タイムアウト 10 秒・本文は 256KB まで)、状態・本文の大きさ・Content-Type・Shift_JIS で読んだ中身の要約(場名・`kaisai_info` の件数と `jyoname`・`kaisai_ymd`)・期待した形が見えたか(`ok`)を返す。本文・ヘッダ全体は返さない。クエリは受け付けない。cron・DO からは呼ばない。
- `src/jra-http.ts` / `src/jra-baba-parse.ts` / `src/jra-baba-fetch.ts` — 馬場の取得(Issue #478〈#477-B〉。下の「馬場の取得」)。`jra-http.ts` は JRA のページを素の `fetch` で 1 本取る部品(URL・1.5 秒の間隔・10 秒・256KB・リダイレクト非追従・Shift_JIS の読み。#488 の `jra-check.ts` と共有)、`jra-baba-parse.ts` は読み取りの純関数(クッション値・含水率・開催情報・コースの情報のページ → 当日の場ごとの値)、`jra-baba-fetch.ts` は取る順と一部失敗の扱い(日単位の DO の馬場の段階が使う取得口。cron・handler からは呼ばない)
- `migrations/` — D1 の migration(#171)。`0001_init.sql` は exe の最終スキーマのダンプ(**凍結。書き換えない**。#197 までは生成物だった。下の「D1(分析履歴)」参照)、`0002_d1.sql` は D1 専用の追加分(`analyses.detail_key`・索引2つ)、`0003_r2_ops.sql` は R2 の操作回数のカウンタの表(#173)、`0004_settings.sql` は設定の表(#178)、`0005_llm_note.sql` は `analyses.llm_note`(LLM が使われなかった・一部しか使われなかった理由の固定文言。Issue #194)、`0006_horse_items.sql` は `analysis_horses.highlights_json`・`concerns_json`(馬ごとの強調材料・懸念事項。exe の列と同じ。Issue #197)、`0007_llm_calls.sql` は `analyses.llm_calls_json`(LLM を呼んだ1回ごとの記録。cloud 専用。Issue #197 段2)、`0008_migration_import.sql` は `analyses.exe_analysis_id`(exe の分析 id。移行の冪等性の鍵)と一覧を分析日時の順にする索引(Issue #216)、`0014_horse_runs.sql` は各馬の戦績の蓄積の表 `horse_runs`・`horse_run_saves`(cloud 専用。事前分析の計算ステップが貯める。診断は `GET /api/horse-runs`。Issue #256 段階A。0009〜0013 は上の各節・`docs/current-spec.md` を参照)。詳細は下の「D1(分析履歴)」・「分析履歴ストア」
- `src/d1-health.ts` — `GET /api/health` の D1 の疎通確認(`D1_HEALTH_SQL`。`analyses` の `detail_key`・`llm_note`・`llm_calls_json` と、馬の `highlights_json`・`concerns_json`〈スカラーの副問い合わせ〉を読む。表 race_backfill〈migration 0035。#604〉も読む。migration 0002・0005・0006・0007 ほかの適用と binding を1回の読み取りで確かめる。#197)
- `smoke-worker.ts` / `smoke-modules.d.ts` — **ローカル smoke 専用**のエントリ(偽ソケット。本番の `main` ではない)
- `src/undici-stub.ts` — core の `http-client.ts` が動的に import する `undici` の差し替え(バンドルに巨大な undici を入れない)
- **core(`packages/core`)は相対 import で取り込む**(workspace の外のため `@keiba/core` は解決できない。バレルは使わず `scraper/*.js` を個別に import する)。core の依存(cheerio・iconv-lite・`@anthropic-ai/sdk`〈Issue #193〉)は `packages/core/node_modules` が CI に無いので、**`wrangler.toml` の `[alias]`・`tsconfig.json` の `paths`・`vitest.config.ts` の `alias` の3か所**でこのディレクトリの `node_modules` へ向ける(`scripts/test/cloud-config-guard.test.ts` が3か所の対応を固定)。**core のサブパス(`@keiba/core/pipeline`・`@keiba/core/llm` など)は `[alias]` に1行ずつ**(wrangler の alias は完全一致)。
  ★ローカルには `packages/core/node_modules` があるので、`tsconfig.json` の `paths`(型検査)か `wrangler.toml` の `[alias]`(バンドル。core を Worker から import した時点で効く)を書き忘れても、ローカルでは通り、**CI だけが落ちる**(実測: `packages/core/node_modules` の無い配置で、`paths` を外すと tsc が TS2307、`[alias]` を外すと wrangler の dry-run が `Could not resolve`)。vitest の `alias` は、無くても通ったが(Vite の解決が `cloud/node_modules` へ辿り着く)、解決の挙動に依存しないよう明示している。変更したら、`packages/core/node_modules` を持たない配置(リポジトリから `node_modules`・`.git` を除いたコピー)で `pnpm install --ignore-workspace --frozen-lockfile` から確かめる
- `src/route-policy.ts` — **ルート × 役割の表**(Issue #238)。閲覧者に開くルートはここに列挙したものだけで、表に無い組み合わせは管理者専用に倒れる(フェイルクローズ)。`handler.ts` が認証の直後に 1 回だけ適用する
- 認証に失敗したとき、設定が欠けているときは、理由を含まない固定の 403(`forbidden`)を返す(フェイルクローズ)。理由コードと経路名と役割だけをログに出す(メールは出さない)

## コマンド(cloud/ で)
```
pnpm install --ignore-workspace --frozen-lockfile   # cloud/pnpm-workspace.yaml(空のワークスペース)は Dependabot が cloud/ の lockfile を更新するための目印。この install の動作は変わらない(Issue #324)
pnpm run typecheck
pnpm test
pnpm run deploy:dry   # デプロイせずバンドルと設定を確かめる
pnpm run smoke        # wrangler dev(workerd)で 403 / 200 の配線を確かめる。終了時にプロセスを止める
pnpm exec wrangler d1 migrations apply DB --local   # D1 の migration をローカルに適用(CI の check ジョブも実行する)
```

## デプロイ
`.github/workflows/deploy-cloud.yml`。許可した作業ブランチの上で、承認印 `[PUBLISH-APPROVED]` 付きの push(「レビュー継続中」を含まない)
または手動実行のときだけ、`check`(型検査・テスト・dry-run・D1 の migration のローカル適用)と `smoke`(ローカルスモーク)の**両方が通った後**に本番へ出す(check と smoke は並列に走り、deploy は両方を待つ。Issue #288)。

## D1(分析履歴。Issue #171〈#169-a〉)
クラウド版の分析履歴の保存先。**この Issue は土台だけ**(migration・binding・CI・health)で、保存・読み取りのロジック(`D1AnalysisStore`)と R2 は #174・#175(旧 #172)、R2 の操作回数の安全柵は #173。
- **binding**: `wrangler.toml` の `[[d1_databases]]`。binding 名 `DB`・database_name `keiba-cloud-db`。`database_id` は公開してよい値(ダッシュボードで作成した D1 の ID。リポジトリに書いてある)。
  **`remote = true` は付けない**(ローカルのテスト・開発が本番の D1 に繋がる。`scripts/test/cloud-config-guard.test.ts` が検査)。
- **migration**(`cloud/migrations/`)は**追加のみ**(DROP・DELETE・UPDATE・TRUNCATE・REPLACE・ALTER の DROP/RENAME を含まない。静的ガードがある)。
  本番では、デプロイの前に反映される(適用からデプロイまでの間は旧 Worker が新しい表で動くため)。
  - **0001 は凍結した**(Issue #197)。以前は exe の `new AnalysisStore()` 後の `sqlite_master` のダンプ(8表と `idx_analyses_race`)を生成していたが、exe の `analysis_horses` に列を足すと、
    生成物の 0001 にも同じ列が入り、後から足す 0006 の `ALTER` と重複して `duplicate column name` になる。適用済みの 0001 を書き換えても本番の D1 には効かない。
    `pnpm tsx scripts/gen-cloud-d1-migration.ts --check` は、コミット済みの 0001 が凍結したハッシュ(SHA-256。CRLF は LF にそろえて計算)と一致するかだけを確かめる(書き出しはしない)。
    **exe のスキーマ(`analysis-store.ts`)に列・表を足したら、新しい migration(0007 以降)を手で足す**。exe と D1 の構造の一致(「0001〜最新の構造 = exe の最終スキーマ + 宣言した追加分」)と、0001 の凍結は
    `scripts/test/cloud-d1-schema.test.ts`(ルートの `pnpm test`)が固定している。**exe と同じ列を後から足す migration(0006)は、`D1_EXTRA_COLUMNS`(D1 専用の追加分の宣言)には書かない**(書くと二重に数えて不一致になる)。
  - 後から足すときは新しいファイル(番号は連続)にする(適用済みのファイルを書き換えない)。
  - **exe と cloud は `analysis-store-codec.ts` を共有している**: codec の INSERT が指す列は、本番の D1 に migration を適用してから使う(デプロイの前に migration を反映するのはこのため。`deploy-cloud.yml`)。
- **RaceDay(DO の SQLite)の表にスキーマ変更の仕組みは無い**: `CREATE TABLE IF NOT EXISTS` だけで作る(`src/race-day-core.ts` のコンストラクタ)。本番の RaceDay は未デプロイなので、今は列を足してよい。**最初の本番デプロイのあとに列を足すときは `ALTER TABLE ... ADD COLUMN` が要る**(D1 の migration とは別。足さないと、作成済みの表に列が無く INSERT/SELECT が落ちる)。
- **ローカルでの適用**: `pnpm exec wrangler d1 migrations apply DB --local`(資格情報なしで動く。再実行しても何も起きない)。`pnpm run smoke` は、起動の前に一時の保存先へ同じ migration を適用する。
- **テスト**(`test/d1-schema.integration.test.ts`): 実コマンドで migration を適用したローカル(workerd)の D1 を `getPlatformProxy` で開き、外部キーと索引(`EXPLAIN QUERY PLAN`)を確かめる。
  ★**同じ SQL の文字列で `EXPLAIN QUERY PLAN` を繰り返すと、索引を DROP した後も古い実行計画が返る**(ローカルの D1 で実測)ので、テストは毎回文字列を変えている。
  ローカルの D1 は「1回の呼び出しで 50 クエリ」の制限を**強制しない**(bind 変数 100 個の制限は強制する)。本番の D1 とは別ビルドの SQLite でありうるので、`/api/health`(下)と最初の本番の実保存(#164 以降)で本番の挙動を確かめる。
- **`GET /api/health`**: `{ ok, durableObject: { sqlite }, d1: { ok }, secrets: { anthropic, discord, appBaseUrl } }`。DO と D1 は独立に確認し、どちらかが駄目なら 503(理由・例外の文面は返さない)。`secrets.anthropic` は、Worker の secret `ANTHROPIC_API_KEY` が**登録されているか**(空白だけは未登録)の boolean だけで、**値・長さ・一部は返さない**。`ok` の判定には含めない(キーが無くても、分析は LLM なしで動く)。`secrets.discord`(Issue #205)は、Worker の secret `DISCORD_WEBHOOK_URL` が**通知に使える形(Discord の Webhook の URL)で登録されているか**の boolean だけ(値・長さ・一部は返さない。`false` は「未登録」か「形式が不正」。`ok` には含めない)。`secrets.appBaseUrl`(Issue #230)は、Worker の secret `APP_BASE_URL` が**通知のリンクに使える形(https のオリジン)で登録されているか**の boolean だけ(値・長さ・一部は返さない。`false` は「未登録」か「形式が不正」。`ok` には含めない)。**デプロイ後の実機確認**: Access でログインしたブラウザで `/api/health` を開き、`d1.ok` が `true` であること(キーを登録したあとは `secrets.anthropic` も `true`)
  (`false` なら、migration が本番の D1 に適用されていないか、binding が繋がっていない。ワークフローのログの「D1 の migration を本番に適用」を見る)。
- **容量の見積もり**: `pnpm tsx scripts/measure-d1-size.ts`(結果と N は `docs/current-spec.md` の「クラウド版の D1 の容量の見積もり」)。

### D1 の作成(ユーザー作業。済み)
ダッシュボードで **D1 SQL database** を開き、**Create Database** → 名前 `keiba-cloud-db` → Create(公式の Get started の手順)。ロケーションヒントは指定しない方針(決定 2026-10-06)。
**database_id(UUID)の見つけ方は、公式ドキュメントでダッシュボード上の場所を確認できなかった(未確認)**。ID が wrangler.toml に入るまでは、仮の値(ゼロ UUID)で開発・テストし、**承認印付きの push をしない**(deploy ジョブが仮の値で失敗する)。

### デプロイ時の D1 のステップと、ステータスコードの読み方
`deploy` ジョブは、`wrangler deploy` の前に次の順で実行する(`.github/workflows/deploy-cloud.yml`)。
1. **database_id が仮の値でないことを確認**(リポジトリの `cloud/wrangler.toml` を見るだけ。ゼロ UUID・UUID の形でない値・行が無い場合は失敗)
2. **D1 の権限を確認**: D1 の取得 API(`GET /accounts/{account_id}/d1/database/{database_id}`)のステータスコードだけで判定する(**応答の本文・トークン・アカウント ID はログに出さない**)。
3. **D1 の migration を本番に適用**: `wrangler d1 migrations apply DB --remote`。適用済みなら何もしない。失敗したらデプロイしない。

権限確認のステータスコード:
| HTTP | 意味 | 対処 |
|---|---|---|
| 200 | D1 を読めた | なし |
| 401・403 | 権限不足(トークンが D1 を読めない) | API トークンに **D1 の編集権限**を付ける(公式の D1 取得 API のページに必要な権限として「D1 Read」か「D1 Write」とある。ダッシュボードでの表示名は未確認) |
| 404 | その database_id の D1 が無い | `cloud/wrangler.toml` の `database_id` と、作成した D1 を確かめる(別アカウントの ID・作り直した後の古い ID など) |
| それ以外(500 台・000〈接続できない〉など) | 確認できない | ネットワークか Cloudflare 側の一時的な問題のことがある。再実行する |

`wrangler d1 migrations apply --remote` に必要な権限は、公式の wrangler コマンドのドキュメントに書かれていない(未確認)。上の D1 の編集権限で足りるはずだが、最初の本番の適用の結果で確かめる(足りなければ、ここに追記する)。
R2 の権限確認と binding は、次の「R2(分析の詳細オブジェクト)」。

## R2(分析の詳細オブジェクト。Issue #174〈#172-a〉)
大きな列(`race_snapshot_json`・`raw_response`・馬ごとの `contributions`)の置き場(方式 A。理由と容量の見積もりは #169・`docs/current-spec.md`)。
**この Issue は binding と権限確認だけ**で、R2 を使うコード(保存・読み出し)は #175(下の「分析履歴ストア」)、操作回数の安全柵は #173。health には R2 の疎通確認を足さない(足すと操作回数が増えるため)。
- **binding**: `wrangler.toml` の `[[r2_buckets]]`。binding 名 `ANALYSIS_DETAIL`・bucket_name `keiba-cloud-r2`(ユーザーがダッシュボードで作成済み。ロケーションはアジア太平洋)。
  **`remote = true`・`preview_bucket_name`・`jurisdiction` は付けない**(ローカルのテスト・開発が本番のバケットに繋がる。`scripts/test/cloud-config-guard.test.ts` が検査)。
- **ローカル**: `wrangler dev --local`・`getPlatformProxy` で、R2 はローカルのシミュレータで動く(資格情報は不要。`test/r2-binding.integration.test.ts` が put・get・上書き・存在しないキー〈null〉・バイト列の往復を確かめる)。
  `pnpm run deploy:dry`(CI の check ジョブも実行する)も資格情報なしで binding を認識する。
- **圧縮(決定 2026-10-06)**: 詳細オブジェクトは `node:zlib` の **level 1** の gzip で置く(#175 で実装)。workerd 上の CPU 時間の実測は `docs/current-spec.md` の「R2 の詳細オブジェクトの圧縮」。再現: `pnpm tsx scripts/measure-worker-cpu.ts`。

## 分析履歴ストア(Issue #175〈#172-b〉)
`src/analysis-repository.ts`(`AnalysisRepository`・`D1AnalysisStore`)と `src/analysis-detail.ts`(R2 の詳細オブジェクトの符号化)。**要約は D1、大きな列は R2**(方式 A)。設計・保存の順序・既知の差分は `docs/current-spec.md` の「分析履歴ストア」と、`analysis-repository.ts` の先頭の説明。
- **コンストラクタは `{ db, bucket }` だけ**(Worker からでも DO からでも使える。R2 は `get`・`put` だけ。LIST・HEAD は型で使えない)。**保存の呼び出し元はまだ無い**(#164)。
- **本番の入口は読み取り専用の `GET /api/analyses?race_id=&kaisai_date=&limit=`**(Access の後ろ。D1 だけ。limit は既定 50・上限 200)。**デプロイ後の実機確認**: Access でログインしたブラウザで開き、`{"ok":true,"analyses":[]}` が返ること
  (保存の経路がまだ無いので、空の一覧が正しい。`503` で `d1-error` なら、migration の適用か binding を `/api/health` で確かめる)。
- **core は相対 import で、バレルや better-sqlite3 を使うモジュールは import しない**(`test/import-guard.test.ts` が推移的に検査。バンドルの実物は `test/bundle-guard.integration.test.ts`)。
- **テスト**: `test/analysis-repository.integration.test.ts`(ローカルの workerd の D1・R2。AC-b2〜b10・一覧・版別の COVERING INDEX など)・`test/analysis-detail.test.ts`(符号化)・`test/rows-written.integration.test.ts`(1回の保存の D1 の書き込み行数。再現手段)。
  ローカルの D1 は「1回の呼び出しで 50 クエリ」を強制しないので、文の数は記録した値で直接 assert している。**batch が他の保存と交錯しない**(`(SELECT max(id) FROM analyses)` の前提)ことは、ローカルの並行テストで確かめたが本番では未検証。最初の本番の実保存で確かめる。

### R2 の操作回数の安全柵(Issue #173〈#169-c〉)
**R2 の月ごとの操作回数を D1 の `r2_ops` に数え、無料枠の 10% に達したら止める**(`src/r2-fence.ts` の純関数と定数。設計・限界は `docs/current-spec.md` の「R2 の操作回数の安全柵」)。
- **Class A(書き込み。PUT)が 10 万回/月に達したら**: R2 に書かず、D1 に要約だけを保存する(`saveAnalysis` が `detail: "skipped"` を返す。PUT 0 回・カウンタは増えない)。
- **Class B(読み出し。GET)が 100 万回/月に達したら**: 詳細の表示だけを拒否する(`getAnalysisDetail` が R2 を引かず `detail: "missing"`。要約・配分は出る)。
- **月は UTC の yyyymm**。`getR2Usage()` で今月の回数・柵の上限・許可の状態を返す(画面〈#165〉・通知〈#166〉への接続は、それぞれの Issue)。
- **migration 0003 が適用済みであることが前提**(保存と詳細の読み出しが今月の行を読む)。CI は migration を `wrangler deploy` の前に適用する。**手元で確かめるとき**は `pnpm exec wrangler d1 migrations apply DB --local`。
- テスト: `test/r2-fence.test.ts`(純関数)・`test/analysis-fence.integration.test.ts`(D1・R2 のローカル。カウンタ・月の境界・閾値の境界・読み出しの柵・best-effort)。

### デプロイ時の R2 のステップと、ステータスコードの読み方
`deploy` ジョブは、D1 の権限確認の次(D1 の migration と `wrangler deploy` の前)に **「R2 の権限を確認」** を実行する(`.github/workflows/deploy-cloud.yml`)。
R2 のバケット取得 API(`GET /accounts/{account_id}/r2/buckets/{bucket_name}`。bucket_name は `wrangler.toml` から読む)の**ステータスコードだけ**で判定する
(**応答の本文・トークン・アカウント ID はログに出さない**)。

| HTTP | 意味 | 対処 |
|---|---|---|
| 200 | バケットを読めた | なし |
| 401・403 | **権限不足、または R2 が有効化されていない**(ステータスコードだけでは区別できない) | (1) アカウントで R2 を有効化したか(ダッシュボードの R2 のページ)。(2) API トークンに R2 の権限(「Workers R2 Storage」の Read か Edit。**この API に必要な権限を、公式ドキュメントで確認できなかった〈未確認〉**。ダッシュボードでの表示名も未確認)を付ける |
| 404 | バケットが見つからない | `wrangler.toml` の `bucket_name` と、作成したバケットの名前を確かめる。**バケットに管轄(jurisdiction。EU など)の指定がある場合も、この確認では見つからない**見込み(公式の API に `cf-r2-jurisdiction` ヘッダがあるため。推測。未確認)。その場合は、binding に `jurisdiction` を足し、この確認ステップも直す必要がある |
| それ以外(500 台・000〈接続できない〉など) | 確認できない | ネットワークか Cloudflare 側の一時的な問題のことがある。再実行する |

**未確認の点(最初の本番の実行の結果で確定する)**:
1. 上の API に必要なトークン権限(公式ドキュメントのページに記載が無かった)。403 が出たら、トークンに R2 の権限を足してから再実行する。足した権限の名前は、ここに追記する。
2. 存在しないバケットが 404 を返すか(ドキュメントに記載が無い)。
3. **`wrangler deploy` が、R2 の binding を持つ Worker のアップロードに、追加の権限を要するか**(権限確認が 200 でも、デプロイの段階で別の理由で失敗する可能性は残る)。
4. 403 の原因が「権限不足」か「R2 の未有効化」か(ユーザーは R2 を有効化済みと申告している。こちらからは未検証)。

## Worker の secret(ユーザーがダッシュボードで登録する。値はリポジトリ・チャットに書かない)
Workers & Pages > 対象の Worker > Settings > Variables and Secrets > Add。**Type は Secret**(vars は次のデプロイで上書きされる)。

| 名前 | 内容 |
|---|---|
| `ACCESS_TEAM_NAME` | Zero Trust のチーム名(`<チーム名>.cloudflareaccess.com` の左側。小文字・数字・ハイフンのみ) |
| `ACCESS_AUD` | Access アプリケーションの AUD タグ |
| `ACCESS_ALLOWED_EMAIL` | **必須**(欠けていれば全拒否)。Issue #238 以降は、サイトに入れる人を決めるものではなく(それは Access のポリシーだけ)、**`ADMIN_USER` が未登録のあいだだけ管理者として扱うアドレス**(1件。移行期間のフォールバック)。`ADMIN_USER` を登録した後は、管理者の判定には使われない(値は残しておく) |
| `ADMIN_USER` | 管理者のメールアドレス(Issue #238。**カンマ区切りで複数可**。大文字小文字・前後の空白は無視)。**登録は任意**: 未登録・空・空白だけなら `ACCESS_ALLOWED_EMAIL` が管理者(移行期間)。登録したら管理者はこのアドレスだけ。登録の手順は、下の「閲覧者と管理者」 |
| `ANTHROPIC_API_KEY` | 発走前の分析の LLM の API キー(Issue #194〈#179-b〉)。**登録は任意**: 未登録なら、LLM を使わず統計のみで保存し、理由「LLM の API キーが未登録のため…」を画面用に D1(`analyses.llm_note`)へ残す(分析は止まらない)。登録の手順は、この表の下の「`ANTHROPIC_API_KEY` の登録」 |
| `DISCORD_WEBHOOK_URL` | 定時の自動実行(#166)の通知(Discord)の Webhook URL(Issue #205〈#166-D〉)。**登録は任意**: 未登録・形式不正なら、通知の仕組み全体が無効(通知の行も材料も積まず、通知のためのアラームも張らない。分析は止まらない)。**Issue #206 で cron が有効になった**ので、登録すれば、次の 21:00(日本時間)の自動実行から Discord に通知が届く。登録の手順は、この表の下の「`DISCORD_WEBHOOK_URL` の登録」 |
| `APP_BASE_URL` | 通知のタイトルのリンク(分析画面)の基点となる、このサイトの URL(Issue #230)。**登録は任意**: 未登録・形式不正なら、通知にリンクが付かないだけ(通知自体は送られる。分析も止まらない)。**https のオリジンだけ**有効(例は `https://<あなたのサイトのホスト名>`。パス・クエリ・`#`・ユーザー名とパスワードを含むものは「形式不正」)。登録の手順は、この表の下の「`APP_BASE_URL` の登録」 |

**次の名前の secret は登録しない**(`ANTHROPIC_API_KEY` 以外の `ANTHROPIC_*` は、どれも登録しない)。`@anthropic-ai/sdk` 1.2.0(0.135.0 と読む名前は同じ。PR #500 で新旧を比べた)は、クライアントの生成時に環境変数(`process.env`)から次の名前を読み、`nodejs_compat` では secret が `process.env` に入りうる。コードで止めているのは宛先(`ANTHROPIC_BASE_URL`。Issue #304)だけで、他の名前はコードで止めていない。登録しない限り無害だが、登録すると次のようになる:
- `ANTHROPIC_BASE_URL`: **登録しても効かない**。コードが Anthropic の宛先を `https://api.anthropic.com` に固定している(Issue #304。固定しないと、API キーが別のホストへ送られる)。
- `ANTHROPIC_CUSTOM_HEADERS`: 改行区切りの `名前: 値` が、**すべてのリクエストの任意のヘッダとして付く**(任意ヘッダの注入)。
- `ANTHROPIC_LOG`: `debug` にすると、リクエストの詳細が Worker のログに出る。認証のヘッダは `***` に伏せられるが、リクエストの本文(分析のプロンプト)は伏せられない。
- `ANTHROPIC_AUTH_TOKEN`: 0.135.0 までは `Authorization: Bearer <値>` のヘッダが `x-api-key` に加えて付き、別の資格情報が送られた。1.0.0 以降はコードが `apiKey` を渡すので環境変数は読まれず、認証のヘッダは `Authorization: Bearer <apiKey>` の 1 本だけが送られる(PR #500 で、偽 fetch に新旧の SDK を向けて実測した)。登録しても効かないが、登録しない方針は変えない。
- OpenTelemetry の 4 つ(0.134.0 で増えた。Issue #465): `ANTHROPIC_OPEN_TELEMETRY`・`ANTHROPIC_OPEN_TELEMETRY_PROPAGATION`・`ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE`・`ANTHROPIC_OPEN_TELEMETRY_TRACES_MAX_CONTENT_BYTES`。
  **いまは登録しても効かない**: global の tracer provider が登録されていない(cloud・core のどちらにも無く、workerd にも OTel の実装は無い)ので、SDK は span を作らない。ただし将来 provider を足すと効き始める:
  最初の 2 つは、既定が有効で、`false` にすると tracing・trace context の送出が止まる。`..._TRACES_CONTENT_MODE=content` にすると、span にリクエスト・応答の本文(分析のプロンプトを含む)が載る(既定は `metadata_only`)。`..._TRACES_MAX_CONTENT_BYTES` は、1 つの span が載せる本文の上限(バイト。既定 750000。10 進の数字だけ有効)。コードは `openTelemetry` のオプションを渡していないので、環境変数が効く。

(根拠: SDK の `client.js` と `internal/tracing.js`〈`optionFromEnv`〉の `readEnv(...)` の呼び出し。SDK を更新したら、`grep -rhoE "readEnv\)?\('[A-Z_]+'\)" cloud/node_modules/@anthropic-ai/sdk --include=*.js` で、読む名前が増えていないか確かめる。`ANTHROPIC_PROFILE` 系の資格情報の名前は、`apiKey` が無いときだけ効くので、キーを渡すときには効かない。)

未設定の間は、Worker が全リクエストに 403 を返す(これが正しい動作。`ADMIN_USER` を除く 3 つのどれかが欠けている場合)。

### `ANTHROPIC_API_KEY` の登録(発走前の分析の LLM。ユーザーが自分で行う)
- **キーの値は、チャット・Issue・コミット・リポジトリのどこにも貼らない**(貼らせる手順は無い。下の2つの方法は、どちらもキーをユーザー自身の画面・端末で入力する)。Claude や CI に渡す必要は無い。
- **使うキー**: Claude Console で、**費用の上限(spend limit)を設定したワークスペースのキー**を使う。アプリ側には費用の上限も ON/OFF の設定も無く、上限はワークスペースの spend limit だけが担う(上限に達して API がエラーを返しても、分析は止まらず、LLM なし〈prior のまま〉で保存して理由を残す)。**キーがどのワークスペースのものかは、Console で確かめる**(こちらからは確認できない)。
- **方法1: ダッシュボード**: Workers & Pages > 対象の Worker(`keiba-cloud`)> 設定 > 変数とシークレット > 追加。**名前は `ANTHROPIC_API_KEY`**、**種類は「シークレット」**(「テキスト」にすると次のデプロイで上書きされる)、値の欄にキーを入力して保存・デプロイする。
- **方法2: wrangler**: ユーザーが自分の端末で、`cloud/` に移って `pnpm exec wrangler secret put ANTHROPIC_API_KEY` を実行し、**対話の入力欄**にキーを入力する(コマンドの引数や環境変数にキーを書かない)。
- **前後の空白・末尾の改行**: 貼り付けで付いても、Worker が取り除いて使う(SDK の `Headers` も空白を正規化するので、送られるヘッダは同じ。workerd〈`wrangler dev --local`〉で実測)。空白だけの値は「未登録」と同じ扱い。
- **確認**: Access でログインしたブラウザで `/api/health` を開き、`secrets.anthropic` が `true` になっていること(値は表示されない)。**secret は `wrangler deploy` で消えない**。登録・更新・削除すると、Worker に新しいデプロイが作られ、次に DO が起きたとき(次の分析)から反映される。
- **GitHub Actions の「Secrets の存在を確認」とは別物**: ワークフローが確認するのは GitHub の Secrets(`CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID`)だけで、Worker の secret は CI から見えない・触らない。
- **削除**(LLM を止めたいとき): ダッシュボードで `ANTHROPIC_API_KEY` を削除する(または `wrangler secret delete ANTHROPIC_API_KEY`)。以後の発走前の分析は、LLM なしで保存される(理由は「API キーが未登録」)。

### `DISCORD_WEBHOOK_URL` の登録(通知の Webhook。ユーザーが自分で行う)
- **Webhook の URL は、チャット・Issue・コミット・リポジトリのどこにも貼らない**(貼らせる手順は無い。URL にはトークンが含まれ、知っていれば誰でもそのチャンネルに投稿できる)。Claude や CI に渡す必要は無い。下の2つの方法は、どちらも URL をユーザー自身の画面・端末で入力する。
- **Webhook の作り方**: Discord の対象チャンネルの設定 > 連携サービス > ウェブフック > 新しいウェブフック > URL をコピー(コピーしたものは、下の入力欄にだけ貼る)。
- **方法1: ダッシュボード**: Workers & Pages > 対象の Worker(`keiba-cloud`)> 設定 > 変数とシークレット > 追加。**名前は `DISCORD_WEBHOOK_URL`**、**種類は「シークレット」**(「テキスト」にすると次のデプロイで上書きされる)、値の欄に URL を入力して保存・デプロイする。
- **方法2: wrangler**: ユーザーが自分の端末で、`cloud/` に移って `pnpm exec wrangler secret put DISCORD_WEBHOOK_URL` を実行し、**対話の入力欄**に URL を入力する(コマンドの引数や環境変数に URL を書かない)。
- **形式**: ホストが `discord.com` か `discordapp.com` と**完全に一致**し、パスが `/api/webhooks/` で始まる `https` の URL だけが有効(Issue #301。前方一致をやめた)。`ptb.discord.com` などのサブドメイン、`user:pass@` の認証情報つき、ポート番号つきの URL は無効(それ以外は「形式不正」で、通知は送られない)。前後の空白・末尾の改行(貼り付けで付く)は、Worker が取り除いて使う。空白だけの値は「未登録」と同じ扱い。
- **確認**: Access でログインしたブラウザで `/api/health` を開き、`secrets.discord` が `true` になっていること(値は表示されない)。**`false` は「未登録」か「形式が不正」のどちらか**(区別は返さない)。**secret は `wrangler deploy` で消えない**。登録・更新・削除すると、Worker に新しいデプロイが作られ、次に DO が起きたときから反映される。
- **反映のされ方**: 登録した**あと**に完了した発走前の分析から通知される(登録前に完了したレースは通知しない)。通知は、発走前の分析の結果(狙い目あり・なし・LLM なしの理由つき。**印の付いた馬の一覧と買い目〈配分〉も載る**: Issue #230。買い目は金額の大きい順で、収まらない分は「…ほか N 件」。配分が未設定のときは、その旨の一文)・失敗(赤)・手動の分析があって自動を見送ったとき(灰色)と、事前分析のまとめ(1日に1回)。**手動の分析では通知しない**。送信が失敗しても自動では再送しない(分析は失敗にならない)。
- **削除**(通知を止めたいとき): ダッシュボードで `DISCORD_WEBHOOK_URL` を削除する(または `wrangler secret delete DISCORD_WEBHOOK_URL`)。Webhook を Discord 側で削除・再作成したときも、古い URL は 404 で失敗する(通知は failed になるだけ)ので、新しい URL に更新する。
- **GitHub Actions の「Secrets の存在を確認」とは別物**: 上の `ANTHROPIC_API_KEY` と同じ(Worker の secret は CI から見えない・触らない)。

### 馬場の取得(JRA のページから。Issue #478〈#477-B〉)と、旧 secret `BABA_API_URL` の削除(ユーザーが自分で行う)
- **何のために使うか**: JRA の開催日(中央の計画の行がある日)の朝に、Worker が JRA のページを**順に取得**し、計測日が当日の競馬場の値(クッション値・芝とダートの含水率とゴール前/4 コーナーの状態・全体の馬場状態・使用コース・芝丈・芝の状態の文章・当日雨量)を D1 の `baba_conditions` に貯める(Issue #294。#478 で取得先を外部の API から JRA のページに替えた)。分析・画面での使い方は #295(保存の形とプロンプトへの渡し方は #294 のまま)。**secret は要らない**(Worker の素の `fetch` で JRA に届く。#488 で確認済み)。
- **取る順**(開催日の **09:00 JST から 10 分おきに 12:00 まで**〈最大 19 枠。10/31 の実測で 10 分おきに改めた(#480)〉、当日の値がそろうまで取り直す。1 回の試みの中で、1 本ずつ。本のあいだは 1.5 秒以上): ① クッション値 `GET /keiba/baba/_data_cushion.html` → ② 含水率 `GET /keiba/baba/_data_moist.html` → ③ 公式の馬場状態 `POST /JRADB/accessJ.html` → ④ コースの情報 `GET /keiba/baba/index.html`、続けて `index2.html`・`index3.html`(index.html の場の切り替えタブの数だけ。最大 3 本)。最大 6 本(開催が 3 場のとき。2 場なら 5 本、1 場なら 4 本)。**①②のどちらにも当日の値が無ければ、③④には出ない**。各 1 回・再試行なし・リダイレクトは追わない・タイムアウト 10 秒(本文の読み出しも含む)・本文は 256KB まで・UA などのヘッダは付けない。起床 1 回あたり、当日の値が無ければ 2 本で 10 秒強、あれば最大 6 本で最悪 67.5 秒(1 本 10 秒 × 6 + 待ち 1.5 秒 × 5)。19 枠で最大 114 本だが、通常はずっと少ない。
- **当日の値だけ**: ページの計測の時刻(`10月25日（日曜）7時00分`)は年が無いので、取得日(JST)から年を補い曜日で検算する。クッション値と含水率は計測の時刻が違う(含水率 5:30、クッション値 7:00 など)ので、場ごと・**日付で**突き合わせる。どちらか片方でも当日の値があればその場を保存する(もう一方の項目は NULL)。計測日時(`measured_at`)はクッション値の時刻(無ければ含水率の時刻)。
- **芝・ダートの全体の状態**(`turf_condition`・`dirt_condition`)は、公式の発表(③の `ba_s`・`ba_d`)を使う。ゴール前/4 コーナーの状態は、含水率の欄の `data-condition`(`hard`=良・`wet`=稍重・`soft`=重)から決める。③が取れなければ全体の状態は NULL(ほかは保存する)。
- **一部の失敗は、取れたものだけで保存する**。各ページの結果は `baba_conditions.raw_json` の `sources`(`cushion`・`moist`・`access`・`course`。`ok`・`skipped`・`shape-mismatch`・`timeout`・`network`・`redirect`・`too-large`・`http-<status>`)に固定の語だけで残る(HTML・例外の文面は残さない)。
- **取り直しと「そろった」**(Issue #480): 場ごとに、クッション値と含水率の**どちらにも**当日の値があるとき「そろった」。その日の全部の場(計画の中央の行の場コード。取れなければページに載っている場)がそろったら、以後の枠は動かない。そろわない間は、次の枠(10 分後)で取り直す。片方だけの場も先に保存し、後の回で欠けが埋まるときだけ、その行の NULL の列を補う(既に入っている値は変えない)。起床が遅れたら、いまの時刻の枠を 1 回だけ取る(飛ばした枠は埋めない)。12:10 以降は動かない。
- **Worker の側の保証**: 取得の**前に**「その枠を試みた」を D1(`baba_fetch_attempts`。開催日 × 枠が主キー)と DO の両方に書き、取得の結果が何であっても**同じ枠で再試行しない**(次の枠が取り直し)。DO の再起動・アラームの重複・再計画(23 時の救済)でも、同じ枠の 2 回目は出ない。
- **止めたいとき**: secret のような止める手段は**無い**(常時有効)。止めるにはコードの変更(`race-day-do.ts` の `fetchBaba` の配線を外す)が要る。
- **確認**: 結果は D1 の `baba_fetch_attempts`(開催日 × 枠ごとに 1 行。`complete` が 1 なら、その回でその日の分がそろった。`venues_saved` はその回で保存した競馬場の数)、`baba_fetches`(その日の要約。開催日ごとに 1 行。`result` が `ok` なら 1 場以上保存。`venues_saved` が保存した競馬場の数、`venues_dropped` が捨てた数。`api_fetched_at` はクッション値のページを取得できた時刻)と `baba_conditions` で見る。**管理者は `GET /api/baba-fetch[?kaisai_date=YYYYMMDD]` で、直近の取得の結果(分類・時刻・保存数・保存した競馬場・捨てた理由と計測日時の文字列。枠ごとの記録は `attempts`)を見られる**(Issue #360・#480)。**到達の確認だけなら、管理者が `GET /api/jra/check` を開く**(#488。①と③を 1 回ずつ取り、要約だけを返す)。
- **失敗したら `baba_fetch_attempts.result` を見る**(その枠は取り直さない。次の枠が取り直し。`baba_fetches.result` は、一度 `ok` になった日は後の枠の失敗で変えない)。`result` の意味: `ok` / `no-today-venues`(ページは読めたが当日の計測が無い。値の掲載が枠の時刻より遅いとき。載るまで次の枠で取り直す) / `shape-mismatch`(ページの形が想定と違う。クッション値で全場の計測が読めない・含水率で値が 1 つも読めない場合も、これとして残す) / `timeout`(10 秒) / `network` / `too-large`(本文が 256KB 超) / `redirect`(3xx。追わない) / `http-<status>` / `other` / `claim-failed`(その枠の D1 の試みの記録に 3 回失敗。JRA には送っていない)。旧版(外部の API の時代)の行には `not-json`・`stale` も残る。`result` が NULL なら、試みたが結果を記録できなかった(クラッシュ・保存の失敗)。例外の文面・URL・応答の本文は D1 にもログにも残さない。クッション値と含水率が両方失敗したときは、クッション値の失敗の語が入る。
- **旧 secret `BABA_API_URL` の削除(ユーザーが行う。外部の API の取得口は #478 で外した)**: コードはもうこの値を読まない(残っていても害は無いが、使わない秘匿情報を残さないために削除する)。**ダッシュボード**: Workers & Pages > 対象の Worker(`keiba-cloud`)> 設定 > 変数とシークレット > `BABA_API_URL` を削除してデプロイする。または **wrangler**: ユーザーが自分の端末で、`cloud/` に移って `pnpm exec wrangler secret delete BABA_API_URL` を実行する。削除は #478 のデプロイの後でも前でもよい(前に消すと、旧 Worker の取得が止まるだけ)。値は消すだけで、どこにも書かない。

### `APP_BASE_URL` の登録(通知のリンクの基点。ユーザーが自分で行う)
- **サイトの URL は、チャット・Issue・コミット・リポジトリのどこにも書かない**(公開リポジトリのため。下の2つの方法は、どちらも URL をユーザー自身の画面・端末で入力する)。Claude や CI に渡す必要は無い。
- **何のために使うか**: Discord の「発走前の分析」の通知のタイトルが、その分析の画面へのリンクになる(`<サイトの URL>/#date=…&venue=…&race=…&analysis=…`)。印の付いた馬の一覧と買い目(配分)は通知に載るが、詳しい根拠(LLM の根拠・強調材料・懸念事項・全馬の数値)は、リンク先の画面で見る。
- **入れる値**: このサイトを開くときの URL の、**オリジン**(`https://` から、ホスト名まで。ポートがあれば含む)。例は `https://<あなたのサイトのホスト名>`。末尾の `/`、前後の空白・改行(貼り付けで付く)は Worker が取り除く。`http://`、パス(`/app` など)、クエリ(`?…`)、`#…`、ユーザー名とパスワード(`https://user:pass@…`)を含むものは**形式不正**で、リンクは付かない。
- **方法1: ダッシュボード**: Workers & Pages > 対象の Worker(`keiba-cloud`)> 設定 > 変数とシークレット > 追加。**名前は `APP_BASE_URL`**、**種類は「シークレット」**(「テキスト」にすると次のデプロイで上書きされる)、値の欄に URL を入力して保存・デプロイする。
- **方法2: wrangler**: ユーザーが自分の端末で、`cloud/` に移って `pnpm exec wrangler secret put APP_BASE_URL` を実行し、**対話の入力欄**に URL を入力する(コマンドの引数や環境変数に URL を書かない)。
- **確認**: Access でログインしたブラウザで `/api/health` を開き、`secrets.appBaseUrl` が `true` になっていること(値は表示されない)。**`false` は「未登録」か「形式が不正」のどちらか**(区別は返さない。形式が不正なときは、DO の起動時に警告が1行出る。値は出さない)。**secret は `wrangler deploy` で消えない**。登録・更新・削除すると、Worker に新しいデプロイが作られ、次に DO が起きたときから反映される。
- **反映のされ方**: リンクは**送信の直前**に付ける(通知の材料には URL を保存しない)。そのため、登録した**あと**に送られる通知には、登録前に作られた(まだ送っていない)通知にもリンクが付く。**すでに送った通知は変わらない**。リンクが付くのは発走前の分析の通知だけ(失敗・手動の分析で見送り・事前分析のまとめには付かない)。サイトを開くときは Cloudflare Access のログインが要る(リンクを知っていても、Access のポリシーに登録されたアドレス以外は開けない)。
- **削除**(リンクを付けたくないとき): ダッシュボードで `APP_BASE_URL` を削除する(または `wrangler secret delete APP_BASE_URL`)。以後の通知は、リンクなしで送られる。
- **GitHub Actions の「Secrets の存在を確認」とは別物**: 上の `ANTHROPIC_API_KEY` と同じ(Worker の secret は CI から見えない・触らない)。

## 閲覧者と管理者(Issue #238。**Access のポリシーに入れた人は、閲覧者としてサイトを見られる**)

### 仕組み
- **誰がログインできるかは、Cloudflare Access のポリシーだけで決まる。** Worker は、Access の JWT の検証(署名・チーム・AUD・期限)に通ったアカウントを**すべて閲覧者として受け入れる**(閲覧者の一覧は Worker に持たない)。
- **管理者は secret `ADMIN_USER` に載ったアドレスだけ**(カンマ区切りで複数可)。`ADMIN_USER` が**未登録・空・空白だけ**のあいだは、`ACCESS_ALLOWED_EMAIL` を管理者として扱う(移行期間。デプロイ直後にオーナーが締め出されないため)。
  `ADMIN_USER` を登録したら、管理者は `ADMIN_USER` のアドレスだけになる。
- **閲覧者は読み取りだけ。** LLM を呼ぶ操作・状態を変える操作・設定は、すべて管理者だけ(サーバーが 403 を返す。画面でボタンを隠すのは補助)。判定できないとき(`ADMIN_USER` の書き間違いなど)は、**管理者ではなく閲覧者に倒れる**。

| 閲覧者にも許す(読み取りだけ) | 管理者だけ |
|---|---|
| `GET /`(画面)・`GET /app.js`<br>アイコン 7 本 `GET|HEAD`(`/favicon.ico`・`/apple-touch-icon.png`・`/icons/…`。Issue #244)<br>`GET /api/races`(一覧)<br>`GET /api/plan`<br>`GET /api/analyses`・`/api/analyses/status`・`/api/analyses/{id}`<br>`GET /api/reports`・`/api/reports/{date}`(日報)<br>`GET /api/verify`(検証。Issue #263。**閲覧者の要求は集計のやり直しを起こさない**) | 設定(`/api/settings`。GET も)・設定画面のプロンプトのプレビュー(`POST /api/settings/prompt-preview`。Issue #396)<br>統計モデル用の書き出し(`/api/export/prior-dataset`。Issue #266)<br>各馬の戦績の蓄積の診断(`GET /api/horse-runs`。Issue #256 段階A。読み取り専用)<br>手動の分析(`POST /api/analyses/run`・一括の `POST /api/analyses/run/bulk`)・日報の手動作成(`POST /api/reports/run`)<br>結果の取り込み(`POST /api/results/import`)・補完の状況(`GET /api/results/backfill`)<br>`/api/health`(設定の有無が見える)・`/check`・`/api/netkeiba/check`・`GET /api/jra/check`(JRA に Worker から届くかの確認。開くたびに JRA へ 2 回出る。Issue #488)<br>**表に無いルートと、表の外の method(HEAD・POST など)** |

- 閲覧者の画面には、「設定」への入口・分析の実行ボタン・日報の作成ボタン・結果の取り込みの操作が出ない。結果の「配分が未設定」の注記と日報の案内文からも、設定・ボタンへの案内の文は外れる(総資金・1レース上限・買い目・日報の賭け金や払戻などの数値は、閲覧者にもそのまま見せる)。`#settings` を直接開くと「管理者だけが使えます」と出る(検証は Issue #263 で閲覧者にも開いた。下の「検証画面」)。「ログイン中」の行には、管理者と同じくメールアドレスだけを出す(「閲覧専用」などの役割の表示は出さない。Issue #243)。
- **`GET /api/races` は、閲覧者でも netkeiba への取得を起こしうる**(開催日の一覧を見るために必要。DO のキャッシュ 6 時間と gate〈取得の間隔・ブレーカー〉が効くが、友人が日付を次々に変えれば、そのぶんの取得が走る)。
- 表は `src/route-policy.ts`。`test/route-policy.test.ts` が手書きの表と突き合わせ、`handler.ts` のルーティングを走査して、表に無いルートが増えたら落とす。

### 友人を閲覧者にする手順(ユーザー作業。ダッシュボード)
**閲覧者の追加は、Access のポリシーにアドレスを 1 件ずつ登録する。Worker 側の設定(secret)は変えない。**
1. 相手から Gmail のアドレスを受け取る(Google ログインで Access が返すアドレスと**同じ表記**であること。別名・ドットの有無で別のアカウントになることがある)。
2. Zero Trust(Cloudflare One)> Access コントロール > ポリシー > このサイトのアプリが使っているポリシー > 「含める」の **Emails** に、相手のアドレスを**追加**して保存する(1 件ずつ。例は `friend@example.com`)。
   アプリが「Allow」のポリシーでそのポリシーを使っていること、ログイン方法が Google であること(初回セットアップの 5.)を確かめる。
3. 相手にサイトの URL を伝える。相手は Google でログインすると、閲覧者として一覧・分析結果・日報を見られる。
4. 外すときは、同じポリシーの Emails から消す。すでに発行されたセッションは、期限まで有効なことがある(すぐ止めたいときの操作の正確な名称・場所は未確認。ダッシュボードで既存のセッションを取り消す操作を探す)。

**ポリシーを「Google アカウントなら誰でも」「ドメイン一括(Email domain)」「Everyone」にしてはいけない。** Worker は Access を通った人をすべて閲覧者として受け入れるので、ポリシーが広いと、**知らない人が分析結果・日報・過去の買い目を見られる**。
Worker 側にはもう「許可した 1 件のメール」という二重の守りは無い(閲覧者の関門は Access のポリシーだけ)。だから、ポリシーは**アドレスの個別登録**にとどめる。

### `ADMIN_USER` の登録(ユーザー作業。値はリポジトリ・チャットに書かない)
- **方法1: ダッシュボード**: Workers & Pages > 対象の Worker(`keiba-cloud`)> 設定 > 変数とシークレット > 追加。**名前は `ADMIN_USER`**、**種類は「シークレット」**、値に管理者のメールアドレスを入れる(複数ならカンマ区切り。例: `admin1@example.com,admin2@example.com`)。
- **方法2: wrangler**: 自分の端末で `cloud/` に移って `pnpm exec wrangler secret put ADMIN_USER` を実行し、対話の入力欄に入力する。
- **書き方**: カンマ区切り。大文字小文字・前後の空白・末尾のカンマは問わない。**区切りはカンマだけ**(セミコロン・空白・改行で区切ると、1 項目として読まれて管理者にならない)。アドレスは Access が返す表記と同じにする。
- **登録したのに有効なアドレスが 1 件も無い**(区切りの誤りなど)ときは、**管理者なし**になる(全員が閲覧者。`ACCESS_ALLOWED_EMAIL` にもフォールバックしない)。誤設定が意図しない人を管理者にしないため。直すには `ADMIN_USER` を書き直す。
- **確認**: 管理者でログインして、「設定」の入口が出ることを見る(閲覧者には出ない。「検証」の入口は閲覧者にも出る〈Issue #263〉。「ログイン中」の行に「閲覧専用」は、管理者にも閲覧者にも出ない)。Workers Logs に `access: ok via=header role=admin admins=configured` が出る(`admins=` は `fallback`〈`ADMIN_USER` 未登録〉・`configured`〈登録済み〉・`none`〈登録済みで有効 0 件〉のいずれか。アドレスは出ない)。
  secret は `wrangler deploy` で消えない。登録・更新・削除すると新しいデプロイが作られ、次のリクエストから反映される。

### デプロイ前の確認(**必ず**)
この変更を公開すると、**Access のポリシーを通ったアカウントはすべて閲覧者になる**(それまでは `ACCESS_ALLOWED_EMAIL` の 1 件しか入れなかった)。**デプロイの前に、今の Access のポリシー(Emails・Email domain・Everyone など)に、利用者以外が入っていないかを確認する。** 入っていたら、デプロイの前に外す。
`ADMIN_USER` は公開と同時に登録しなくてよい(未登録のあいだは `ACCESS_ALLOWED_EMAIL` の人が管理者のまま)。

## 初回セットアップ(ユーザー作業)
公式ドキュメントで確認できなかった箇所は「未確認」と書いている。
1. **Zero Trust の組織を作る**: ダッシュボードで Zero Trust を選び、チーム名を決め、Free プランを選ぶ。Free でも支払い情報の入力を求められる(課金はされない、と公式にある)。チーム名を後から変えられるかは未確認。
2. **Google の OAuth クライアントを作る**(Google Cloud): プロジェクト作成 → APIs & Services > Credentials > 同意画面(External)→ OAuth クライアント(Web application)。
   承認済みの JavaScript 生成元に `https://<チーム名>.cloudflareaccess.com`、リダイレクト URI に `https://<チーム名>.cloudflareaccess.com/cdn-cgi/access/callback`。同意画面がテスト状態のときのテストユーザー登録の要否は未確認。
3. **Google の IdP を登録する**: Zero Trust > Integrations > Identity providers > Add new identity provider > Google。Client ID と Client secret を入れて保存し、Test で確かめる。
4. **先に、許可するメールのポリシーを作る**: Zero Trust(Cloudflare One)> Access コントロール > ポリシー > ポリシーを追加。
   アクション = Allow、含める = Emails(最初は自分の 1 件。**Issue #238 以降、友人を閲覧者にするときは、このポリシーにアドレスを 1 件ずつ足す**。上の「閲覧者と管理者」)、要求 = Login Method(Google)。
5. **初回デプロイの後に、Worker に Access を掛ける**: Workers & Pages > 対象の Worker > Access タブ > Protect this Worker behind Access > **All traffic**。
   ポリシーは「Cloudflare account」「Email domain」ではなく、**既存のポリシー**(4. で作ったもの)を選ぶ(公式ドキュメントに「select an existing policy」とある)。
   **★アプリのログイン方法は、既定で「利用可能なすべての IdP を許可」になる**(2026-10-06 に実機で確認)。このままだとログイン画面に「Cloudflare」
   (Cloudflare アカウントでのログイン)も出るので、Zero Trust > Access コントロール > アプリケーション > 対象のアプリ > ログイン方法 で **Google だけ**にする。
   AUD タグは同じアプリの画面で控える。
6. **secret を登録する**(上の表)。Workers & Pages > 対象の Worker > 設定 > 変数とシークレット > 追加 で、環境は「プロダクション」、`ACCESS_TEAM_NAME`・`ACCESS_AUD`・`ACCESS_ALLOWED_EMAIL` の 3つとも「シークレット」にチェックを入れる(`ADMIN_USER` は任意。上の「閲覧者と管理者」)。
7. Access の設定のための API トークンの権限の追加は不要(ユーザー本人のダッシュボード操作)。**D1 を使う #171 以降は、デプロイ用の API トークンに D1 の編集権限が要る**(上の「D1(分析履歴)」)。

## 初回の実機確認で見ること
Workers Logs(`observability` を有効にしてある)に、認証の経路が `access: ok via=header` / `via=cookie` / `via=ctx-access` で出る。
どれで通ったかで、Worker レベルの Access が JWT ヘッダ・クッキーを渡すかが分かる(公式ドキュメントには明記がない)。Issue #238 以降は `access: ok via=header role=admin admins=fallback` のように、**役割と管理者の出どころ**(`fallback`・`configured`・`none`)が続く(アドレスは出ない)。
**2026-10-06 の初回確認では `via=header`** だった(Worker 単位の Access は JWT を `Cf-Access-Jwt-Assertion` ヘッダで渡す。#161)。
拒否は `access: denied reason=<経路:理由コード>` で出る(トークン・メール・チーム名・AUD は出ない)。

## スマホ画面(Issue #184〈#165-b〉。配信の基盤と一覧の画面)
`GET /` がスマホ向けの画面(Access でログイン後)。**この Issue は配信の基盤と一覧の画面だけ**(レース画面・結果画面は #185〈下の節〉、分析の起動・状態の更新〈ポーリング〉は #186)。
- **使い方**: スマホのブラウザで Worker の URL を開く → 開催日(日付の入力。既定は今日〈JST〉)と「中央」「地方」を選ぶ → 場ごとにレースの一覧が出る。各レースの右に、事前分析・発走前それぞれの状態(未実行・待ち・取得済み・完了・失敗)が出る。「更新」で一覧と状態を取り直す。レースをタップすると `#date=…&venue=…&race=…` に移る(#185 でレース画面になった。#184 の時点では「準備中」の表示)。戻るボタンで一覧に戻れる(画面の状態は URL のハッシュ `#date=YYYYMMDD&venue=central|nar` に持つ)。
- **取得の回数**: 一覧(`GET /api/races`。netkeiba に出うる)は (開催日, 区分) ごとに1回、状態(`GET /api/analyses/status`。DO の読み取りだけ)は開催日ごとに1回で、画面の往復では取り直さない。失敗は自動で再試行しない(「更新」だけ)。
- **配信**: クライアントの TS(`client/`)を `build-client.ts` が esbuild で 1 ファイル(IIFE・minify)にし、`src/client-bundle.generated.ts`(**生成物。コミットする。手で編集しない**)にする。Worker が `GET /app.js` で、**認証の関門の後ろ**から文字列として返す(`[assets]` は使わない。`run_worker_first` を付け忘れると認証を素通りする配信になるため。wrangler 4.147.0 で、`run_worker_first = false` は未認証でも 200 が返ること・`true` は Worker に届くことを確かめた)。
  - **クライアントを変えたら**: cloud/ で `pnpm run build:client` を実行して生成物を更新する(忘れると `test/client-bundle.test.ts` のドリフトの検査が落ちる)。
  - **CSP**: `default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; style-src 'unsafe-inline'; …`(インラインスクリプトなし。`connect-src` が無いと fetch が、`img-src` が無いと見出しの画像〈Issue #244〉が止まる)。外から来た文字列(レース名など)は、テキストノードとしてだけ DOM に入れる(HTML として解釈する API は使わない。静的ガードあり)。
  - 型検査: `tsconfig.client.json`(DOM の型。workers-types とは別の設定)。`pnpm run typecheck` が両方を検査する。
- **表示で未確認(#185 以降・実機確認で見る)**: スマホ実機でのレイアウト・タップ(自動検査できない。デプロイ後にユーザーが確認する)。
- 検査: `test/client-*.test.ts`(route・date・api・api-contract〈実際の `handle()` の応答を通す〉・list・app・dom・bundle)、`test/handler.test.ts`、smoke(`/app.js`・CSP・`/check`)。

## アイコン(Issue #244。v1.42.0)
見出し `Uma Driller` の横の画像・ブラウザのタブの favicon・apple-touch-icon。元画像(利用者が作った「穴馬」のアイコン。1850×1758 の JPEG)から作った PNG と ICO を、`src/icons.generated.ts`(**コミットする生成物**。手で編集しない)に base64 で入れ、Worker が認証の後ろで配る(`GET|HEAD`・閲覧者にも開く。7 本)。仕様は `docs/current-spec.md` の「アイコン」の節。
- **元画像はリポジトリに入れていない**。差し替える(あるいは同じ手順を再現する)ときは、元画像を手元に用意して、cloud/ で次を実行する。**Python と Pillow はこの作業のときだけ使う**(リポジトリに依存を入れない。CI も使わない)。
  ```
  python3 -m venv /tmp/iconvenv && /tmp/iconvenv/bin/pip install pillow
  /tmp/iconvenv/bin/python gen-icons.py <元画像のパス> [--dump <確認用に PNG を書き出すフォルダ>]
  pnpm test    # test/icons.test.ts が、寸法・形式・大きさを確かめる
  ```
  `src/icons.generated.ts` が書き換わるので、コミットする。生成された各画像のバイト数は `gen-icons.py` が表示する(`test/icons.test.ts` の大きさの上限は、その 2〜2.5 倍。上限を超えたら、画像が肥大していないかを確かめてから上限を見直す)。
  元画像の大きさが 1850×1758 でなければ `gen-icons.py` は止まる(切り抜きの座標がこの大きさの前提のため。別の大きさの画像にするときは、スクリプトの座標を直す)。
- **切り抜き・縮小の方法**(元画像のピクセルで): A(全体)は `crop(46, 0, 1804, 1758)` → 32・64・96・180px。C(「穴」だけ)は `crop(100, 520, 830, 1220)` を背景色(元画像の外周の中央値。`#ff7802`)で正方形に埋めて → 16・32・48px。縮小は `Image.LANCZOS`。16px では全体の絵だと「馬」の横線やドリル・火花がつぶれるので、タブの favicon だけ「穴」にしている。
- **アイコンを足すとき**: `src/icons.ts` の `ICON_PATHS` に足す(route-policy.ts の表と handler はこの一覧を共有する。**足し忘れると表に無いので閲覧者に 403 になる**)。
- CI は cloud だけを install し Python を使わないので、**生成物とスクリプトの一致は CI では検査しない**。`test/icons.test.ts` が結果の形(寸法・形式・大きさ)を固定している。

## 【記録】の回収(1)(Issue #245。v1.43.0)
- **日報の「作られませんでした」の誤判定を直した**: `GET /api/reports/{date}` に `job_status`(`ok` / `unavailable`)を足した。日報の DO の取得が失敗したときは `unavailable` で、画面は「作成の状況を確認できませんでした。確認を続けます」と出して**確認を止めない**(従来は実行中でも「分析したレースが無いため、日報は作られませんでした」と出ていた)。
- **閲覧者に見える失敗の文面から、API キーの形を伏せる**: `/api/analyses/status` の `error`・`/api/plan` の理由と失敗の文面は、`sk-ant-` で始まる文字列を伏せてから 200 文字に切って返す(保存済みの過去の値も)。保存の時点でも伏せる。
- **回収率の表示**: 小数第 1 位に丸めると 100.0% になる 1 以外の値(0.9999 など)は、小数 2 桁で出す(99.99% / 100.01%)。日報の画面・Discord の日報・日報のプロンプトが対象で、検証画面は exe と同じ表示のまま。
- 詳細と検査は `docs/current-spec.md` の「【記録】の回収(1)」。

## 【記録】の回収(2)(Issue #246。v1.44.0)
- **日報の確認の継続**: 画面を開いた時点で作成中(`running`)のため確認を続けている途中に、進行状況を取得できなかった(`unavailable`)応答が返っても、確認を止めない。「作成の状況を確認できませんでした。確認を続けます」と出して続ける(従来は「まだありません」に戻って止まっていた)。開いた直後の最初の取得が `unavailable` のときは、作成中を見ていないので確認を始めない。
- そのほかは日報・アイコン・配色・役割のテストの追加(挙動は変えない)。詳細は `docs/current-spec.md` の「【記録】の回収(2)」。

## スマホ画面のレース画面・結果画面(Issue #185〈#165-c〉。読み取りのみ。**起動・ポーリングは #186**)
- **使い方**: 一覧のレースをタップ → **レース画面**(`#date=…&venue=…&race=<12桁>`)。「事前分析」「発走前」の 2 枚のカードに状態(未実行・待ち・取得済み・完了・失敗。失敗のときは原因の文を小さく)が出る。朝が完了していれば prior(3着内率)の順位、発走前が完了していれば**最新の分析の結果がカードの中に最初から出る**(Issue #188。旧版の「結果を見る」のリンクは廃止。下の「発走前の結果をカードの中に出す」の節)。下に過去の分析の一覧(新しい順。タップで結果画面)。「更新」で状態と過去の分析を取り直す。**分析の起動のボタンはまだ無い**(#186。今は exe・手動の POST で起動する)。
- **結果画面**: 見出し・分析時刻(JST)・分析モデル(LLM が効いたときはモデル ID、無ければ「LLM 未使用(統計のみ)」。**使わなかった・一部しか使わなかった理由は `llmNote`〈固定文言〉を、モデルの有無に関係なく出す**。Issue #195)・馬ごとのカード(馬番・馬名・印・3着内率・**LLM が効いたときだけ AI補正後・根拠**・複勝オッズ下限・EV。EV プラスは強調、推定 EV は「(推定)」)・配分の提案(exe の表示と同じ文言)。印は `mark` があるときだけ(1頭でもあれば、exe の凡例を1行)。詳細は下の「スマホ画面を LLM に合わせる(Issue #195)」。**配分は、資金・1レース上限を設定する(トップの「設定」。Issue #189)まで、「配分の提案は出ていません。…未設定です」と表示される**(既定値は 0 なので、ほぼ全件がこの状態。**両方が未設定のとき**、exe の「設定画面で入力」ではなく cloud 専用の文言〈トップの「設定」を案内〉。片方だけ未設定のときは exe の注記)。
- **取得の回数**: レース画面は、開いたとき `GET /api/analyses/status?kaisai_date=&race_id=`(DO の読み取りだけ)と `GET /api/analyses?race_id=&kaisai_date=&limit=20`(D1 だけ)を 1 回ずつ。**一覧(netkeiba に出る)は取らない**。結果画面は `GET /api/analyses/{id}` を開いたとき 1 回だけ(R2 の Class B を +1 する。メモリにキャッシュし、往復で取り直さない。失敗したときだけ「更新」で取り直せる)。自動の再取得・ポーリングは無い。
- **API の変更**: `GET /api/analyses/{id}` の `allocation` に `fallbackReason`・`betUnit` を追加(配分の注記を exe と揃えるため)。
- **API の変更(Issue #338〈#335-A1〉)**: `GET /api/analyses/{id}` に `close`(締切の直前の再計算の、発走 5 分前・2 分前〈暫定〉の 2 回ぶんの結果。状態・理由・時刻・遅れ・配分・分析時の提案との差分)を追加。結果が無い分析・D1 の表が無い間は `null`。画面は未対応(A-2)。通知はしない。仕様は `docs/current-spec.md` の「締切の直前の再計算」。
- **ビルド**: クライアントが `packages/core/src/view/allocation-proposal-view`・`packages/core/src/view/format` を取り込む(もとは exe の `renderer/`。#286 で core へ移した)。これらが import する core のサブパスは、`tsconfig.client.json` の paths で解決する(esbuild もこれを読む)(CI に各 package の node_modules が無くても動く)。**`packages/core/src/view/`・`analysis/`・core の ev を変えたら、`pnpm run build:client` で生成物を更新する**(忘れるとドリフトの検査が落ちる)。
- **表示で未確認(実機確認で見る)**: スマホ実機でのレイアウト・タップ(自動検査できない。デプロイ後にユーザーが確認する)。
- 検査: `test/client-*.test.ts`(api-analysis・api-analysis-contract〈ローカルの D1・R2 に保存した分析を `handle()` で読む〉・race・result・view・app・bundle)、`test/analysis-view.test.ts`。

## スマホ画面の発走前の結果をカードの中に出す(Issue #188〈#165-f〉。v1.19.20)
- **使い方**: レース画面の「発走前」のカードが完了(`done`)なら、最新の分析の結果が**最初からカードの中に出る**(分析時刻・分析モデル・馬ごとのカード・配分の提案。結果画面と同じ表示)。見出し(`▾ 分析の結果`)のタップで畳める(畳んだ状態はアプリのメモリに (開催日, レース) ごとに持つ。**ページを再読込すると開に戻る**。「更新」・一覧への往復では保たれる)。16 頭 + 配分で長くなるので、畳める。
- **「結果を見る」のリンクは無い**。結果画面(`#analysis=<id>`)は、**過去の分析の一覧**のリンクから開く(古い分析を見る用)。
- **最新の分析**: 板の発走前の行が `done` で `analysis_id` を持つときのその id。実行中(待ち・取得済み)・失敗・未実行のときは取らず、結果も出さない(再実行の間、前の結果を見せない。前の分析は過去の分析の一覧から見られる)。
- **取得の回数(R2 の Class B +1・D1 の書き込み 1 行)**: `GET /api/analyses/{id}` を **id ごとに 1 回**(メモリにキャッシュ。結果画面とキャッシュを共有する)。取るのは、そのレース画面を開いたとき(戻ったときを含む)と、そのレース画面で見ている間に発走前の完了を検知したとき(新しい id を 1 回)だけ。**ポーリングの周期では取らない・再描画や開閉では取らない・失敗は自動で再試行しない**。したがって、完了済みのレースを開くたびに id ごとに 1 回ずつ R2 を読む(12 レースを順に開けば 12 回。**ページを再読込するとキャッシュが消えて取り直す**)。
- **失敗**: 固定の文言(サーバの文面は出さない)と「更新で再取得できます」の案内をカードに出す。**「更新」は、失敗した最新の分析だけを取り直す**(成功した分析は取り直さない)。取得中は「読み込み中」で、「更新」は押せない。
- **【記録】**: 板で `done` なのに `analysis_id` が無い場合(サーバ側では到達しない)は何も出さない/取得した分析の `raceId` が画面のレースと違う場合の検査はしない(板の行から取った id なので、サーバの整合が前提)。
- **実機で確認する項目**(自動検査できない): 結果を含むカードの長さ・スクロール位置・見出しのタップ(44px 以上)・畳んだときの見た目。
- 検査: `test/client-race.test.ts`(`latestAnalysisIdOf`・`card.result`)・`client-view.test.ts`(カードの結果の VNode・`data-*` の契約・XSS)・`client-app.test.ts`(取得の回数・失敗・「更新」・開閉・結果画面とのキャッシュ共有)・`client-app-run.test.ts`(ポーリング・完了への遷移・再実行・一覧にいる間の完了)。

## スマホ画面の土台と名前(Issue #191〈#165-h〉。v1.19.21)
- **名前**: web の画面の名前は **Uma Driller**(`<title>`・見出し。`/check` は「Uma Driller(確認ページ)」)。**exe の名前は変えない**(#190)。見出しは**トップ(一覧の画面)へのリンク**(`<a href="#">`。押すと今日・中央の一覧に戻る)。
- **カードの説明**: レース画面の「事前分析」「発走前」のカードに、何をするかの説明(1〜2行)が出る。内容は実際の挙動に合わせてある。事前分析は、出馬表・オッズ・各馬の戦績・騎手の成績・調教(**調教は中央のみ**。地方には調教のページが無い)を netkeiba から取得して3着内率の順位を出す(頭数によるが**1〜2分**。gate の最小間隔 2 秒 × 取得の本数〈中央は頭数 N・騎手 M 人なら N+3+M 本、地方は調教が無いので N+2+M 本。騎手の重みが 0 なら M は 0。M は D1 の保存先〈migration 0012〉に無い・7 日を超えた騎手だけで、最初の週以外は 0〜数本〉からの導出で、**実測はしていない**。Issue #226 の前は騎手を取らず「1分弱」と書いていた)・戦績・調教・騎手の成績は発走前に使い回す・分析の履歴には残さない。発走前は、出馬表とオッズを取り直し、3着内率・EV を出して記録に残す。**API キーがあれば LLM が3着内率を補正して印と根拠を付け(EV は補正後の値で計算)、キーが無い間は統計のみ**と書く(画面からキーの有無は分からないので、どちらの状態でも嘘にならない書き方。Issue #195 で、「現在は LLM を使わない」から直した)。**cloud のプロンプトに何が入っているか(調教・コメント・展開・同日の傾向・重賞の傾向)は、この文で約束しない**。**配分は、総資金・1レースの上限があるときだけ**出る(既定は両方 0 で、出ない)。スマホで1〜2行に収まる 116 文字。
- **画面の判定**: 「今どの画面か」は `client/route.ts` の `screenOf(route)`(`list`・`race`・`result`。analysis > race > 一覧の優先)に集約した。`app.ts` は `switch` と `never` の網羅チェックで使う(画面を足すとき、`case` の足し忘れが型エラーになる)。
- **core の変更**: 調教(追い切り)のキャッシュ許容鮮度 `DEFAULT_OIKIRI_TTL_MS` を 6 時間から 24 時間(戦績と同じ)に延ばした。調教は当日の朝に取れていれば、その後に更新されないため(ユーザー判断 2026-10-07)。事前分析(午前)で取った調教が、夕方の発走前の分析でも使い回される。exe にも効くが、取り直しが減るだけで分析結果は変わらない。
- **実機で確認する項目**(自動検査できない): 見出しのリンクのタップ(44px 以上・押すと一覧に戻る)・カードの説明の見え方(長さ・折り返し)・事前分析の実所要時間(説明の「1〜2分」)。
- 検査: `test/page.test.ts`・`client-route.test.ts`(`screenOf`・`app.ts` が画面を直接比べないこと)・`client-race.test.ts`・`client-view.test.ts`(カードの説明)・`packages/core/test/scraper/scrape-race-shutuba-ttl.test.ts`(調教の鮮度の境界)。

## スマホ画面の「ログイン中」の表示名(Issue #192〈#165-i〉。v1.19.23)
変更は `cloud/client/` のクライアントだけ(サーバ・CSP・`page.ts`・`dom.ts` は無変更。exe も無変更)。
- **何をするか**: ページの読み込み後に **1 回だけ** `GET /cdn-cgi/access/get-identity`(同じオリジン・`credentials: "same-origin"`)を呼び、応答の `name` が整えたあとに空でなければ、「ログイン中: …」の行のメールアドレスを、その名前に置き換える。ハッシュの遷移・「更新」・設定画面への遷移では呼ばない。CSP の `connect-src 'self'` が同じオリジンの `/cdn-cgi/` を許す。
- **取れなかったときは、メールアドレスのまま(これが正しい挙動)**: 通信失敗(セッション切れのリダイレクトによる CORS 失敗を含む)・200 以外・JSON でない(HTML が返った)・オブジェクトでない・`name` が文字列でない・整えた結果が空。失敗は画面に出さず、再試行もしない。`name` 以外のキーは読まない(Content-Type も確認しない。HTML なら `json()` が失敗して同じ結果になる)。
- **名前は表示にだけ使う。認可には使わない**(認可はサーバの JWT の検証だけ)。名前を出すとき、メールアドレスはどこにも残さない(`title` 属性などにも出さない)。
- **整え方**(`client/identity.ts` の `sanitizeDisplayName`): 先頭の 1,000 UTF-16 単位だけを読む → 制御文字・行/段落の区切り・双方向制御(U+061C・U+200E/200F・U+202A〜202E・U+2066〜2069)・幅ゼロの空白(U+200B)・BOM・孤立したサロゲートを落とす → 前後の空白を除く → **64 コードポイントまで**(超えたら先頭 63 + 「…」。サロゲートペアを割らない)。**ZWJ・ZWNJ(U+200D・U+200C)は残す**(絵文字の結合・ペルシャ語やインド系の文字の表示に要るため)。内部の空白(全角を含む)は畳まない。
- **書き込み**: 「ログイン中」の行は `page.ts` の静的な HTML(`p.who > span.email`)で、VNode の mounter(`dom.ts`)の外にある(許可リストの対象外。mounter の担当は `#app` だけ)。`main.ts` が `document.querySelector(".who .email")` を `identity.ts` の `applyDisplayName` に渡し、**`textContent` だけ**で書く(HTML として解釈されない)。セレクタ `WHO_NAME_SELECTOR` と `renderPage` の出力との対応は、`test/client-identity.test.ts` が固定している。JavaScript が無い・失敗したときは、サーバが描いたメールアドレスのまま。
- **ローカル(wrangler dev・smoke)**: `/cdn-cgi/access/get-identity` は Access の機能で、ローカルには無い(Worker は JWT が無い要求に 403 の平文を返す)。`json()` が失敗して、メールアドレスのままになる。smoke はブラウザを動かさず `/app.js` を文字列として取るだけで、影響しない。
- **検査**: `test/client-identity.test.ts`(取得の表・整形の表・境界・書き込み・`renderPage` との対応)・`test/client-bundle.test.ts`(生成物を偽の DOM・偽の fetch で実行: 1 回だけ呼ぶ・`textContent` に入る・失敗でメールのまま・遷移で呼ばない)。
- **実機で確認する項目(自動検査できない。本番の Access の後ろでしか確かめられない)**:
  - **Google 経由でログインしたとき、`name` が出るか**(「ログイン中:」の行がメールアドレスでなく Google のユーザー名になるか)。`get-identity` の実際の応答の形(`name` のキー名・IdP ごとの違い)は、こちらでは観測できていない。
  - **出ない場合は、メールアドレスのまま表示されること**(それが正しい挙動であり、不具合ではない)。ワンタイムピンなど `name` を持たない IdP でも同じ。
  - 未ログイン・セッション切れのときに、画面が壊れず(エラーが出ず)メールアドレスのままであること。
  - 名前の表示がスマホで折り返しても崩れないこと(長い名前は 64 文字で「…」になる)。

## スマホ画面の一覧を場ごとに畳む(Issue #187〈#165-e〉。v1.19.18)
- **使い方**: 一覧の場の見出し(`▸ 大井・実行中 3・失敗 1` のような 1 行のボタン。レース数は出さない)をタップすると、その場のレースが開閉する。場が 2 つ以上なら、最初は全部閉じている(1 場なら開いている)。見出しの要約は、その場の実行中(待ち・取得済み)・失敗のレース数(0 は出さない。板が取れていないときは要約なしで場名だけ)。
- **覚え方**: 開閉の状態はアプリのメモリに (開催日, 区分) ごと・場ごとに持つ(**ページを再読込すると既定に戻る**。ハッシュ・localStorage には持たない)。「更新」・レース画面から一覧への戻りでは保たれる。開閉で取得は起こらない。
- **実機で確認する項目**(自動検査できない。デプロイ後にユーザーが確認する):
  - 見出しのタップ領域(44px 以上)・開閉が ▾/▸ の文字で分かること。
  - **スクロール位置**: 見出しをタップして場が縮む・伸びるとき、画面が意図せず飛ばないか(画面は描画のたびに DOM を全置換するので、実機で見る)。
  - 「更新」を押したあと、開いていた場が開いたままか。
- **【記録】**: ボタンを押すとフォーカスが `body` に戻る・`#app` が `aria-live="polite"` のため開閉で画面全体が読み上げ直される可能性がある(#186 で「同じ木なら DOM を触らない」ようにしたが、木が変わる描画では同じ。下の節の【記録】)。

## 競馬場ごとの一括実行(Issue #251。管理者だけ)
- **使い方**: 一覧で競馬場を開くと、中の上部にボタンが 2 つ出る(「事前分析を一括実行(対象 N 件)」「発走前の分析を一括実行(対象 N 件)」。N は下の「対象」のレース数。失敗の再試行を含み、発走前では発走済みを除くので「未実施」とは書かない。#558)。押すと**確認画面**(画面内の 2 段階)が開き、「実行する」で `POST /api/analyses/run/bulk` を 1 回送る。閉じている競馬場・閲覧者には出ない。
- **対象**: その競馬場のレースのうち、**実行中(queued・fetched)と完了済み(done)を除く**(失敗は含める)。発走前の分析では、さらに**発走済みと発走時刻が不明のレース**を除く(開催日が今日のときだけ。未来の開催日は時刻を見ない)。除いた件数は確認画面に出す。発走済みの判定は画面だけで、サーバは強制しない(単独の起動と同じ)。
- **確認画面に出すもの**: 対象の件数。事前分析は「LLM は使いません」と取得の目安。発走前の分析は LLM の呼び出し回数(通常 N 回・失敗時の再試行を含めて最大 2N 回。API キーが登録されているときだけ LLM を呼ぶ)と、**2 つの注意書き**(自動の分析〈発走の N 分前〉は別に走り、二重に課金されうる/一括で積むと 1 レースずつ順に処理されるため、自動の分析の開始が遅れうる)。円換算は出さない。
- **押せない場合**: 過去の開催日・実行状態(板)が取れていないとき・対象が 0 件のときは、ボタンが無効(理由の注記つき)。「実行する」を押した時点で対象を取り直し、**確認した対象との共通部分だけを送る**(確認のあとで実行中・完了・発走済みになったものは外れる。増えることはない)。
- **サーバ**: `POST /api/analyses/run/bulk`(管理者専用。route-policy の表に `run` の下の階層で置く。同じ階層の名前にすると `/api/analyses/{id}` に当たる)。本文 JSON `{"kaisai_date": "20260628", "mode": "pre_race", "race_ids": ["202603020201", …]}`(3 項目とも必須。`mode` に既定は無い。`race_ids` は 1〜24 件・重複なし・各 ID を単独の run と同じ検証)。守りの順序は単独の run と同じ(Origin 403 → 415 → 413〈上限 4 KiB〉→ 400)。日単位の DO の `scheduleMany` を 1 回呼ぶ(予約だけをして戻る。取得はアラームの中で 1 レースずつ直列。gate の間隔・DO の直列は単独の run と同じ)。
  - **202** `{ok, accepted, kaisai_date, mode, results: [{race_id, result: "accepted"} | {race_id, result: "already-running", status}]}`(実行中のレースは積まない)。
  - **409 `day-cap`** `{ok: false, error: {type, limit, used, needed}}`: 新しい行の数がその日の上限(100)を超えるので、**何も積まない**(全か無か)。完了済み・失敗の再予約は新しい行を増やさない。
  - DO の失敗・想定外の形は 503(文面なし)。
- **画面の制御**: `client/bulk.ts`(対象の選別・文言。純関数)、`client/api-bulk.ts`(POST と応答の分類)、`app.ts` の `onBulkOpen`・`onBulkGo`・`onBulkDismiss`。送信中の印は `await` の前に同期で立てる(二重押しを防ぐ)。受理されたら板にオーバーレイ(待ち)を重ねて追跡を始める。

## スマホ画面の起動と状態の追跡(Issue #186〈#165-d〉。v1.19.19)
- **使い方**: レース画面の各カードの起動のボタン(事前分析「事前分析を実行」・発走前「発走前の分析を実行」。完了後は「やり直す」「再実行(新しい分析として保存されます)」)を押すと、`POST /api/analyses/run`。**netkeiba へ実際に取得に行く**ので、確認ダイアログは出さないが二重押しは防ぐ(送信中は押せない)。押すと「待ち」→「取得済み」→「完了」と、バッジが自動で変わる。
- **追跡**: `status` を 3 秒 × 10 回・その後は 5 秒で取る。**全部終わる・5 分たつ(非表示の時間は数えない)・通信の失敗が 3 回続く**のどれかで止まる。止まったときは注記と「状態を更新」ボタンが出る(押すと、すぐ取って再開)。ページを非表示にしている間は止まり、戻るとすぐ更新される。
- **Origin(仕様の読みと保険)**: 起動の `fetch` に `referrerPolicy: "same-origin"` を付け、`mode` は指定しない。**現行の Fetch 仕様では、fetch の既定(mode が cors)の POST は参照元ポリシー no-referrer でも実際の Origin を送るので、仕様上は不要の見込み**で、ブラウザ差への保険。詳細は `docs/current-spec.md` の「スマホ画面の起動と状態の追跡」。
- **実機で確認する項目**(自動検査できない。デプロイ後にユーザーが確認する):
  - **起動が 403 にならないこと**(403 の文言は、Origin の不一致なら「Origin の不一致」、ログインの期限切れなら「ログインの期限切れ」と分かれる)。
  - 起動のボタンのタップ・押した直後の表示・バッジが自動で変わること。
  - 場の開閉・日付ピッカーが、ポーリングで壊れないこと。
- **レース数を外した**: 場の見出しは `▸ 門別・実行中 n・失敗 m`(要約が無ければ `▸ 門別`)。
- **【記録】**: 木が変わる描画ではフォーカスが `body` に戻る・`aria-live` が画面全体を読み上げ直す可能性/ 取得のタイムアウトが無い(取得が止まったままだと追跡も止まる。「状態を更新」で再開できる)。

## 確認ページの使い方(#162 段階2。本番での実機確認)
netkeiba の取得が、本番(Cloudflare)で通ることを、出馬表1本で確かめるページ。**netkeiba へ実際にリクエストが出る**(1回の確認で1本。ゲートが 2 秒間隔・直列に絞る)。
1. Access でログインして **`/check`** を開く(Issue #184 で `/` から移した。`/` はスマホ画面)。「netkeiba の取得の確認」のフォームがある(初期値は `202603020211`)。
2. **初回は、初期値の実在するレース(`202603020211`。中央。fixture と #162 段階1の実測で HTTP 200 だったもの)で「確認する」を押す。**
   JSON が返る。見ること: `ok: true`・`status: 200`・`horses: 16`・`kind: "central"`・`elapsedMs`(ソケットの所要時間。段階1の実測は 0.4 秒前後)・`queuedMs`・`gate`(ブレーカーの状態)。
3. 地方も確かめるなら、実在する地方の race_id(12桁。場コード 30〜64。例: 段階1で使った `202654071210`)を入れる。`kind: "nar"` になる。
- **実在しない race_id は、netkeiba に拒否(400 など)されることがある。拒否が 2 回続くと、安全のため 30 分間、すべての取得を止める**(サーキットブレーカー。手動で戻す手段は無く、時間経過でだけ戻る)。
  止まっている間は HTTP 503・`error.reason: "blocked"` が返り、`gate.blockedUntil`(解除時刻。epoch ミリ秒)で分かる。
- `race_id` が無効(12桁の数字でない・帯広・地方で実在しない日付など)なら HTTP 400 で、netkeiba へは出ない。
- 失敗の種類(`error.type`): `gate-refused`(ゲートが拒否。`reason` に blocked / queue-full / network-error / timeout / bad-response)・`http-error`(netkeiba が 2xx 以外。`status`)・
  `parse-error`(取得できたが出馬表として読めない)・`fetch-failed`(ゲートの呼び出し自体の失敗)。
- 中身の確認は `GET /api/netkeiba/check?race_id=...` を直接開いても同じ(GET のみ。HEAD では取得しない)。アドレスバーから開く・`/check` のフォームから送るのは通る。**別サイトのページから読み込まれた要求は 403**(`Sec-Fetch-Site` が same-origin・none 以外。Issue #267。ゲートにも netkeiba にも触れない)。
- **POST の確認(Issue #181)**: `/check` の「POST の確認」のフォーム(`GET /api/netkeiba/check?race_id=...&type=grade-winner`)は、重賞の「同レース過去10年傾向」の API へ **POST を1本**送る(キャッシュを通さず、ゲートを直接使う)。
  **本番で最初に、Cloudflare の出口からの POST が通るかを確かめるためのもの。** 初期値の `202603020211` は重賞。見ること: `ok: true`・`target: "grade-winner"`・`status: 200`・`entries`(読めた過去回の数。この重賞は 10)・`kind`・`gate.postBlockedUntil: null`。
  重賞でないレースは `entries: null`(通信とパースは成功)。**POST が拒否(400/403/429)されたら、POST だけを30分止める**(出馬表などの GET は止まらない): `error.type: "http-error"`・`status`、次の POST は HTTP 503・`error.reason: "post-blocked"`・`gate.postBlockedUntil`(解除時刻)。
  分析は、この確認とは別に、発走前の取得ステップで POST を使う(下の「重賞の過去10年傾向」)。
- Worker での decode + parse の CPU が足りない場合(Free の Worker の CPU 上限)は、本番で `Error 1102` になりうる。その場合は、確認の処理(`src/netkeiba-check.ts`。`fetchRaw` を受け取る関数)を DO の中へ移す。

## 重賞の過去10年傾向(Issue #181 段階2。v1.23.0)
重賞の LLM プロンプトの「同レース過去10年傾向」(【レース情報】末尾の最大3行)を、exe と同じく発走前の分析に入れる。
- **重賞の傾向の POST は取得ステップ(`runPreRaceFetch`)の1本だけ**(#421 段階 1-b から、取得ステップには前走の条件の新聞形式 API の POST が別に 1 本足される。`docs/current-spec.md` の「レースの条件と前走の条件の記録」): 出馬表に重賞のバッジがあるレース(`hasGradeBadge !== false`。exe と同じ fail-open)で、**LLM を使う構成(API キー登録済み)のときだけ**、
  core の `fetchGradeWinnerEntries` を `networkFetcher`(DO のキャッシュ付き)で呼ぶ。キャッシュのキーは `gradeWinnerCacheKey`(レースごと)・鮮度は無期限(確定データ)なので、同じレースの再実行で POST は増えない。
  `cacheKey` の無い POST は `post-cache-guard.ts` が取得・キャッシュの前に拒否する(URL が固定で、全レースが同じキーになるのを防ぐ)。
- **計算ステップは netkeiba に出ない**(gate は GET も POST も 0 回): `cacheOnly` から `collectGradeWinnerTrend` を引き、基準日(分析日。#153)は `runAnalysis` が渡すものを素通しする。
- **POST の失敗は取得ステップの失敗にしない**(拒否・POST のブレーカー〈`post-blocked`〉・GET のブレーカー・通信の失敗・壊れた応答)。取得ステップが原因つきの警告(`redactSecrets` を通した先頭 200 文字)を残し、
  計算ステップはキャッシュに無いので傾向なしで続ける(こちらも警告が残るため、1 回の失敗で警告は 2 件出る)。壊れた応答(200 だが読めない)はキャッシュの行を消し、次の取得ステップでやり直す。
- 非重賞(バッジ無し)・LLM 無しの構成では POST を出さない。prompt_version は据え置き(クラウドの分析は #167 で移行するまで D1 の中だけ)。

## ローカル smoke の偽ソケット(netkeiba へ出さない)
`pnpm run smoke` の E は、`main` を `smoke-worker.ts` にした一時設定で起動する。`smoke-worker.ts` は DO の接続関数(`connectFn()`)を、fixture を返す偽ソケットに差し替えたサブクラスを `NetkeibaGate` として export する。
workerd と nodejs_compat の実環境で、Worker → DO → ソケットクライアント → HttpClient → cheerio が通り、2 秒間隔・ブレーカーが効くことを確かめる。**本番の `main` は `src/worker.ts` で、偽ソケットは本番のバンドルに入らない**
(`test/bundle-guard.integration.test.ts` が、本番の `wrangler deploy --dry-run` のバンドルに偽ソケットの印が無いこと・core が入っていること・圧縮後 3 MB 以内を固定している)。

## LLM の土台(Issue #193〈#179-a〉。**この Issue は挙動を変えない**。実行本体は #194〈下の「発走前の分析の LLM」〉)
発走前の分析で LLM(Anthropic の API)を使うための**依存と入口**を足した(#193)。#193 の時点では、本番の入口(`worker.ts`)・`RaceDay` は LLM を呼ばなかった。
- **`@anthropic-ai/sdk` を cloud の依存に足した理由**: core の `anthropic-client.ts`(メッセージ送信)・`model-selection.ts`(Models API)が値で import する。cloud は workspace の外で `packages/core/node_modules` が CI に無いので、cheerio と同じく cloud/node_modules に入れ、**3か所の alias**(`wrangler.toml`・`tsconfig.json`・`vitest.config.ts`)で向ける。
  版は core の `package.json` の範囲と同じ版を **exact で固定**する(#193 の時点は 0.70.1。**Issue #324 で 0.133.0 に更新**、**Issue #460 で 0.135.0 に更新**、**PR #500〈Dependabot〉で 1.2.0 に更新**。`scripts/test/cloud-config-guard.test.ts` が一致と、`pnpm-lock.yaml` への固定を検査)。推移的に増えるのは、#193 の時点では 3 パッケージ(json-schema-to-ts・@babel/runtime・ts-algebra)。0.133.0 では standardwebhooks・@stablelib/base64・fast-sha256 が増えた。`@opentelemetry/api`(OpenTelemetry の API。0.134.0 から SDK の依存に入った。0.133.0 には無い)は、0.135.0 でも 1.2.0 でも入っている(cloud の lockfile では 0.135.0 が 1.9.1、1.2.0 が 1.10.0)。**入っていても本番では働かない**: global の tracer provider が登録されていないので span は作られない(cloud・core のどちらにも provider の登録は無く、workerd にも OTel の実装は無い)。provider があっても本文は既定で載らない(`metadata_only`)。根拠は #460 のレビュー。環境変数は上の「`ANTHROPIC_*` は登録しない」の一覧。
- **`@keiba/core/llm`**(core の `src/llm.ts`): `analyze-race`・`anthropic-client`・`model-selection` の再 export だけの狭い入口。better-sqlite3 を値でも型でも経由しない(`packages/core/test/ev/native-free-modules.test.ts`)。`@keiba/core/pipeline` に足さない理由は、SDK がバンドルに入る経路を「この入口を import したとき」だけにするため(`test/bundle-guard.integration.test.ts` が、pipeline だけの入口に SDK の文字列が無いことを検査)。
- **`src/llm-sender.ts`**: クラウド版の呼び出しの設定値を1か所に置く(sender の上限時間 180 秒〈**暫定**。実 API で測ってから調整〉・モデル一覧 30 秒・SDK の内部再試行 0 回)。core の `createSdkMessageSender`・`createSdkModelLister` に、省略可の `timeout`・`maxRetries` を足した(exe は渡さない。省略時は SDK の既定のまま)。
  再試行を 0 にする理由: SDK の既定(2 回)と `analyzeRace` の再送(1 回)が重なると、1 レースの HTTP が最大 9 本になる。cloud は `analyzeRace` の再送だけに任せる。
- **バンドルの実測**(`wrangler deploy --dry-run`): SDK + `analyzeRace` 一式の入口(NetkeibaGate の export を含む probe)で 309.94 KiB・gzip 63.10 KiB(本番の現状は 1952.76 KiB・gzip 512.63 KiB)(`test/bundle-guard.integration.test.ts` が、本番との和が 3 MB に収まることと、単体 512 KiB 以内を検査)。
  - **Issue #324(SDK 0.70.1 → 0.133.0、iconv-lite 0.6.3 → 0.7.3)の前後の本番の dry-run**(`cloud/` で `npx wrangler deploy --dry-run --outdir dist-dry` の `Total Upload`): 更新前 3276.39 KiB・gzip 869.44 KiB → 更新後 3992.01 KiB・gzip 975.54 KiB。`node:` の import は更新前後とも `node:stream` 1・`node:zlib` 3 で増えていない。
  - **Issue #460(SDK 0.133.0 → 0.135.0、wrangler 4.149.0 → 4.151.1、`upload_source_maps = false` を明示)の後の本番の dry-run**(同じコマンド。Issue #465 で作業ツリーに `cd cloud && pnpm install --ignore-workspace --frozen-lockfile` したうえで測り直した): `Total Upload: 4307.60 KiB / gzip: 1025.23 KiB`(`dist-dry` には `worker.js` と `README.md` だけで、source map は無い)。
    #324 の後(3992.01 KiB・gzip 975.54 KiB)からの差は +315.59 KiB・gzip +49.69 KiB(2 つの測定値の引き算)。増加の原因を #460 のコメントは SDK 0.135.0 の OpenTelemetry の配線とするが、内訳はここでは測っていない。上限(`test/bundle-guard.integration.test.ts` の圧縮後 3 MB)からは遠い。
  - **PR #500・#501(SDK 0.135.0 → 1.2.0、wrangler 4.151.3 → 4.152.0)の前後の本番の dry-run**(同じコマンド。dca1b5f と ffd7fe3 を `git worktree add` で別々に展開し、それぞれ cloud で `pnpm install --ignore-workspace --frozen-lockfile` してから実行した。code-reviewer が測り直した値): `Total Upload` は 4379.68 KiB・gzip 1040.92 KiB → 4464.02 KiB・gzip 1054.30 KiB(差は +84.34 KiB・gzip +13.38 KiB)。出力先には `worker.js` と `README.md` だけがあり、source map は無い。`node:stream` 1・`node:zlib` 4 の import は変わらない(`worker.js` の `from "node:..."` の数)。
  - **1.0.0 で変わった、API へ送るヘッダ**(PR #500。偽 fetch で新旧の SDK のリクエストを比べた): `anthropic-version` は `2023-06-01` → `2026-10-21`、API キーは `x-api-key: <キー>` → `Authorization: Bearer <キー>`(`x-api-key` は付かない)。本文・URL・メソッドは同じ。`temperature`・`top_p`・`top_k` は新しい版で 400 になるが、本番コードは送っていない。**実 API で Bearer と新しい版が受理されることは、偽 fetch では確かめられない**(`analyses.llm_note` に LLM の失敗の理由が残るので、公開の後の最初の分析で確認する)。
- **Workers での実行**: 偽 fetch を注入した workerd(`wrangler dev --local`)で、Models API の取得 → メッセージ送信が通ること、`timeout` が効くこと、429 で `maxRetries` の既定が 3 本・0 が 1 本であることを確かめた。**実 API には出ていない。**

## 発走前の分析の LLM(Issue #194〈#179-b〉。b1: 実行・記録と再生・追加指示の切り詰め・理由・ログ / b2: 理由の永続化・health)
発走前(`pre_race`)の分析は、**常に LLM を使う**(費用の上限・ON/OFF の設定は無い)。事前分析(`morning`)は使わない。LLM の呼び出しは**計算ステップの中**(`analyze`)。計算ステップの前提「ネットワークに出ない」が守っているのは **netkeiba(gate)** で、gate は0回のまま。LLM は別の注入口(sender)から Anthropic に出る。
- **キー**: Worker の secret `ANTHROPIC_API_KEY`(上の「Worker の secret」)。未登録・空白だけなら、`RaceDay` に LLM の依存を渡さず、LLM なしで保存する(理由は固定文言)。
- **失敗しても止めない**: API のエラー(spend limit・認証・過負荷・タイムアウト)・切り詰め・拒否・応答の解析失敗でも、**prior のまま**保存する。モデル欄は null(LLM が実際に効いたときだけモデル名を残す)。理由は固定文言(core の `FALLBACK_REASON_*`・キー未登録・印の救済)で、**D1 の `analyses.llm_note` に保存する**(b2。migration 0005。理由があるときだけ UPDATE を1文足す〈配分ありで 7 文・なしで 5 文。理由なしは 6・4 のまま〉)。`GET /api/analyses`(一覧)と `GET /api/analyses/{id}`(詳細)の応答に `llmNote` が載る(画面での表示は #195)。
  **API のエラーの本文・診断メッセージは、画面・D1・タスク行・ログのどこにも出さない**(SDK の例外のメッセージにはレスポンスの本文が入る)。ログには `status=429` か `種別=timeout|connection|other` だけを出し、`sk-ant-` で始まる文字列は伏せる(`src/llm-run.ts`)。
- **送信回数**: 1レースの sender の呼び出しは**最大3回**(`analyzeRace` の2試行 + モデルの降格1回)。SDK の内部再試行は0(`llm-sender.ts`)。
- **呼び出しの記録(所要時間・usage。Issue #197 段2)**: 公開後に、普段の分析で費用・時間・切り詰めを確かめるため、**LLM を呼んだ1回ごとに1件**を `analyses.llm_calls_json`(migration `0007`。JSON 配列の文字列。cloud 専用の列)に残す。
  1件 = `ok`(応答を得たか)・`ms`(所要時間。DO の時計の差)・`inputTokens`・`outputTokens`(**thinking を含む**。max_tokens=16000 の中に数えられる。見える出力だけの量は分からない)・`stopReason`(`end_turn`・`max_tokens`〈切り詰め〉・`refusal`〈拒否〉)・`model`・`replayed`・`error`(`status=429`・`種別=timeout` のような固定の説明だけ。本文・鍵は入れない)。形は `src/llm-calls.ts`。
  - **測る場所**: sender の層(`createMeteredSender`。`llm-run.ts`)。core が切り詰め・拒否を例外にする**前**の応答から取れる(`AnalyzeRaceResult` には usage が無い)。**再送(最大3回)は、最後の1回ではなく全部を呼び出しの順に1件ずつ**残す(最初に切れて再送で成功した分析の費用・時間が、過小に見えないように)。
  - **記録・再生との関係**: 応答の記録(上の「冪等」)に、そのときの usage と所要時間を一緒に持たせる。再実行で再生した呼び出しは `replayed:true` で、**元の呼び出しのときの値**(再生は送っていないので測り直せない)。課金・時間は元の1回きりなので、**合計に足すときは二重に数えない**(元の呼び出しは、前の実行の記録と一緒に消えているので、再実行の側にはこの1件しか無い)。
    **既知の限界**: 再実行の**前**に失敗した呼び出し(課金されず、応答の記録にも残らない)は、再実行では復元できない(記録に出ない)。この変更の前に記録された応答は測定値を持たず、再生しても `ms`・トークンは null。
  - **保存と API**: `AnalysisSaveExtra.llmCalls` → 保存の UPDATE(理由 `llm_note` と同じ1文)→ D1。**詳細(R2)の状態に依らず**D1 から読める。`GET /api/analyses/{id}` の応答に `llmCalls`(配列。LLM を呼ばなかった・旧い分析は `null`)。**一覧 `GET /api/analyses` には載せない**(読まない)。画面は #198。
  - **R2 の詳細には置かない**: R2 は操作回数の柵でスキップされることがあり(`detail: none`)、記録が欠けるため。
- **冪等(アラームは少なくとも1回実行される)**: 成功した応答を、保存の**前**に DO の表 `race_day_llm_responses` に記録し(`src/llm-response-store.ts`)、計算ステップの再試行・再実行では**それを再生して送り直さない**。失敗(例外)は記録しない。記録は、done・failed・再予約(`schedule`)・掃除のときに消す。
- **追加指示**: 設定の `additionalInstruction` は、読む側に上限が無いので、組み立て側で 2,000 UTF-16 単位に切る(サロゲートペアを割らない。切ったら警告)。`clipVariant` の id と `maxAdjust` は、1回の解決から両方に渡る。
- **モデル**(Issue #158): 設定の `analysisModel`(`auto`・`sonnet`・`opus`・`haiku`。既定 `auto`。cloud 専用)に従い、Models API の一覧から**その系統の最新**を、分析のたびに解決する(具体的な ID は保存しない。新しいモデルが出ても選び直しが要らない)。`auto` は「アプリの推奨に任せる」で、今は最新の Sonnet(`sonnet` と同じ。#157 の自動選択)。ID は `claude-<系統>-<major>(-<minor>)?` だけを候補にし(日付付きスナップショット・preview 等は除外)、(major, minor) の降順→`created_at`。取得失敗・その系統が0件は固定モデル `claude-sonnet-5-5`。HTTP 400/403/404 のときだけ固定モデルでやり直し、以後その**系統は**固定モデル(DO の寿命の間。降格は系統ごと: Opus が拒否されても Sonnet・Haiku は影響を受けない)。一覧の取得は系統をまたいで1回(失敗も使い回す)。**リクエストの形(`max_tokens` 16000・`effort` low・thinking の既定)は系統によらず同じ**。実際に応答したモデルは `analyses.model`・`llm_calls_json` に残る(降格すると固定モデルが残る。降格を画面の注記には出さない)。項目の無い旧い設定・計画のスナップショットは `auto`。**実 API での Opus・Haiku の動作は未確認**(偽の sender でのテストまで)。
- **プロンプトの入力**: 同日の傾向は、取り込み済みの前のレースが同じ場・同じ面で 2 つ以上あるときだけ入る(Issue #209。下の「当日中の結果の取り込みと当日傾向」。実質、中央だけ)。重賞の過去10年傾向は、出馬表に重賞のバッジがあるレースで、**取得ステップの POST 1 本**(Issue #181。下の「重賞の過去10年傾向」)がキャッシュに載せたものを使う(取得できて、条件に合う過去回が3回以上あるときだけ入る)。それ以外(馬体重・脚質・調教・オッズなど)はキャッシュで揃う。**計算ステップが追加で netkeiba に取りに行くのは0本**(POST は取得ステップの1本だけ)。

## スマホ画面を LLM に合わせる(Issue #195〈#179-c〉。v1.19.26)
サーバ・D1・exe は無変更(クライアントの表示・取得関数・文言だけ)。
- **表示は exe に合わせる**: exe の結果テーブルは「印・馬番・馬名・3着内率・AI補正後・単勝・複勝下限・EV・LLM根拠」を、LLM の有無にかかわらず常に並べる。cloud はスマホの縦カードに並べ直した。印の凡例(`MARK_LEGEND`)・ラベル(`LABEL_PRIOR`・`LABEL_ADJUSTED_PROB`)は exe の共有定数を使う。
- **補正後の3着内率・根拠は、LLM が効いたとき(モデル ID があるとき。null・空文字でない)だけ**出す。LLM なし(キー未登録・フォールバック・過去の分析)では、補正後が 3着内率と同じ値になるため、同じ値が2行並ぶだけになるので省く(exe は常に併記)。LLM が効いたときは、EV が補正後の確率から計算されるので、3着内率と並べて EV と噛み合わせる。根拠が null・空の馬は、その行を出さない(exe は「-」)。
- **モデル欄**: LLM が効いたときはモデル ID、それ以外は「LLM 未使用(統計のみ)」。**理由(`llmNote`。サーバの固定文言)は、モデルの有無に関係なく、null でなければ「分析モデル」の行の下に出す**(キー未登録・フォールバック〈モデルは null〉と、印の制約違反〈モデルあり・理由あり〉のどちらも)。過去の分析・問題なく効いたときは null で、注記は出ない。
- **印の凡例**: 印が1頭でもあるときだけ、1行。Issue #211 で、置き場所を「馬ごとの評価」の上から「印の付いた馬」の見出しの下へ移した(二重に出さない)。
- **単勝の想定・実際のオッズ(Issue #247)**: 馬ごとのカードに「単勝 想定(目安) 8.5倍 / 実際 12.3倍」の1行(結果画面と発走前のカードの中の両方)。想定 = 払戻率 0.8 ÷ 勝率(地方も 80% と仮定した概算)で、勝率は補正後の3着内率から**配分の単勝候補と同じ関数**で推定した目安(AI が直接判断した値ではない)。計算はサーバ(`GET /api/analyses/{id}` の馬ごとの `winProb`・`fairWinOdds`・`winOdds` と `race.oddsStatus`)で、クライアントの束に Plackett-Luce を入れない。実際のラベルは確定=「実際」・発売中=「実際(暫定)」・発売前=「実際(予想)」。欠損は「-」・1000 を超える値は「1000倍超」。丸めた値どうしで実際が想定より高いときは「↑想定より高い」(文字だけ)。説明文は「馬ごとの評価」の見出しの下に1回。Discord の「印」の馬の行にも同じ書式(`単勝 想定…/実際…`。#253 で「単勝 」の接頭辞を付けた)で添える。詳細は `docs/current-spec.md` の「クラウド版の単勝の想定オッズ(#247)」。
- **複勝の想定・実際のオッズ(Issue #253)**: 馬ごとのカードの単勝の行の下に「複勝 想定(目安) 2.0倍 / 実際 1.5〜2.3倍」の1行(結果画面と発走前のカードの中の両方)。想定 = 払戻率 0.8 ÷ 複勝の的中率(地方も 80% と仮定した概算)。的中率は出走頭数で決まる: **8頭以上は補正後の3着内率そのもの**、**5〜7頭(複勝は2着まで)は2着内率**(勝率と同じ Plackett-Luce の分布の1着+2着の確率。見出しは「複勝(2着まで)」)、**4頭以下は出さない**(想定も実際も「-」)。判定は配分の `resolvePlaceBetTarget` と同じ(`cloud/src/place-odds-view.ts`)。実際は raceSnapshot の `placeOddsMin`・`placeOddsMax`(**上限は #253 から保存**。過去の分析は上限が無く「実際 1.5倍〜」)。想定が 1.0 倍を割る(的中率 80% 超)ときは「1.0倍未満」。「↑想定より高い」は**実際の下限**と想定を丸めた値どうしで比べ、想定が 1.0倍未満のときは比べない。計算はサーバ(`GET /api/analyses/{id}` の馬ごとの `fairPlaceOdds`・`actualPlaceOddsMin`・`actualPlaceOddsMax` と `race.placeBasis`)。説明文は単勝とは別の段落。Discord の「印」の馬の行は、単勝(「単勝 想定…/実際…」)に続けて「複勝 想定…/実際…(下限〜上限)」を1行で添える。詳細は `docs/current-spec.md` の「クラウド版の複勝の想定オッズ(#253)」。
- **印の付いた馬(Issue #211)**: 結果画面と発走前のカードの中(開いたときだけ)の、「馬ごとの評価」より上に、印の付いた馬の一覧(1行は印・馬番・馬名。数値は出さない)を出す。印の順(◎〇▲△☆注。core の `PREDICTION_MARKS` と同じ順をクライアントの `KNOWN_MARK_ORDER` に持ち、テストで一致を固定)→ 馬番の昇順。`PREDICTION_MARKS` に無い印は既知の印の後ろに馬番の昇順で置く(落とさない)。印の無い馬(null・空白だけ)は含めず、1頭も無ければ section ごと出さない。馬名が無い(null・空文字)馬は印と馬番だけ。サーバ・D1・exe・`page.ts` の CSS は無変更(`horse-list` を再利用)。
- **取得関数**: `api-analysis.ts` の `AnalysisDetail` に `llmNote`(`string | null`。キー欠落・型違いは想定外の応答)。`test/client-api-analysis-contract.integration.test.ts` が、本物の `handle()` の応答(理由あり・印の制約違反・過去の分析〈null〉)を通す。
- **文言**: カードの説明・設定の補助文は上の「カードの説明」「設定画面」。画面に Issue 番号は出さない(設定の「発走何分前」の補助文に出ていた「(#166)」も消した)。

## スマホ画面に強調材料・懸念事項と LLM の usage を出す(Issue #198〈#196-c〉。v1.20.1)
サーバ・D1・core・exe は無変更(クライアントの表示・取得関数と、`page.ts` の CSS だけ。テストは #197 の【記録】R1 を足した)。
- **強調材料・懸念事項**(`result.ts`・`view.ts`。結果画面と発走前のカードの中の両方): 馬のカードの根拠の行の下に、「強調材料」「懸念事項」のラベルと箇条書き(`ul` > `li`)。**LLM が効いたとき(モデル ID があるとき)だけ**(根拠と同じ扱い)。空(項目なし・空文字だけ)の側は塊ごと出さない。強調か懸念かはラベルの文字と罫線の色の両方で区別する(色だけに頼らない)。項目は外から来た文字列なので、テキストノードとしてだけ入れる(要素の許可リストは変えていない)。
- **LLM の所要時間・usage**(`llm-usage.ts`): 「分析モデル」の行の下に、要約の1行「LLM: 2回・2分11秒・入力 30,002・出力(思考を含む) 22,020 トークン」。**記録(`llmCalls`)があれば、モデルの有無に関係なく出す**(全回が失敗してフォールバックした分析でも、時間と失敗の回数を確かめたい)。記録なし(null・空配列)は何も出さない。
  - **合計の決め方**: 件数・時間・トークンは、**再生した呼び出し(`replayed`)も含めて**合計する。再生の1件は、前の実行で実際に消費があった呼び出しの**唯一の記録**(元の呼び出しの記録は前の実行と一緒に消えている。上の「呼び出しの記録」)なので、含めても二重にならない。時間は失敗した呼び出しの分も含む(待たされた時間)。トークンは応答があった分だけ。
  - **出力は thinking を含む**ので、ラベルに「出力(思考を含む)」と常に書く。
  - **警告の行**(該当するものだけ。並びは切り詰め → 拒否 → 失敗 → 再生 → 記録の欠け): 「出力の上限に達して途中で切れた呼び出しが N 回ありました」(`stopReason` が `max_tokens`。上限の数値は記録に無いので書かない)・「拒否された呼び出しが N 回ありました」(`refusal`)・「失敗した呼び出しが N 回ありました」・「うち N 回は、前の実行で記録した応答を再生したものです(時間・トークン数は元の呼び出しの値)」・「一部の呼び出しは時間・トークン数の記録が無く、合計はその分を含みません」(測っていない旧い記録の再生など。失敗の呼び出しのトークンが null なのは欠けに数えない)。
  - 外から来た文字列(`stopReason`・`model`・`error`)は画面に出さない(`stopReason` は固定の2語との一致を数えるだけ)。
  - 時間の表記は 1 秒未満・整数秒・「2分05秒」。トークンの桁区切りは自前(ロケールに依らない)。
- **取得関数**(`api-analysis.ts`): `AnalysisHorse` に `highlights`・`concerns`(文字列の配列。**キー欠落・配列でない・文字列でない要素が1つでもあれば想定外の応答**)、`AnalysisDetail` に `llmCalls`(`null` か、要素を検査した配列。キー欠落・要素のキーの型違いは想定外。空配列は受け付ける)。`test/client-api-analysis-contract.integration.test.ts` が、本物の `handle()` の応答(項目あり・旧い分析)を通す。
- **R1**(`test/analysis-llm-calls.integration.test.ts`): `getAnalysisDetail` が `detail: "missing"` を返す経路(Class B の柵・R2 のオブジェクトが無い・壊れている・get が例外)でも、`llmNote`・`llmCalls`・馬の `highlights`・`concerns` は D1 の値のまま返る。

## 設定画面にプロンプトのプレビューを出す(Issue #201。v1.20.2)
**Issue #396 で、文面の組み立てをクライアントからサーバへ移した**(下の「Issue #396」の箇条書き)。以下の箇条書きのうち、「クライアントで呼ぶ」「ネットワークには出ない」「ビルド」「型検査の閉包」「検査」の記述は #201 のときの記録で、今は #396 の記述が正しい。
- **Issue #396(文面はサーバが組み立てる)**: `POST /api/settings/prompt-preview`(管理者専用。route-policy の表。D1・DO・R2・netkeiba・LLM に触れない)が、`{ additionalInstruction, clipVariant }` の 2 キーを受け、`{ ok, text, clamped, promptVersion }` を返す。組み立ては `src/prompt-preview.ts`
  (`clampAdditionalInstruction` → `resolveClipVariant` → core の `buildPromptPreview`。手順は #201 のクライアント実装をそのまま移した)。core は `pipeline.ts` に `buildPromptPreview` を再 export しただけ。クライアントは `client/api-prompt-preview.ts` で取って表示するだけで、`build-prompt` を束に入れない。
  **`CLIENT_JS` は 264,471 → 226,688 バイト(-37,783)、サイズの上限は 266,000 → 228,500 バイト**(内訳は `test/client-bundle.test.ts` のコメント)。core のプロンプト文面を変えても `CLIENT_JS` は変わらなくなった(以前の「ドリフトの検査が落ちる」は無くなった)。
  - **取りに行くタイミング**: 開いたとき・「入力中の内容を反映」・強制描画(保存・再読込・検証エラーなど)で写しの入力(追加指示とクリップ幅)が前回の取得と変わったときだけ。打つたび・ポーリングでは取らない(通信は上の操作ごとに 1 往復)。
  - **表示**: 最初の取得中は「プロンプトのプレビューを組み立てています…」、取り直している間は前回の文面を出し続ける、失敗は「プレビューを取得できませんでした…」(サーバの文面は出さない。「入力中の内容を反映」で再試行)。連打は連番で最後の応答だけを採り、画面を離れた後の応答は世代で捨てる。
  - **応答が届いたとき打ち始めていた場合**: 下書きが写しと違えば、強制描画に切り替えて写しを現在の下書きへ更新する(通常の描画だと古い写しで入力欄が作り直され、打った文字が消える。`createMounter` は DOM を丸ごと置き換える)。このとき新しい取得は起こさない(次に押すまで文面に出ない契約を保つ)。入力欄のフォーカスはこのとき外れうる(まれな競合)。
  - **送る追加指示は先頭の 2,001 単位だけ**: D1 に直接入れた長い値でも本文の上限(16 KiB)に収まり、サーバの切り詰めは元の長文と同じ位置・同じ `clamped` になる(`test/handler-prompt-preview.test.ts`)。
  - **検査**: `test/prompt-preview.test.ts`(旧 `client-prompt-preview.test.ts`。アサーションは移しただけ)・`handler-prompt-preview.test.ts`・`client-api-prompt-preview-contract.test.ts`・`client-app-settings.test.ts`(取得・連番・入力の保護)・`handler-json-guard.test.ts`・`route-policy.test.ts`・`handler-roles.test.ts`・`client-bundle.test.ts`(束に `analyzer/` が入らないこと)・`race-day-llm.test.ts`(e10。実際に LLM へ渡った prompt との一致)・`smoke.ts`。
サーバ・D1・exe は無変更。`cloud/` のクライアントと `page.ts` の CSS、`clampAdditionalInstruction` の置き場所(`llm-run.ts` → `settings.ts`。`llm-run.ts` から再 export)だけ。core のプロンプト文面は変えていない。
- **何を出すか**: 設定画面の末尾(保存ボタンの後ろ)に「LLMへ送るプロンプトのプレビューを開く」ボタン。開くと、exe の設定画面と同じ `buildPromptPreview`(固定のサンプルレースを `buildPrompt` に通した文面)を出す。(**#201 の時点では「クライアントで呼ぶ」ためサーバの API は無く、ネットワークにも出なかったが、#396 でサーバの `POST /api/settings/prompt-preview` に移った**。上の Issue #396 の箇条書き)。
- **送信と同じ文面にする**(#201 のときは `client/prompt-preview.ts`。#396 で `src/prompt-preview.ts` に移った。手順は同じ): 追加指示を `clampAdditionalInstruction`(2,000 UTF-16 単位。サロゲートペアを割らない)で切り、クリップ幅は `resolveClipVariant` で解決した版の `id` を渡す(`race-day-core.ts` の送信と同じ手順)。
  D1 へ直接入れた長い追加指示は切った文面になり、その旨を注記する。**実際に LLM へ渡った prompt との一致は `test/race-day-llm.test.ts` の e10 が固定する**(【予想印】以降〈追加指示のブロックと出力スキーマ〉と【指示】の許容幅の行を、4 通りの入力〈長い・前後に空白・空・サロゲートペアの途中〉で突き合わせる)。
- **下書きの反映のタイミング**(#189 の設計と矛盾しない): 文面は**画面に出ている写し(`settingsShown`)の下書き**から作る。入力のたびには更新しない。**開閉のボタンと「入力中の内容を反映」ボタンは `render(true)`**
  (写しを現在の下書きへ更新してから描く。強制なしで描くと、古い写しで入力欄が作り直され、打った文字が消える)。追跡のポーリングなどの強制なしの再描画では、文面も DOM も変わらない。保存の成功・再読込・検証エラーの強制描画でも、開いたままの文面が下書きに追いつく。
  開閉の状態はメモリだけ(既定は閉じている。画面を離れたら破棄。「再読込」では変えない)。保存中・下書きなし(取得前・失敗)の操作は無視する。
- **注記**(画面の文。Issue 番号は書かない): サンプルレースで作った例であること・実分析で置き換わるセクション・馬場悪化シナリオの条件付き追加・追加指示とクリップ幅は「入力中の内容を反映」を押した時点の内容で作り、実分析に使われるのは保存済みの内容であること・**同日の傾向は、取り込み済みの前のレースが同じ場・同じ面で2つ以上あるときだけ送ること(中央が対象。地方は通過順が無くほとんど効かない。「発走の何分前に評価するか」が大きいと間に合わない)・重賞のレースでは、同じレースの過去10年の傾向も、取得できて条件に合う過去回が3回以上あるときだけ送ること**
  (#209 で書き換え、#181 で重賞の傾向の文を書き換えた)・プロンプト版。
- **見せ方(スマホ)**: `<details>` は使わず、`h3` の中のボタンで開閉する(`aria-expanded`。44px 以上)。文面は `div`(許可リストに `pre` は無い)に、改行を含む文字列を1つのテキストノードで入れ、CSS(`.prompt-preview`)で等幅・`white-space: pre-wrap`・`overflow-wrap: anywhere`。**内側のスクロールは付けない**(ページのスクロールに任せる)。`dom.ts` の許可リストは変更なし。
- **ビルド(#201 のときの記録。#396 で `build-prompt` は束に入らなくなり、この許可も無くなった)**: クライアントが core を直接 import する**唯一の例外**として、許可リストに `@keiba/core/analyzer/build-prompt` を足した(exe と同じ関数を直接呼んで文面を一致させるため)。閉包に増えるのは build-prompt・clip-variants・condition-change・leg-style・derive-features の 5 ファイルで、`node:`・`node_modules`・バレルは入らない
  (`test/client-bundle.test.ts` の閉包の検査と生成物の静的ガードが固定。拒否側の「対照」は維持)。**生成物は 81,269 バイト(3d8a0b1)→ 111,705 バイト**(`pnpm run build:client` の出力)に増え、サイズの上限を 100,000 → 125,000 バイトに引き上げた(理由と実測値はそのテストのコメント。`charset` は変えていない)。
  **core のプロンプト文面(`build-prompt.ts` ほか)を変えると、cloud のドリフトの検査が落ちる**(`pnpm run build:client` で再生成する。プレビューが送信の文面とずれないための仕組み)。
- **型検査の閉包(CI だけで落ちた実績)**: `tsconfig.client.json` は `types: []`(Node の型なし)で、`paths` は `@keiba/core/*` だけ。**esbuild は型だけの import を消して木を刈るが、tsc は閉包の全体を型検査する**。最初のコミットで、`build-prompt.ts` → `grade-winner-trend.ts`(型だけ)→ `fetch-grade-winner.ts` → `http-client.ts`(undici・iconv-lite・`Buffer`)・`parse-grade-winner.ts`(`node:zlib`)に届き、`packages/core/node_modules` の無い CI の配置だけで TS2307・TS2591 になった(手元は通る)。
  対処: 集計結果の型だけを node 依存の無い `core/src/analyzer/grade-winner-trend-types.ts` に切り出し(`grade-winner-trend.ts` から再 export)、`build-prompt.ts` はそちらを import する。**ローカルで捕まえる検査**: `test/import-guard.test.ts` の「cloud/client の閉包」(型だけの import も含めて辿り、相対でない指定子が1つも無いこと・core/app のモジュールが `Buffer` を使わないこと。対照で node 依存に届く入口を拾えることも確認)。**クライアントが core の新しいモジュールを import するときは、CI 相当の配置(リポジトリから `node_modules`・`.git` を除いたコピーで `cd cloud && pnpm install --ignore-workspace --frozen-lockfile && pnpm run typecheck`)でも確かめる**。
- **検査**: `test/prompt-preview.test.ts`・`client-settings-form.test.ts`・`client-view-settings.test.ts`・`client-app-settings.test.ts`・`page.test.ts`・`race-day-llm.test.ts`(e10)・`client-bundle.test.ts`(許可リスト・閉包・実行スモーク)。
- **実機(スマホ)で確かめること(自動検査できない)**: プレビューを開いたときの長文の読みやすさ(等幅・折り返し・ページのスクロール)・「入力中の内容を反映」を押したときのスクロール位置(DOM の全置換で位置が飛ばないか)・開閉ボタンのタップのしやすさ。

## 定時の自動実行(Issue #206〈#166-E〉・#249。**毎晩 JST 21:00 と 23:00 に自動で始まる**。朝 9 時の実行は無い)
`wrangler.toml` の `[triggers] crons = ["0 12 * * *", "0 14 * * *"]`(UTC 12:00 = JST 21:00・UTC 14:00 = JST 23:00。2 本)で、Worker の `scheduled`(`src/scheduled.ts`)が起動する。実行の種類は **`scheduledTime` の JST の時刻**で決める(22 時未満 = 1 本目〈21 時〉・22 時以降 = 2 本目〈23 時の再実行〉。`event.cron` の文字列は使わない)。計画する開催日は **JST の今日 + 1**(翌日。月末・年末・うるう日は暦日で繰り上がる)で、21 時と 23 時は JST で同じ日なので同じ翌日になる。**これを公開すると、本番で毎晩、次のことが自動で起きる**:

| 時刻(JST) | 何をするか |
|---|---|
| 21:00(1 本目) | 翌日の日単位の DO(`RaceDay`)の `requestPlan` だけ(依頼だけ。netkeiba にも LLM にも `scheduled` は直接出ない) |
| 23:00(2 本目・再実行) | 翌日の `requestPlan({ rescue: true })`(21 時に失敗した分を **1 回だけ** 救済)+ 結果の取り込みの依頼(過去 7 日)+ 結果の補完の起動 + 日報の取り残しの補完 |

1. 日単位の DO が、アラームの中で中央・地方の翌日の一覧を取得(netkeiba。間隔 1.5 秒以上。gate が直列化)→ 計画 → **中央は全レース、地方は交流重賞(Jpn1/2/3 と、地方の国際 G1〜G3)だけ**を対象に、**事前分析**(旧「朝の準備」。内部の識別子は `morning`)→ 翌日の発走の「設定の分前」(既定 45 分前)に発走前の分析(pre_race)を予約。前日 21 時に翌日の出馬表・戦績・調教が揃っている前提(利用者の確認による)で、出走取消・騎手変更などの変化は発走前の分析の取り直しで吸収される。
2. 発走前の分析は、Worker の secret `ANTHROPIC_API_KEY` が**登録済みなら実際に Claude API を呼ぶ(課金が発生する)**。未登録なら LLM なしで保存する(課金なし)。中央の開催日は最大 36 レース。netkeiba への取得は 1 日 700 本前後。
3. Discord の Webhook(`DISCORD_WEBHOOK_URL`)が登録済みなら、分析ごとの通知と事前分析のまとめ(**前日の夜**に「事前分析 2026/10/11(日) 開催分」の題で届く)が届く。

- **21 時に失敗した分の救済(23 時。Issue #249)**: `requestPlan` は冪等で、2 回目は何も変えない(`already-planned`)。そのため 23 時の再実行は `rescue: true` を付け、DO が**救済の記録(meta `plan_rescue_at`)が無いときだけ**、(a)一覧の取得に失敗した(failed の)会場を pending に戻して確定をやり直し(既にある計画の行・最初に決めた offset は変えず、足りない行と事前分析だけを足す)、(b)計画中のレースの failed の事前分析を積み直す。救済は**1 回だけ**(2 回目以降・cron の重複配信は何も変えない)。正常な日は何も変わらない。実行中(queued・fetched)・done・スキップの行は触れない。
- **救済の後も失敗が残るときの Discord 通知(翌日の DO が送る。多くとも 1 回)**: 救済を要求した時刻から、落ち着く(計画が確定し、会場が終端で、事前分析に実行中が無い)のを待って判定する。**待つ上限は 60 分**(その時点で実行中のものは「未完了」として扱う)。失敗とみなすのは、(F1)計画が確定しない、(F2)一覧の取得に失敗した会場がある、(F3)事前分析が failed のレースがある(上限超過のスキップを含む)、(F4)期限で事前分析が未完了。時刻不明・発走済みなどのスキップ、会場が ok で 0 件の日は失敗ではない。判定は 1 回だけ(meta `plan_rescue_verdict`)。文面は「事前分析の失敗 YYYY/MM/DD(曜)」で、色(失敗色)に頼らず【失敗】・⚠・件数の文字でも伝える。Webhook が無効なら判定も通知も行わない。
- **23 時の依頼自体が 3 回とも失敗したとき(利用者の決定)**: 日単位の DO に届かないので、DO の状態からは通知を作れない。そこで `scheduled.ts` が、**2 本目(23 時)の失敗のときだけ**、DO と同じ送信の部品(`createDiscordNotifier`)で Discord に固定文を 1 通送る(「【失敗】23 時の再実行で、翌日(YYYY/MM/DD(曜)開催分)の事前分析を依頼できませんでした。画面から手動で実行してください。」)。1 本目(21 時)の失敗では送らない(23 時に救済されるため)。Webhook が未登録・形式不正なら送らず、送信の失敗は握る(ログには分類だけで、URL・応答の本文は出さない)。**cron の重複配信では 2 通届きうる**(DO に届かない状況なので、状態で防ぐ手段がない。許容)。**これで拾えない失敗は、Worker 自体が動かない場合だけ**(その場合は通知も届かないので、Cloudflare のダッシュボードで見る)。
- **設定の反映**: 「発走の何分前に評価するか」は、毎晩 21:00 の翌日分の計画で読んで計画の行に固定する。**変更は、次の 21:00 の計画から反映される**(今夜 21 時より前に保存すれば明日の分から効く。すでに計画した日の分は変わらない。23 時の救済は最初に決めた値を残す)。そのほかの設定は、各レースの発走前の取得の開始時に読む。
- **観測**: `GET /api/plan?kaisai_date=YYYYMMDD`(Access の後ろ。読み取り専用。netkeiba にも LLM にも D1・R2 にも出ない)。事前分析の計画(`plan`: 段階・offset・会場ごとの一覧の件数/失敗理由・計画の行)・各レースの結果(`results`: 待機/実行中/完了〈分析 id〉/失敗〈理由〉/スキップ〈理由〉)・通知の一覧(`notifications`: 送信の状態と失敗の分類)を返す。**Webhook の URL は含まない**(応答のキーは固定)。自由文は 200 文字まで。
  対象が 0 件の日(平日で開催がない日など)は通知が何も出ないので、「動いたのか壊れているのか」はここで確かめる(`plan.stage` が `done`・会場の `state` が `ok` なら、動いて 0 件だった)。**前日の 22 時を過ぎても事前分析のまとめが来ないときも、まずここを見る**(事前分析のまとめは、事前分析がすべて終わったとき〈中央の全レースで 20〜25 分ほど〉か、計画の確定から 60 分後の保険の時刻に送られる)。
- **失敗したら**: `scheduled` は `requestPlan` が失敗すると、10 秒後・30 秒後に再試行する(`requestPlan` は冪等で、再配信でもアラームが張り直される)。3 回とも失敗したら、ログ(Workers Logs)に分類(`request-plan-failed`)・実行の種類(`kind=first|retry`)・開催日・エラーの種類名だけを残し、固定文言のエラーでその回の cron を失敗にする(ダッシュボードの Cron のイベントで赤く見える)。メッセージ本文・値は出さない。cron が失敗時に再配信されるかは**未確認**。
- **結果の取り込み・日報の補完が 23 時だけになった影響(Issue #249)**: 基準は cron の JST の今日(翌日ではない)で、窓は今日の前日まで(DO が今日以降の開催日の結果の取り込みを拒否するため)。当日の結果は日単位の DO が当日中に取り込む(7 日の窓は保険)。当日に諦めたレースの取り直しと、日報の取り残しの補完は、翌日の 23 時の実行で拾う(従来は翌朝 9 時。**約 12〜14 時間遅くなる**)。
- **止め方**(どちらも、先に止めたい理由を決める):
  1. **`wrangler.toml` を `crons = []`(空配列)にしてデプロイする**。**`[triggers]` を消すだけでは止まらない**(wrangler は `crons` が未設定だと schedule を更新せず、登録済みの cron が残る。wrangler 4.147.0 の実装を読んだ結果で、**本番では確かめていない**。4.149.0 と 4.151.1 でも、schedule を PUT する分岐〈`if (crons) { … PUT …/schedules … }`〉が `cli.js` でバイト単位で同一だった〈Issue #465 で静的に照合〉)。`scripts/test/cloud-config-guard.test.ts` が `["0 12 * * *", "0 14 * * *"]` ちょうどを固定しているので、止めるときはこのテストも直す。
  2. ダッシュボードで cron を消す(Worker → Settings → Trigger Events の Cron Triggers。画面の位置は未確認)。**次のデプロイで、`wrangler.toml` の内容に戻る**(`wrangler deploy` は toml の `crons` で schedule を上書きする)。止め続けるなら 1. も行う。
  - **課金だけ止める**なら、Worker の secret `ANTHROPIC_API_KEY` を削除する(統計のみで保存する。**netkeiba への取得は続く**)。
- **デプロイの確認**: CI の「Worker をデプロイ」のログに `Deployed keiba-cloud triggers` と `schedule: 0 12 * * *`・`schedule: 0 14 * * *` が出る(`deploy:dry` は schedule を出さない)。登録に失敗すると `Trigger configuration ... was only partially updated` で赤になる(Worker のコードは既にアップロード済みで、cron だけ無い状態)。API トークンの権限で通るかは**未確認**(初回のデプロイの結果で確かめる)。
- **初回の注意**: cron はデプロイ直後には発火せず、**次の 21:00 JST**に最初に発火する。本番では手動で `scheduled` を起動する手段が無い。翌日が開催日の夜(金曜・土曜・開催のある祝日の前日)に最初の発火が来るようにデプロイすると、観測しやすい。
- **ローカルでの確認**: `wrangler dev` の `/cdn-cgi/local/scheduled?cron=0+12+*+*+*&time=<エポックミリ秒>`(`--test-scheduled` は不要。実測)で cron を手動発火できる(`cron` の引数は情報だけで、実行の種類は `time` の JST の時刻で決まる)。`pnpm run smoke` の構成 G が、偽ソケットでこれを通す(過去の開催日なので全件 skip になり、Claude API にも netkeiba にも出ない)。
- 検査: `test/scheduled.test.ts`・`test/scheduled-report.test.ts`・`test/pre-analysis-schedule.test.ts`(実行の種類・翌日の開催日・曜日の表)・`test/race-day-rescue.test.ts`(救済の冪等性・判定と通知)・`test/plan-failure.test.ts`(失敗の判定の表・文面・通知の候補)・`test/handler-plan.test.ts`・`test/race-day-rpc-surface.test.ts`・`test/race-day-plan.test.ts`(G-E2)・`test/bundle-guard.integration.test.ts`(`async scheduled(` が本番のバンドルにある)・`scripts/test/cloud-config-guard.test.ts`(cron 2 本・toml と定数の整合・`scheduled.ts` の Discord 参照が失敗通知の 1 箇所だけ)・smoke。

## 結果の自動取り込み(Issue #208〈#182-B〉。**公開すると、次の 23 時の cron から自動で始まる**。Issue #249 まで 9:00 JST)
分析した過去のレースの結果(着順・払戻)を netkeiba から取得して D1 に保存する(保存の形は exe と同じ。仕様は `docs/current-spec.md` の「クラウド版の結果の自動取り込み」)。LLM・課金は増えない。当日中の取り込みは Issue #209(次の節)。
- **いつ・どこまで**: 毎晩 JST 23:00 の cron(2 本目)が、`requestPlan`(事前分析の計画の再実行)のあとに、**前日までの 7 日**(今日は含めない)の分析済み・結果未取込のレースを、新しい日から**最大 2 日**、その日の日単位の DO に依頼する(1 日 60 レース・合計 120 レースまで)。取得は DO のアラームの中で、**1 ステップにつき 1 レース**、gate 経由(間隔 2 秒)で順に行う。
- **保存するもの**: **払戻のテーブルが出ているときだけ**保存する(審議中の暫定の着順は保存しない)。未確定・中止のレースは、1 回の依頼につき 10 分おきに 3 回まで試し、取れなければその日は諦める(翌日以降の 23 時の cron が、窓の 7 日のあいだ 1 日 1 回だけ試し直す)。失敗は Discord には出さず、ログ(Workers Logs)に分類だけが残る。
- **窓より古いぶんを取り込む**: `POST /api/results/import`(Access の後ろ。同じオリジンのページから。本文 JSON `{"from": "20260901", "to": "20260930"}`。JST の開催日・両端を含む・**31 日以内**・`to` は昨日まで)。新しい日から**最大 3 日**ぶんを依頼して 202 で返る(`{ok, listed, days, accepted, failed_days}`)。溜まっていれば、**同じ範囲でもう一度呼ぶと続きから**進む(取り込み済み・進行中は積み直さない)。curl で試すときは `-H "Origin: https://<自分の Worker のホスト>"` と `-H "Content-Type: application/json"` を付ける。
  - 依頼する日数を絞っているのは、過去日の DO が多数同時に gate に並ぶと、gate の待ち行列の上限(8)が埋まり、画面で開いた一覧まで混雑で拒否されるため。
- **観測**: `GET /api/plan?kaisai_date=YYYYMMDD` の `result_import`(取り込み待ち・取り込み済み・諦めた件数と、各レースの状態・試行回数・直近の分類)。取り込まれないレースがあるときは、まずここの `last_class`(`not-confirmed`・`no-payout`・`parse-error`・`fetch-failed`・`save-failed`・`blocked`・`busy`)を見る。その日の事前分析の計画が止まっている(`plan.stage` が `done` でない)と、その日の結果は取り込まれない。
- **止め方**: 取り込みだけを止める専用の設定は無い。cron ごと止めるなら上の「定時の自動実行」の止め方(`crons = []`)。手動の `POST /api/results/import` は、cron を止めても使える。
- **ローカルでの確認**: `pnpm run smoke` の構成 F の末尾が、cron の手動発火 → 偽ソケットの結果ページ(実フィクスチャ)→ D1 に 16 頭が保存されることまでを通す。netkeiba にも出ない。
- 検査: `test/race-day-result.test.ts`・`test/result-dispatch.integration.test.ts`・`test/handler-results.test.ts`・`test/scheduled.test.ts`・`test/result-repository.integration.test.ts`・`scripts/test/cloud-config-guard.test.ts`・smoke。

## 当日中の結果の取り込みと当日傾向(Issue #209。**公開後に計画が確定する開催日から、本番で動く**)
計画の確定時に、発走時刻のある計画の行ごとに結果の取り込みの行を積み(発走 + 15 分が最初の試行)、全頭の着順がそろったページだけを D1 に保存する。発走前の分析は、保存済みの前のレースの結果から、プロンプトに「当日の同場・同面傾向」を入れる(仕様と実測は `docs/current-spec.md` の「クラウド版の当日中の結果の取り込みと当日傾向」)。LLM・課金は増えない。
- **いつ・どこまで**: 計画の確定(毎晩 21:00 の cron が起こす)で、計画の行ごとに行を積む(発走時刻の無い行・期限を待つ行が 1 つも無い日・結果ストアが無い構成は積まない。当日は 100 行まで)。発走 + 15 分から、5 分おき・最大 10 回(発走 + 60 分まで)。諦めたレースは、分析済みなら翌日以降の 23 時の cron の取り込み(#208)が拾う。
- **全頭がそろうまで保存しない**: 結果ページ自身の「N頭」と、着順が確定している行の数(着順が空の行は数えない)を比べる(払戻が先に出て、全頭の着順が数分遅れて出るページがある〈地方で実測〉)。そろわない・「N頭」が取れない間は、分類 `incomplete`(`GET /api/plan` の `result_import` の `last_class`)。過去日の取り込み(後日の cron)の挙動は変えない。
- **効く範囲**: 同じ場・同じ面で、取り込み済みの前のレースが 2 つ以上あるとき(目安は R5 以降)。**地方は結果ページに通過順の列が無く、ほとんど効かない**(実質、中央だけ)。「発走の何分前に評価するか」が大きいほど、前のレースの結果が間に合わず入らない。
- **発走前の分析を押しのけない**: 結果は最も低い優先度(各ステップの先頭で期限が来た行を昇格し、タスクがあるあいだは結果は動かない)。期限を待つ planned の行が残る今日の DO でも動く。
- **止め方**: 取り込みだけを止める専用の設定は無い(cron ごと止めるなら「定時の自動実行」の止め方)。D1 の読み出しが失敗したときは、当日傾向なしで分析を続ける(警告ログだけ)。
- 検査: `test/race-day-result-sameday.test.ts`(積む行・全頭の判定・5 分おき 10 回・今日の DO で動く条件・fuzz)・`test/race-day-sameday-trend.integration.test.ts`(配線・D1 の統合・リークの対照)・core の `parse-race-result.test.ts`(`parseRaceFieldSize`)。

## exe からの移行機能の廃止(Issue #394〈#390 D-2〉。ユーザー決定 2026-10-19)
exe からクラウド版への移行は #167 で完了した。取り込みの API・DO・画面・形式の検証は、使わなくなったので削除した。**動作の記述(API・予算・画面)は、削除前のコミット `46410ab` の本節と `docs/current-spec.md` で読める。**
- **削除したもの**: `POST /api/migration/upload`・`GET /api/migration`、取り込みの DO のコード(`migration-core`・`migration-convert`・`migration-reader`・`migration-verify`)、移行画面(`#migration`)と設定画面の「exe から移行」の節、
  core の `ev/cloud-migration-format`(形式の検証。`@keiba/core/ev/cloud-migration-format` のサブパスも)、`scripts/measure-migration-import.ts`、保存側の移行専用のメソッド(`saveMigratedAnalysis`・`saveMigratedResult` ほか)。
- **DO `CloudMigration` の削除(Issue #402。ユーザー決定 2026-10-20)**: #394 では空の殻として残していたが、wrangler.toml の migration **v9**(`deleted_classes = ["CloudMigration"]`)で本番の DO と保存データ(kv 3 キー: 取り込みの状態・当日の予算・詳細が未完了の分析の記憶)を**不可逆に消した**(ユーザーが明示的に承認。記録は取り出さずに消す選択)。殻のクラス(`src/migration-do.ts`)と `worker.ts`・`smoke-worker.ts` の export も削除した。v3(作成)のエントリは、v9 が先行の migration を指す必要があるので消さない(migration は追記のみ)。分析・結果のデータ(D1・R2)はこの DO に無く、影響しない。
- **意図して残しているもの**:
  - **D1 の `analyses.exe_analysis_id` 列と部分一意索引 `idx_analyses_exe_id`**(migration 0008。D1 の migration は追加のみなので消さない)。移行で取り込んだ分析の行は、この列が NULL でない。書く経路も読む経路も無い。
  - 移行で取り込んだ分析・結果そのもの(D1 の `analyses` ほか・R2 の `analyses/{id}.json.gz`)。
  - **R2 の `migration/` の下**: 取り込みが失敗で終わっていたり途中で止まっていたりすると、アップロードされたファイル(`migration/<uuid>.ndjson.gz`)が残っている可能性がある(完了時は削除される)。本番の R2 は確認していない。**触っていない**。
- **一覧の並び**: `GET /api/analyses`(とレース画面の過去の分析)は**分析日時の降順**(同時刻は id の降順)。migration `0008` の索引 3 つ(`idx_analyses_analyzed_at`・`_race_analyzed`・`_kaisai_analyzed`)で、並べ替えの一時領域を使わず先頭の N 件だけを読む。この並びと索引は、移行とは関係なく今も使う。
- **結果の補完との関係**: 結果の補完(下)は、以前は移行の DO が `completed` のときだけ動いていたが、その条件は外した(本番の移行は `completed` だった)。
- **検査**: `test/analysis-list-order.integration.test.ts`(一覧の並び)、`test/bundle-guard.integration.test.ts`(CloudMigration が本番のバンドルに無い)、`scripts/test/cloud-config-guard.test.ts`(binding は 7 つ・migration は v1〜v9・`deleted_classes` は v9 の `CloudMigration` だけ)、smoke の H(旧い移行の API は受け付けない)。

## 検証画面(Issue #219。v1.32.0。**デプロイ後の最初の `GET /api/verify` で、D1 の読み取り行数の実値を確かめる**)
exe の検証画面のうち、累積回収率と配分ベースの回収率を、一覧の「検証」リンク(`#verify`)から見られる。集計は新しい DO `VerifyReportDO`(migration v5・binding `VERIFY_REPORT`)が、core の `computeVerifyReport`(exe と同じ関数・同じ設定)で行い、結果を 3 区分(全体/中央のみ/地方のみ)同時にキャッシュする。仕様と実測は `docs/current-spec.md` の「クラウド版の検証画面(回収率)」。
- **API**: `GET /api/verify?venue=all|central|nar[&refresh=1]`(GET だけ。Worker は DO を呼ぶだけで D1・R2 に触れない)。応答の `status`: `ready`・`preparing`(旧い分析の発走時刻を確認中。画面が 3 秒ごとに取り直す)・`throttled`。
- **閲覧者(Issue #263)**: 閲覧者にも開く(入口も出る)が、**閲覧者の要求は集計のやり直しを起こさない**。管理者だけが DO の `getReport`(再計算しうる・`refresh=1` を受ける)に届き、閲覧者は `getViewerReport`(キャッシュを読むだけ。D1・R2・アラーム・柵の記録に触れない。`refresh` は無視)に届く。キャッシュが無ければ `not-computed`(「まだ集計されていません」)。応答から診断の細目(`rowsRead` など)と追加指示の全文を落とす。画面に「更新」ボタンは無い。仕様は `docs/current-spec.md` の「閲覧者の検証画面」。
- **D1 migration 0009**(`analyses.start_time`。追加のみ): 先読み疑いの判定に要る発走時刻の写し。**デプロイの前に migration を適用する**(deploy-cloud.yml が順序を保つ。`/api/health` の D1 の検査が 0009 の列を読むので、未適用のまま新しい Worker が出ると `d1.ok=false` で気づける)。既存の分析(移行した旧い行を含む)の列は NULL で、**最初に画面を開いたときから、DO がアラームで R2 の詳細を読んで少しずつ埋める**(2,225 件で、ローカルの実測は約 1 分。R2 の読み出しは Class B の柵の内側)。埋まるまで集計は出ない(「準備中」)。
- **D1 migration 0013**(`race_results.scratched`。追加のみ。Issue #72): 結果ページの着順欄が「取消」「除外」の馬の印(NULL=記録なし・0=取消・除外でない・1=取消・除外)。検証画面の配分ベースの回収率が、取消・除外の馬への買い目を返還として数える。**デプロイの前に migration を適用する**(deploy-cloud.yml が順序を保つ。`/api/health` の D1 の検査が 0013 の列も読むので、未適用のまま新しい Worker が出ると `d1.ok=false` で気づける。結果の保存の UPSERT がこの列を書くので、未適用のままだと結果の保存がすべて失敗する)。旧い行は NULL のままで、検証では従来どおり不的中として数える(結果を取り込み直すと埋まる)。番号が 0013 なのは、0011(#259)・0012(#226)が先に入る予定のため。
- **費用の柵**: 再計算は 5 分に 1 回・1 日 20 回まで。1 回の D1 の読み取りは表の行数の合計(ローカルの合成データで 99,103 行)。Free の 500 万行/日の約 40% が上限になる。応答の `diag.rowsRead` が実値なので、**本番の最初の呼び出しの値を見て、買い目が多くて 1 回が大きければ `cloud/src/verify-core.ts` の `VERIFY_DAILY_LIMIT` を下げる**。
- **測定の再現**: `pnpm tsx scripts/measure-verify.ts [--bets 12] [--versions 1] [--instruction-length 0] [--repeat 5]`(リポジトリのルートで。Linux のみ。ローカルの workerd だけを使い、本番には触れない。実行中に `cloud/wrangler.measure-verify.generated.toml` を作る〈`.gitignore` 済み〉)。
- **検証画面(2)(Issue #220。v1.35.0)**: 補正方向×結果・キャリブレーション(5% 刻み 20 帯)・印別的中率・プロンプト版別の比較(版別のキャリブレーションは開閉)を足した。`GET /api/verify` の `ready` 応答に `promptVersions`(版別は区分に依らず全体。画面が使う項目だけに射影)が加わり、**DO の kv のキャッシュの形式の版を 1 → 2 に上げた**ので、デプロイ後の最初の `GET /api/verify` が 1 回再計算する(1 日 20 回の数に入る)。版別の応答の大きさは追加指示の長さで決まる(追加指示が 2,000 文字の版が 13 個あるとき、ローカルの合成データで応答の本文が約 118KB)。**デプロイ後の応答の大きさで実際の版の数・追加指示の長さを確かめる**。実測の表と手順は `docs/current-spec.md` の「クラウド版の検証画面(2)」。

## 日報(Issue #235。**公開すると、その日が静かになった時点で LLM を 1 回呼び、Discord に要約を送る**)

その日に発走前の分析をした全レースの予想と結果から、統計(決定的に計算)と LLM の振り返り(良かった点・改善点)の「日報」を作り、web に保存して Discord に要約を送る。仕組み・条件・記録は `docs/current-spec.md` の「クラウド版の日報」。

- **いつ作るか**: 時刻・曜日の決め打ちなし。日単位の DO が、計画が確定し・計画中のレースも発走前のタスクも結果の取り込み待ちも無くなったとき(`src/day-quiet.ts`)に、日報の DO(`DAILY_REPORT`。`src/daily-report-do.ts`)へ 1 回だけ依頼する。**ただし、手動で分析したレースの開催（競馬場・日）の最終レースの発走時刻（時刻の下限。#291）より前は依頼しない**（先に分析したレースの結果がそろっただけで日報が作られ、あとから分析するレースが抜けるのを防ぐ）。下限の時刻にはアラームで起きて判定する（#298: 下限の起床が別の仕事に消費されても、仕事が尽きたあとに判定が 1 回行われる）。23 時の cron は前日以前の最大 3 日の取り残しを補う。手動は画面の「この日の日報を作る」(`POST /api/reports/run`)。**cron は増やしていない**。
- **古さの上限**: auto・catchup の依頼は JST の今日から 3 日前までの開催日に限る(それより古い日は `too-old` で断る。LLM に出ない)。手動は上限なし。デプロイ初日の日報は最大 4 日分(今日と 3 日前まで)。LLM の呼び出しの回数は、**ジョブ内の試行の単位**で、通常 4 回(1 日 1 回)・最悪 8 回(1 日 2 回まで。`REPORT_MAX_LLM_ATTEMPTS`)。**HTTP の本数**は SDK の自動再試行を切っている(`LLM_SDK_MAX_RETRIES = 0`)ので試行と同じだが、自動選択したモデルが HTTP 400/403/404 で拒否されたときだけ、固定モデルでもう 1 本送る。拒否の記憶は DO が生きている間だけ残る(DO が作り直されるたびに、もう一度 1 本余分に送りうる)ので、**最悪は 16 本(8 試行 × 2)**。
- **手動の作成**: 押した時点の分析と結果で作る(画面に固定文言で注意を出す)。今日の日付のときは強めの注意。通常の作成は日報がある日を上書きしない(`exists`)。作ったあとの作り直しは、下の「作り直し」(Issue #268。管理者だけ)。
- **作り直し(Issue #268)**: 日報がある日の画面に、**管理者だけ**「日報を作り直す」が出る(閲覧者には出さず、サーバも管理者専用の `POST /api/reports/run` に `regenerate: true` を付けたときだけ受ける)。押すと**確認の段階**(費用・置き換え・元に戻せない・1 日の回数の上限・Discord に送らない)が出て、「作り直す」を選ぶまで依頼しない。**自動の作り直しはしない**(cron・日単位の DO の依頼は従来のまま)。
  - 日報の DO の `requestReport` に `mode: "regenerate"` を足した(別の入口は作らない)。日報が無い日は `not-exists`(409)、作成中は `in-progress`(409)、**JST の 1 日あたり全体で 3 回(`REPORT_REGEN_DAILY_LIMIT`)を超えると `daily-limit`(429)**。受理したときだけ数える(断った依頼は数えない。失敗した作り直しも返さない)。数えた回数は日報の DO の kv の `regen`(`{ day, count }`)。
  - 作り直しは同じ段階(list → gather → generate → save)を通り、4 週の累計・「もしも」・惜しかったレースを**作り直す時点の D1 から再計算**する(前の日報から何も引き継がない)。D1 を書くのは save だけで、`replaceReport`(1 文の UPSERT)。それまでの失敗では前の日報は変わらない。**版は残さない**(前の日報の本文・`llm_calls_json` は置き換わる)。
  - **LLM の文章がある前の日報を、文章の無い新しい記録で潰さない**: 新しい記録の `model` が NULL(LLM が使えなかった)で前の日報に `model` があるときは置き換えず、作り直しのジョブを `failed` にする(画面は「前の日報のままです」)。前の日報が統計だけなら、文章の有無にかかわらず置き換える。
  - **Discord には送らない**: 通知の送信は `runNotify` の 1 箇所だけで、作り直しの save は通知の段階に進まず終わる(`daily-report-core.test.ts` が、作り直しの送信 0 回と、対照の通常の作成の 1 回を固定している)。
  - 画面は、依頼のあと 5 秒ごとに本文を取り直し、**作成時刻が変わったら完了**、作り直しのジョブ(`job.regenerate`)が failed なら失敗と出す。`GET /api/reports/{date}` は、**管理者の要求に限り**日報があっても日報の DO の進行状況(`job`)を付ける(閲覧者は DO を呼ばない)。
- **画面**: トップの「日報」→ `#report`。日付ごとに、成績のタイル・良かった点・改善点・券種別/印別・レースごとの着順と買い目の結果。
- **確認**: `pnpm run report:prompt`(`-- --races 36` で 36 レース)は、偽のデータで LLM に渡す最終プロンプトと Discord の embed を表示する。**実 API・netkeiba には出ない**。
- **直近 4 週の累計と見込みの的中数(Issue #264)**: `generate` の段階で、その日を除く直前 27 日を D1 から再集計(`readPeriodStats`。6 文を 1 回の batch)してその日の統計に足し、LLM に「その日」「直前 27 日」「直近 28 日の累計」を渡す。評価は「分析時点の的中確率の合計(見込み)」との比較で書かせ、「偶然」は数字で示せるときだけ・総括で多くとも 1 回にさせる。読み出しに失敗したら再試行して、それでも駄目なら failed(累計なしの日報を確定させない)。migration なし。画面と Discord にも累計と「見込み X 点・実際 Y 点」を出す。実測(`measure-period-cpu.ts`・テスト)と仕様は `docs/current-spec.md` の該当節。近似での確認は `pnpm run report:prompt -- --scenario S1..S6`(`--old` で旧プロンプト)。
- **「もしも」(Issue #272)**: 印の定型の買い方(◎単勝・◎複勝・◎-〇ワイド・◎-〇馬連・◎〇▲の3連複を各 100 円)の成績を、その日と直近 28 日の累計で出し、組合せ型が的中したのに買っていなかった「惜しかったレース」(その日だけ、最大 3 件)も出す。判定は実際の買い目と同じ `judgeBets`(判定不能と、必要な印が無い「対象外」を分けて数える)。D1 の追加クエリは無い(4 週の再集計の行を使う)。仕様は `docs/current-spec.md` の該当節。
- **止め方**: LLM を止めるなら Worker の secret `ANTHROPIC_API_KEY` を削除(統計だけの日報になる)。Discord を止めるなら `DISCORD_WEBHOOK_URL` を削除。日報の作成そのものを止める必要があるときは、`wrangler.toml` の `DAILY_REPORT` の binding を外してデプロイする(日単位の DO は日報の DO が無い構成では依頼しない)。
- **コスト**: LLM は 1 日 1 回(`analysisModel` の設定に従う)。D1 の読み取りは 1 日あたり数十クエリ、書き込みは日報の保存 1 行に加えて、R2 から詳細を読んだ分析 1 件につき 1 回(R2 の読み出しの回数を `r2_ops` に UPSERT する `countRead`。同じ行の更新なので行は増えないが、書き込みとして数える。1 レースにつき分析が 1 件で 36 レース分なら約 37 回。同じレースを複数回分析した日は、読んだ分析の件数ぶん増える)。R2 の読み出しは 1 レースにつき 1 回(柵の対象)。

## スコアリングの重み(Issue #218。v1.31.0。**保存した重みは、保存後に始まる事前分析・発走前の分析から使われる**)
- **何をするか**: exe の設定にある重み13項目(バイアス7・基礎6)を、設定(`cloud_settings`)と設定画面に足した。分析の `scorerConfig` に渡す(これまでは渡さず、core の既定値で動いていた)。キーは平坦な接頭辞つき(`biasWeightVenue`・`baseScoreWeightRecentForm` など。exe のキーとの対応は `src/settings.ts` の `SCORING_WEIGHT_FIELDS`)。
- **既定値・検証**: 既定値は core の `DEFAULT_SCORER_CONFIG`(= exe)と同じ(一致をテストで固定)。検証は有限な数で 0 以上(上限なし。exe の `isValidWeight` と同じ規則だった。exe の述語は #393 で削除した)。D1 の行に重みが無ければ(今の本番)既定値で動くので、**重みを変えなければ今までと同じ結果**。D1 のスキーマは無変更(migration は無い)。
- **どのタイミングの重みか**: 事前分析も発走前の分析も、**取得ステップで読んだ設定のスナップショット**の重みで計算する(`race_day_tasks.settings_json`)。取得のあとに設定を保存しても、実行中のタスクは取得時の重みのまま。朝の取得ステップが設定を1回読むようになった(読めなければ再試行 → 尽きたら failed)。朝の prior と発走前の分析は別のタスクなので、朝のあとに重みを保存すると、その日の両者は別の重みになる(朝の prior は画面表示用で、発走前の分析は自分で prior を計算する)。
- **画面**: 設定画面に「スコアリングの重み」の節(13欄・「重みを既定値に戻す」ボタン〈下書きだけ戻す。保存はしない〉)。**騎手成績の重みは、今の分析が騎手の当該コース成績を scorer に渡さないため、変えても結果が変わらない**(exe も同じ。補助文に書いた)。
- **検査**: `test/settings.test.ts`・`test/scorer-config.test.ts`・`test/race-day-weights.test.ts`・`scripts/test/cloud-settings-defaults.test.ts`、画面は `test/client-settings-form.test.ts`・`client-view-settings.test.ts`・`client-app-settings.test.ts`。**実機(スマホ)での13欄の見た目・入力は自動検査できない**(デプロイ後にユーザーが確認する)。

## 結果の補完(Issue #217〈#167-C〉。v1.30.0。移行の完了後の夜間から自動で動いている。Issue #394 で、移行の状態に依存しなくなった)
exe から移した分析のうち、exe で結果を取り込まなかったレースは、移行後も `race_results` に行が無いまま残る。毎晩の自動取り込み(上の「結果の自動取り込み」)は前日までの 7 日だけなので、それより古いレースの結果を、**夜間に少しずつ自動で**取り込む(手動のボタンは無い)。仕様と実測は `docs/current-spec.md` の「クラウド版の結果の補完」。
- **担当**: 新しい DO `ResultBackfill`(`src/result-backfill-do.ts`。wrangler.toml の migration **v4**・binding `RESULT_BACKFILL`・単一インスタンス)。状態機械は純ロジックの `src/result-backfill-core.ts`。**取得と保存は新しく書かず、既存の `dispatchResultImports` で日単位の DO(`RaceDay`)に依頼する**(`requestResultImport` の呼び出し箇所は `result-dispatch.ts` の 1 つのまま)。netkeiba には、依頼を受けた日単位の DO が gate 経由・1 レースずつ・最低の優先度で出る(中央/地方のホストの違いは `raceResultUrl` が場コードで選ぶ)。
- **対象**: `analyses` に行があり `race_results` に行が 1 件も無い、開催日が昨日(JST)以前のレース(exe 由来かどうかは区別しない)。**開催日が NULL の分析は対象外**(日単位の DO の宛先が決まらない。中央の race_id から開催日は導出できない)。件数は `GET /api/results/backfill` の `undated` に出る(移行画面は Issue #394 で廃止したので、見る画面は無い)。
- **いつ動くか**: ①**移行の状態は見ない**(Issue #394。以前は移行の DO が `completed` のときだけ動かしていた) ②**JST 01:00〜06:00 の間だけ**(事前分析の cron〈21:00・23:00〉・発走前の分析の時間帯を避ける) ③**1 晩 150 レースまで・1 回 30 レースまで**(1 つの開催日だけ。新しい日から) ④**飛行中のチャンクは常に 1 つ**(日単位の DO は gate への呼び出しを 1 本に直列化するので、補完が gate に並べるのは同時に 1 本) ⑤依頼の前に gate の状態(`status()`)を読み、ブレーカーが開いていれば解除の 1 分後まで、待ちが 4 以上なら 5 分待つ(**既存の毎日の自動実行が常に先**)。
- **起動**: cron の `scheduled` が毎日 `kick()` を呼ぶ(アラームが無ければ張るだけ)。`GET /api/results/backfill` の読み取りでも、アラームが無ければ張り直す(自己回復)。失敗しても事前分析の計画・結果の依頼を失敗させない。
- **取得できないレース**: 永続的な分類(`not-confirmed`・`no-payout`・`parse-error`・`incomplete`、および依頼の前の検査で落ちる `invalid-race`)は 1 サイクル(日単位の DO の 3 試行)で永久に除外。**ただし系統的な障害**(1 つのチャンクで取り込みが 0 件かつ失敗が全件、同じ永続的な分類。netkeiba が夜間に 200 のメンテナンス画面を返す等)は一時的な扱い(晩数に数える)にし、その晩のレースを一括で永久に除外しない(本当に未確定のレースも 3 晩目には除外される)。一時的な分類(`fetch-failed`・`save-failed`・40 分たっても進まない `stalled`)は 1 晩に 1 回、3 晩目で除外。gate の都合(`blocked`・`busy`)・依頼の失敗は晩数に数えずその晩は止め、5 晩続いたら除外。**除外は `backfill_race` の記録(DO の SQLite)で、無限には続かない**。
- **D1 の書き込み**: 結果 1 レースの新規保存は 38〜62 行(保存済みの結果ページ 14 本の実測。再現: `cd cloud && pnpm exec vitest run test/result-rows-written.integration.test.ts`)。150 レース/晩なら多くとも約 9,300 行で、Free の 10 万行/日の約 9%。
- **観測**: `GET /api/results/backfill`(GET だけ・Access の後ろ)→ `{ ok, state, remaining, undated, imported, abandoned: { total, byClass }, tonight: { night, dispatched, limit }, inflight, nextRunAt, window }`。`state` は `ready`・`running`・`paused`・`waiting-window`・`done`・`disabled`(`RESULT_BACKFILL_NIGHTLY_LIMIT="0"` で止めたとき)。画面は無い(Issue #394 で、移行画面の 1 行を廃止した)。管理者がこの API を直接開いて見る。`migrationState` の項目と `waiting-migration` の状態は Issue #394 で無くした。
- **上書き(下げる方向だけ)**: Worker の var `RESULT_BACKFILL_NIGHTLY_LIMIT`(1〜150 の整数。それ以外・150 を超える値は無視)。
- **止め方**: Worker の var `RESULT_BACKFILL_NIGHTLY_LIMIT` を **`0`** にしてデプロイする(完全一致の `"0"` だけ。前後の空白は無視)。補完の DO は `kick` でアラームを張らず、起きても何もしない・アラームを張り直さない(止める前に張られていたアラームは、起きた時点で連鎖が終わる)。`GET /api/results/backfill` の `state` は `disabled`。結果の自動取り込み(cron の 7 日)は止まらない。再開するには var を消す(または 1〜150 にする)。cron ごと止めるなら上の「定時の自動実行」の止め方(`crons = []`)。
- **smoke・CI**: `cloud/smoke.ts` のすべての構成が `RESULT_BACKFILL_NIGHTLY_LIMIT:0` で動く(CI の smoke が補完の窓に当たっても netkeiba に出ない。`scripts/test/cloud-config-guard.test.ts` が固定)。**窓の中でも smoke を実行してよい**。
- **検査**: `test/result-backfill-core.test.ts`(状態機械・窓・上限・gate・除外・永続)・`test/result-backfill-repository.integration.test.ts`(ローカルの D1)・`test/result-rows-written.integration.test.ts`・`test/handler-backfill.test.ts`・`test/scheduled.test.ts`(kick)・`test/bundle-guard.integration.test.ts`・`scripts/test/cloud-config-guard.test.ts`・smoke(構成 H)。

- **段階 2: 確定の単勝オッズ・人気の補完(Issue #259)**: 段階 1(未取込の結果)が尽きたら、結果はあるがオッズが 1 頭も入っていないレース(`race_results.win_odds` が全頭 NULL。migration 0011 より前に取り込んだ分)を、同じ仕組み(窓・1 晩 150 レース・1 回 30 レース・gate の都合・失敗の扱い)で少しずつ埋める。結果ページを取り直して、**確定の単勝オッズ・人気だけ**を NULL の列に保存する(着順・払戻・組合せ払戻は上書きしない)。取り込めたレースは `backfill_race` に `fill_done` で残し、二度と列挙しない。**Issue #270 で、取消・除外の記録(`race_results.scratched` が NULL の旧い行のうち、着順が NULL の行)の補完も同じ取得 1 回で行うようにした**(`saveScratched`。NULL の行にだけ書く)。`GET /api/results/backfill` の `winOdds`(`remaining`・`undated`・`filled`・`scratchedMissing`・`abandoned`)で進捗が分かる。開催日が NULL の分析のレースは対象外。仕様と実測は `docs/current-spec.md` の「クラウド版の確定単勝オッズ・人気の保存と補完」。検査: `test/result-win-odds.integration.test.ts`・`test/result-win-odds-backfill-repository.integration.test.ts`・`test/result-backfill-core.test.ts`(段階 2 の節)・`test/race-day-result.test.ts`(`winOddsOnly` の節)。

## 手動起動の入口(Issue #180)
**管理者だけ**(Issue #238。閲覧者は 403)。Access の後ろの2つのルート(使い方・仕様は `docs/current-spec.md` の「手動起動の入口」)。**netkeiba への取得の起点は、認証の後ろの手動の操作だけ**(この POST の予約・一括の予約〈`POST /api/analyses/run/bulk`。Issue #251〉・下の `GET /api/races`・`GET /api/netkeiba/check`。ほかに、定時の起点は cron の `scheduled` の `requestPlan` 1 つ〈Issue #206。手動 4 + 定時 1 の計 5 つ〉。さらに結果の取り込みの依頼〈Issue #208。cron と `POST /api/results/import` が共有する `dispatchResultImports` の中の 1 箇所〉で、呼び出し箇所は計 6 つ)。呼び出し箇所の数は `scripts/test/cloud-config-guard.test.ts` が固定する。
- `POST /api/analyses/run` — 本文 JSON `{"race_id": "202603020211", "kaisai_date": "20260628", "mode": "morning"}`。`mode` は `morning`(省略時。朝の取得と prior。D1・R2 には書かない)か `pre_race`(発走前の分析。LLM を使う〈API キーが未登録なら LLM なしで保存〉。D1・R2 に保存)。**同じオリジンのページから**(`Origin` が必要。curl で試すときは `-H "Origin: https://<自分の Worker のホスト>"` と `-H "Content-Type: application/json"` を付ける)。202 で予約され、取得 → 計算はアラームの中で進む(中央16頭で約 40 秒)。
- `GET /api/analyses/status?kaisai_date=20260628[&race_id=202603020211]` — 状態と、朝の prior の最小限。

## 読み取りの API(Issue #183)
**閲覧者にも許す**(Issue #238)。Access の後ろの GET が2つ(仕様の詳細は `docs/current-spec.md` の「スマホ画面のための読み取り API」)。
- `GET /api/races?kaisai_date=20260628&venue=central|nar` — 開催日のレース一覧(場 → R の順)。`venue` は必須。開催日の DO(RaceDay)が、gate 経由・DO のキャッシュ(6 時間)で取る。**netkeiba に出うる GET**(HEAD は 405。`Sec-Fetch-Site` が `same-origin`・`none` 以外なら 403)。開催なしの日は `races: []`。取得の失敗は 503 `netkeiba-unavailable`(`reason`: `blocked`・`busy`・`failed`)。
  **デプロイ後の実機確認**: Access でログインしたブラウザで、開催のある日と開催のない日を開く。公開前の日・遠い未来・過去の日付で netkeiba が何を返すかは、まだ実測していない。
- `GET /api/analyses/{id}` — 分析1件(馬名つき・配分つき)。`rawResponse`・`contributions`・raceSnapshot の全体は返さない。R2 の柵に達した・R2 に無いときは、馬名なしの同じ形(`detail: "missing"`)。**詳細が present のとき、D1 の書き込みが1行ある**(`r2_ops` の Class B の +1)ので、画面から自動で繰り返し呼ばない。
- 検査: `test/race-day-list.test.ts`・`test/handler-races.test.ts`・`test/analysis-view.test.ts`・`test/handler-analysis-detail.integration.test.ts`、smoke。

## 設定(Issue #178)
発走前の分析の設定(資金・1レース上限・ケリー係数・組合せオッズの取得・各券種の配分など)は D1 の `cloud_settings` の1行(`id = 1`)。**行が無ければ全項目が exe の既定値**(資金・1レース上限は 0 = 配分提案なし、組合せオッズの取得は OFF)。
**編集は Issue #189**(下の「設定の API」と「設定画面」)。直接 D1 に入れてもよい: `wrangler d1 execute DB --remote --command "INSERT INTO cloud_settings (id, settings_json, updated_at) VALUES (1, '{\"bankroll\":1000000,\"perRaceCap\":100000}', datetime('now')) ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at"` のように入れる(項目と検証は `cloud/src/settings.ts`)。

### 設定の API(Issue #189)
- `GET /api/settings` — `{ "ok": true, "settings": {…31項目。camelCase}, "source": "default"|"d1"|"invalid" }`。`default` は行が無い、`invalid` は行があるが JSON として読めない、またはオブジェクトでない(`null`・`[]`・`123` など。どちらも既定値を返している)。**読む側**の範囲なので、D1 に手で入れた不正な項目は、その項目だけ既定値になって返る。D1 の失敗は 503(`d1-error`。文面なし)。GET だけ(HEAD・PUT 等は 405。`Allow: GET, POST`)。
- `POST /api/settings` — 本文は **31項目すべて**の JSON(既存の16項目 + スコアリングの重み15項目)(全項目の置き換え。部分更新は受けない)。成功は 200 で `{ "ok": true, "settings": {…保存した設定} }`。**同じオリジンのページから**(`Origin` が必要。`POST /api/analyses/run` と同じ守りで、`readJsonObjectBody` を共有する)。順序: Origin(403)→ Content-Type(415)→ 本文の大きさ(413。上限は **16 KiB**。run は 1 KiB)→ JSON のオブジェクト(400)→ 項目の検証(400)→ 保存(D1 の失敗は 503)。
  - 項目が欠けている・未知のキーがある・範囲外の値があるときは 400(エラーを返さずに既定値へ戻すことはしない)。本文は固定の message と、欠けた・範囲外の**既知の項目名**(`fields`)。入力の値・未知のキー名は返さない。
  - **範囲(書く側)**: bankroll 整数 0〜1億 / perRaceCap 整数 0〜1000万 / evThreshold > 0 / kellyFraction **0.05〜1**(読む側は 0〜1。exe の画面と同じ下限) / clipVariant `default`・`wide15` / **analysisModel `auto`・`sonnet`・`opus`・`haiku`(既定 `auto`。cloud 専用。読む側も書く側も同じ列挙。項目が無い・不正な値を読むと `auto`)** / include 系は真偽値 / **preRaceOffsetMinutes 整数 10〜180(既定 45。cloud 専用。毎晩 21:00 の翌日分の計画で読む〈#166・#206・#249〉)** / additionalInstruction **2,000 文字まで**(UTF-16 コード単位。読む側には上限が無い。#179 のプロンプトの組み立ては自分でも切り詰めること)。
  - 書く側は読む側の部分集合(書ける値は必ず読める)。述語は `cloud/src/settings.ts` の `CLOUD_SETTINGS_RULES` に項目ごとに1か所。
  - 検査: `test/settings.test.ts`(境界値の表・保存 → 読み戻し)・`test/handler-settings.test.ts`・`test/handler-json-guard.test.ts`(守りの順序を run と同じ表で)。

### 設定画面(Issue #189。`#settings`)
- **入口**: トップ(一覧の画面)の「設定」リンク(`#settings`)。`#settings` の**完全一致**のときだけ設定画面(`#settings&date=…` などは従来どおり)。戻るは `#`(今日・中央の一覧)。
- **項目と並び**: exe の設定画面に合わせる(EV閾値 → 組合せオッズの取得 → 各券種を配分に含めるか〈ワイド・馬連・枠連・馬単・三連複・三連単〉→ 資金・1レースの上限・ケリー係数 → 追加指示 → クリップ幅)。続けて cloud 専用の「LLM分析のモデル」(選択肢は「自動(最新の Sonnet、既定)」「Sonnet(最新版)」「Opus(最新版)」「Haiku(最新版)」。補助文は、発走前の分析で LLM を使うときだけ効くこと・「自動」はアプリの推奨に任せる設定で今は最新の Sonnet・Opus は Sonnet より費用が高く Haiku は安くなる〈金額・倍率は書かない〉・使えないときは固定モデルで続ける・保存後は次に始まる発走前の分析から、と注記。Issue #158)。末尾に cloud 専用の「発走の何分前に評価するか」(「変更は、毎晩 21:00(日本時間)に行う翌日分の事前分析の計画から反映されます。すでに計画した日の分は変わりません。」と注記。Issue #206 で、旧「定時の自動実行を入れるまで効きません」から変更)。ラベルは exe の共有定数を流用し、補助文は cloud の実際の挙動に合わせた(**追加指示・クリップ幅は、「発走前の分析で LLM を使うときに効きます。API キーが未登録の間は LLM を使わないので、変更しても分析の結果は変わりません」** と注記。キーの有無のどちらでも嘘にならない書き方。画面に Issue 番号は出さない〈Issue #195〉)。
  その後ろ(保存ボタンの前)に「スコアリングの重み」の節(Issue #218。下の「スコアリングの重み」)。API キーと Discord の Webhook は出さない(Worker の secret)。LLM の ON/OFF と上限は作らない。
- **取得**: 開くと `GET /api/settings` だけ(一覧・板・レース・分析は取らない)。失敗は自動で再試行せず、「再読込」(未保存の入力は捨てる)だけ。`source` が `default` なら「まだ保存されていません(既定値を表示しています)」、`invalid` なら「保存済みの設定が読めないため、既定値を表示しています」。
- **追跡中も入力中の欄を壊さない**: 設定画面の**強制なしの再描画**(追跡のポーリング・他の取得の完了など、設定画面の外の原因)は、最後に強制描画したときの内容(画面に出ている内容)から木を作る。打っている途中の下書きは、次の強制描画(保存・再読込・取得完了・検証エラー・失敗)まで木に出さない(木が同じなので DOM を置き換えず、フォーカス・スマホのキーボードが保たれる)。保存は最新の下書きを読む。
- **下書きと保存**: 入力は下書きを書くだけで再描画しない(数値欄・追加指示は `input`〈打つたび〉と `change`、チェックボックス・選択は `change`)。保存・再読込・失敗の直後は強制的に再描画する。**保存の押下時**に項目ごとに検証し(エラーは項目の下)、OK なら全 30 項目を POST する。保存中は入力欄・保存ボタンが無効(二重に送らない)。サーバの失敗は固定の文言(入力は残る)。成功は「保存しました。次に実行する発走前の分析から使われます。」。画面を離れたら下書きを破棄する。
- **検査**: `test/client-settings-form.test.ts`・`client-view-settings.test.ts`・`client-app-settings.test.ts`・`client-api-settings.test.ts`・`client-api-settings-contract.test.ts`・`client-dom.test.ts`・`client-bundle.test.ts`(生成物を偽の DOM で実行)。
- **実機(スマホ)で確かめること(自動検査できない)**:
  - **入力の直後(キーボードを閉じずに)「保存」をタップしたとき、直前の入力が保存に含まれること**。`change` は入力欄を離れたとき(blur)に発火し、click との順序はブラウザ次第で観測できないので、**数値欄・追加指示は `input`(打つたび)でも下書きを書く**ようにした(blur の順序に頼らない)。実機で、打った直後に保存して、保存後の表示が打った値であることを確かめる。チェックボックス・選択は選んだ時点で `change` が届く。
  - 数値欄で数字のキーボードが出ること(`inputmode`)。textarea・select の見た目と、チェックボックスのタップのしやすさ(44px)。
  - 保存のあとにページを再読み込みして、保存した値が出ること。画面を離れて戻ると、未保存の入力が消えること。
