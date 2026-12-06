import { describe, expect, it } from "vitest";
import { verifyFetchFailureMessage } from "../client/api-verify";
import { reportFetchFailureMessage, reportRunFailureMessage } from "../client/api-report";
import { MONTHLY_REGEN_CONFIRM_TEXT } from "../client/monthly-model";
import { WHATIF_HEADING, WHATIF_NOTE } from "../client/report-model";
import { PROPOSED_BET_LABELS } from "../client/verify-format";
import { CLOSE_COMPARISON_DESCRIPTION } from "../src/verify-close";

/**
 * Issue #841(画面の日本語の文言の見直し。担当 C: 検証・日報・月報)。
 * 個別の文言は全文で固定する。ここでは、ほかのテストが固定していない文言と、「出さない語」を固定する。
 * (月報の LLM に渡す文面は変えない。その固定は adjustment-fit-format.test.ts)
 */

describe("検証の取得の失敗の文言: 想定外の応答は「応答が返りました」と、利用者に起きたことで書く", () => {
  const unexpected = { kind: "unexpected", httpStatus: 502 } as const;
  it("管理者(更新できる)・閲覧者の両方", () => {
    expect(verifyFetchFailureMessage(unexpected, true)).toBe("検証の取得で想定外の応答が返りました(HTTP 502)。少し待ってから「更新」を押してください。");
    expect(verifyFetchFailureMessage(unexpected, false)).toBe("検証の取得で想定外の応答が返りました(HTTP 502)。少し待ってから、ページを再読み込みしてください。");
    expect(verifyFetchFailureMessage({ kind: "bad-request" }, true)).toBe("検証の取得で想定外の応答が返りました。少し待ってから「更新」を押してください。");
  });
});

describe("日報の失敗の文言", () => {
  it("読み込み: 送信元の確認・想定外の応答", () => {
    expect(reportFetchFailureMessage({ kind: "origin-mismatch" })).toBe("日報を読み込めませんでした(操作の送信元を確認できませんでした)。ページを再読み込みしてください。");
    expect(reportFetchFailureMessage({ kind: "bad-request" })).toBe("日報の指定が正しくありません。");
    expect(reportFetchFailureMessage({ kind: "unexpected", httpStatus: 502 })).toBe("日報の読み込みで想定外の応答が返りました(HTTP 502)。少し待ってから、もう一度開いてください。");
  });
  it("作成: 「の」の連続をほどく・「リクエスト」を「依頼」に", () => {
    expect(reportRunFailureMessage({ kind: "network" })).toBe("日報の作成を依頼する通信に失敗しました。ページを再読み込みしてください。もう一度押して再試行することもできます。");
    expect(reportRunFailureMessage({ kind: "bad-request" })).toBe("日報の作成の依頼が正しくありません(日付を確認してください)。");
    expect(reportRunFailureMessage({ kind: "unexpected", httpStatus: 502 })).toBe("日報の作成の依頼で想定外の応答が返りました(HTTP 502)。少し待ってから、もう一度押してください。");
  });
});

describe("日報・月報の固定の文言", () => {
  it("「もしも」の節: 見出しは「もしも印の定型で買っていたら(各100円)」。説明は「そろいません」「買い方」", () => {
    expect(WHATIF_HEADING).toBe("もしも印の定型で買っていたら(各100円)");
    expect(WHATIF_NOTE).toContain("点数も賭け金もそろいません");
    expect(WHATIF_NOTE).toContain("取消・除外の馬を含む買い方は返還として扱い、賭け金と払戻に含めます。");
    expect(WHATIF_NOTE).not.toMatch(/揃い|含む型/);
  });
  it("月報の作り直しの確認: 「枠」は内部の言い方なので、回数が別に数えられることを書く", () => {
    expect(MONTHLY_REGEN_CONFIRM_TEXT).toContain("(月報の回数は、日報の作り直しとは別に数えます)");
    expect(MONTHLY_REGEN_CONFIRM_TEXT).not.toContain("枠");
  });
});

describe("券種名・検証の締切直前の比較の説明", () => {
  it("検証の券種名は「3連複」「3連単」(算用数字)で、「三連」を出さない", () => {
    const labels = PROPOSED_BET_LABELS.map((x) => x.label);
    expect(labels).toContain("3連複");
    expect(labels).toContain("3連単");
    expect(labels.join("")).not.toContain("三連");
  });
  it("締切直前の比較の説明は、目的語のあとに読点を入れない", () => {
    expect(CLOSE_COMPARISON_DESCRIPTION.startsWith("発走の前にオッズだけを取り直して配分を作り直した結果を分析時の配分と比べます。")).toBe(true);
  });
});
