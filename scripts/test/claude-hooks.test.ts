// Claude Code のフック2つ(Issue #607)のテスト。入力の JSON を標準入力に与えて、振る舞いを確かめる。
//   A: scripts/hooks/md-lint-hook.mjs        (PostToolUse。md を書き換えたら、書き換えた行だけ yomiyasu の lint にかける)
//   B: scripts/hooks/implementer-verify-hook.mjs (SubagentStop。tdd-implementer の終了時に型検査と関係するテストを流す)
// 重いコマンド(typecheck・vitest)は HOOK_VERIFY_STUB=1 で差し替える(#606 の VERIFY_ALL_STUB と同じ考え方)。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MD_HOOK = path.join(ROOT, "scripts/hooks/md-lint-hook.mjs");
const JA_HOOK = path.join(ROOT, "scripts/hooks/ja-lint-hook.mjs");
const VERIFY_HOOK = path.join(ROOT, "scripts/hooks/implementer-verify-hook.mjs");

const tmpDirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "claude-hooks-test-"));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function sh(cwd: string, cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} 失敗: ${r.stderr}`);
  return r.stdout;
}
function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function newRepo(): string {
  const dir = realTmp();
  sh(dir, "git", ["init", "-q", "-b", "base"]);
  sh(dir, "git", ["config", "user.email", "t@example.com"]);
  sh(dir, "git", ["config", "user.name", "t"]);
  return dir;
}
function realTmp(): string {
  return path.resolve(tmp());
}
function commitAll(dir: string, msg = "c"): void {
  sh(dir, "git", ["add", "-A"]);
  sh(dir, "git", ["commit", "-q", "-m", msg]);
}
function run(script: string, input: unknown, env: Record<string, string> = {}, cwd = ROOT) {
  const r = spawnSync("node", [script], {
    cwd,
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

// ---------------------------------------------------------------- A
describe("A: md-lint-hook(PostToolUse)", () => {
  const FLAGGED = "ここは古い行です✨";
  const NEW_FLAGGED = "新しい行です。いかがでしたか。";
  const base = `# 題\n\n${FLAGGED}\n\n新しい行です。\n`;
  const edited = `# 題\n\n${FLAGGED}\n\n${NEW_FLAGGED}\n`;

  function edit(dir: string, rel: string, tool = "Edit") {
    return { tool_name: tool, cwd: dir, tool_input: { file_path: path.join(dir, rel) } };
  }
  /** 追跡済みの md(古い行に候補あり)を作って commit し、5 行目だけ書き換える。 */
  function trackedRepo(rel = "docs/a.md"): string {
    const dir = newRepo();
    write(path.join(dir, rel), base);
    commitAll(dir);
    write(path.join(dir, rel), edited);
    return dir;
  }
  function context(out: string): string {
    return (JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput
      .additionalContext;
  }

  it("前提: 古い行(L3)の絵文字も新しい行(L5)の定型句も、ファイル全体にかければ候補になる", () => {
    const dir = newRepo();
    write(path.join(dir, "docs/new.md"), edited); // 未追跡 = 全体
    const r = run(MD_HOOK, edit(dir, "docs/new.md"));
    expect(r.code).toBe(0);
    const c = context(r.stdout);
    expect(c).toContain("emoji_prohibited");
    expect(c).toContain("meta_filler");
  });

  it("書き換えた行だけを見る: 新しい行(L5)の候補は返り、前からある行(L3)の候補は返らない", () => {
    const dir = trackedRepo();
    const r = run(MD_HOOK, edit(dir, "docs/a.md"));
    expect(r.code).toBe(0);
    const c = context(r.stdout);
    expect(c).toContain("L5 [WARN] meta_filler");
    expect(c).not.toContain("emoji_prohibited");
    expect(c).not.toContain("L3 ");
    expect(c).toContain("書き換えた行だけ");
    expect(JSON.parse(r.stdout).hookSpecificOutput.hookEventName).toBe("PostToolUse");
  });

  it("文書全体で決まる候補(箇条書きの比率)は、書き換えた行の候補でなければ返さない", () => {
    const dir = newRepo();
    // 地の文が 300 字を超えて、箇条書きが 25% を超えると excess_list(行は常に L1)が出る
    const list = `# 題\n\n${Array.from({ length: 5 }, (_, i) => `- ${"項目の説明をここに書きます。".repeat(5)}${i}です。`).join("\n")}\n`;
    write(path.join(dir, "l.md"), list);
    // 前提: ファイル全体にかければ excess_list が出る
    expect(context(run(MD_HOOK, edit(dir, "l.md")).stdout)).toContain("excess_list");
    commitAll(dir);
    // 書き換えた行だけで 300 字を超え、そのうち箇条書きが 25% を超える(= 書き換えた行だけにかけても excess_list が出る形)
    write(path.join(dir, "l.md"), `${list}\n${Array.from({ length: 30 }, (_, i) => `${i}番目の確認では差が見つからなかった${["。", "ので記す。", "と読める。"][i % 3]}`).join("")}\n- 項目です。\n`);
    const r = run(MD_HOOK, edit(dir, "l.md"));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("新規(未追跡)の md はファイル全体を見る", () => {
    const dir = newRepo();
    write(path.join(dir, "NEW.md"), edited);
    const c = context(run(MD_HOOK, edit(dir, "NEW.md", "Write")).stdout);
    expect(c).toContain("L3 [WARN] emoji_prohibited");
    expect(c).toContain("ファイル全体");
  });

  it("Write と MultiEdit も対象", () => {
    for (const tool of ["Write", "MultiEdit"]) {
      const dir = trackedRepo();
      expect(context(run(MD_HOOK, edit(dir, "docs/a.md", tool)).stdout)).toContain("meta_filler");
    }
  });

  it("候補が無ければ何も出さない(書き換えた行がきれいなとき)", () => {
    const dir = newRepo();
    write(path.join(dir, "a.md"), base);
    commitAll(dir);
    write(path.join(dir, "a.md"), `${base}\n問題のない文です。\n`);
    const r = run(MD_HOOK, edit(dir, "a.md"));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  it("追跡済みで HEAD と差が無ければ何も出さない", () => {
    const dir = newRepo();
    write(path.join(dir, "a.md"), base);
    commitAll(dir);
    expect(run(MD_HOOK, edit(dir, "a.md")).stdout).toBe("");
  });

  it.each([
    "docs/versioning.md",
    "docs/lessons-learned.md",
    "docs/investigations/x.md",
    "docs/wide-trio-odds-investigation.md",
    ".claude/skills/yomiyasu/SKILL.md",
  ])("対象外(過去の記録・skills)は何も出さない: %s", (rel) => {
    const dir = newRepo();
    write(path.join(dir, rel), edited); // 未追跡 = 対象なら全体に候補が出る形
    const r = run(MD_HOOK, edit(dir, rel));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    // 対象外でなければ出る(空振りでないこと)
    write(path.join(dir, "docs/ok.md"), edited);
    expect(run(MD_HOOK, edit(dir, "docs/ok.md")).stdout).not.toBe("");
  });

  it("md 以外のファイル・ほかのツールは何も出さない", () => {
    const dir = newRepo();
    write(path.join(dir, "a.txt"), edited);
    write(path.join(dir, "b.md"), edited);
    expect(run(MD_HOOK, edit(dir, "a.txt")).stdout).toBe("");
    expect(run(MD_HOOK, { tool_name: "Bash", cwd: dir, tool_input: { command: "echo" } }).stdout).toBe("");
    expect(run(MD_HOOK, { tool_name: "Read", cwd: dir, tool_input: { file_path: path.join(dir, "b.md") } }).stdout).toBe("");
    expect(run(MD_HOOK, edit(dir, "b.md")).stdout).not.toBe(""); // 空振りでないこと
  });

  it("壊れた入力・存在しないファイルでも書き込みを止めない(終了コード 0・出力なし)", () => {
    const dir = newRepo();
    expect(run(MD_HOOK, "{壊れた").code).toBe(0);
    const r = run(MD_HOOK, edit(dir, "nothing.md"));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("作業場所と lint のフォルダに __pycache__ と .yomiyasu/ を作らない", () => {
    const dir = trackedRepo();
    expect(run(MD_HOOK, edit(dir, "docs/a.md")).stdout).not.toBe("");
    expect(existsSync(path.join(dir, ".yomiyasu"))).toBe(false);
    expect(existsSync(path.join(dir, "__pycache__"))).toBe(false);
    expect(existsSync(path.join(ROOT, ".claude/skills/yomiyasu/scripts/__pycache__"))).toBe(false);
    expect(existsSync(path.join(ROOT, ".yomiyasu"))).toBe(false);
  });
});

// ---------------------------------------------------------------- B
describe("B: implementer-verify-hook(SubagentStop)", () => {
  /** メインの作業ツリー(main)と、そこから作った worktree(wt)。ベースは branch "base"。 */
  function setup() {
    const main = newRepo();
    write(path.join(main, "README.md"), "x\n");
    write(path.join(main, "cloud/.gitkeep"), "");
    write(path.join(main, "packages/core/.gitkeep"), "");
    commitAll(main, "init");
    const wt = path.join(path.resolve(tmp()), "wt");
    sh(main, "git", ["worktree", "add", "-q", "-b", "work", wt]);
    const logDir = path.join(path.resolve(tmp()), "logs");
    return { main, wt: realTmpPath(wt), logDir };
  }
  function realTmpPath(p: string): string {
    return sh(p, "git", ["rev-parse", "--show-toplevel"]).trim();
  }
  const env = (logDir: string, extra: Record<string, string> = {}) => ({
    HOOK_BASE_REF: "base",
    HOOK_LOG_DIR: logDir,
    HOOK_VERIFY_STUB: "1",
    ...extra,
  });
  const stop = (cwd: string, extra: Record<string, unknown> = {}) => ({
    hook_event_name: "SubagentStop",
    agent_type: "tdd-implementer",
    agent_id: "a1",
    cwd,
    stop_hook_active: false,
    ...extra,
  });
  const logOf = (logDir: string) => (existsSync(path.join(logDir, "implementer-verify.log")) ? readFileSync(path.join(logDir, "implementer-verify.log"), "utf8") : "");
  const stages = (logDir: string) => [...logOf(logDir).matchAll(/STAGE (\S+) \|/g)].map((m) => m[1]);

  it("tdd-implementer 以外(code-reviewer)は、変更があっても何も流さない", () => {
    const { wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const r = run(VERIFY_HOOK, stop(wt, { agent_type: "code-reviewer" }), env(logDir, { HOOK_VERIFY_FAIL_STAGE: "root-typecheck" }));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(stages(logDir)).toEqual([]);
    expect(logOf(logDir)).toContain("agent_type=code-reviewer");
    // 空振りでないこと: 同じ入力で agent_type だけ tdd-implementer にすると流れて失敗する
    expect(run(VERIFY_HOOK, stop(wt), env(logDir, { HOOK_VERIFY_FAIL_STAGE: "root-typecheck" })).code).toBe(2);
  });

  it("変更が無ければ何も流さない(着手前の確認だけを返したとき)", () => {
    const { wt, logDir } = setup();
    const r = run(VERIFY_HOOK, stop(wt), env(logDir, { HOOK_VERIFY_FAIL_STAGE: "root-typecheck" }));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(stages(logDir)).toEqual([]);
    expect(logOf(logDir)).toContain("変更が無い");
  });

  it("ログに入力の要点(agent_type・cwd・transcript の有無・stop_hook_active)と採用した worktree を残す。本文は残さない", () => {
    const { wt, logDir } = setup();
    run(VERIFY_HOOK, stop(wt, { last_assistant_message: "秘密の本文" }), env(logDir));
    const log = logOf(logDir);
    expect(log).toContain("agent_type=tdd-implementer");
    expect(log).toContain(`cwd=${wt}`);
    expect(log).toContain("agent_transcript_path=なし");
    expect(log).toContain("stop_hook_active=false");
    expect(log).toContain(`採用=${wt}`);
    expect(log).not.toContain("秘密の本文");
  });

  it("変更があり成功なら、何も返さず終了コード 0。ルートの変更では typecheck 2 つと root-related が流れる", () => {
    const { wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const r = run(VERIFY_HOOK, stop(wt), env(logDir));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(stages(logDir)).toEqual(["root-typecheck", "cloud-typecheck", "root-related"]);
  });

  it("変更の場所に応じて関係するテストの段が選ばれる(core: root+core+cloud、cloud: cloud だけ)", () => {
    const a = setup();
    write(path.join(a.wt, "packages/core/src/a.ts"), "export {};\n");
    run(VERIFY_HOOK, stop(a.wt), env(a.logDir));
    expect(stages(a.logDir)).toEqual(["root-typecheck", "cloud-typecheck", "root-related", "core-related", "cloud-related"]);
    const b = setup();
    write(path.join(b.wt, "cloud/src/b.ts"), "export {};\n");
    run(VERIFY_HOOK, stop(b.wt), env(b.logDir));
    expect(stages(b.logDir)).toEqual(["root-typecheck", "cloud-typecheck", "cloud-related"]);
  });

  it("作業ブランチにコミット済みの変更も、変更として数える(ベースとの merge-base から)", () => {
    const { wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    commitAll(wt, "work");
    expect(run(VERIFY_HOOK, stop(wt), env(logDir)).code).toBe(0);
    expect(stages(logDir)).toContain("root-related");
  });

  it("失敗: 1 回目(stop_hook_active が偽)は要約を標準エラー出力に出して終了コード 2。成功した段も一覧に出る", () => {
    const { wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const r = run(VERIFY_HOOK, stop(wt), env(logDir, { HOOK_VERIFY_FAIL_STAGE: "cloud-typecheck" }));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("cloud-typecheck: 失敗");
    expect(r.stderr).toContain("root-typecheck: 成功");
    expect(r.stderr).toContain(wt);
  });

  it("失敗: 2 回目(stop_hook_active が真)は止めず終了コード 0。結果をログのファイルと systemMessage に残す", () => {
    const { wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const e = env(logDir, { HOOK_VERIFY_FAIL_STAGE: "cloud-typecheck" });
    expect(run(VERIFY_HOOK, stop(wt), e).code).toBe(2); // 前提: 同じ状況で 1 回目は止める
    const r = run(VERIFY_HOOK, stop(wt, { stop_hook_active: true }), e);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect((JSON.parse(r.stdout) as { systemMessage: string }).systemMessage).toContain("implementer-verify-last.txt");
    const last = readFileSync(path.join(logDir, "implementer-verify-last.txt"), "utf8");
    expect(last).toContain("cloud-typecheck: 失敗");
    expect(logOf(logDir)).toContain("2 回目");
  });

  it("上限時間を超えたら「流しきれなかった」と残し、止めない(終了コード 0)", () => {
    const { wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const t0 = Date.now();
    const r = run(VERIFY_HOOK, stop(wt), env(logDir, { HOOK_VERIFY_STUB_CMD: "sleep 5", HOOK_VERIFY_TIMEOUT_SEC: "1" }));
    expect(Date.now() - t0).toBeLessThan(4500); // 5 秒の sleep を待たずに打ち切る
    expect(r.code).toBe(0);
    expect(readFileSync(path.join(logDir, "implementer-verify-last.txt"), "utf8")).toContain("流しきれなかった");
  });

  it("入力の cwd がメインの作業ツリーなら、transcript の最後の cwd(worktree)を使う", () => {
    const { main, wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const tr = path.join(path.resolve(tmp()), "agent.jsonl");
    writeFileSync(tr, [{ cwd: main, type: "user" }, { type: "assistant" }, { cwd: wt, type: "assistant" }].map((o) => JSON.stringify(o)).join("\n") + "\n");
    const r = run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr }), env(logDir, { HOOK_VERIFY_FAIL_STAGE: "root-typecheck" }));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(wt);
    expect(logOf(logDir)).toContain("agent_transcript_path=あり");
    expect(logOf(logDir)).toContain("(transcript)");
  });

  // 記録(JSONL)の形: assistant の message.content に tool_use が入る。cwd は呼び出しのたびにメインへ戻るため作業場所を指さない。
  const toolUse = (cwd: string, name: string, input: Record<string, unknown>) => ({
    type: "assistant",
    cwd,
    message: { role: "assistant", content: [{ type: "text", text: "作業" }, { type: "tool_use", id: "t", name, input }] },
  });
  const writeTranscript = (entries: unknown[]) => {
    const tr = path.join(path.resolve(tmp()), "agent.jsonl");
    writeFileSync(tr, entries.map((o) => JSON.stringify(o)).join("\n") + "\n");
    return tr;
  };
  /** 2つ目の worktree を作る。 */
  const addWorktree = (main: string, name: string) => {
    const p = path.join(path.resolve(tmp()), name);
    sh(main, "git", ["worktree", "add", "-q", "-b", name, p]);
    return realTmpPath(p);
  };
  const FAIL = { HOOK_VERIFY_FAIL_STAGE: "root-typecheck" };

  it("cwd が常にメインの記録でも、Edit の file_path が worktree の中なら、その worktree を採る", () => {
    const { main, wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const tr = writeTranscript([
      toolUse(main, "Bash", { command: `cd ${wt} && ls` }),
      toolUse(main, "Edit", { file_path: path.join(wt, "scripts/x.ts"), old_string: "a", new_string: "b" }),
      { type: "user", cwd: main },
    ]);
    const r = run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr }), env(logDir, FAIL));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(wt);
    expect(logOf(logDir)).toContain("(transcript の操作)");
  });

  it("入力の cwd が存在しないパスでも、記録の最後の cwd から worktree の一覧を取り、Edit の file_path で worktree を採る(Issue #617 の記録・#626)", () => {
    const { main, wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const gone = path.join(path.resolve(tmp()), "gone-dir");
    expect(existsSync(gone)).toBe(false); // 前提: 存在しないパス
    const tr = writeTranscript([
      toolUse(main, "Edit", { file_path: path.join(wt, "scripts/x.ts"), old_string: "a", new_string: "b" }),
      { type: "user", cwd: main },
    ]);
    const r = run(VERIFY_HOOK, stop(gone, { agent_transcript_path: tr }), env(logDir, FAIL));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(wt);
    expect(logOf(logDir)).toContain("(transcript の操作)");
  });

  it("メインの作業ツリーのファイルだけを触った記録では流さない", () => {
    const { main, wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n"); // worktree には変更があるが、記録は main だけ
    write(path.join(main, "scripts/y.ts"), "export {};\n");
    const tr = writeTranscript([
      toolUse(main, "Write", { file_path: path.join(main, "scripts/y.ts"), content: "" }),
      toolUse(main, "Bash", { command: `cd ${main} && git status` }),
    ]);
    const r = run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr }), env(logDir, FAIL));
    expect(r.code).toBe(0);
    expect(stages(logDir)).toEqual([]);
    // 空振りでないこと: 記録に wt への Edit を足すと流れて失敗する
    const tr2 = writeTranscript([toolUse(main, "Edit", { file_path: path.join(wt, "scripts/x.ts") })]);
    expect(run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr2 }), env(logDir, FAIL)).code).toBe(2);
  });

  it("Edit・Write が無く Bash だけの記録でも、コマンドに出る worktree を採る(python での書き換え等)", () => {
    const { main, wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const tr = writeTranscript([toolUse(main, "Bash", { command: `cd ${wt}/cloud && python3 - <<'E'\nprint(1)\nE` })]);
    const r = run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr }), env(logDir, FAIL));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(wt);
  });

  it("複数の worktree を触ったら、最後に触ったものを採る(Edit 同士・Bash 同士・コマンド内の複数・Edit 優先)", () => {
    const { main, wt, logDir } = setup();
    const wt2 = addWorktree(main, "wt2");
    expect(wt2).not.toBe(wt);
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    write(path.join(wt2, "scripts/x.ts"), "export {};\n");
    const pick = (entries: unknown[]) => {
      const r = run(VERIFY_HOOK, stop(main, { agent_transcript_path: writeTranscript(entries) }), env(logDir, FAIL));
      expect(r.code).toBe(2);
      return r.stderr.includes(`worktree: ${wt2}\n`) ? "wt2" : r.stderr.includes(`worktree: ${wt}\n`) ? "wt" : "?";
    };
    expect(pick([toolUse(main, "Edit", { file_path: `${wt}/a` }), toolUse(main, "MultiEdit", { file_path: `${wt2}/b` })])).toBe("wt2");
    expect(pick([toolUse(main, "Edit", { file_path: `${wt2}/a` }), toolUse(main, "Write", { file_path: `${wt}/b` })])).toBe("wt");
    expect(pick([toolUse(main, "Bash", { command: `cd ${wt} && ls` }), toolUse(main, "Bash", { command: `cd ${wt2} && ls` })])).toBe("wt2");
    expect(pick([toolUse(main, "Bash", { command: `cd ${wt2} && ls; cd ${wt} && ls` })])).toBe("wt");
    // Edit があれば、後の Bash より Edit を優先する(Bash は Edit が無いときの代替)
    expect(pick([toolUse(main, "Edit", { file_path: `${wt}/a` }), toolUse(main, "Bash", { command: `cd ${wt2} && ls` })])).toBe("wt");
  });

  it("パスの接頭辞が同じでも取り違えない(wt の直後に文字が続くパスは wt ではない)", () => {
    const { main, wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const tr = writeTranscript([toolUse(main, "Bash", { command: `cd ${wt}-other && ls` })]);
    const r = run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr }), env(logDir, FAIL));
    expect(r.code).toBe(0);
    expect(stages(logDir)).toEqual([]);
    // 空振りでないこと: 区切りのあるパスなら採る
    const tr2 = writeTranscript([toolUse(main, "Bash", { command: `cd ${wt}/ && ls` })]);
    expect(run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr2 }), env(logDir, FAIL)).code).toBe(2);
  });

  it("大きな記録(約 30 MB)でも速い", () => {
    const { main, wt, logDir } = setup();
    write(path.join(wt, "scripts/x.ts"), "export {};\n");
    const filler = { type: "user", cwd: main, message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(20000) }] } };
    const entries: unknown[] = [];
    for (let i = 0; i < 1500; i++) entries.push(filler);
    entries.push(toolUse(main, "Edit", { file_path: `${wt}/scripts/x.ts` }));
    const tr = writeTranscript(entries);
    const t0 = Date.now();
    const r = run(VERIFY_HOOK, stop(main, { agent_transcript_path: tr }), env(logDir));
    const ms = Date.now() - t0;
    expect(readFileSync(tr).length).toBeGreaterThan(30_000_000);
    expect(r.code).toBe(0);
    expect(stages(logDir)).toContain("root-related");
    expect(ms).toBeLessThan(3000);
  });

  it("決まった worktree がメインの作業ツリーなら、変更があっても流さない", () => {
    const { main, logDir } = setup();
    write(path.join(main, "scripts/x.ts"), "export {};\n");
    const r = run(VERIFY_HOOK, stop(main), env(logDir, { HOOK_VERIFY_FAIL_STAGE: "root-typecheck" }));
    expect(r.code).toBe(0);
    expect(stages(logDir)).toEqual([]);
    expect(logOf(logDir)).toContain("メインの作業ツリー");
  });

  it("cwd も transcript も無ければ流さずログに残す。壊れた入力でも止めない", () => {
    const { logDir } = setup();
    expect(run(VERIFY_HOOK, { agent_type: "tdd-implementer" }, env(logDir)).code).toBe(0);
    expect(logOf(logDir)).toContain("流さない");
    expect(run(VERIFY_HOOK, "{壊れた", env(logDir)).code).toBe(0);
  });
});

// ---------------------------------------------------------------- C(Issue #838)
// scripts/hooks/ja-lint-hook.mjs: 画面の文言(PostToolUse)・GitHub の本文(PreToolUse Bash)・Notion の本文(PreToolUse)を yomiyasu の lint にかける。
const OLD_F = "古い行です✨";
const NEW_F = "新しい行です。いかがでしたか。";
type HookOut = { hookSpecificOutput: { hookEventName: string; additionalContext: string; permissionDecision?: string } };
function parsed(out: string): HookOut["hookSpecificOutput"] {
  return (JSON.parse(out) as HookOut).hookSpecificOutput;
}

describe("C-A: ja-lint-hook 画面の文言(PostToolUse)", () => {
  const rel = "cloud/client/view.ts";
  function edit(dir: string, r: string, tool = "Edit") {
    return { tool_name: tool, cwd: dir, tool_input: { file_path: path.join(dir, r) } };
  }
  const base = `export const a = 1;\nexport const old = "${OLD_F}";\nexport const b = 2;\n`;
  function tracked(r = rel, after = `${base}export const msg = "${NEW_F}";\n`): string {
    const dir = newRepo();
    write(path.join(dir, r), base);
    commitAll(dir);
    write(path.join(dir, r), after);
    return dir;
  }

  it("足した行(L4)の文字列リテラルだけを見る: 候補は元の行番号で返り、前からある行(L2)の候補は返らない", () => {
    const dir = tracked();
    const r = run(JA_HOOK, edit(dir, rel));
    expect(r.code).toBe(0);
    const o = parsed(r.stdout);
    expect(o.hookEventName).toBe("PostToolUse");
    expect(o.permissionDecision).toBeUndefined();
    expect(o.additionalContext).toContain("meta_filler");
    expect(o.additionalContext).toMatch(/^L4 \[/m);
    expect(o.additionalContext).not.toMatch(/^L2 \[/m);
    expect(o.additionalContext).not.toContain("emoji");
    expect(o.additionalContext).toContain("画面の文言");
    expect(o.additionalContext).toContain(rel);
  });

  it("前提: 古い行の絵文字は、全体を見れば候補になる(未追跡の新規ファイルは全体)", () => {
    const dir = newRepo();
    write(path.join(dir, "cloud/src/new.ts"), `${base}`);
    const o = parsed(run(JA_HOOK, edit(dir, "cloud/src/new.ts", "Write")).stdout);
    expect(o.additionalContext).toMatch(/^L2 \[/m);
  });

  it.each([
    ["単引用符", `const m = '${NEW_F}';`],
    ["テンプレート(置き換え付き)", "const m = `${n}件。" + NEW_F + "`;"],
    ["行内コメントの前の文字列", `const m = "${NEW_F}"; // 補足`],
    ["1 行に複数(2 つ目だけに候補)", `const m = ["きれいな文", "${NEW_F}"];`],
  ])("リテラルの形: %s", (_n, line) => {
    const dir = tracked(rel, `${base}${line}\n`);
    const c = parsed(run(JA_HOOK, edit(dir, rel)).stdout).additionalContext;
    expect(c).toMatch(/^L4 \[/m);
  });

  it.each([
    ["行頭 //", `// "${NEW_F}"`],
    ["JSDoc の行", ` * "${NEW_F}"`],
    ["ブロックコメントの行頭", `/* "${NEW_F}" */`],
    ["行内の /* */", `const x = 1; /* "${NEW_F}" */`],
    ["行末の // の後", `const x = 1; // "${NEW_F}"`],
    ["日本語を含まない文字列", `const m = "No japanese here ✨";`],
    ["閉じない文字列(複数行リテラル)", "const m = `" + NEW_F],
  ])("取らない: %s", (_n, line) => {
    const dir = tracked(rel, `${base}${line}\n`);
    const r = run(JA_HOOK, edit(dir, rel));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    // 空振りでないこと: 同じ場所に日本語のリテラルを置けば出る
    write(path.join(dir, rel), `${base}const m = "${NEW_F}";\n`);
    expect(run(JA_HOOK, edit(dir, rel)).stdout).not.toBe("");
  });

  it.each([
    "cloud/src/client-bundle.generated.ts",
    "cloud/src/view.test.ts",
    "cloud/test/view.ts",
    "cloud/other/view.ts",
    "scripts/view.ts",
    "cloud/client/view.tsx",
    "cloud/client/view.md.ts.bak",
  ])("対象外のパスは何も出さない: %s", (r) => {
    const dir = newRepo();
    write(path.join(dir, r), `export const m = "${NEW_F}";\n`);
    expect(run(JA_HOOK, edit(dir, r)).stdout).toBe("");
    write(path.join(dir, "cloud/src/ok.ts"), `export const m = "${NEW_F}";\n`);
    expect(run(JA_HOOK, edit(dir, "cloud/src/ok.ts")).stdout).not.toBe(""); // 空振りでないこと
  });

  it("文字列を 1 つずつ別の段落にかける: 別々のリテラルの文末が重なっても「同一文末の連続」にならない", () => {
    const lines = ["これはできます。", "それもできます。", "あれもできます。"].map((t, i) => `export const s${i} = "${t}";`).join("\n");
    const dir = tracked(rel, `${base}${lines}\n`);
    expect(run(JA_HOOK, edit(dir, rel)).stdout).toBe("");
    // 空振りでないこと: 1 つのリテラルの中なら同じ文末の連続は候補になる
    write(path.join(dir, rel), `${base}export const m = "これはできます。それもできます。あれもできます。";\n`);
    expect(parsed(run(JA_HOOK, edit(dir, rel)).stdout).additionalContext).toContain("sentence_end_repetition");
  });

  // 実測(cloud/client・cloud/src の全 .ts の日本語リテラル 1979 個をまとめて lint にかけた結果)で、リテラルを並べた疑似文書にしたことによる誤候補と確かめた規則だけを落とす。
  // 前提(落とさなければ出ること)は、同じ行をそのまま md として lint にかけて確かめる。
  const lintMd = (lines: string[]) => {
    const dir = realTmp();
    write(path.join(dir, "n.md"), `${lines.join("\n")}\n`);
    return spawnSync("python3", ["-I", "-B", path.join(ROOT, ".claude/skills/yomiyasu/scripts/yomiyasu_lint.py"), path.join(dir, "n.md")], {
      encoding: "utf8",
    }).stdout;
  };
  it.each([
    [
      "excess_list",
      "文書全体の箇条書きの比率の規則。リテラルが「- 」で始まる行を並べた疑似文書では、比率が文書の性質を表さない",
      ["## 規則", ...Array.from({ length: 30 }, (_, i) => `- 項目その${i + 1}の説明を書きます`), "## 出力形式", "次の JSON だけを返してください", "## 成績", "賭け金の説明です"],
    ],
    ["trailing_colon", "UI のラベル(「予想:」)の末尾のコロンは、値を別のリテラルでつなぐ書式で、文として書いたコロンではない", ["予想:", "オッズ:"]],
    [
      "metaphor_label",
      "文書の 1 行目や短い単独の行を見出しの比喩のラベルと見る規則。UI の短い語(「会場不明」「中央 地方」)は見出しではない",
      ["会場不明", "前の状態を表示しています。", "実行状態(バッジ)を取得できませんでした。", "DO の拠点: X(X/X に確認)", "中央 地方", "XX Xm・X頭"],
    ],
  ])("実測で誤候補と確かめた規則は落とす: %s(%s)", (rule, _why, literals) => {
    expect(lintMd(literals)).toContain(rule); // 前提: 落とさなければ出る
    const src = literals.map((t, i) => `export const k${i} = "${t}";`).join("\n");
    const dir = newRepo();
    write(path.join(dir, rel), `${src}\n`); // 未追跡 = ファイル全体を見る(1 行目の規則も出る形)
    expect(run(JA_HOOK, edit(dir, rel, "Write")).stdout).not.toContain(rule);
  });

  it("落とした規則は md 側(md-lint-hook)では落とさない: 同じ文字列が lint で候補になる(前提)", () => {
    const dir = newRepo();
    write(path.join(dir, "n.md"), "予想:\n");
    const out = spawnSync("python3", ["-I", "-B", path.join(ROOT, ".claude/skills/yomiyasu/scripts/yomiyasu_lint.py"), path.join(dir, "n.md")], {
      encoding: "utf8",
    }).stdout;
    expect(out).toContain("trailing_colon");
  });

  it("Write と MultiEdit も対象。候補が無い・差が無い・壊れた入力は何も出さず終了コード 0", () => {
    for (const tool of ["Write", "MultiEdit"]) {
      expect(run(JA_HOOK, edit(tracked(), rel, tool)).stdout).not.toBe("");
    }
    const clean = tracked(rel, `${base}export const m = "きれいな文です。";\n`);
    expect(run(JA_HOOK, edit(clean, rel)).stdout).toBe("");
    const same = newRepo();
    write(path.join(same, rel), base);
    commitAll(same);
    expect(run(JA_HOOK, edit(same, rel)).stdout).toBe("");
    expect(run(JA_HOOK, "{壊れた").code).toBe(0);
    expect(run(JA_HOOK, edit(same, "cloud/client/nothing.ts")).stdout).toBe("");
  });

  it("作業場所に __pycache__ と .yomiyasu/ を作らない", () => {
    const dir = tracked();
    expect(run(JA_HOOK, edit(dir, rel)).stdout).not.toBe("");
    expect(existsSync(path.join(dir, ".yomiyasu"))).toBe(false);
    expect(existsSync(path.join(dir, "__pycache__"))).toBe(false);
    expect(existsSync(path.join(ROOT, ".claude/skills/yomiyasu/scripts/__pycache__"))).toBe(false);
  });
});

describe("C-B: ja-lint-hook GitHub の本文(PreToolUse Bash)", () => {
  const BODY = "本文です。いかがでしたか。";
  function bash(command: string, cwd = ROOT) {
    return { tool_name: "Bash", cwd, tool_input: { command } };
  }
  function ctx(command: string, cwd = ROOT): string {
    const r = run(JA_HOOK, bash(command, cwd));
    expect(r.code).toBe(0);
    const o = parsed(r.stdout);
    expect(o.hookEventName).toBe("PreToolUse");
    expect(o.permissionDecision).toBeUndefined();
    return o.additionalContext;
  }

  it.each([
    ["-f 単引用符", `gh api repos/o/r/issues/1/comments -f body='${BODY}'`],
    ["-f 二重引用符", `gh api repos/o/r/issues/1/comments -f body="${BODY}"`],
    ["--raw-field", `gh api repos/o/r/issues/1/comments --raw-field body='${BODY}'`],
    ["--raw-field=", `gh api repos/o/r/issues/1/comments --raw-field=body='${BODY}'`],
    ["引用符なし+バックスラッシュ", `gh api repos/o/r/issues/1/comments -f body=本文です。いかがでしたか。`],
    ["-X PATCH と他のフィールド", `gh api -X PATCH repos/o/r/issues/1 -f title=題 -f body='${BODY}' --jq .id`],
    ["; の後ろの gh api", `cd /tmp && gh api repos/o/r/issues/1/comments -f body='${BODY}'`],
  ])("本文を取り出して lint にかける: %s", (_n, cmd) => {
    expect(ctx(cmd)).toContain("meta_filler");
  });

  it("本文の中のエスケープ(二重引用符内の バックスラッシュ+引用符 と 単引用符内の '\\'' )を解釈する", () => {
    expect(ctx(`gh api x -f body="「引用」\\"です\\"。いかがでしたか。"`)).toContain("meta_filler");
    expect(ctx(`gh api x -f body='it'\\''s。いかがでしたか。'`)).toContain("meta_filler");
  });

  it("-F / --field の @パス はファイルを読む(cwd から解決)。-f の @ は文字そのまま", () => {
    const dir = realTmp();
    write(path.join(dir, "b.md"), `${BODY}\n`);
    expect(ctx("gh api x -F body=@b.md", dir)).toContain("meta_filler");
    expect(ctx("gh api x --field body=@b.md", dir)).toContain("meta_filler");
    expect(run(JA_HOOK, bash("gh api x -f body=@b.md", dir)).stdout).toBe("");
    write(path.join(dir, "-"), `${BODY}\n`); // 標準入力を表す @- は、「-」というファイルがあっても読まない
    expect(run(JA_HOOK, bash("gh api x -F body=@-", dir)).stdout).toBe("");
    expect(run(JA_HOOK, bash("gh api x -F body=@missing.md", dir)).stdout).toBe("");
  });

  it("@パス が通常のファイルでない(/dev/zero・ディレクトリ)・上限(1 MiB)を超える大きさのときは読まず、何も出さずに終了コード 0 で終わる(Issue #846)", () => {
    const dir = realTmp();
    mkdirSync(path.join(dir, "sub"));
    const limit = 1024 * 1024;
    write(path.join(dir, "under.md"), `${BODY}\n`);
    write(path.join(dir, "at.md"), Buffer.concat([Buffer.from(`${BODY}\n`), Buffer.alloc(limit - Buffer.byteLength(`${BODY}\n`), "a")]).toString()); // ちょうど上限(1 MiB)
    write(path.join(dir, "over.md"), `${BODY}\n` + "a".repeat(limit + 1));
    write(path.join(dir, "over.json"), JSON.stringify({ body: BODY, pad: "a".repeat(limit + 1) }));
    expect(ctx("gh api x -F body=@under.md", dir)).toContain("meta_filler");
    expect(ctx("gh api x -F body=@at.md", dir)).toContain("meta_filler"); // 上限ちょうどは読む
    for (const cmd of ["gh api x -F body=@/dev/zero", "gh api x -F body=@sub", "gh api x -F body=@over.md", "gh api x --input over.json", "gh api x --input /dev/zero"]) {
      const r = run(JA_HOOK, bash(cmd, dir));
      expect(r.code, cmd).toBe(0);
      expect(r.stdout, cmd).toBe("");
    }
  });

  it("--input の JSON の body(文字列)を読む。文字列でない・壊れた JSON は何もしない", () => {
    const dir = realTmp();
    write(path.join(dir, "in.json"), JSON.stringify({ title: "t", body: BODY }));
    write(path.join(dir, "num.json"), JSON.stringify({ body: [BODY] })); // 文字列に直すと本文になる配列でも、文字列でなければ読まない
    write(path.join(dir, "bad.json"), "{");
    expect(ctx("gh api x --input in.json", dir)).toContain("meta_filler");
    expect(ctx("gh api x --input=in.json", dir)).toContain("meta_filler");
    for (const f of ["num.json", "bad.json", "missing.json", "-"]) {
      expect(run(JA_HOOK, bash(`gh api x --input ${f}`, dir)).stdout).toBe("");
    }
  });

  it("引用符で囲んだ区切りのヒアドキュメントは中身を本文として読む(区切りは EOF に限らない・二重引用符の区切りも)", () => {
    for (const [open, delim] of [["'EOF'", "EOF"], ["'BODY_END'", "BODY_END"], ['"EOF"', "EOF"]]) {
      const cmd = `gh api x -f body="$(cat <<${open}\n見出し\n\n${BODY}\n$HOME は展開されない\n${delim}\n)"`;
      const c = ctx(cmd);
      expect(c).toContain("meta_filler");
    }
  });

  it("引用符なしのヒアドキュメント・それ以外の $(…)・変数展開・バッククォートは何もしない", () => {
    const cases = [
      `gh api x -f body="$(cat <<EOF\n${BODY}\nEOF\n)"`,
      `gh api x -f body="$(cat notes.md)"`,
      `gh api x -f body="$(echo ${BODY})"`,
      `gh api x -f body="$TEXT ${BODY}"`,
      "gh api x -f body=`cat notes.md`",
    ];
    for (const cmd of cases) expect(run(JA_HOOK, bash(cmd)).stdout).toBe("");
    // 空振りでないこと
    expect(ctx(`gh api x -f body='${BODY}'`)).toContain("meta_filler");
  });

  it("対象外: gh api でない・body を送らない・本文がきれい・解析できない・壊れた入力", () => {
    const none = [
      `gh issue comment 1 --body '${BODY}'`,
      `echo gh api -f body='${BODY}'`,
      `gh api x -f title='${BODY}'`,
      `gh api x --jq .body`,
      `gh api x -f body='きれいな本文です。'`,
      `gh api x -f body='${BODY}`, // 閉じていない
      `gh api`,
    ];
    for (const cmd of none) {
      const r = run(JA_HOOK, bash(cmd));
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    }
    expect(run(JA_HOOK, { tool_name: "Bash", cwd: ROOT, tool_input: {} }).code).toBe(0);
    expect(run(JA_HOOK, { tool_name: "Bash", cwd: ROOT, tool_input: { command: 3 } }).stdout).toBe("");
  });
});

describe("C-C: ja-lint-hook Notion の本文(PreToolUse)", () => {
  const CREATE = "mcp__Notion__notion-create-pages";
  const UPDATE = "mcp__Notion__notion-update-page";
  function ctx(tool: string, input: unknown): string {
    const r = run(JA_HOOK, { tool_name: tool, cwd: ROOT, tool_input: input });
    expect(r.code).toBe(0);
    const o = parsed(r.stdout);
    expect(o.hookEventName).toBe("PreToolUse");
    expect(o.permissionDecision).toBeUndefined();
    return o.additionalContext;
  }
  const BAD = "本文です。いかがでしたか。";

  it("create-pages: pages[].content と properties の文字列の値を見る", () => {
    expect(ctx(CREATE, { pages: [{ content: BAD }] })).toContain("meta_filler");
    expect(ctx(CREATE, { pages: [{ content: "きれいです。", properties: { Name: "題です✨" } }] })).toContain("emoji");
    expect(ctx(CREATE, { pages: [{ content: "A" }, { content: BAD }] })).toContain("meta_filler");
  });

  it("update-page: content・new_str・content_updates[].new_str・properties を見る", () => {
    expect(ctx(UPDATE, { page_id: "x", command: "replace_content", content: BAD })).toContain("meta_filler");
    expect(ctx(UPDATE, { page_id: "x", new_str: BAD })).toContain("meta_filler");
    expect(ctx(UPDATE, { page_id: "x", content_updates: [{ old_str: "a", new_str: BAD }] })).toContain("meta_filler");
    expect(ctx(UPDATE, { page_id: "x", properties: { Name: "題です✨" } })).toContain("emoji");
  });

  it("old_str・page_id・キー名は見ない。きれいな本文・ほかのツール・壊れた入力は何も出さない", () => {
    const quiet = (tool: string, input: unknown) => run(JA_HOOK, { tool_name: tool, cwd: ROOT, tool_input: input }).stdout;
    expect(quiet(UPDATE, { page_id: "x", content_updates: [{ old_str: BAD, new_str: "きれいです。" }] })).toBe("");
    expect(quiet(CREATE, { pages: [{ content: "きれいな本文です。", properties: { "✨": "値" } }] })).toBe("");
    expect(quiet("mcp__Notion__notion-fetch", { id: BAD })).toBe("");
    expect(quiet(CREATE, { pages: "x" })).toBe("");
    expect(run(JA_HOOK, "{壊れた").code).toBe(0);
  });
});

describe("C-D: .claude/settings.json の登録", () => {
  it("PostToolUse(Edit|Write|MultiEdit)に md と ja の 2 本、PreToolUse に Bash と Notion 2 ツールの ja を登録している", () => {
    const s = JSON.parse(readFileSync(path.join(ROOT, ".claude/settings.json"), "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string; timeout?: number }[] }[]>;
    };
    // 同じ matcher の項が複数ありうる(Bash には fetch-pace-hook の項もある。#889)ので、ja-lint-hook の項を探す
    const find = (ev: string, matcher: string) =>
      s.hooks[ev]?.find((e) => e.matcher === matcher && e.hooks.some((h) => h.command.includes("ja-lint-hook.mjs")));
    const post = find("PostToolUse", "Edit|Write|MultiEdit");
    expect(post?.hooks.map((h) => h.command.match(/scripts\/hooks\/([\w-]+\.mjs)/)?.[1])).toEqual([
      "md-lint-hook.mjs",
      "ja-lint-hook.mjs",
    ]);
    for (const m of ["Bash", "mcp__Notion__notion-create-pages|mcp__Notion__notion-update-page"]) {
      const e = find("PreToolUse", m);
      expect(e?.hooks).toHaveLength(1);
      expect(e?.hooks[0]?.command).toContain("scripts/hooks/ja-lint-hook.mjs");
      expect(e?.hooks[0]?.timeout).toBe(30);
    }
    expect(s.hooks["PostToolUse"]?.[0]?.hooks.every((h) => h.timeout === 30)).toBe(true);
  });
});
