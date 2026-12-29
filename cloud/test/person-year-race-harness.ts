/** テスト用: 202603020211 の発走前の分析を、偽のゲート(フィクスチャ)と `node:sqlite` の DO ストレージで回す(Issue #729 段階 B)。 */
import type { AnalysisRecord } from "../../packages/core/src/ev/analysis-store-types";
import type { GateResult } from "../src/gate-core";
import { RaceDayCore, type RaceDayDeps } from "../src/race-day-core";
import { DEFAULT_CLOUD_SETTINGS } from "../src/settings";
import { fixtureForUrl } from "./pipeline-fixtures";
import { openNodeSql } from "./node-sql";

const encoder = new TextEncoder();
const bytes = (text: string): ArrayBuffer => new Uint8Array(encoder.encode(text)).buffer;

export async function runPreRace(stores: Pick<RaceDayDeps, "jockeyStore" | "trainerStore">): Promise<{ urls: string[]; record: AnalysisRecord; warnings: string[] }> {
  const sql = openNodeSql();
  const urls: string[] = [];
  const warnings: string[] = [];
  const saved: AnalysisRecord[] = [];
  try {
    const core = new RaceDayCore({
      sql,
      now: () => Date.parse("2026-06-28T00:00:00Z"), // JST 2026/06/28 = 分析日と同じ日(ライブ)
      gate: {
        async fetchRaw(url): Promise<GateResult> {
          urls.push(url);
          const text = fixtureForUrl(url);
          if (text === null) return { kind: "response", status: 404, contentType: "text/html; charset=UTF-8", body: bytes("not found"), queuedMs: 0, elapsedMs: 1 };
          return { kind: "response", status: 200, contentType: "text/html; charset=UTF-8", body: bytes(text), queuedMs: 0, elapsedMs: 1 };
        },
      },
      setAlarm: () => undefined,
      onWarn: (m) => warnings.push(m),
      sink: {
        async save(record) {
          saved.push(record);
          return { id: saved.length, detail: "stored" as const };
        },
        async findByAnalyzedAt() {
          return null;
        },
        async findRecentByRace() {
          return [];
        },
        async countChildren() {
          return { horses: saved[0]?.horses.length ?? 0, bets: 0 };
        },
      },
      loadSettings: async () => DEFAULT_CLOUD_SETTINGS,
      ...stores,
    });
    await core.schedule({ raceId: "202603020211", kaisaiDate: "20260628", mode: "pre_race" });
    for (const step of ["fetch", "compute"]) {
      const out = await core.runNextStep();
      if ((out as { step?: string }).step !== step || (out as { result?: string }).result !== "ok") throw new Error(`ステップが失敗: ${JSON.stringify(out)} ${warnings.join(" / ")}`);
    }
    return { urls, record: saved[0]!, warnings };
  } finally {
    sql.close();
  }
}
