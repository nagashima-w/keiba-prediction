/**
 * 交流重賞(Jpn1〜3 と、地方の国際 G1〜G3)の判定・絞り込みの純関数。
 *
 * 地方(NAR)のレース一覧には中央馬も出走できる「交流重賞」があり、grade表記が
 * "Jpn1"/"Jpn2"/"Jpn3"(まれにローマ数字)になる。国際競走は "GI"〜"GIII" や "G1"〜"G3" の表記になる(Issue #907)ので、
 * これも含める。
 * 地方重賞("重賞")・OP・Lは対象外。関数名の "Jpn" は、この両方を指す。中央の数値クラス→gradeの対応は、本ファイルではなく
 * `grade-label.ts`(Issue #250。実測した重賞の番号だけの表)が持つ。
 */

import { PATTERNS } from "./selectors.js";
import type { RaceListEntry } from "./types.js";

/**
 * grade文字列が交流重賞(Jpn1〜3、または地方の国際 G1〜G3)かどうかを判定する。地方の一覧の grade に使う。
 * 前後の空白は許容するが、全角数字("Jpn１")は不受理とする。
 *
 * @param grade RaceListEntry.grade(未定義・空文字はfalse)
 */
export function isJpnGrade(grade?: string): boolean {
  if (grade === undefined) {
    return false;
  }
  return PATTERNS.jpnGrade.test(grade.trim());
}

/**
 * 地方のレース一覧から交流重賞(Jpn1〜3 と国際 G1〜G3)のみを抽出する。
 * grade が undefined の行(通常戦・重賞・OP等を含む)はすべて除外される。
 *
 * @param entries レース一覧(parseRaceList の戻り値等)
 */
export function filterJpnOnlyEntries(
  entries: RaceListEntry[],
): RaceListEntry[] {
  return entries.filter((entry) => isJpnGrade(entry.grade));
}
