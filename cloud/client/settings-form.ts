/**
 * 設定画面の下書き・検証・表示用データ(Issue #189。純関数)。`view.ts` がこれを VNode にする。
 *
 * **下書きは文字列(数値欄は入力した文字のまま)・真偽は真偽値**で持つ。検証は保存の押下時に1回だけ(`validateDraft`。入力のたびには行わない=`change` で描画しない設計)。
 * 検証の範囲は、サーバが 400 にする**書く側の述語**(`cloud/src/settings.ts` の `CLOUD_SETTINGS_RULES[key].isWritable`)をそのまま使う(範囲の定義は1か所)。
 * 並びとラベルは exe の最後の設定画面(`packages/app/src/renderer/SettingsView.tsx`。#287 で削除。3c1664e まで)に合わせた(ラベルは exe と共有していた定数 `packages/core/src/analysis/app-settings.ts` を流用)。**補助文は cloud の実際の挙動に合わせて書き直した**:
 *  - 効いている: EV 閾値・資金・1レースの上限・ケリー係数・単勝と複勝の点数の上限(Issue #533)・組合せオッズの取得・各券種を配分に含めるか(発走前の分析が使う。`race-day-core.ts` の `allocationSettings`・`evConfig`)
 *  - LLM を使うときだけ効く: 追加指示・クリップ幅(発走前の分析の LLM〈Issue #194〉で使う。Worker の API キーが未登録の間は LLM を使わないので効かない。補助文はキーの有無のどちらでも嘘にならない書き方)
 *  - LLM を使うときだけ効く(分析モデル。Issue #158): 選んだ系統の最新のモデルで、保存後に次に始まる発走前の分析から使う
 *  - 事前分析と発走前の分析の両方で効く: スコアリングの重み15項目(Issue #218・#353・#354。`WEIGHT_FIELD_ORDER`。`fields` ではなく専用の節〈`weights`〉に出す)。取得ステップで固定した設定のスナップショットで計算する
 *  - 次の計画から効く: 発走何分前(定時の自動実行〈Issue #166・#206・#249〉の毎晩 21:00 の翌日分の計画で読み、計画の行に固定する。すでに計画した日の分は変わらない)
 */
import { ALLOCATION_BET_TYPE_LABELS, BASE_SCORE_WEIGHT_LABELS, BET_ALLOCATION_LABELS, BIAS_WEIGHT_LABELS, CLIP_VARIANT_IDS, INCLUDE_COMBO_ODDS_LABELS } from "../../packages/core/src/analysis/app-settings";
import {
  ADDITIONAL_INSTRUCTION_MAX_LENGTH,
  ANALYSIS_MODEL_IDS,
  CLOUD_SETTINGS_KEYS,
  CLOUD_SETTINGS_RULES,
  DEFAULT_CLOUD_SETTINGS,
  KELLY_FRACTION_WRITE_MIN,
  MAX_BETS_PER_RACE_MAX,
  PRE_RACE_OFFSET_MAX,
  PRE_RACE_OFFSET_MIN,
  SCORING_WEIGHT_FIELDS,
  type CloudSettings,
} from "../src/settings";
import type { SettingsSource } from "./api-settings";
import { PREVIEW_FAILURE_TEXT, type PromptPreview } from "./api-prompt-preview";

export type FieldKey = keyof CloudSettings;
export type DraftValue = string | boolean;
/** 下書き(項目 → 入力した文字、または真偽)。 */
export type SettingsDraft = Readonly<Record<FieldKey, DraftValue>>;
export type FieldErrors = Readonly<Partial<Record<FieldKey, string>>>;
export type FieldKind = "text" | "checkbox" | "select" | "textarea";

/** 画面の項目の並び(旧 exe の設定画面の並び。発走何分前は cloud 専用なので末尾)。 */
export const FIELD_ORDER: readonly FieldKey[] = [
  "evThreshold",
  "includeComboOdds",
  "includeWideInAllocation",
  "includeQuinellaInAllocation",
  "includeBracketQuinellaInAllocation",
  "includeExactaInAllocation",
  "includeTrioInAllocation",
  "includeTrifectaInAllocation",
  "bankroll",
  "perRaceCap",
  "kellyFraction",
  "minHitProb",
  "maxWinBetsPerRace",
  "maxPlaceBetsPerRace",
  "marketShrinkWeight",
  "additionalInstruction",
  "clipVariant",
  "analysisModel",
  "preRaceOffsetMinutes",
];

/** 設定の節(Issue #581。項目のまとまり)。 */
export type SettingsSectionId = "funds" | "odds" | "llm" | "advanced";
/** 節ごとの、利用者が決めた開閉(無い節は初めの開閉)。 */
export type SectionOpen = Readonly<Partial<Record<SettingsSectionId, boolean>>>;
interface SectionSpec {
  readonly id: SettingsSectionId;
  readonly heading: string;
  /** 初めに開いているか(ふだん触る節は開、上級・LLM は閉)。 */
  readonly defaultOpen: boolean;
  readonly keys: readonly FieldKey[];
  /** 重み15項目(と「既定値に戻す」)をこの節に含むか。 */
  readonly hasWeights: boolean;
}
/** 節の並びと中身。`FIELD_ORDER` の18項目がちょうど1回ずつ入る(`client-settings-sections.test.ts` が固定)。 */
export const SECTIONS: readonly SectionSpec[] = [
  { id: "funds", heading: "資金と配分", defaultOpen: true, keys: ["bankroll", "perRaceCap", "evThreshold", "minHitProb", "maxWinBetsPerRace", "maxPlaceBetsPerRace"], hasWeights: false },
  { id: "odds", heading: "オッズの取得と券種", defaultOpen: true, keys: ["includeComboOdds", "includeWideInAllocation", "includeQuinellaInAllocation", "includeBracketQuinellaInAllocation", "includeExactaInAllocation", "includeTrioInAllocation", "includeTrifectaInAllocation"], hasWeights: false },
  { id: "llm", heading: "LLM分析", defaultOpen: false, keys: ["additionalInstruction", "clipVariant", "analysisModel"], hasWeights: false },
  { id: "advanced", heading: "上級の設定", defaultOpen: false, keys: ["kellyFraction", "marketShrinkWeight", "preRaceOffsetMinutes"], hasWeights: true },
];

/** 検証の誤りがある項目を含む節(保存の押下で閉じた節を開くのに使う。Issue #581)。 */
export function sectionsWithErrors(errors: FieldErrors): SettingsSectionId[] {
  return SECTIONS.filter((s) => s.keys.some((k) => errors[k] !== undefined) || (s.hasWeights && WEIGHT_FIELD_ORDER.some((k) => errors[k] !== undefined))).map((s) => s.id);
}

/** スコアリングの重み15項目の並び(Issue #218・#353・#354。対応表 `SCORING_WEIGHT_FIELDS` の並び = 旧 exe の設定画面の並び: バイアス7 → 基礎6、タイム指数、末尾に調教師成績)。画面では `fields` とは別の節に出す。 */
export const WEIGHT_FIELD_ORDER: readonly FieldKey[] = SCORING_WEIGHT_FIELDS.map((f) => f.field);

const BOOLEAN_KEYS: ReadonlySet<FieldKey> = new Set(CLOUD_SETTINGS_KEYS.filter((k) => typeof CLOUD_SETTINGS_RULES[k].fallback === "boolean"));
const KNOWN_KEYS: ReadonlySet<string> = new Set(CLOUD_SETTINGS_KEYS);

/** 設定から下書きを作る(数値は文字列にする)。 */
export function draftFromSettings(settings: CloudSettings): SettingsDraft {
  const draft: Record<string, DraftValue> = {};
  for (const key of CLOUD_SETTINGS_KEYS) {
    const value = settings[key];
    draft[key] = typeof value === "number" ? String(value) : value;
  }
  return draft as SettingsDraft;
}

/** 「重みを既定値に戻す」(Issue #218): 重み15項目の下書きだけを既定値(文字列)に戻した新しい下書きを返す(保存はしない。元は変えない。重み以外の項目は変えない)。 */
export function resetWeightsInDraft(draft: SettingsDraft): SettingsDraft {
  const next: Record<string, DraftValue> = { ...draft };
  for (const key of WEIGHT_FIELD_ORDER) {
    next[key] = String(DEFAULT_CLOUD_SETTINGS[key]);
  }
  return next as SettingsDraft;
}

/** 下書きの1項目を更新した新しい下書きを返す(元は変えない)。真偽の項目は `"true"`・`"false"`。未知の項目は無視する。 */
export function setDraftValue(draft: SettingsDraft, key: FieldKey, value: string): SettingsDraft {
  if (!KNOWN_KEYS.has(key)) return draft;
  return { ...draft, [key]: BOOLEAN_KEYS.has(key) ? value === "true" : value };
}

/** 数値の入力(前後の空白は除く)。数字・小数点・符号・指数だけを受ける(16 進・Infinity・全角・カンマ区切りは不可)。 */
function parseNumberInput(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "" || !/^[0-9eE+\-.]+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

/** 1,000,000 のような桁区切り。 */
const withCommas = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** 金額の項目(円)。入力欄の下に「¥20,000」の形の整形を添える(Issue #580。入力の値の形式は変えない)。 */
const YEN_KEYS: ReadonlySet<FieldKey> = new Set<FieldKey>(["bankroll", "perRaceCap"]);

/**
 * 金額の入力を「¥20,000」の形にする(Issue #580)。0 以上の整数だけ(空・不正・負・小数は空文字=何も出さない)。0 は未設定を表すので注記を添える。
 * 範囲外(上限超え)も整形はする(範囲の誤りは保存の押下時のエラーが伝える)。
 */
export function yenInputText(text: string): string {
  const n = parseNumberInput(text);
  if (n === null || !Number.isSafeInteger(n) || n < 0) return "";
  return n === 0 ? "¥0(未設定)" : `¥${withCommas(n)}`;
}

/** 既定値の表示(バッジ「[既定: ON]」用。Issue #580)。既定値は `DEFAULT_CLOUD_SETTINGS`(サーバと同じ定義)から取る。 */
function defaultText(key: FieldKey): string {
  const v = DEFAULT_CLOUD_SETTINGS[key];
  if (typeof v === "boolean") return v ? "ON" : "OFF";
  return YEN_KEYS.has(key) ? yenInputText(String(v)) : String(v);
}

/** バッジを付ける項目(選択・追加指示は選択肢のラベル/空欄で既定が読める・重みは数が多いので付けない)。 */
const BADGE_KEYS: ReadonlySet<FieldKey> = new Set<FieldKey>([
  "evThreshold", "includeComboOdds", "includeWideInAllocation", "includeQuinellaInAllocation", "includeBracketQuinellaInAllocation", "includeExactaInAllocation", "includeTrioInAllocation", "includeTrifectaInAllocation",
  "bankroll", "perRaceCap", "kellyFraction", "minHitProb", "maxWinBetsPerRace", "maxPlaceBetsPerRace", "marketShrinkWeight", "preRaceOffsetMinutes",
]);

/** 既定から変えているか(下書きの値と既定を比べる。数値は数にして比べる=`0.50` と `0.5` は同じ。数に読めない入力は「変えている」)。 */
export function isChangedFromDefault(key: FieldKey, value: DraftValue): boolean {
  const def = DEFAULT_CLOUD_SETTINGS[key];
  if (typeof def === "number") return typeof value !== "string" || parseNumberInput(value) !== def;
  return value !== def;
}

/** 設定の画面で、木を作り直さずに文字だけを書き換える場所(Issue #580。`main.ts` が決まった選択子に対応づける。自由な文字列は受けない)。 */
export type LiveTarget = "bar-status" | "yen-bankroll" | "yen-perRaceCap";
export const LIVE_SELECTORS: Readonly<Record<LiveTarget, string>> = {
  "bar-status": ".settings-bar-status",
  "yen-bankroll": '.field-yen[data-yen-for="bankroll"]',
  "yen-perRaceCap": '.field-yen[data-yen-for="perRaceCap"]',
};
/** 金額の項目 → 書き換え先。金額でない項目は null。 */
export function liveTargetOfYen(key: string): LiveTarget | null {
  return key === "bankroll" ? "yen-bankroll" : key === "perRaceCap" ? "yen-perRaceCap" : null;
}

export const BAR_TEXT_DIRTY = "未保存の変更があります";
export const BAR_TEXT_CLEAN = "変更はありません(保存済み)";
export const BAR_TEXT_SAVING = "保存中…";
/** 下に固定した帯の状態の文(打つたびに `main.ts` が書き換える文と、描画の文を同じ関数で作る)。 */
export function barStatusText(dirty: boolean, saving: boolean, saved = false): string {
  return saving ? BAR_TEXT_SAVING : dirty ? BAR_TEXT_DIRTY : saved ? SAVED_NOTICE : BAR_TEXT_CLEAN;
}

/** 単勝・複勝の点数の上限(Issue #533)の入力の誤り。2 項目で同じ文言(バンドルの大きさを抑えるため 1 つにまとめた)。 */
function maxBetsError(): string {
  return `0以上${MAX_BETS_PER_RACE_MAX}以下の整数を入力してください(半角。0は上限なし)。`;
}

const ERROR_TEXT: Readonly<Record<FieldKey, (draftValue: DraftValue) => string>> = {
  evThreshold: () => "0より大きい数値を入力してください(半角)。",
  additionalInstruction: (v) => `${withCommas(ADDITIONAL_INSTRUCTION_MAX_LENGTH)}文字以内で入力してください(現在 ${typeof v === "string" ? v.length : 0} 文字)。`,
  clipVariant: () => "選択肢から選んでください。",
  analysisModel: () => "選択肢から選んでください。",
  bankroll: () => "0以上100,000,000以下の整数を入力してください(半角。0は未設定を表し、配分提案を出しません)。",
  perRaceCap: () => "0以上10,000,000以下の整数を入力してください(半角。0は未設定を表し、配分提案を出しません)。",
  kellyFraction: () => `${KELLY_FRACTION_WRITE_MIN}以上1以下の数値を入力してください(半角)。`,
  minHitProb: () => "0以上1以下の数値を入力してください(半角。0は下限なし)。",
  maxWinBetsPerRace: maxBetsError,
  maxPlaceBetsPerRace: maxBetsError,
  marketShrinkWeight: () => "0以上1以下の数値を入力してください(半角。1は市場の確率に寄せません)。",
  includeComboOdds: () => "チェックの状態が正しくありません。",
  includeWideInAllocation: () => "チェックの状態が正しくありません。",
  includeTrioInAllocation: () => "チェックの状態が正しくありません。",
  includeQuinellaInAllocation: () => "チェックの状態が正しくありません。",
  includeExactaInAllocation: () => "チェックの状態が正しくありません。",
  includeTrifectaInAllocation: () => "チェックの状態が正しくありません。",
  includeBracketQuinellaInAllocation: () => "チェックの状態が正しくありません。",
  preRaceOffsetMinutes: () => `${PRE_RACE_OFFSET_MIN}以上${PRE_RACE_OFFSET_MAX}以下の整数(分)を入力してください(半角)。`,
  // スコアリングの重み15項目(Issue #218・#353・#354): 有限な数で 0 以上。上限なし(exe の isValidWeight〈#393 で削除〉と同じ範囲だった)
  ...(Object.fromEntries(WEIGHT_FIELD_ORDER.map((key) => [key, () => "0以上の数値を入力してください(半角)。"])) as Record<(typeof SCORING_WEIGHT_FIELDS)[number]["field"], () => string>),
};

export type DraftValidation = { readonly ok: true; readonly settings: CloudSettings } | { readonly ok: false; readonly errors: FieldErrors };

/** 下書きを検証する(書く側の述語。保存の押下時に1回)。全項目が有効なら数値に直した設定、そうでなければ項目ごとのエラー。 */
export function validateDraft(draft: SettingsDraft): DraftValidation {
  const settings: Record<string, unknown> = {};
  const errors: Partial<Record<FieldKey, string>> = {};
  for (const key of CLOUD_SETTINGS_KEYS) {
    const raw = draft[key];
    const fallback = CLOUD_SETTINGS_RULES[key].fallback;
    // 数値の項目は文字列を数値に直してから、書く側の述語に通す。それ以外はそのまま。
    const candidate = typeof fallback === "number" ? (typeof raw === "string" ? parseNumberInput(raw) : null) : raw;
    if (candidate !== null && (CLOUD_SETTINGS_RULES[key] as { isWritable(v: unknown): boolean }).isWritable(candidate)) {
      settings[key] = candidate;
    } else {
      errors[key] = ERROR_TEXT[key](raw);
    }
  }
  return Object.keys(errors).length === 0 ? { ok: true, settings: settings as unknown as CloudSettings } : { ok: false, errors };
}

export const SOURCE_NOTE_DEFAULT = "まだ保存されていません(既定値を表示しています)。";
export const SOURCE_NOTE_INVALID = "保存済みの設定が読めないため、既定値を表示しています。保存すると置き換わります。";
export const SAVED_NOTICE = "保存しました。次に実行する発走前の分析から使われます。";

export type SettingsLoadState = { readonly kind: "loading" } | { readonly kind: "error"; readonly message: string } | { readonly kind: "ready"; readonly source: SettingsSource };
export type SettingsSaveState = { readonly kind: "idle" } | { readonly kind: "saving" } | { readonly kind: "saved" } | { readonly kind: "error"; readonly message: string };

export interface SettingsModelInput {
  readonly load: SettingsLoadState;
  readonly draft: SettingsDraft | null;
  readonly errors: FieldErrors;
  readonly save: SettingsSaveState;
  /** 未保存の変更があるか(Issue #580。省略は false)。 */
  readonly dirty?: boolean;
  /** プロンプトのプレビューを開いているか(Issue #201。省略は閉じている)。 */
  readonly previewOpen?: boolean;
  /** プロンプトのプレビューの文面の取得の状態(Issue #396。文面はサーバが組み立てる)。開いていて、まだ取得を始めていない(省略)ときは取得中と同じ表示。 */
  readonly previewFetch?: PreviewFetchState | null;
  /** 利用者が決めた節の開閉(Issue #581。省略は、どの節も初めの開閉)。 */
  readonly sectionOpen?: SectionOpen;
}

/**
 * プレビューの文面の取得の状態(Issue #396)。`loading.previous` は、取り直している間も出し続ける前回の文面(最初の取得は null)。
 * `error` は失敗(固定の文言を文面の場所に出す)。
 */
export type PreviewFetchState =
  | { readonly kind: "loading"; readonly previous: PromptPreview | null }
  | { readonly kind: "ready"; readonly preview: PromptPreview }
  | { readonly kind: "error" };

/** プロンプトのプレビューの表示用データ(Issue #201)。閉じているときは文面・注記・反映ボタンを持たない(文面は開いたときだけ取りに行く)。 */
export interface PreviewModel {
  readonly open: boolean;
  readonly toggleLabel: string;
  /** 「入力中の内容を反映」ボタンの文言(開いているときだけ)。 */
  readonly refreshLabel: string | null;
  /** 注記(開いているときだけ)。 */
  readonly notes: readonly string[];
  /** プレビューの文面(開いているときだけ。改行を含む)。 */
  readonly text: string | null;
}

export interface FieldModel {
  readonly key: FieldKey;
  readonly kind: FieldKind;
  readonly label: string;
  readonly help: string | null;
  readonly value: DraftValue;
  readonly error: string | null;
  readonly disabled: boolean;
  /** 既定値のバッジの文(「[既定: ON]」。Issue #580)。付けない項目は null。 */
  readonly badge: string | null;
  /** 既定から変えているか(「変更あり」の印。表示中の下書きと既定を比べる)。 */
  readonly changed: boolean;
  /** 金額の項目の整形(「¥20,000」。金額でない項目は null、入力が不正なら空文字)。 */
  readonly yen: string | null;
  /** 数字のキーボード(text の数値欄だけ)。 */
  readonly inputmode: "numeric" | "decimal" | null;
  /** 文字数の上限(textarea だけ)。 */
  readonly maxlength: string | null;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
}

/** スコアリングの重みの節の表示用データ(Issue #218)。 */
export interface WeightsModel {
  readonly heading: string;
  /** 節の説明(段落ごと)。 */
  readonly help: readonly string[];
  /** 小見出し付きの入力欄(環境・状態バイアス補正 7 → 基礎スコア 7。末尾がタイム指数)。 */
  readonly groups: readonly { readonly heading: string; readonly fields: readonly FieldModel[] }[];
  /** 「重みを既定値に戻す」ボタンの文言と、押せないか(保存中)。 */
  readonly resetLabel: string;
  readonly resetDisabled: boolean;
}

/** 節の表示用データ(Issue #581)。 */
export interface SectionModel {
  readonly id: SettingsSectionId;
  readonly heading: string;
  readonly open: boolean;
  /** 節の中(上級の設定は重みも)で、既定から変えた項目の数。 */
  readonly changedCount: number;
  /** 「変更あり N 件」(0 件は null)。色だけに頼らず文字で出す。 */
  readonly changedText: string | null;
  readonly fields: readonly FieldModel[];
  /** 重み15項目をこの節の中に出すか(開いているときだけ出る)。 */
  readonly hasWeights: boolean;
}

export interface SettingsModel {
  readonly kind: "settings";
  /** 戻り先(トップ=一覧)。 */
  readonly backHref: "#";
  readonly loading: boolean;
  /** 取得の失敗(固定の文言)。 */
  readonly error: string | null;
  readonly sourceNote: string | null;
  readonly saving: boolean;
  readonly saveNotice: { readonly tone: "ok" | "error"; readonly text: string } | null;
  /** 未保存の変更があるか(下書きと、読み込み・保存直後の下書きの比較。Issue #580)。 */
  readonly dirty: boolean;
  /** 下に固定した帯の状態の文。 */
  readonly barStatus: string;
  readonly fields: readonly FieldModel[];
  /** 項目のまとまり(Issue #581)。画面はこの順に節を出す。 */
  readonly sections: readonly SectionModel[];
  /** スコアリングの重みの節(Issue #218)。下書きを取得できていないとき(項目が出ないとき)は null。 */
  readonly weights: WeightsModel | null;
  /** プロンプトのプレビュー(Issue #201)。下書きを取得できていないとき(項目が出ないとき)は null。 */
  readonly preview: PreviewModel | null;
}

const COMBO_NAME = "ワイド・馬連・馬単・3連複・3連単・枠連";
const ALLOCATION_HELP = "上の「オッズも取得する」が OFF の間は、取得したオッズが無いため効果がありません。";
/**
 * 追加指示・クリップ幅の補助文。LLM は Worker の secret `ANTHROPIC_API_KEY` があるときだけ使う(Issue #194)ので、**キーの有無のどちらでも嘘にならない書き方**にする
 * (画面からキーの有無は分からない)。画面に出す文なので、Issue 番号は書かない。
 */
const LLM_ONLY_HELP = "発走前の分析で LLM を使うときに反映されます。API キーが未登録の間は LLM を使わないので、変更しても分析の結果は変わりません。";

/** クリップ幅の選択肢のラベル。幅(%)は core の `CLIP_VARIANTS` の値(`client-settings-form.test.ts` が一致を固定)。 */
const CLIP_LABELS: Readonly<Record<(typeof CLIP_VARIANT_IDS)[number], string>> = {
  default: "標準(±10%、既定)",
  wide15: "広め(±15%)",
};

/**
 * 分析モデルの選択肢のラベル(Issue #158)。個別のモデル ID や日付付きの版は並べない(系統の最新を、分析のたびに解決する)。
 * 「自動」は既定で、アプリの推奨に任せる設定(今は最新の Sonnet。Sonnet を選んだときと同じ)。
 */
const ANALYSIS_MODEL_LABELS: Readonly<Record<(typeof ANALYSIS_MODEL_IDS)[number], string>> = {
  auto: "自動(最新の Sonnet、既定)",
  sonnet: "Sonnet(最新版)",
  opus: "Opus(最新版)",
  haiku: "Haiku(最新版)",
};

/**
 * 分析モデルの補助文。費用は相対表現にとどめる(金額・倍率は価格改定で嘘になるので書かない)。画面に出す文なので、Issue 番号は書かない。
 * 「次に始まる発走前の分析から」: 計画・取得が済んだ分析は、取得時点の設定(スナップショット)のまま進むため。
 */
const ANALYSIS_MODEL_HELP =
  `${LLM_ONLY_HELP}「自動」はアプリの推奨に任せる設定で、今は最新の Sonnet を使います(Sonnet を選んだときと同じです)。Opus は Sonnet より費用が高く、Haiku は Sonnet より安くなります。` +
  "選んだモデルが使えなかったときは、動作確認済みの固定モデルに切り替えて分析を続けます。保存後、次に始まる発走前の分析から使われます。";

const WEIGHTS_HEADING = "スコアリングの重み";
/** 節の説明(画面に出る文なので、Issue 番号は書かない)。重みはバイアス補正・基礎スコアの補正の倍率。事前分析と発走前の分析の両方で使う。 */
const WEIGHTS_HELP: readonly string[] = [
  "各項目の補正の強さの倍率です(0 以上の数値。上限はありません)。大きくしすぎると補正が過剰になり、確率が極端に偏ることがあるので、少しずつ変えてください。",
  "事前分析と発走前の分析の両方で使われます。保存後に始まる準備・分析から反映され、すでに始まった準備・分析は始めたときの設定のままです。",
];
/** タイム指数の重みの補助文(画面に出る文なので Issue 番号は書かない)。 */
const TIME_INDEX_WEIGHT_HELP = "秒/km の差にかける倍率です(他の重みとは単位が違います)。中央のレースにだけ反映され、障害には反映されません。";
/** 調教師成績の重みの補助文(画面に出る文なので Issue 番号は書かない)。0 にすると調教師の成績を取得しない(リクエストが増えない)。 */
const TRAINER_WEIGHT_HELP = "調教師の前2年の3着内率の差にかける倍率です。中央のレースにだけ反映され、障害には反映されません。0 にすると調教師の成績を取得しません。";

const WEIGHT_GROUP_HEADINGS: Readonly<Record<"bias" | "base", string>> = { bias: "環境・状態バイアス補正", base: "基礎スコア" };
const WEIGHTS_RESET_LABEL = "重みを既定値に戻す";

interface FieldSpec {
  readonly kind: FieldKind;
  readonly label: string;
  readonly help: string | null;
  /** select の選択肢(`kind: "select"` のとき)。 */
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly inputmode?: "numeric" | "decimal";
  readonly maxlength?: string;
}

const SPECS: Readonly<Record<FieldKey, FieldSpec>> = {
  evThreshold: { kind: "text", label: "EV閾値(この値を超える馬券を抽出)", help: "0より大きい数値。EV(的中確率 × オッズ)がこの値を超える馬券を、複勝と組合せの全券種で配分の候補にします。馬ごとの「EVプラス」の判定にも、同じ値を使います。", inputmode: "decimal" },
  includeComboOdds: {
    kind: "checkbox",
    label: INCLUDE_COMBO_ODDS_LABELS.checkbox,
    help: `ON にすると、発走前の分析で${COMBO_NAME}のオッズも取得します(取得するぶん分析に時間がかかります)。OFF の間は、組合せの券種は配分に入りません。地方競馬の3連複・3連単は、頭数ぶん(最大18回)に分けて取得します。`,
  },
  includeWideInAllocation: { kind: "checkbox", label: ALLOCATION_BET_TYPE_LABELS.wide.checkbox, help: ALLOCATION_HELP },
  includeQuinellaInAllocation: { kind: "checkbox", label: ALLOCATION_BET_TYPE_LABELS.quinella.checkbox, help: ALLOCATION_HELP },
  includeBracketQuinellaInAllocation: { kind: "checkbox", label: ALLOCATION_BET_TYPE_LABELS.bracketQuinella.checkbox, help: `${ALLOCATION_HELP}発売されていないレース(頭数が少ない場合など)では対象になりません。` },
  includeExactaInAllocation: { kind: "checkbox", label: ALLOCATION_BET_TYPE_LABELS.exacta.checkbox, help: ALLOCATION_HELP },
  includeTrioInAllocation: { kind: "checkbox", label: ALLOCATION_BET_TYPE_LABELS.trio.checkbox, help: ALLOCATION_HELP },
  includeTrifectaInAllocation: { kind: "checkbox", label: ALLOCATION_BET_TYPE_LABELS.trifecta.checkbox, help: ALLOCATION_HELP },
  bankroll: { kind: "text", label: BET_ALLOCATION_LABELS.bankroll, help: `${BET_ALLOCATION_LABELS.bankrollHelp}。0 以上 100,000,000 以下の整数(円)。0 のままだと配分の提案は出ません。`, inputmode: "numeric" },
  perRaceCap: { kind: "text", label: BET_ALLOCATION_LABELS.perRaceCap, help: "1レースで使う金額の上限(円)。0 以上 10,000,000 以下の整数。0 のままだと配分の提案は出ません。", inputmode: "numeric" },
  kellyFraction: { kind: "text", label: BET_ALLOCATION_LABELS.kellyFraction, help: "0.05〜1。小さいほど1回あたりの配分額が控えめになり、資金の増減が穏やかになります。", inputmode: "decimal" },
  minHitProb: { kind: "text", label: "この的中確率未満の買い目は買わない", help: "0〜1。EVがプラスでも、的中確率がこの値未満の買い目は配分の候補から外します(全券種)。0 にすると外しません。", inputmode: "decimal" },
  maxWinBetsPerRace: {
    kind: "text",
    label: "単勝は1レースに何点まで買うか",
    help: `0〜${MAX_BETS_PER_RACE_MAX} の整数。1レースで買う単勝の点数の上限です。0 にすると上限なしです。単勝は、組合せオッズを取得する設定のときだけ配分に入ります。`,
    inputmode: "numeric",
  },
  maxPlaceBetsPerRace: {
    kind: "text",
    label: "複勝は1レースに何点まで買うか",
    help: `0〜${MAX_BETS_PER_RACE_MAX} の整数。1レースで買う複勝の点数の上限です(単勝とは別に数えます)。0 にすると上限なしです。`,
    inputmode: "numeric",
  },
  marketShrinkWeight: {
    kind: "text",
    label: "モデルの確率を市場の確率に寄せる割合",
    help: "0〜1。配分の前に、モデルの確率を市場(単勝オッズ)の確率にどれだけ寄せるかです。1 は寄せず(モデルの確率のまま)、0 は市場の確率だけにします。画面に出す確率は変わりません。",
    inputmode: "decimal",
  },
  additionalInstruction: {
    kind: "textarea",
    label: "プロンプト追加指示(任意)",
    help: `${LLM_ONLY_HELP}${withCommas(ADDITIONAL_INSTRUCTION_MAX_LENGTH)} 文字まで。市場オッズ(人気)に近づける方向の指示は、妙味検出を損なうため避けてください。`,
    maxlength: String(ADDITIONAL_INSTRUCTION_MAX_LENGTH),
  },
  clipVariant: { kind: "select", label: "LLM補正の許容幅(2 案の比較用)", help: LLM_ONLY_HELP, options: CLIP_VARIANT_IDS.map((id) => ({ value: id, label: CLIP_LABELS[id] })) },
  analysisModel: { kind: "select", label: "LLM分析のモデル", help: ANALYSIS_MODEL_HELP, options: ANALYSIS_MODEL_IDS.map((id) => ({ value: id, label: ANALYSIS_MODEL_LABELS[id] })) },
  preRaceOffsetMinutes: {
    kind: "text",
    label: "発走の何分前に評価するか",
    help: `${PRE_RACE_OFFSET_MIN}〜${PRE_RACE_OFFSET_MAX} 分の整数。変更は、毎晩 21:00(日本時間)に行う翌日分の事前分析の計画から反映されます。その時刻より前に保存した変更は、翌日の分から反映されます。すでに計画した日の分は変わりません。`,
    inputmode: "numeric",
  },
  // スコアリングの重み15項目(Issue #218・#353・#354)。ラベルは core の共有定数(`app-settings.ts`。旧 exe と共有していた)。
  ...(Object.fromEntries(
    SCORING_WEIGHT_FIELDS.map((f): [string, FieldSpec] => [
      f.field,
      {
        kind: "text",
        label: f.group === "bias" ? BIAS_WEIGHT_LABELS[f.exeKey] : BASE_SCORE_WEIGHT_LABELS[f.exeKey],
        // タイム指数(Issue #353)だけは単位が違う(他は複勝率の差にかける倍率、これは秒/km の差にかける量)ので補助文を付ける。調教師成績(Issue #354)は中央のレースだけに効くことと、0 で取得しないことを補助文に書く。ほかの13項目は補助文なし(騎手成績の重みも、年度別成績を取得して prior に入れるようになったので、注記は要らない)。
        help:
          f.field === "baseScoreWeightTimeIndex"
            ? TIME_INDEX_WEIGHT_HELP
            : f.field === "baseScoreWeightTrainer"
              ? TRAINER_WEIGHT_HELP
              : null,
        inputmode: "decimal",
      },
    ]),
  ) as Record<(typeof SCORING_WEIGHT_FIELDS)[number]["field"], FieldSpec>),
};

const PREVIEW_TOGGLE_OPEN = "LLMへ送るプロンプトのプレビューを開く";
const PREVIEW_TOGGLE_CLOSE = "LLMへ送るプロンプトのプレビューを閉じる";
const PREVIEW_REFRESH = "入力中の内容を反映";

/**
 * プレビューの注記(画面に出る文なので、Issue 番号は書かない)。exe の設定画面(`SettingsView.tsx`)の注記を踏襲し、cloud の実際の挙動に合わせた:
 *  - 追加指示・クリップ幅は、旧 exe のように入力の即時反映ではなく、「入力中の内容を反映」を押した時点の入力欄の内容で作る(入力のたびには再描画しない設計。`app.ts`)
 *  - 実際の分析に使われるのは保存済みの内容(保存後、次に実行する発走前の分析から)
 *  - **同日の傾向は、取り込み済みの前のレースが同じ競馬場・同じ芝かダートで2つ以上あるときだけ、実際の分析でも送る**(Issue #209: `race-day-core.ts` が D1 の結果から当日傾向を作る)。
 *    効くのは実質、中央のレース(地方の結果ページには通過順の列が無く、脚質傾向が「データ不足」になって傾向ごと送られない)。「発走の何分前に評価するか」が大きいと、前のレースの結果が間に合わず入らない。
 *  - **重賞の傾向は、重賞のレース(出馬表に重賞のバッジがある)で、実際の分析でも送る**(Issue #181: 取得ステップが netkeiba から取ってキャッシュに載せ、計算ステップが使う)。
 *    ただし、取得できて、条件に合う過去回が3回以上あるときだけ(core の `grade-winner-trend.ts` の `MIN_MATCHED_RACES = 3`。3回未満はブロックごと出ない)。サンプルには、どちらももともと含まれない。
 */
const PREVIEW_NOTES: readonly string[] = [
  "※このプレビューはサンプルレースで作った例です。実際の分析では【レース情報】【展開想定】【出走馬】は分析対象レースの実データに置き換わります。【予想印】【出力スキーマ】は実際の分析でもこのままLLMへ送られます。【指示】も基本的にこのまま送られますが、天候・馬場が悪化条件(雨・稍重以下など)のレースでは「馬場悪化シナリオ」の指示が1文追加されます(このサンプルは晴・良のため出ていません)。",
  "【追加指示】と許容幅の表記は、「入力中の内容を反映」を押した時点の入力欄の内容で作ります(入力しただけでは変わりません)。実際の分析に使われるのは保存済みの内容で、保存後、次に実行する発走前の分析から反映されます。",
  "同日の傾向は、取り込み済みの前のレースが同じ競馬場・同じ芝かダートで2つ以上あるときだけ、実際の分析でも送ります(中央のレースが対象です。地方は結果ページに通過順が無いため、ほとんど送られません)。「発走の何分前に評価するか」を大きくするほど、前のレースの結果の取り込みが間に合わず、含まれなくなります。重賞のレースでは、同じレースの過去10年の傾向も、取得できて条件に合う過去回が3回以上あるときだけ、実際の分析でも送ります。このサンプルには、どちらも含まれません。",
  "当日の馬場の節【当日の馬場(朝の計測値)】(クッション値・含水率・使用コース・芝の状態の文章)は、中央のレースで、その日の朝の計測値が取得できているときだけ、【レース情報】の直後に足されます。このサンプルには含まれません。馬場状態(良・稍重など)は【レース情報】の値が正しく、節の値は朝の計測時点のものです。",
];

/** 最初の取得が終わるまで、文面の場所に出す固定の文言(Issue #396)。 */
export const PREVIEW_LOADING_TEXT = "プロンプトのプレビューを組み立てています…";

/**
 * 文面はサーバが組み立てて返す(Issue #396。もとはここで `buildPromptPreview` を動かしていた)。取得中は前回の文面があればそれを出し続け(ちらつかせない)、無ければ固定の文言。
 * 失敗は固定の文言(注記は静的な分だけ。切り詰めの注記・プロンプト版は文面に付くものなので出さない)。
 */
function buildPreviewModel(open: boolean, fetched: PreviewFetchState | null | undefined): PreviewModel {
  if (!open) {
    return { open: false, toggleLabel: PREVIEW_TOGGLE_OPEN, refreshLabel: null, notes: [], text: null };
  }
  const shown: PromptPreview | null = fetched?.kind === "ready" ? fetched.preview : fetched?.kind === "loading" ? fetched.previous : null;
  return {
    open: true,
    toggleLabel: PREVIEW_TOGGLE_CLOSE,
    refreshLabel: PREVIEW_REFRESH,
    notes:
      shown === null
        ? PREVIEW_NOTES
        : [
            ...PREVIEW_NOTES,
            ...(shown.clamped ? [`追加指示が ${withCommas(ADDITIONAL_INSTRUCTION_MAX_LENGTH)} 文字を超えているため、先頭から ${withCommas(ADDITIONAL_INSTRUCTION_MAX_LENGTH)} 文字までに切った文面が送られます(このプレビューも切った後の文面です)。`] : []),
            `プロンプト版: ${shown.promptVersion}`,
          ],
    text: shown !== null ? shown.text : fetched?.kind === "error" ? PREVIEW_FAILURE_TEXT : PREVIEW_LOADING_TEXT,
  };
}

export function buildSettingsModel(input: SettingsModelInput): SettingsModel {
  const { load, draft, errors, save } = input;
  const ready = load.kind === "ready" && draft !== null;
  const saving = save.kind === "saving";
  const fieldOf = (key: FieldKey, draftNow: SettingsDraft): FieldModel => {
    const spec = SPECS[key];
    return {
      key,
      kind: spec.kind,
      label: spec.label,
      help: spec.help,
      value: draftNow[key],
      error: errors[key] ?? null,
      disabled: saving,
      badge: BADGE_KEYS.has(key) ? `[既定: ${defaultText(key)}]` : null,
      changed: isChangedFromDefault(key, draftNow[key]),
      yen: YEN_KEYS.has(key) ? yenInputText(String(draftNow[key])) : null,
      inputmode: spec.inputmode ?? null,
      maxlength: spec.maxlength ?? null,
      ...(spec.options === undefined ? {} : { options: spec.options }),
    };
  };
  const fields: FieldModel[] = ready ? FIELD_ORDER.map((key) => fieldOf(key, draft)) : [];
  const fieldsByKey = new Map(fields.map((f) => [f.key, f] as const));
  const weights: WeightsModel | null = ready
    ? {
        heading: WEIGHTS_HEADING,
        help: WEIGHTS_HELP,
        groups: (["bias", "base"] as const).map((group) => ({
          heading: WEIGHT_GROUP_HEADINGS[group],
          fields: SCORING_WEIGHT_FIELDS.filter((f) => f.group === group).map((f) => fieldOf(f.field, draft)),
        })),
        resetLabel: WEIGHTS_RESET_LABEL,
        resetDisabled: saving,
      }
    : null;
  const sections: SectionModel[] = SECTIONS.map((spec) => {
    const own = spec.keys.map((key) => fieldsByKey.get(key)).filter((f): f is FieldModel => f !== undefined);
    const changedCount = own.filter((f) => f.changed).length + (spec.hasWeights && weights !== null ? weights.groups.flatMap((g) => g.fields).filter((f) => f.changed).length : 0);
    return { id: spec.id, heading: spec.heading, open: input.sectionOpen?.[spec.id] ?? spec.defaultOpen, changedCount, changedText: changedCount > 0 ? `変更あり ${changedCount} 件` : null, fields: own, hasWeights: spec.hasWeights };
  });
  return {
    kind: "settings",
    backHref: "#",
    loading: load.kind === "loading",
    error: load.kind === "error" ? load.message : null,
    sourceNote: load.kind === "ready" ? (load.source === "default" ? SOURCE_NOTE_DEFAULT : load.source === "invalid" ? SOURCE_NOTE_INVALID : null) : null,
    saving,
    saveNotice: save.kind === "saved" ? { tone: "ok", text: SAVED_NOTICE } : save.kind === "error" ? { tone: "error", text: save.message } : null,
    dirty: input.dirty === true,
    barStatus: barStatusText(input.dirty === true, saving, save.kind === "saved"),
    fields,
    sections: ready ? sections : [],
    weights,
    preview: ready ? buildPreviewModel(input.previewOpen === true, input.previewFetch) : null,
  };
}
