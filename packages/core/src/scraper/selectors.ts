/**
 * netkeibaのHTML構造に依存するCSSセレクタ・正規表現を1ファイルに集約する。
 *
 * 仕様の必須制約: 出馬表・レース一覧のセレクタはすべてここに定数として置き、
 * パーサーはこれを参照する。サイトの構造変更時の修正箇所を1箇所に閉じ込めるため。
 *
 * セレクタメモの出所: docs/phase1-scraping-plan.md「出馬表(shutuba.html)の主要セレクタメモ」。
 */

/** レース一覧サブHTML(race_list_sub)のセレクタ。 */
export const RACE_LIST_SELECTORS = {
  /** 会場ごとのグループ(dl)。 */
  group: "dl.RaceList_DataList",
  /** グループ見出し内の会場タイトル(例: <small>2回</small> 福島 <small>2日目</small>)。 */
  groupTitle: "p.RaceList_DataTitle",
  /** 1レース分の項目(li)。 */
  item: "li.RaceList_DataItem",
  /** レースID を含むリンク(race_id クエリ付き)。 */
  itemLink: 'a[href*="race_id="]',
  /** レース番号(例: 11R)。 */
  raceNumber: ".Race_Num",
  /** レース名(切り詰められている場合あり)。 */
  itemTitle: ".ItemTitle",
  /**
   * 時刻・距離・頭数を含むデータ枠。
   * 頭数(例: 16頭)は中央では span.RaceList_Itemnumber でラップされるが、地方(NAR)では
   * ラップの無いプレーンテキストで入るため、専用セレクタは持たずこの枠のテキスト全体
   * (PATTERNS.entryCount)から正規表現で取り出す(中央・地方で共通のロジックにするため)。
   */
  raceData: ".RaceData",
  /** 会場見出し内の回次・日次の注記(<small>2回</small> など)。会場名抽出時に除去する。 */
  titleAnnotation: "small",
  /**
   * グレードラベル(テキスト方式)。
   * 実測(2026-06-24 浦和さきたま杯 Jpn1・2026-07-12 盛岡やまびこ賞 重賞・2026-07-13 瑞鳳賞 OP)で、
   * NARは `Icon_Grade_None_Text Icon_GradeType Icon_GradeType{N} Icon_GradePos01` の内テキストに
   * "Jpn1"/"重賞"/"OP" 等がそのまま入ることを確認済み(class番号も併記されるがテキストを優先採用)。
   * 中央は同じ枠が `Icon_GradeType` のみ(Icon_Grade_None_Text クラス無し)で内テキストが常に空の
   * 画像アイコン方式のため、このセレクタではマッチしない(中央は下の `gradeIcon` の番号から読む。Issue #250)。
   * 詳細: docs/nar-scraping-plan.md。
   */
  grade: ".Icon_Grade_None_Text",
  /**
   * 中央のグレードアイコン(画像アイコン方式。Issue #250)。**レース名の横**(`.RaceList_ItemTitle` 内)のものだけを見る。
   * データ枠(`.RaceData`)の中にも別のアイコン(番号 13)があり、グレードではない。番号→ラベルは grade-label.ts。
   */
  gradeIcon: ".RaceList_ItemTitle .Icon_GradeType",
} as const;

/** 出馬表(shutuba.html)のセレクタ。 */
export const SHUTUBA_SELECTORS = {
  /**
   * レース名(ページ上部)。中央は `<h1 class="RaceName">`、地方は `<div class="RaceName">` とタグ名が異なる
   * ため、タグ名を問わないクラスセレクタにする(Issue #252: `h1.RaceName` 限定だと地方が常に空文字になっていた)。
   * 地方はこの要素の内側にグレードのテキスト(`<span class="Icon_Grade_None_Text …">Jpn1</span>`)が同居するので、
   * レース名を読むときは下の `raceNameGradeIcon` を除いてから読む。
   */
  raceName: ".RaceName",
  /** レース名の要素の内側にあるグレードのアイコン(中央はテキスト無し、地方は "Jpn1" 等のテキスト入り)。レース名からは除く。 */
  raceNameGradeIcon: ".Icon_GradeType",
  /**
   * 重賞グレードバッジ(タスク機能B 要修正2: 非重賞への無駄なAPI呼び出しを避ける事前判定)。
   * RaceName配下にIcon_GradeTypeクラスを持つ要素があるかどうかで判定する(有無のみ。
   * このセレクタによる判定では番号を解釈しない。グレードそのもの〈`ShutubaRaceInfo.grade`〉は下の
   * `gradeIconCentral`〈中央の番号〉・`gradeText`〈地方のテキスト〉で別に読む。Issue #250)。
   * 中央は<h1 class="RaceName">…<span class="Icon_GradeType Icon_GradeType3">、
   * 地方(NAR)は<div class="RaceName">…<span class="Icon_Grade_None_Text Icon_GradeType
   * Icon_GradeType19 …">Jpn1</span>とタグ名(h1/div)が異なるため、raceNameセレクタ
   * (h1限定)を使い回さず、タグ名を問わないクラスセレクタ(.RaceName)で自己完結させる
   * (実測: 2026-07-28 boss着手前ゲート裁定)。
   */
  gradeBadge: ".RaceName .Icon_GradeType",
  /**
   * 中央のグレードアイコン(Issue #250)。`h1.RaceName` に限る: 地方は `div.RaceName` でアイコンの番号が別体系
   * (Jpn1=19 など)のため、中央の番号の表を地方に当てないよう、タグ名で構造的に分ける。
   * グレードの隣に別のアイコン(番号 13)が並ぶレースがあり、番号の表に無い番号は無視される。
   */
  gradeIconCentral: "h1.RaceName .Icon_GradeType",
  /** 地方のグレードのテキスト(`Icon_Grade_None_Text` の内テキスト。例: "Jpn1"。Issue #250)。一覧の `grade` と同じクラス。 */
  gradeText: ".RaceName .Icon_Grade_None_Text",
  /** 発走時刻・距離・コース・天候・馬場を含む行。 */
  raceData01: ".RaceData01",
  /**
   * 天候のアイコン(`.RaceData01` の中。見出しの新しい形。Issue #521)。天候は `aria-label` の値(例: 晴・曇・雨)で読む。
   * アイコンのクラスは 2 系統ある(`Icon_Weather Weather02`・`Icon_Weather02 Icon_W01`。2026-10-28 の実測)ので、
   * 両方に当たる部分一致にする。旧い形のアイコンは `aria-label` を持たないので、このセレクタに当たらない。
   */
  weatherIcon: '[class*="Icon_Weather"][aria-label]',
  /**
   * 馬場状態の span(`.RaceData01` の中。見出しの新しい形。Issue #521)。芝・障害は `Item03`、ダートは `Item04`。
   * 風の `Item05` は含めない。
   */
  trackConditionItem: "span.Item03, span.Item04",
  /** 会場・条件・頭数などを含む行。 */
  raceData02: ".RaceData02",
  /** 出走馬の行。 */
  horseRow: "tr.HorseList",
  /**
   * 枠番(class が Waku1〜Waku8 と可変のため前方一致)。
   * 中央は数字が span で包まれるが、地方(NAR)は td 直下にテキストが入るため、
   * span を要求せず td 自体のテキスト(descendant textを含む .text()で両対応)を取る。
   */
  waku: 'td[class^="Waku"]',
  /** 馬番(class が Umaban1〜Umaban18 と可変のため前方一致)。 */
  umaban: 'td[class^="Umaban"]',
  /** 馬情報セル(実データ行の判定にも使う)。 */
  horseInfo: "td.HorseInfo",
  /** 馬名+horse_idリンク(title属性が馬名)。 */
  horseLink: "td.HorseInfo span.HorseName a",
  /**
   * 性齢セル(例: 牝3)・斤量セルの取得はいずれも位置依存(horseInfoの直後のtd = 性齢、
   * その次のtd = 斤量)。中央は性齢セルに class="Barei" が付くが、地方(NAR)は
   * class無しのtd内にspan.Ageで入るため、classに依存せず horseInfo からの相対位置で取る
   * (中央・地方で共通のロジックにするため)。
   */
  kinryoCell: "td",
  /** 騎手リンク(URL末尾が jockey_id、title属性が騎手名)。 */
  jockeyLink: "td.Jockey a",
  /**
   * 厩舎所在地ラベル。中央は Label1=美浦 / Label2=栗東、地方(NAR)は LabelGray に
   * 所属会場名(例: 高知・浦和)が入る。[class^="Label"] で両対応する。
   */
  trainerLabel: 'td.Trainer span[class^="Label"]',
  /** 調教師リンク(URL末尾が trainer_id、title属性が調教師名)。 */
  trainerLink: "td.Trainer a",
  /** 馬体重(増減)(例: 464<small>(-8)</small>)。 */
  weight: "td.Weight",
  /**
   * 取消・除外の行(Issue #154)。実測: 中央 202606040901(2026-09-27 中山1R・発走後に取得)の
   * 取消馬の行は `<tr class="HorseList Cancel" id="tr_">`。**完全一致のクラス `Cancel` で取る**
   * (メモ欄のボタン `Cancel_Btn01`・取消行のセルの `Cancel_NoData` など、`Cancel` を前方に持つ
   * 別クラスを巻き込まないため。前方一致の属性セレクタは使わない)。
   *
   * **未観測**: 発走前の時点・地方(nar.netkeiba.com)の出馬表・「除外」の文言。
   * いずれも中央の取消と同じ雛形・同じ印と見込んでいる(実物は無い。docs/current-spec.md 参照)。
   */
  cancelledRow: "tr.Cancel",
  /** 取消・除外の印(行内の `<td class="Cancel_Txt">取消</td>`。Issue #154。未観測の前提は上記)。 */
  cancelText: "td.Cancel_Txt",
} as const;

/** 全戦績(ajax_horse_results)のセレクタ。 */
export const HORSE_RESULTS_SELECTORS = {
  /** 戦績テーブル。 */
  table: "table.db_h_race_results",
  /** 行(ヘッダ行含む)。 */
  row: "tr",
  /** ヘッダ列セル(列数の基準にする)。 */
  headerCell: "th",
  /** データセル。 */
  dataCell: "td",
  /** 見出しのバー(馬名入りの `<h2>{馬名}の競走成績</h2>` を持つ)。出走歴なしの判定に使う(Issue #228)。 */
  heading: "div.cate_bar h2",
  /** 戦績が無い馬の本文ブロック(`<div class="contents">競走データがありません</div>`。出走歴のある馬の応答には無い)。 */
  emptyNoticeBlock: "div.contents",
} as const;

/**
 * 初出走馬(出走歴なし)の応答が `emptyNoticeBlock` に入れる文言(Issue #228)。
 * 実測(2026-10-10。中央の初出走馬3頭の応答すべてに有り、出走歴のある馬の応答27件〈既存フィクスチャ5 + 地方2歳戦の22頭〉すべてに無い)。
 */
export const HORSE_RESULTS_EMPTY_NOTICE = "競走データがありません";

/**
 * レース結果(result.html)のセレクタ。
 *
 * 注意: 文書全体には結果本体(全着順)以外にも tr を持つテーブルが複数ある
 * (プレミアムのラップサマリー等)。誤って余分な行を取り込まないよう、結果本体は
 * id=All_Result_Table にスコープする(resultTable 配下でのみ resultRow を探す)。
 */
export const RACE_RESULT_SELECTORS = {
  /**
   * 発走時刻・距離・コース・天候・馬場を含む行(タスク#27-A2: 面〈course_type〉解決に使う)。
   * SHUTUBA_SELECTORS.raceData01 と値は重複するが、セレクタ群はページ単位で自己完結させる
   * 既存規約(RACE_LIST_SELECTORS/SHUTUBA_SELECTORS等の作法)に合わせ、ここにも独立して持つ。
   */
  raceData01: ".RaceData01",
  /**
   * 会場・条件・頭数(`<span>10頭</span>`)を含む行(Issue #209: 全頭の着順がそろったかの判定に使う頭数)。
   * 結果テーブルとは独立に出る(結果の行が 0 件の発売前ページにも出ている)。
   */
  raceData02: ".RaceData02",
  /** 全着順テーブル(結果本体)。他テーブルの行と区別するため id で限定する。 */
  resultTable: "#All_Result_Table",
  /**
   * 出走馬の結果行(resultTable 配下でのみ使用)。
   * 中央は行に class="HorseList" が付くが、地方(NAR)は付かない(<tr >のみ)ため、
   * class に依存せず tbody の直接の子trを結果行とする(ヘッダ行はtheadにあり除外される。
   * resultTable スコープ内に他テーブルは無いため、余分な行を拾う心配もない)。
   */
  resultRow: "tbody > tr",
  /** 着順表示(td.Result_Num 内の順位)。 */
  finishRank: "td.Result_Num div.Rank",
  /**
   * 枠・馬番のセル(いずれも td.Num)。枠セルは class に Waku{n} を持つため、
   * パーサー側で Waku を持たない td.Num を馬番として選ぶ(枠と馬番の取り違え防止)。
   */
  numCell: "td.Num",
  /** 馬名リンク(title属性が馬名)。 */
  horseNameLink: "td.Horse_Info span.Horse_Name a",
  /**
   * ヘッダ行(thead 配下)。後3F・コーナー通過順の列インデックス解決に使う。
   * これらの列は複数セルが同じ class(class="Time" 等)を共有し class だけでは区別できないため、
   * ヘッダテキストから列位置を解決し、データ行側は同じ位置の td を位置ベースで読む
   * (parse-horse-results がヘッダ列数を基準に検証する流儀に準拠)。
   */
  headerRow: "thead tr.Header",
  /** ヘッダ列セル。 */
  headerCell: "th",
  /** データセル(位置ベースで後3F・コーナー通過順を取り出すために使う。resultRow 配下)。 */
  dataCell: "td",
  /** 払戻テーブル(単勝・複勝・馬連…を含む。ページ内に複数ある)。 */
  payoutTable: "table.Payout_Detail_Table",
  /** 単勝の払戻行。 */
  winRow: "tr.Tansho",
  /** 複勝の払戻行。 */
  placeRow: "tr.Fukusho",
  /** 払戻行の的中馬番セル(内部の空でない span が馬番)。 */
  payoutResult: "td.Result",
  /** 払戻行の払戻金額セル(内部で <br> 区切り。複数点あり)。 */
  payoutAmount: "td.Payout",
  /**
   * ワイドの払戻行(Issue #52)。行セレクタを直指定するため、文書内に払戻テーブルが
   * 複数(単勝・複勝・馬連を含む1つ目/ワイド・馬単・三連複・三連単を含む2つ目)存在しても
   * 取りこぼさない(実測: `fixtures/result_202602010605.html`・
   * `fixtures/nar_result_202630062407.html` はいずれも `tr.Wide` が2つ目のテーブルに入るが、
   * `class="Wide"` は文書中に1回だけしか出現しないため `.first()` を挟まずとも一意に取れる)。
   */
  wideRow: "tr.Wide",
  /** 三連複の払戻行(Issue #52)。wideRow と同じ理由で行セレクタを直指定する。 */
  trioRow: "tr.Fuku3",
  /**
   * 馬連の払戻行(Issue #114・#24-F1)。wideRow と同じ理由で行セレクタを直指定する。
   * 単勝・複勝と同じ1つ目の払戻テーブルに入る(実測:
   * `fixtures/result_202603020211.html`・`fixtures/nar_result_202654071210.html`。
   * `class="Umaren"`は文書中に1回だけしか出現しない)。
   */
  quinellaRow: "tr.Umaren",
  /**
   * 馬単の払戻行(Issue #121・#24-F2)。wideRow/trioRow と同じ理由で行セレクタを直指定する。
   * ワイド・3連複と同じ2つ目の払戻テーブルに入る(実測:
   * `fixtures/result_202603020211.html:1967`・`fixtures/nar_result_202654071210.html:1730`。
   * `class="Umatan"`は文書中に1回だけしか出現しない)。**構造(td.Result内のul/li・単一値の
   * td.Payout)はwide/trio/quinellaと同型だが、馬単は「1着→2着」の並びが意味を持つため、
   * `parseComboPayoutRow`はbetTypeを見て並びをソートしない(`combo-odds-key.ts`の
   * `COMBO_KEY_ORDER`参照)。**
   */
  exactaRow: "tr.Umatan",
  /**
   * 三連単の払戻行(Issue #131・#25-F)。wideRow/trioRow/exactaRow と同じ理由で行セレクタを
   * 直指定する。ワイド・3連複・馬単と同じ2つ目の払戻テーブルに入る(実測:
   * `fixtures/result_202603020211.html:1995`・`fixtures/nar_result_202654071210.html:1758`。
   * `class="Tan3"`は文書中に1回だけしか出現しない)。**構造(td.Result内のul/li・単一値の
   * td.Payout)はwide/trio/quinella/exactaと同型だが、三連単は「1着→2着→3着」の並びが
   * 意味を持つため、`parseComboPayoutRow`はbetTypeを見て並びをソートしない(馬単と同じ
   * 順序方針。`combo-odds-key.ts`の`COMBO_KEY_ORDER`参照)。**
   */
  trifectaRow: "tr.Tan3",
  /**
   * 枠連の払戻行(Issue #145・#26-F)。quinellaRow/trifectaRow と同じ理由で行セレクタを直指定する。
   * 馬連〈`tr.Umaren`〉と同じ払戻テーブルに入る(実測: `fixtures/result_202603020211.html`・
   * `fixtures/nar_result_202654071210.html` ほか。`class="Wakuren"`は文書中に0回か1回)。
   * **8頭以下のレースには行が無い**(`docs/wakuren-odds-investigation.md` §5。発売なし)。
   * **構造(td.Result内のul/li・単一値のtd.Payout)は馬連と同型だが、`td.Result`の各`<span>`は
   * 馬番ではなく枠番(1〜8)であり、同枠(`2-2`)が的中しうる。**`parseComboPayoutRow`は
   * `COMBO_ELEMENT_KIND`を見て枠番用の検証(非減少・同枠可)に振り分ける。
   */
  bracketQuinellaRow: "tr.Wakuren",
  /**
   * ワイド・三連複の払戻行内で1組を表す `<ul>`(Issue #52)。組内の的中馬番は
   * 各 `<li>` のテキスト(空の `<li></li>` は区切り用でワイドの末尾に付く)。
   */
  comboGroup: "ul",
  /** 組内の的中馬番を表すセル(Issue #52。空要素は呼び出し側でフィルタする)。 */
  comboSlot: "li",
} as const;

/**
 * レース結果(result.html)のヘッダテキストラベル。
 * 後3F・コーナー通過順の列インデックスをこのテキストから解決する
 * (地方(NAR)ではコーナー通過順の列自体が存在しない場合がある)。
 */
export const RACE_RESULT_HEADER_LABELS = {
  /** 後3F列のヘッダテキスト。 */
  last3f: "後3F",
  /** コーナー通過順列のヘッダテキスト。 */
  passing: "コーナー通過順",
  /**
   * 人気列のヘッダテキスト(Issue #259)。実物のヘッダは `人<br>気` で、`<br>` は改行ではなく要素なので
   * `.text()` では「人気」になる(中央15列・地方14列の保存済みフィクスチャ17本とも同じ位置)。
   */
  ninki: "人気",
  /** 単勝オッズ列のヘッダテキスト(Issue #259。実物は `単勝<br>オッズ`)。レース後の確定オッズ。 */
  winOdds: "単勝オッズ",
} as const;

/**
 * 騎手の年度別成績(db.netkeiba.com/jockey/result.html?id=…。Issue #226)のセレクタとヘッダ文言。
 *
 * 表は `summary="年度別成績"`。ヘッダは2段(1段目に 年度・順位・1着・2着・3着・着外・重賞・特別・平場・芝・ダート・…、
 * 2段目は 出走・勝利)で、データ行は「通算」の行と年(4桁)の行。列位置は固定せず、1段目のヘッダ文言
 * (colspan を足し込んで数える)から解決する。
 */
export const JOCKEY_RESULTS_SELECTORS = {
  /** 年度別成績の表。 */
  table: 'table[summary="年度別成績"]',
} as const;

/** 騎手の年度別成績の表のヘッダ文言(列の解決に使う)。 */
export const JOCKEY_RESULTS_HEADER_LABELS = {
  year: "年度",
  first: "1着",
  second: "2着",
  third: "3着",
  unplaced: "着外",
} as const;

/**
 * 地方(NAR)オッズページ(odds/index.html?type=b1)のセレクタ。
 *
 * 発売後は #odds_tan_block(単勝)・#odds_fuku_block(複勝)の2ブロックが静的に入る。
 * 発売前(前売り前)はこの2ブロックが存在せず、代わりに「予想オッズ」テーブル
 * (class に Ninki が付く)のみが単勝相当として表示される。
 * いずれの行も「馬番」列は先頭から2列目(0始まりで列インデックス1)に固定で現れるため、
 * 枠/人気など1列目の意味が発売前後で違っても位置ベースで共通に取り出せる。
 * 詳細: docs/nar-scraping-plan.md「オッズの取得方式」。
 */
export const NAR_ODDS_SELECTORS = {
  /** 発売後・単勝ブロック。 */
  tanBlock: "#odds_tan_block table.RaceOdds_HorseList_Table",
  /** 発売後・複勝ブロック。 */
  fukuBlock: "#odds_fuku_block table.RaceOdds_HorseList_Table",
  /** 発売前・予想オッズ(単勝相当)テーブル。 */
  yosoTable: "table.RaceOdds_HorseList_Table.Ninki",
  /** データ行(ヘッダ行はthのみでtdを持たないため、tdを持つ行をデータ行とみなす)。 */
  row: "tr",
} as const;

/**
 * 地方(NAR)ワイド・3連複オッズページ(odds/index.html?type=b5|b7、
 * および軸馬別AJAXフラグメント odds_get_form.html?type=b7&jiku=N)のセレクタ
 * (機能D-2b-A・Issue #32)。
 *
 * `parse-nar-odds.ts`(単勝・複勝、`#odds_tan_block`/`#odds_fuku_block`ベースの行構造)とは
 * 別の構造を持つ: 組合せオッズは軸馬ごとの `table.Odds_Table`(グリッド行列)に跨って
 * `td.Odds` セルが並び、各セルの `id`(例: `chk_..._b5_c0_1_2`)に馬番の組が埋め込まれている。
 * 1ページに複数の `table.Odds_Table` があるため、既存 `parse-nar-odds.ts` の行走査
 * (`dataRows`)は流用せず、`id` パターンマッチでセルを直接走査する
 * (`wide-trio-odds-fixtures.test.ts`〈機能D-1〉で実測済みの抽出方式を踏襲)。
 *
 * ## 「オッズ文書として正当か」の判定根拠(受け入れ条件8)
 *
 * boss実測(2026-08-06、実リクエスト0): 3種のページで次の組み合わせを確認した。
 *
 * | ページ | `#odds_select` | `#odds_view_form` | `td.Odds` |
 * |---|---|---|---|
 * | 発売後(`nar_odds_b5_202654071210.html`) | あり | あり | 66 |
 * | AJAXフラグメント(`nar_odds_b7_jiku2_...`) | あり | **なし** | 55 |
 * | 発売前(`nar_odds_b1_presale_202642071301.html`) | **なし** | あり | 11 |
 *
 * `#odds_select` は投票カートの選択済み件数を表示する `<span>`(「選択済み：<span
 * id="odds_select"></span>件」)であり、通常ページ・AJAXフラグメントには含まれるが、
 * 投票対象が無い発売前ページには含まれない。`#odds_view_form` はオッズ本文を包む
 * 汎用ラッパーで、通常ページ・発売前ページには含まれるが、AJAXで差し替わる中身
 * そのものであるフラグメント自身には(外枠が無いため)含まれない。したがって
 * **`#odds_select` 単独をページである証拠にすると発売前ページで throw し、
 * `#odds_view_form` 単独だと AJAXフラグメントで throw する**。両者の **OR**
 * (いずれか一方でもあれば正当な文書とみなす)で3ケースすべてを正しく判定できる。
 *
 * 上記3ケースのうち発売前ページはb1(単勝・複勝)のものだったが、状態③(受け入れ条件9)で
 * b5/b7の実物発売前ページ(`nar_odds_b5_presale_202655080803_20260806.html`ほか)を取得し、
 * 同じOR判定が正しく分岐すること(`#odds_select`なし・`#odds_view_form`あり・throwせず
 * unavailable)を確認済み(`docs/wide-trio-odds-investigation.md` §11.3)。
 *
 * 発見: b5/b7の発売前ページは、券種固有のプレビューではなく単勝の「予想オッズ」プレビュー
 * (`td.Odds`は12件だが、いずれも`id`属性を持たない=`chk_`接頭辞のid規約がb1の発売前ページと
 * 同様に付かない)に一律フォールバックする。このため`oddsCell`(id属性で組合せを識別する
 * セレクタ)は発売前ページでは0件になり、unavailable判定の`reason`(下記
 * `NarComboOddsUnavailableReason`)には`td.Odds`の**生の総数**(id属性の有無を問わない)を
 * 別途 `oddsCellAny` で数えて持たせる(boss裁定2026-08-07。型の取り違え〈b1発売後ページを
 * wideパーサに通す〉との区別に使う: 型の取り違えはtd.Odds自体は24件〈idなし〉存在するが、
 * 本当の未発売は12件〈同じくidなし〉と、いずれも`oddsCell`は0件で見分けが付かないため、
 * `oddsCellAny`のような生の全体件数を別途持たせないと2つの経路が区別不能になる)。
 */
export const NAR_COMBO_ODDS_SELECTORS = {
  /** 投票カートの選択済み件数(「オッズ文書として正当か」判定の一方の根拠)。 */
  cartCount: "#odds_select",
  /** オッズ本文を包む汎用ラッパー(同上、もう一方の根拠)。 */
  viewFormWrapper: "#odds_view_form",
  /** 組合せオッズセル(id属性に馬番の組が埋め込まれる)。実際にパースに使うセルの走査対象。 */
  oddsCell: 'td.Odds[id^="chk_"]',
  /**
   * `td.Odds`の生の総数を数えるためのセレクタ(id属性の有無を問わない)。
   * `oddsCell`とは異なる集合になり得る(発売前ページの予想オッズプレビューは`td.Odds`は
   * 存在するが`id`属性を持たないため、`oddsCell`では0件になる)。`unavailable`のreasonに
   * 診断値として残す用途専用で、パース本体の値抽出には使わない。
   */
  oddsCellAny: "td.Odds",
} as const;

/** 調教(oikiri.html)のセレクタ。 */
export const OIKIRI_SELECTORS = {
  /** 調教テーブル。 */
  table: "table.OikiriTable",
  /** 出走馬の行。 */
  row: "tr.HorseList",
  /** 馬番セル。 */
  umaban: "td.Umaban",
  /** 馬名+horse_idリンク。 */
  horseLink: "td.Horse_Info div.Horse_Name a",
  /** 調教評価テキスト(例: 動き良化)。 */
  critic: "td.Training_Critic",
  /** 調教評価ランク(class が Rank_〜 と可変のため前方一致。例: B)。 */
  rank: 'td[class^="Rank_"]',
} as const;

/** パースに用いる正規表現。 */
export const PATTERNS = {
  /** グレードアイコンのクラス属性から番号を取り出す(例: `Icon_GradeType Icon_GradeType3 Icon_GradePos01` → 3。番号の無い `Icon_GradeType` だけではマッチしない)。 */
  gradeTypeNumber: /(?:^|\s)Icon_GradeType(\d+)(?:\s|$)/,
  /** href から race_id(12桁)を取り出す。 */
  raceIdFromHref: /race_id=(\d+)/,
  /** テキストからコース種別と距離を取り出す(例: 芝1800m / ダ1700m / 障2750m)。 */
  courseAndDistance: /(芝|ダ|障)\s*(\d+)\s*m/,
  /** テキストから頭数を取り出す(例: 16頭)。 */
  entryCount: /(\d+)\s*頭/,
  /**
   * レース一覧のデータ枠(`.RaceData`)のテキストから発走時刻を取り出す(Issue #202。例: `10:00 ` → 10:00)。
   * 中央は `span.RaceList_Itemtime`、地方は先頭の素の `<span>` に入る(どちらでも枠のテキストに時刻が含まれる)。
   * 数字の途中(`1200m16頭` など)を拾わないよう、前後が数字でない `H:MM`・`HH:MM` に限る。範囲(0〜23 時・0〜59 分)は呼び出し側で確かめる。
   * 発走後に取得した中央の一覧では、時刻の span が空になる行がある(実測 race_list_sub_20260926.html)。その行はマッチしない。
   */
  raceListStartTime: /(?<!\d)(\d{1,2}):(\d{2})(?!\d)/,
  /** テキストからレース番号を取り出す(例: 11R)。 */
  raceNumber: /(\d+)\s*R/,
  /** href から horse_id を取り出す。 */
  horseIdFromHref: /\/horse\/(\d+)/,
  /**
   * href から jockey_id を取り出す。
   * 中央は数字のみ(例: 01043)だが、地方(NAR)は英字混じりの5桁ID(例: a01bb)もあるため
   * 英数字で受理する。
   */
  jockeyIdFromHref: /\/jockey\/result\/recent\/([0-9a-zA-Z]+)/,
  /**
   * href から trainer_id を取り出す。
   * 中央は数字のみだが、地方(NAR)は英字混じりのID(例: a030b)もあるため英数字で受理する。
   */
  trainerIdFromHref: /\/trainer\/result\/recent\/([0-9a-zA-Z]+)/,
  /** 性齢を性別と年齢に分解する(例: 牝3 → 牝, 3)。 */
  sexAndAge: /^(\D+)(\d+)$/,
  /** 馬体重表記を体重と増減に分解する(例: 464(-8) → 464, -8)。 */
  weight: /^(\d+)\(([-+]?\d+)\)$/,
  /** 発走時刻を取り出す(例: 15:45発走 → 15:45)。 */
  startTime: /(\d{1,2}:\d{2})発走/,
  /** 天候を取り出す(例: 天候:晴 → 晴)。 */
  weather: /天候\s*[:：]\s*([^\s<>/]+)/,
  /** 馬場状態を取り出す(例: 馬場:良 → 良)。 */
  trackCondition: /馬場\s*[:：]\s*([^\s<>/]+)/,
  /**
   * 芝コース区分(柵)の括弧内容を取り出す(タスク#26-P1)。
   * 「芝XXXXm」の直後の `(...)` 内のみをキャプチャする(RaceData01全体から `[A-Z]` を
   * 拾うと他要素の英字を誤って柵と誤認する恐れがあるため、必ず芝の距離表記に直接後続する
   * 括弧に限定する)。実測(fixtures/shutuba_202602010601.html 等): `芝1200m (右&nbsp;A)`。
   * \s は ECMAScript の仕様上 U+00A0(&nbsp;)を含むため、実体参照の区切りもそのまま吸収できる。
   * ダート(`ダXXXXm (右)`)・障害はこのパターンにそもそもマッチしないため、
   * 呼び出し側で courseType==="芝" のときのみ適用するガードと二重で安全性を確保する。
   */
  turfFenceParen: /芝\s*\d+\s*m\s*\(([^)]*)\)/,
  /**
   * 芝コース区分(柵)の断片を取り出す、見出しの新しい形の版(Issue #521)。
   * 新しい形は括弧が無く、`芝1400m 左 A / …`・`芝1800m 右 外 A / …`・`芝1000m 直線 A / …` の並びで、
   * 柵の断片は距離の直後から次の `/`(天候アイコン〈`aria-label`〉や風の `Item05` の手前)までになる。
   * 括弧を持つ旧い形はこのパターンの対象外(括弧版を先に試し、当たらないときだけこちらを使う)。
   * 断片から柵の文字を取るのは、旧い形と同じ {@link PATTERNS.fenceLetterToken}。
   * 実測した断片(2026-10-28 に取得した中央の結果ページの見出しの変種。`parse-shutuba-header-new-form.test.ts` の表と、追加した 4 件のフィクスチャ)は `左 A`・`右 A`・`右 外 A`・`左 外 A`・`直線 A`。
   */
  turfFenceBare: /芝\s*\d+\s*m\s*([^()/]*)/,
  /**
   * 芝コース区分(柵)の括弧内容から柵letter(A〜Z単体)を取り出す(タスク#26-P1)。
   * 括弧内容は `右`/`左`/`直`(回り方向)・`内`/`外`(内外)・柵letterの組み合わせで、
   * 区切りは実体 `&nbsp;`(U+00A0。\s に含まれる)。内・外・回り方向はいずれも漢字のため
   * `[A-Z]` に一致せず、柵letterの判別にのみ「柵letterでない」ことの消去法として働く
   * (これらの語自体を型やフィールドとして持つ必要はない)。
   *
   * 採用方針(境界ケースの挙動を明記):
   * - `(右 外)` のように柵letterが無ければ不一致 → 呼び出し側で null(判別不能)。
   * - `(右 外 A)` のような複合表記でも、単独の大文字1文字トークンがあれば
   *   前後の語(外/内)に関わらずそれを柵letterとして安全に抽出する(部分マッチではなく
   *   単語境界〈空白 or 文字列端〉で区切られた1文字のみを対象にするため、"A"を含む
   *   別の単語を誤って拾うことはない)。
   */
  fenceLetterToken: /(?:^|\s)([A-Z])(?:\s|$)/,
  /**
   * 見出しの新しい形で、天候の `aria-label` の値が受け入れる形(Issue #521)。空白・`<>/` を含まない 1 トークン。
   * 旧い形の {@link PATTERNS.weather} と同じ制約(天候はプロンプトに入る外部の文字列なので、自由文を通さない)。
   */
  weatherToken: /^[^\s<>/]+$/,
  /**
   * 見出しの新しい形で、馬場状態の span の値が受け入れる語(Issue #521)。実測(2026-10-28)は 良・稍・重・不 の 1 文字だけ。
   * 稍重・不良のフル表記も受ける。許可リストにするのは、ダートの Item04 に別の値が入る場合
   * (地方ばんえいの `水分量:2.5`・未発表の `−`)を馬場状態と取らないため。旧い形の {@link PATTERNS.trackCondition} は変えない。
   */
  trackConditionWord: /^(?:良|稍重?|重|不良?)$/,
  /** 全戦績の距離表記(例: 芝1800 / ダ1700 / 障3000。m 表記なし)。 */
  courseAndDistanceCompact: /(芝|ダ|障)\s*(\d+)/,
  /** 開催表記を回次・会場・日目に分解する(例: 2福島2 → 2, 福島, 2)。 */
  venueRound: /^(\d+)(\D+?)(\d+)$/,
  /** 通過順位を分解する区切り(例: 2-3-4-3)。 */
  passingSeparator: /-/,
  /**
   * href からレースIDセグメントを英数字ごと取り出す(戦績のレース名リンク: /race/{id}/ 形式)。
   * 海外走は `2026J0010109` のように英字が混じるため、数字のみでは途中で切れる。
   * 区分判定は取り出した生セグメントに対して行う。
   */
  raceIdSegmentFromRacePath: /\/race\/([0-9A-Za-z]+)/,
  /** 降着表記の着順(例: 5(降) / 3(降))から確定順位を取り出す。半角・全角括弧に対応。 */
  demotedFinish: /^(\d+)\s*[(（]\s*降\s*[)）]$/,
  /** 結果テーブルの枠セル判定(class に Waku{n} を含むか)。 */
  wakuClass: /\bWaku\d/,
  /**
   * 地方の一覧で交流重賞として扱うグレード表記。Jpn1〜3 と、地方の国際 G1〜G3(Issue #907。国際競走の一覧の表記は
   * "GI" などになる)。番号は半角数字("Jpn1"・"G1"等)・英字の大文字 I の並び("GI"〜"GIII"。本番の出馬表の
   * 東京大賞典の表記が "GI")・ローマ数字("JpnⅠ"・"GⅠ"等)のみを受理する。"IV"・"IIII"・小文字の i・全角の "G" と
   * 全角数字("Jpn１")は受理しない(ローマ数字の表記は将来への備え)。
   * 前後の空白は呼び出し側で trim してから照合する想定。
   */
  jpnGrade: /^(?:Jpn|G)(?:[123]|[ⅠⅡⅢ]|I{1,3})$/,
} as const;
