/**
 * テスト用: 202603020211 の出馬表の騎手・調教師について、netkeiba のフィクスチャと同じ値の `person_year` の行を作る(Issue #729 段階 B)。
 * 自前の集計は 2021 年以降だけなので、行も 2021 年以降だけにする。
 */
import { parseJockeyResults } from "../../packages/core/src/scraper/parse-jockey-results";
import { parseShutuba } from "../../packages/core/src/scraper/parse-shutuba";
import { parseJockeyId, parseTrainerId } from "../../packages/core/src/scraper/ids";
import { jockeyResultsUrl, trainerResultsUrl } from "../../packages/core/src/scraper/urls";
import { fixtureForUrl, loadFixture } from "./pipeline-fixtures";

export const SHUTUBA_202603020211 = parseShutuba(loadFixture("shutuba_202603020211.html"));

export interface PersonYearSeed {
  readonly personKind: "jockey" | "trainer";
  readonly personId: string;
  readonly year: number;
  readonly starts: number;
  readonly placed: number;
}

export function seedsFromFixtures(): PersonYearSeed[] {
  const out: PersonYearSeed[] = [];
  const add = (personKind: "jockey" | "trainer", personId: string, url: string): void => {
    for (const y of parseJockeyResults(fixtureForUrl(url)!)) {
      if (y.year >= 2021) out.push({ personKind, personId, year: y.year, starts: y.starts, placed: y.placed });
    }
  };
  for (const id of new Set(SHUTUBA_202603020211.horses.map((h) => h.jockeyId!))) add("jockey", id, jockeyResultsUrl(parseJockeyId(id), "central"));
  for (const id of new Set(SHUTUBA_202603020211.horses.map((h) => h.trainerId!))) add("trainer", id, trainerResultsUrl(parseTrainerId(id), "central"));
  return out;
}

export const INSERT_PERSON_YEAR_SEED_SQL = "INSERT INTO person_year (person_kind, person_id, year, starts, placed, computed_on) VALUES (?, ?, ?, ?, ?, '2026-06-28')";
