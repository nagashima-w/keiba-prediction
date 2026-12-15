import { afterEach, describe, expect, it } from "vitest";

import { buildJraEntriesFailureEmbed } from "../src/notify-embeds";
import { NotifyStore } from "../src/notify-store";
import { NotifyStage } from "../src/race-day-notify-stage";
import { openNodeSql, type NodeSql } from "./node-sql";

/** Issue #874: JRA の出馬表の失敗の通知(前夜の試し・朝の本番)を、NotifyStage が材料(ready の行)から 1 回だけ送る。 */

const opened: NodeSql[] = [];
afterEach(() => {
  for (const sql of opened.splice(0)) sql.close();
});

const EMBED = JSON.stringify(buildJraEntriesFailureEmbed({ kaisaiDate: "20261219", phase: "eve", items: [{ venue: "06", step: "race", word: "race-mismatch" }] }));

function setup(options: { notifier?: boolean; fail?: boolean } = {}): { stage: NotifyStage; store: NotifyStore; sent: unknown[] } {
  const sql = openNodeSql();
  opened.push(sql);
  sql.exec("CREATE TABLE IF NOT EXISTS race_day_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const store = new NotifyStore(sql);
  const sent: unknown[] = [];
  const stage = new NotifyStage({
    store,
    notifier:
      options.notifier === false
        ? undefined
        : {
            send: async (payload) => {
              sent.push(payload);
              if (options.fail === true) throw new Error("送信失敗 https://discord.test.invalid/secret");
            },
          },
    appBaseUrl: "https://app.example.test",
    now: () => 5000,
    onWarn: () => undefined,
    metaGet: () => "20261219",
    getAutoRunResults: () => ({ stage: "none", finalizedAt: null, results: [] }) as never,
    getPlanProgress: () => ({ stage: "none", finalizedAt: null, rows: [], venues: [], morningAllTerminal: false }) as never,
    planRow: () => null,
    isAutoTask: () => true,
  });
  return { stage, store, sent };
}

describe.each(["jra-entries-probe", "jra-entries-morning"] as const)("NotifyStage: %s", (key) => {
  it("材料(ready)があれば計画が選び、runStep が材料の embed をそのまま 1 回送って sent にする", async () => {
    const { stage, store, sent } = setup();
    store.putReady(key, EMBED, null, 1000, "jra-entries-failure");
    expect(stage.plan().sendNow).toEqual({ key, kind: "jra-entries-failure" });
    const outcome = await stage.runStep({ key, kind: "jra-entries-failure" });
    expect(outcome).toEqual({ kind: "ran", raceId: key, mode: "notify", step: "send", result: "ok" });
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain("race-mismatch");
    expect(JSON.stringify(sent[0])).not.toContain("app.example.test"); // 分析へのリンクは付けない
    expect(store.row(key)?.state).toBe("sent");
    expect(stage.plan().sendNow).toBeNull(); // 二度と送らない
  });

  it("送信が失敗しても再送しない(failed。分類だけ残り、URL・例外の文面は残らない)", async () => {
    const { stage, store, sent } = setup({ fail: true });
    store.putReady(key, EMBED, null, 1000, "jra-entries-failure");
    const outcome = await stage.runStep({ key, kind: "jra-entries-failure" });
    expect(outcome.result).toBe("failed");
    expect(store.row(key)?.state).toBe("failed");
    expect(JSON.stringify(store.row(key))).not.toContain("secret");
    expect(stage.plan().sendNow).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("材料が無ければ build の失敗(送らない)", async () => {
    const { stage, store, sent } = setup();
    const outcome = await stage.runStep({ key, kind: "jra-entries-failure" });
    expect(outcome.result).toBe("failed");
    expect(sent).toHaveLength(0);
    expect(store.row(key)?.error_class).toBe("build");
  });

  it("webhook が無効(notifier なし)なら、計画は何も出さない", () => {
    const { stage, store } = setup({ notifier: false });
    store.putReady(key, EMBED, null, 1000, "jra-entries-failure");
    expect(stage.plan()).toEqual({ sendNow: null, nextAtMs: null });
  });
});

describe("NotifyStore.putReady: 1 日 1 通", () => {
  it("同じキーの 2 回目は何もしない(最初の材料を残し、送信中・送信済みを巻き戻さない)", async () => {
    const { stage, store } = setup();
    store.putReady("jra-entries-probe", EMBED, null, 1000, "jra-entries-failure");
    await stage.runStep({ key: "jra-entries-probe", kind: "jra-entries-failure" });
    store.putReady("jra-entries-probe", '{"title":"別"}', null, 2000, "jra-entries-failure");
    expect(store.row("jra-entries-probe")?.state).toBe("sent");
    expect(store.row("jra-entries-probe")?.payload_json).toBe(EMBED);
  });
});
