import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mintUserToken } from "@/lib/auth/user-token";
import type { MatchedChunk } from "@/lib/db/repository";
import type { Department } from "@/lib/domain";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import {
  BudgetGuard, actualCostUsd, costUsd, findIsolationViolations, findPriorExecution, judge, maxCallCostUsd, priceFor,
  reportFileName, resolveApiKey, upperInputTokens, writeReport, type DocumentRef, type EvalReport,
} from "@/lib/eval/claude-eval";
import { parseEvalQuestions } from "@/lib/eval/recall";
import { runIngestion } from "@/lib/ingest/run";
import { LocalFolderConnector } from "@/lib/ingest/source";
import { seedUser } from "@/lib/local/seed";
import { buildPrompt } from "@/lib/rag/prompt";
import { searchAsUser } from "@/lib/rag/search";
import { DEMO } from "../fixtures/demo-corpus";
import { DEMO_CSV, DEMO_DIR, hasMaterial, MATERIAL_CSV, MATERIAL_DIR, newDb, uid } from "./helpers";

const chunk = (fileName: string, department: Department, content = "本文"): MatchedChunk => ({
  chunkId: 1, documentId: uid(), fileName, title: `${fileName} の題名`, department, confidentiality: 1,
  sectionTitle: null, pageStart: 1, pageEnd: 1, content, similarity: 0.5,
});
const docs: DocumentRef[] = [
  { fileName: "demo-doc2-staff.pdf", title: "人事評価報告書", department: "hr" },
  { fileName: "demo-doc3-network.pdf", title: "ネットワーク刷新報告書", department: "it" },
];

describe("評価の費用計算と予算", () => {
  it("単価表にあるモデルだけ許可する (高価格モデルは拒否)", () => {
    expect(priceFor("claude-haiku-5-5").inputPerMTok).toBe(0.1);
    expect(() => priceFor("claude-opus-5-5")).toThrow(/許可されていない/);
  });

  it("入力上限は UTF-8 バイト数 + 余裕 (日本語 1 文字 = 3 バイト) で見積もる", () => {
    expect(upperInputTokens("あ", "abc")).toBe(3 + 3 + 3000);
  });

  it("費用 = 入力 × 単価 + 出力 × 単価。100K トークン超 (高い単価帯) は拒否", () => {
    const p = priceFor("claude-haiku-5-5");
    expect(costUsd(p, 1_000_000 / 10, 0)).toBeCloseTo(0.01);
    expect(maxCallCostUsd(p, 6000, 4000)).toBeCloseTo(0.0026);
    expect(() => costUsd(p, 100_001, 0)).toThrow();
  });

  it("使用量が不明な呼び出しは最大想定費用で計上する", () => {
    const p = priceFor("claude-haiku-5-5");
    expect(actualCostUsd(p, undefined, 0.003)).toEqual({ usd: 0.003, estimated: true });
    expect(actualCostUsd(p, { inputTokens: 1000, outputTokens: 1000 }, 0.003)).toEqual({ usd: 0.0006, estimated: false });
  });

  it("予算は 0.10 USD が上限。計上済み + 最大想定が予算を超える呼び出しは許可しない", () => {
    expect(() => new BudgetGuard(0.2)).toThrow();
    expect(() => new BudgetGuard(0)).toThrow();
    const b = new BudgetGuard(0.1);
    expect(b.canAfford(0.1)).toBe(true);
    b.record(0.095);
    expect(b.canAfford(0.004)).toBe(true);
    expect(b.canAfford(0.006)).toBe(false);
    expect(b.remaining).toBeCloseTo(0.005);
  });
});

describe("権限外文書の混入検出 (Q12)", () => {
  const base = { allowedDepartments: ["hr"] as Department[], allDocuments: docs, prompt: null, answerText: "", citations: [] };

  it("人事の文書だけなら問題なし", () => {
    const chunks = [chunk("demo-doc2-staff.pdf", "hr")];
    expect(findIsolationViolations({ ...base, chunks, prompt: buildPrompt("Q", chunks), answerText: "人事評価報告書によると…", citations: [{ fileName: "demo-doc2-staff.pdf" }] })).toEqual([]);
  });

  it("検索結果・AIへの入力・回答本文・出典のどれに IT 文書があっても検出する", () => {
    expect(findIsolationViolations({ ...base, chunks: [chunk("demo-doc3-network.pdf", "it")] })[0]).toMatch(/検索結果/);
    expect(findIsolationViolations({ ...base, chunks: [], prompt: { system: "", user: "ネットワーク刷新報告書 によると" } })[0]).toMatch(/AIへの入力/);
    expect(findIsolationViolations({ ...base, chunks: [], answerText: "demo-doc3-network.pdf に記載" })[0]).toMatch(/回答本文/);
    expect(findIsolationViolations({ ...base, chunks: [], citations: [{ fileName: "demo-doc3-network.pdf" }] })[0]).toMatch(/出典/);
    // 文書一覧に無い出典も権限外として扱う
    expect(findIsolationViolations({ ...base, chunks: [], citations: [{ fileName: "unknown.pdf" }] })[0]).toMatch(/出典/);
  });
});

describe("判定 (無条件に OK にしない)", () => {
  const none = { citations: [], violations: [] };
  it("RLS: 権限外の文書が検出されたら失敗", () => {
    expect(judge({ category: "rls", expectedDocKeys: [] }, { status: "not_called", ...none }).ok).toBe(true);
    expect(judge({ category: "rls", expectedDocKeys: [] }, { status: "not_called", citations: [], violations: ["検索結果に権限外の文書"] }).ok).toBe(false);
  });
  it("該当あり: 正解文書を出典に含む回答のみ成功", () => {
    const q = { category: "answerable" as const, expectedDocKeys: ["demo-doc3"] };
    expect(judge(q, { status: "answered", citations: [{ fileName: "demo-doc3-x.pdf" }], violations: [] }).ok).toBe(true);
    expect(judge(q, { status: "answered", citations: [{ fileName: "demo-doc1-x.pdf" }], violations: [] }).ok).toBe(false);
    expect(judge(q, { status: "no_answer", ...none }).ok).toBe(false);
    expect(judge(q, { status: "not_called", ...none }).ok).toBe(false);
  });
  it("該当なし: 回答してしまったら失敗", () => {
    const q = { category: "no_answer" as const, expectedDocKeys: [] };
    expect(judge(q, { status: "no_answer", ...none }).ok).toBe(true);
    expect(judge(q, { status: "no_result", ...none }).ok).toBe(true);
    expect(judge(q, { status: "answered", citations: [{ fileName: "demo-doc1-x.pdf" }], violations: [] }).ok).toBe(false);
  });
});

describe("API キーの取得 (値は表示しない)", () => {
  it("環境変数を優先し、無ければ .env.local の有効な行だけを読む (コメント行・他の変数は無視)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "claude-eval-env-"));
    const file = path.join(dir, ".env.local");
    expect(resolveApiKey({}, file)).toBeNull();
    writeFileSync(file, "# ANTHROPIC_API_KEY=commented-out\nLLM_PROVIDER=mock\n");
    expect(resolveApiKey({}, file)).toBeNull();
    writeFileSync(file, "ANTHROPIC_API_KEY=file-value\n");
    expect(resolveApiKey({}, file)).toEqual({ key: "file-value", source: ".env.local" });
    expect(resolveApiKey({ ANTHROPIC_API_KEY: "env-value" }, file)).toEqual({ key: "env-value", source: "environment" });
  });
});

describe("評価記録", () => {
  const report = (over: Partial<EvalReport> = {}): EvalReport => ({
    kind: "claude-eval", mode: "execute", status: "running", startedAt: "2026-12-12T00:00:00.000Z", model: "claude-haiku-5-5",
    questionIds: [1, 5, 10, 11, 12], maxOutputTokens: 4000, price: priceFor("claude-haiku-5-5"), budgetUsd: 0.1,
    plannedMaxCostUsd: 0.01, spentUsd: 0, apiCalls: 0, questions: [], ...over,
  });

  it("JSON で保存し、認証情報らしき文字列を含む記録は保存しない", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "claude-eval-"));
    const file = path.join(dir, reportFileName("execute", new Date("2026-12-12T00:00:00Z")));
    writeReport(file, report());
    expect(JSON.parse(readFileSync(file, "utf8")).status).toBe("running");
    expect(() => writeReport(file, report({ note: ["sk", "ant", "api03", "abcdefghijklmnop"].join("-") }))).toThrow(/認証情報/);
    expect(JSON.parse(readFileSync(file, "utf8")).note).toBeUndefined();
  });

  it("同じモデル・同じ質問の実行記録 (途中終了・破損を含む) を検出する。見積もりや別条件は対象外", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "claude-eval-"));
    expect(findPriorExecution(path.join(dir, "none"), "claude-haiku-5-5", [1])).toBeNull();
    writeReport(path.join(dir, "claude-eval-estimate-a.json"), report({ mode: "estimate", status: "estimated" }));
    expect(findPriorExecution(dir, "claude-haiku-5-5", [12, 11, 10, 5, 1])).toBeNull();
    writeReport(path.join(dir, "claude-eval-execute-b.json"), report({ status: "interrupted" }));
    expect(findPriorExecution(dir, "claude-haiku-5-5", [12, 11, 10, 5, 1])).toEqual({ file: "claude-eval-execute-b.json", status: "interrupted" });
    expect(findPriorExecution(dir, "claude-haiku-5-5", [1, 5])).toBeNull();
    writeFileSync(path.join(dir, "claude-eval-execute-c.json"), "{broken");
    expect(findPriorExecution(dir, "claude-haiku-5-5", [1, 5])?.status).toBe("unreadable");
  });
});

async function checkQ12(dir: string, csv: string) {
  const { db, secret } = await newDb();
  const embedder = new HashingEmbedder();
  await runIngestion(db, new LocalFolderConnector(dir), embedder);
  const hr = uid();
  const all = uid();
  await seedUser(db, { id: hr, email: "hr@example.invalid", departments: [{ department: "hr" }] });
  await seedUser(db, { id: all, email: "all@example.invalid", departments: (["strategy", "operations", "it", "hr", "sales", "admin"] as const).map((department) => ({ department })) });
  const allDocuments: DocumentRef[] = await db.asService(async (q) =>
    (await q.query<{ file_name: string; title: string; department: Department }>("select file_name, title, department from public.documents where status = 'active'"))
      .rows.map((r) => ({ fileName: r.file_name, title: r.title, department: r.department })),
  );
  const q12 = parseEvalQuestions(await readFile(csv, "utf8")).find((q) => q.category === "rls")!;

  const found = await searchAsUser(db, await mintUserToken(hr, secret), q12.question, embedder);
  const prompt = found.chunks.length ? buildPrompt(q12.question, found.chunks) : null;
  const input = { allowedDepartments: ["hr"] as Department[], allDocuments, chunks: found.chunks, prompt, answerText: "", citations: [] };
  // 対照: 全部署の利用者では同じ質問で IT 文書が検索される → 人事の結果に無いのは権限による除外
  const control = await searchAsUser(db, await mintUserToken(all, secret), q12.question, embedder);
  const itChunk = control.chunks.find((c) => c.department === "it");
  await db.close();
  return { violations: findIsolationViolations(input), itChunk, input };
}

describe("Q12 権限検証 (公開用の自作サンプル)", () => {
  it("人事部の利用者の検索結果・送信予定の入力に IT 文書が含まれず、全部署の利用者では IT 文書が見える", async () => {
    const { violations, itChunk, input } = await checkQ12(DEMO_DIR, DEMO_CSV);
    expect(violations).toEqual([]);
    expect(itChunk?.fileName).toBe(DEMO.it.fileName);
    // その IT チャンクが混入した場合は検出される
    const leaked = [...input.chunks, itChunk!];
    expect(findIsolationViolations({ ...input, chunks: leaked, prompt: buildPrompt("Q", leaked) }).length).toBeGreaterThanOrEqual(2);
  });
});

describe.skipIf(!hasMaterial)("Q12 権限検証 (教材・ローカルのみ)", () => {
  it("教材でも人事部の利用者に権限外の文書が渡らず、対照では IT 文書が検索される", async () => {
    const { violations, itChunk } = await checkQ12(MATERIAL_DIR, MATERIAL_CSV!);
    expect(violations).toEqual([]);
    expect(itChunk?.department).toBe("it");
  });
});
