import { describe, expect, it } from "vitest";
import { attachRaceNames, raceLabelParts, type ForwardRaceBase, type ModelForwardLoaded } from "../src/model-forward";
import { readRaceNames, SELECT_RACE_NAMES_SQL } from "../src/model-forward-names";
import { openMigratedDb, planDetails, classifyPlan } from "./sql-plan";

/**
 * Issue #831: 新モデルのレースの一覧に、競馬場・R・レース名を付ける。
 * 守ること: 競馬場と R は race_id から求める(不正な id・未知の場コードでも throw せず null)・レース名は D1 の analyses.race_name から
 * (NULL でない最新の分析のもの)を 1 回の問い合わせで引く・引く処理が失敗しても節は壊さず名前だけ null にする・一覧が読めない(unavailable)ときは引かない。
 */

const base = (over: Partial<ForwardRaceBase> = {}): ForwardRaceBase => ({
  race_id: "202609050112", date: "2026-12-05", start: "10:05", state: "settled", reason: null, bets: [1], stake: 100, ret: 0, hit: false, ...over,
});
const loaded = (races: readonly ForwardRaceBase[]): ModelForwardLoaded => ({
  ok: true,
  summary: { kind: "unavailable", reason: "http" },
  races: { kind: "ok", data: races },
});

describe("raceLabelParts: race_id から競馬場と R を求める", () => {
  it.each([
    ["202609050112", { venue_name: "阪神", race_number: 12 }],
    ["202605050801", { venue_name: "東京", race_number: 1 }],
    ["202601010101", { venue_name: "札幌", race_number: 1 }],
  ])("%s", (id, want) => {
    expect(raceLabelParts(id)).toEqual(want);
  });
  it("未知の場コード・桁の違う id は throw せず null(R も、id が 12 桁でなければ null)", () => {
    expect(raceLabelParts("202699050101")).toEqual({ venue_name: null, race_number: 1 });
    expect(raceLabelParts("abc")).toEqual({ venue_name: null, race_number: null });
    expect(raceLabelParts("")).toEqual({ venue_name: null, race_number: null });
    expect(raceLabelParts("2026090501123")).toEqual({ venue_name: null, race_number: null }); // 13 桁(桁の切り出しが 12 桁でも数字に見える)
  });
  it("R が 00 は R として使えないので null", () => {
    expect(raceLabelParts("202609050100").race_number).toBeNull();
  });
});

describe("attachRaceNames", () => {
  it("一覧の race_id を重複なく 1 回だけ渡し、返った名前を付ける。引けなかったレースは null", async () => {
    const calls: string[][] = [];
    const out = await attachRaceNames(loaded([base(), base({ race_id: "202609050111" }), base({ race_id: "202609050112", date: "2026-12-06" })]), async (ids) => {
      calls.push([...ids]);
      return new Map([["202609050112", "有馬記念"]]);
    });
    expect(calls).toEqual([["202609050112", "202609050111"]]);
    if (out.races.kind !== "ok") throw new Error("前提");
    expect(out.races.data.map((r) => [r.race_id, r.race_name, r.venue_name, r.race_number])).toEqual([
      ["202609050112", "有馬記念", "阪神", 12],
      ["202609050111", null, "阪神", 11],
      ["202609050112", "有馬記念", "阪神", 12],
    ]);
  });
  it("引く処理が throw しても、名前が null になるだけで、競馬場・R・ほかの項目は残る", async () => {
    const out = await attachRaceNames(loaded([base()]), async () => {
      throw new Error("D1 失敗");
    });
    if (out.races.kind !== "ok") throw new Error("前提");
    expect(out.races.data[0]).toMatchObject({ race_id: "202609050112", race_name: null, venue_name: "阪神", race_number: 12, stake: 100 });
  });
  it("一覧が読めない・空のときは引かない", async () => {
    let n = 0;
    const lookup = async (): Promise<Map<string, string>> => {
      n += 1;
      return new Map();
    };
    const un: ModelForwardLoaded = { ok: true, summary: { kind: "unavailable", reason: "http" }, races: { kind: "unavailable", reason: "timeout" } };
    expect((await attachRaceNames(un, lookup)).races).toEqual({ kind: "unavailable", reason: "timeout" });
    await attachRaceNames(loaded([]), lookup);
    expect(n).toBe(0);
  });
  it("summary はそのまま返す", async () => {
    const out = await attachRaceNames(loaded([base()]), async () => new Map());
    expect(out.summary).toEqual({ kind: "unavailable", reason: "http" });
  });
});

describe("SELECT_RACE_NAMES_SQL と readRaceNames(node:sqlite に本物の migration を当てて確かめる)", () => {
  function seed() {
    const db = openMigratedDb();
    const ins = db.prepare("INSERT INTO analyses (id, race_id, analyzed_at, race_name) VALUES (?, ?, ?, ?)");
    ins.run(1, "202609050112", "2026-12-05T01:00:00Z", "古い名前");
    ins.run(2, "202609050112", "2026-12-05T02:00:00Z", "新しい名前");
    ins.run(3, "202609050112", "2026-12-05T03:00:00Z", null); // 最新だが名前が NULL
    ins.run(4, "202609050111", "2026-12-05T01:00:00Z", null); // 名前がどれも NULL
    ins.run(5, "202609050110", "2026-12-05T01:00:00Z", "同時刻 A");
    ins.run(6, "202609050110", "2026-12-05T01:00:00Z", "同時刻 B"); // 同時刻は id の大きいほう
    ins.run(7, "202609050199", "2026-12-05T01:00:00Z", "対象外のレース");
    return db;
  }
  const run = (db: ReturnType<typeof openMigratedDb>, ids: string[]) =>
    db.prepare(SELECT_RACE_NAMES_SQL).all(JSON.stringify(ids)) as { race_id: string; race_name: string }[];

  it("race_name が NULL でない最新の分析の名前を、race_id ごとに 1 件。同時刻は id の大きいほう。束縛した id 以外は返さない", () => {
    const rows = run(seed(), ["202609050112", "202609050111", "202609050110", "202609050101"]);
    expect(Object.fromEntries(rows.map((r) => [r.race_id, r.race_name]))).toEqual({ "202609050112": "新しい名前", "202609050110": "同時刻 B" });
    expect(rows).toHaveLength(2);
  });
  it("実行計画: analyses の全走査が無い(race_id の索引を引く)", () => {
    const db = seed();
    const kinds = classifyPlan(planDetails(db, SELECT_RACE_NAMES_SQL));
    expect(kinds.scans).toEqual([]);
  });
  it("readRaceNames: 行を Map にする。D1 の形({results})を受け、ids は JSON 1 つで束縛する", async () => {
    const seen: unknown[][] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          seen.push([sql, ...args]);
          return { all: async () => ({ results: [{ race_id: "202609050112", race_name: "有馬記念" }, { race_id: "x", race_name: 5 }] }) };
        },
      }),
    } as unknown as D1Database;
    const m = await readRaceNames(db, ["202609050112", "202609050111"]);
    expect(m.get("202609050112")).toBe("有馬記念");
    expect(m.has("x")).toBe(false); // 文字列でない名前は捨てる
    expect(seen).toEqual([[SELECT_RACE_NAMES_SQL, JSON.stringify(["202609050112", "202609050111"])]]);
  });
});
