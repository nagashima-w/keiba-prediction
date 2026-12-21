// scripts/hooks/fetch-pace-hook.mjs と scripts/hooks/lib/fetch-pace.mjs のテスト(Issue #889)。
// JRA・netkeiba への手元からの取得(WebFetch・Bash)の決まり(User-Agent・間隔・最小限)を、フックで守らせる。
//   A: 判定(decideWebFetch・decideBash。純粋な関数)
//   B: 間隔の待ち(pace。時刻の読み書き・待ちを注入)
//   C: フック本体(標準入力の JSON → 終了コード・標準エラー出力)
//   D: .claude/settings.json の登録
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error mjs(型宣言なし)
import { decideBash, decideWebFetch, hostGroup, pace } from "../hooks/lib/fetch-pace.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOOK = path.join(ROOT, "scripts/hooks/fetch-pace-hook.mjs");
const UA = "'Mozilla/5.0 (compatible; keiba-ev-tool/0.1; personal research)'";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "fetch-pace-test-"));
  tmpDirs.push(d);
  return d;
}

describe("A-1: hostGroup(ホストの群の判定)", () => {
  const cases: [string, string | null][] = [
    ["jra.go.jp", "jra"],
    ["www.jra.go.jp", "jra"],
    ["a.b.jra.go.jp", "jra"],
    ["jra.jp", "jra"],
    ["WWW.JRA.JP", "jra"],
    ["netkeiba.com", "netkeiba"],
    ["race.netkeiba.com", "netkeiba"],
    ["nar.netkeiba.com", "netkeiba"],
    ["notjra.go.jp", null],
    ["jra.go.jp.evil.com", null],
    ["xjra.jp", null],
    ["notnetkeiba.com", null],
    ["netkeiba.com.evil.example", null],
    ["api.github.com", null],
    ["registry.npmjs.org", null],
  ];
  it.each(cases)("%s → %s", (host, want) => {
    expect(hostGroup(host)).toBe(want);
  });
});

describe("A-2: decideWebFetch", () => {
  it("JRA・netkeiba の URL は止め、理由に代わりの方法(curl・User-Agent・間隔)を書く", () => {
    for (const url of ["https://www.jra.go.jp/keiba/calendar2027/index.html", "https://race.netkeiba.com/race/shutuba.html?race_id=1"]) {
      const d = decideWebFetch({ url });
      expect(d.block).toBe(true);
      expect(d.reason).toContain("curl");
      expect(d.reason).toContain("keiba-ev-tool");
      expect(d.reason).toContain("3 秒");
      expect(d.reason).toContain("1.5 秒");
    }
  });
  it("ほかのホスト・別ドメイン・URL が読めないものは素通し", () => {
    for (const url of ["https://api.github.com/x", "https://notjra.go.jp/", "https://jra.go.jp.evil.com/", "えーと", "", undefined, 3]) {
      expect(decideWebFetch({ url }).block).toBe(false);
    }
    expect(decideWebFetch(undefined).block).toBe(false);
  });
});

describe("A-3: decideBash", () => {
  const J = "https://www.jra.go.jp/JRADB/accessD.html";
  const N = "https://race.netkeiba.com/race/shutuba.html?race_id=1";
  it("対象の URL が無ければ素通し(gh api・npm など)", () => {
    for (const c of ["gh api repos/a/b/issues/1", "npm install foo", "curl https://registry.npmjs.org/x", "for i in 1 2 3; do echo $i; done", "echo jra.go.jp"]) {
      const d = decideBash({ command: c });
      expect(d.block).toBe(false);
      expect(d.groups).toEqual([]);
    }
  });
  it("JRA を取るのに keiba-ev-tool が無ければ止める。あれば通し、群は jra", () => {
    const bad = decideBash({ command: `curl -s ${J}` });
    expect(bad.block).toBe(true);
    expect(bad.reason).toContain("keiba-ev-tool");
    const ok = decideBash({ command: `curl -s -A ${UA} ${J}` });
    expect(ok.block).toBe(false);
    expect(ok.groups).toEqual(["jra"]);
  });
  it("netkeiba だけなら User-Agent は要求しない。群は netkeiba", () => {
    const d = decideBash({ command: `curl -s ${N}` });
    expect(d.block).toBe(false);
    expect(d.groups).toEqual(["netkeiba"]);
  });
  it("サブドメイン(race.netkeiba.com・nar.netkeiba.com・www.jra.go.jp)を対象と判定し、別ドメインは対象外", () => {
    expect(decideBash({ command: "curl https://nar.netkeiba.com/x" }).groups).toEqual(["netkeiba"]);
    expect(decideBash({ command: "curl https://jra.jp/x" }).block).toBe(true);
    expect(decideBash({ command: "curl https://notjra.go.jp/x" })).toEqual({ block: false, groups: [] });
    expect(decideBash({ command: "curl https://jra.go.jp.evil.com/x" })).toEqual({ block: false, groups: [] });
    expect(decideBash({ command: "curl https://evil.com/jra.go.jp/x" })).toEqual({ block: false, groups: [] });
  });
  it("URL が 2 つ以上で sleep が無ければ止める(netkeiba)", () => {
    const d = decideBash({ command: `curl -s ${N} ; curl -s ${N}2` });
    expect(d.block).toBe(true);
    expect(d.reason).toContain("sleep");
  });
  it("同じ URL を 2 回書いても 2 と数える", () => {
    expect(decideBash({ command: `curl ${N}; curl ${N}` }).block).toBe(true);
  });
  it.each(["for", "while", "xargs", "parallel"])("ループ系の語 %s があり sleep が無ければ止める", (w) => {
    expect(decideBash({ command: `${w} x in 1 2; do curl -s ${N}$x; done` }).block).toBe(true);
  });
  it("sleep の閾値(netkeiba 1.5 秒)の境界: 1.4 は止め、1.5・2 は通す", () => {
    const cmd = (s: string) => `curl ${N}; sleep ${s}; curl ${N}2`;
    expect(decideBash({ command: cmd("1.4") }).block).toBe(true);
    expect(decideBash({ command: cmd("1.5") }).block).toBe(false);
    expect(decideBash({ command: cmd("2") }).block).toBe(false);
  });
  it("sleep の閾値(JRA を含むなら 3 秒)の境界: 2.9 は止め、3 は通す。netkeiba との混在でも 3 秒", () => {
    const cmd = (s: string) => `curl -A ${UA} ${J}; curl ${N}; sleep ${s}`;
    expect(decideBash({ command: cmd("2.9") }).block).toBe(true);
    expect(decideBash({ command: cmd("2") }).block).toBe(true);
    expect(decideBash({ command: cmd("3") }).block).toBe(false);
    expect(decideBash({ command: cmd("3") }).groups).toEqual(["jra", "netkeiba"]);
  });
  it("sleep が複数あるときは最大値で見る", () => {
    expect(decideBash({ command: `curl ${N}; sleep 0.1; curl ${N}2; sleep 2` }).block).toBe(false);
  });
  it("sleep の引数が数値に読めない(sleep $X)ときは足りないとみなして止める", () => {
    expect(decideBash({ command: `for i in 1 2; do curl ${N}$i; sleep $X; done` }).block).toBe(true);
  });
  it("URL が 1 つでループ系の語も無ければ sleep は要らない", () => {
    expect(decideBash({ command: `curl ${N}` }).block).toBe(false);
  });
  it("入力が想定外(command が文字列でない)なら素通し", () => {
    for (const i of [undefined, null, {}, { command: 5 }]) expect(decideBash(i)).toEqual({ block: false, groups: [] });
  });
});

describe("B: pace(間隔の待ち)", () => {
  function fake(initial: Record<string, number | null>, now: number) {
    const store = { ...initial };
    const sleeps: number[] = [];
    const writes: [string, number][] = [];
    return {
      sleeps,
      writes,
      store,
      deps: {
        read: (g: string) => store[g] ?? null,
        write: (g: string, t: number) => {
          writes.push([g, t]);
          store[g] = t;
        },
        now: () => now + sleeps.reduce((a, b) => a + b, 0),
        sleep: (ms: number) => {
          sleeps.push(ms);
        },
      },
    };
  }
  it("JRA は前回の 1 秒後なら 2000ms 待ち、待った後の時刻を書く", () => {
    const f = fake({ jra: 10_000 }, 11_000);
    pace(["jra"], f.deps);
    expect(f.sleeps).toEqual([2000]);
    expect(f.writes).toEqual([["jra", 13_000]]);
  });
  it("netkeiba は前回の 1 秒後なら 500ms 待つ。3 秒後なら待たない", () => {
    const a = fake({ netkeiba: 10_000 }, 11_000);
    pace(["netkeiba"], a.deps);
    expect(a.sleeps).toEqual([500]);
    const b = fake({ netkeiba: 10_000 }, 13_000);
    pace(["netkeiba"], b.deps);
    expect(b.sleeps).toEqual([]);
    expect(b.writes).toEqual([["netkeiba", 13_000]]);
  });
  it("ちょうど間隔だけたっていれば待たない(JRA 3000ms)", () => {
    const f = fake({ jra: 10_000 }, 13_000);
    pace(["jra"], f.deps);
    expect(f.sleeps).toEqual([]);
  });
  it("前回の記録が無い・壊れている(null・NaN・負)なら待たずに通し、時刻を書く", () => {
    for (const last of [null, Number.NaN, -5]) {
      const f = fake({ jra: last }, 50_000);
      pace(["jra"], f.deps);
      expect(f.sleeps).toEqual([]);
      expect(f.writes).toEqual([["jra", 50_000]]);
    }
  });
  it("前回の時刻が未来(時計のずれ)でも、待ちは間隔(3000ms)を超えない", () => {
    const f = fake({ jra: 1_000_000 }, 10_000);
    pace(["jra"], f.deps);
    expect(f.sleeps).toEqual([3000]);
  });
  it("jra と netkeiba の両方があれば、長い方だけ待ち、両方の群に時刻を書く", () => {
    const f = fake({ jra: 10_000, netkeiba: 10_000 }, 11_000);
    pace(["jra", "netkeiba"], f.deps);
    expect(f.sleeps).toEqual([2000]);
    expect(f.writes.map((w) => w[0]).sort()).toEqual(["jra", "netkeiba"]);
    expect(f.writes.every((w) => w[1] === 13_000)).toBe(true);
  });
  it("群が空なら何もしない。読み書きが例外を投げても通す", () => {
    const f = fake({}, 1);
    pace([], f.deps);
    expect(f.writes).toEqual([]);
    expect(() =>
      pace(["jra"], {
        ...f.deps,
        read: () => {
          throw new Error("x");
        },
        write: () => {
          throw new Error("y");
        },
      }),
    ).not.toThrow();
  });
});

describe("C: フック本体(標準入力の JSON)", () => {
  function run(input: unknown, dir: string) {
    const r = spawnSync("node", [HOOK], {
      cwd: ROOT,
      input: typeof input === "string" ? input : JSON.stringify(input),
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", FETCH_PACE_DIR: dir },
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  }
  const webFetch = (url: string) => ({ tool_name: "WebFetch", tool_input: { url, prompt: "x" }, cwd: ROOT });
  const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command }, cwd: ROOT });

  it("WebFetch で JRA は exit 2 + stderr、api.github.com は exit 0", () => {
    const d = tmp();
    const r = run(webFetch("https://www.jra.go.jp/"), d);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("curl");
    expect(run(webFetch("https://api.github.com/"), d).code).toBe(0);
  });
  it("Bash: UA なしの JRA は exit 2、UA あり・netkeiba は exit 0 で時刻のファイルを書く。待たないのは前回の記録が無いとき", () => {
    const d = tmp();
    expect(run(bash("curl https://www.jra.go.jp/x"), d).code).toBe(2);
    expect(existsSync(path.join(d, "keiba-fetch-pace-jra.txt"))).toBe(false);
    const ok = run(bash(`curl -A ${UA} https://www.jra.go.jp/x`), d);
    expect(ok.code).toBe(0);
    const t = Number(readFileSync(path.join(d, "keiba-fetch-pace-jra.txt"), "utf8").trim());
    expect(Math.abs(Date.now() - t)).toBeLessThan(10_000);
    expect(run(bash("curl https://race.netkeiba.com/x"), d).code).toBe(0);
    expect(existsSync(path.join(d, "keiba-fetch-pace-netkeiba.txt"))).toBe(true);
  });
  it("Bash: 対象外のコマンド(gh api・npm)は exit 0 で時刻のファイルも作らない", () => {
    const d = tmp();
    expect(run(bash("gh api repos/a/b/issues/1"), d).code).toBe(0);
    expect(run(bash("npm view foo"), d).code).toBe(0);
    expect(existsSync(path.join(d, "keiba-fetch-pace-jra.txt"))).toBe(false);
    expect(existsSync(path.join(d, "keiba-fetch-pace-netkeiba.txt"))).toBe(false);
  });
  it("前回の記録が壊れていても待たずに通す(netkeiba)", () => {
    const d = tmp();
    writeFileSync(path.join(d, "keiba-fetch-pace-netkeiba.txt"), "ごみ");
    const t0 = Date.now();
    expect(run(bash("curl https://race.netkeiba.com/x"), d).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1400);
  });
  it("想定外の入力(壊れた JSON・空・別の道具)は exit 0", () => {
    const d = tmp();
    expect(run("{壊れた", d).code).toBe(0);
    expect(run("", d).code).toBe(0);
    expect(run({ tool_name: "Read", tool_input: { file_path: "https://www.jra.go.jp/" } }, d).code).toBe(0);
    expect(run({ tool_name: "Bash" }, d).code).toBe(0);
  });
});

describe("D: 登録", () => {
  it("PreToolUse に WebFetch と Bash の両方で fetch-pace-hook.mjs を、timeout 10 で登録している", () => {
    const s = JSON.parse(readFileSync(path.join(ROOT, ".claude/settings.json"), "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string; timeout?: number }[] }[]>;
    };
    const pre = s.hooks["PreToolUse"] ?? [];
    for (const m of ["WebFetch", "Bash"]) {
      const hs = pre.filter((e) => e.matcher === m).flatMap((e) => e.hooks).filter((h) => h.command.includes("scripts/hooks/fetch-pace-hook.mjs"));
      expect(hs).toHaveLength(1);
      expect(hs[0]?.timeout).toBe(10);
    }
  });
});
