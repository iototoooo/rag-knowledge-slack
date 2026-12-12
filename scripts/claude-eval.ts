/**
 * 実 Claude API による少数質問の評価。既定は API を呼ばない見積もりモード。
 *
 *   見積もり (無料・既定):
 *     npm run eval:claude -- --model claude-haiku-5-5 --questions 1,5,10,11,12
 *   実行 (有料。承認後に限る。同じモデル・同じ質問の再実行は拒否):
 *     npm run eval:claude -- --model claude-haiku-5-5 --questions 1,5,10,11,12 --execute --i-understand-this-is-paid
 *
 * 安全装置:
 *  - モデルは --model で毎回明示し、src/lib/eval/claude-eval.ts の単価表にあるモデルだけ許可 (高価格モデルは拒否)
 *  - 予算は USD で管理 (--budget-usd、既定かつ上限 0.10)。各呼び出しの前に「計上済み + 最大想定費用」が予算内か確認し、
 *    超える可能性があれば呼ばずに停止。最大想定費用 = 入力上限 (UTF-8 バイト数 + 余裕) + 出力 max_tokens 全量
 *  - 1 問につき API 呼び出しは最大 1 回。SDK の自動再試行は無効 (maxRetries: 0)。エラーでも再試行・モデル変更はしない
 *  - 使用量が分からない呼び出し (通信エラー等) は最大想定費用で計上する
 *  - 検索 0 件・権限検証 (RLS) の質問は API を呼ばない。権限外の文書が AI への入力に含まれる場合は呼ばずに失敗とする
 *  - 結果は .local/reports/claude-eval-*.json に、呼び出しの前後・中断時も含めて逐次保存 (API キーは保存しない)
 *  - API キーは環境変数、無ければ .env.local の ANTHROPIC_API_KEY のみを読む (コメント行は無効。値は表示・保存しない)
 *  - 評価データは --samples <フォルダ> (既定は教材の data/samples)。フォルダ内の質問 CSV (1 つ) を使う
 *  - 検索はローカル (PGlite + 教材 + 簡易埋め込み)。埋め込み API は使わない
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { mintUserToken } from "@/lib/auth/user-token";
import { createLocalDatabase } from "@/lib/db/local";
import type { Department } from "@/lib/domain";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import {
  BudgetGuard, BUDGET_CAP_USD, actualCostUsd, findIsolationViolations, findPriorExecution, judge, maxCallCostUsd,
  priceFor, reportFileName, resolveApiKey, upperInputTokens, writeReport,
  type DocumentRef, type EvalReport, type QuestionRecord,
} from "@/lib/eval/claude-eval";
import { docKeyOf, findQuestionsCsv, parseEvalQuestions } from "@/lib/eval/recall";
import { LocalFolderConnector } from "@/lib/ingest/source";
import { runIngestion } from "@/lib/ingest/run";
import { seedUser } from "@/lib/local/seed";
import { ClaudeAnswerGenerator, GenerationError } from "@/lib/rag/generation";
import { buildPrompt } from "@/lib/rag/prompt";
import { DEFAULT_SEARCH_OPTIONS, searchAsUser } from "@/lib/rag/search";
import { renderAnswer, verifyAnswer } from "@/lib/rag/verify-answer";

const MAX_QUESTIONS = 5;
const ALL_DEPARTMENTS: Department[] = ["strategy", "operations", "it", "hr", "sales", "admin"];
const REPORT_DIR = path.resolve(".local/reports");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}
const usd = (n: number) => `$${n.toFixed(5)}`;

async function main() {
  const model = arg("model")?.trim() || fail("--model <モデルID> を指定してください (既定値はありません)");
  let price;
  try {
    price = priceFor(model);
  } catch (e) {
    fail((e as Error).message);
  }
  const ids = [...new Set((arg("questions") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) fail("--questions 1,5,10 のように質問番号を指定してください");
  if (ids.length > MAX_QUESTIONS) fail(`質問数は最大 ${MAX_QUESTIONS} 件です`);
  // Haiku 5.5 は思考 (adaptive) が既定で有効で、思考トークンも max_tokens に含まれる。回答の途中切れを避けるため既定 4000
  const maxOutput = Number(arg("max-output-tokens") ?? 4000);
  if (!Number.isInteger(maxOutput) || maxOutput < 256 || maxOutput > 8000) fail("--max-output-tokens は 256〜8000");
  const budgetUsd = Number(arg("budget-usd") ?? BUDGET_CAP_USD);
  let budget: BudgetGuard;
  try {
    budget = new BudgetGuard(budgetUsd);
  } catch (e) {
    fail((e as Error).message);
  }
  const execute = flag("execute") && flag("i-understand-this-is-paid");

  const apiKey = execute ? resolveApiKey(process.env, path.resolve(".env.local")) : null;
  if (execute) {
    if (!apiKey) fail("ANTHROPIC_API_KEY が環境変数にも .env.local (コメント行を除く) にも無いため実行しません (見積もりは --execute なしで実行できます)");
    console.log(`API キー: 設定あり (取得元 ${apiKey.source}。値は表示しません)`);
    const prior = findPriorExecution(REPORT_DIR, model, ids);
    if (prior) fail(`同じモデル・同じ質問の実行記録があります (${prior.file}, status=${prior.status})。重複課金を防ぐため再実行しません。`);
  }

  const samples = path.resolve(arg("samples") ?? "data/samples");
  const csv = findQuestionsCsv(samples) ?? fail(`評価データがありません (質問 CSV が 1 つ必要): ${samples}`);
  const questions = parseEvalQuestions(await readFile(csv, "utf8")).filter((q) => ids.includes(q.id));
  const missing = ids.filter((id) => !questions.some((q) => q.id === id));
  if (missing.length) fail(`質問が見つかりません: ${missing.join(",")}`);

  const jwtSecret = randomBytes(32).toString("hex");
  const db = await createLocalDatabase({ jwtSecret });
  const embedder = new HashingEmbedder();
  await runIngestion(db, new LocalFolderConnector(samples), embedder);
  const allDept = randomUUID();
  const hrOnly = randomUUID();
  await seedUser(db, { id: allDept, email: "eval-all@example.invalid", departments: ALL_DEPARTMENTS.map((department) => ({ department })) });
  await seedUser(db, { id: hrOnly, email: "eval-hr@example.invalid", departments: [{ department: "hr" }] });
  const allDocuments: DocumentRef[] = await db.asService(async (q) =>
    (await q.query<{ file_name: string; title: string; department: Department }>(
      "select file_name, title, department from public.documents where status = 'active'",
    )).rows.map((r) => ({ fileName: r.file_name, title: r.title, department: r.department })),
  );

  // 1) 検索・権限確認・送信予定プロンプトの作成と最大費用の見積もり (API は呼ばない)
  const plans: {
    rec: QuestionRecord;
    expectedDocKeys: string[];
    allowed: Department[];
    prompt: { system: string; user: string } | null;
    chunks: Awaited<ReturnType<typeof searchAsUser>>["chunks"];
  }[] = [];
  for (const q of questions) {
    const rls = q.category === "rls";
    const found = await searchAsUser(db, await mintUserToken(rls ? hrOnly : allDept, jwtSecret), q.question, embedder, DEFAULT_SEARCH_OPTIONS);
    const allowed = [...new Set(found.access.map((a) => a.department))];
    const prompt = found.chunks.length ? buildPrompt(q.question, found.chunks) : null;
    const violations = findIsolationViolations({ allowedDepartments: allowed, allDocuments, chunks: found.chunks, prompt, answerText: "", citations: [] });
    const inputUpper = prompt ? upperInputTokens(prompt.system, prompt.user) : 0;
    let skipReason: string | undefined;
    if (violations.length) skipReason = "権限外の文書が含まれるため AI に送信しない";
    else if (!prompt) skipReason = "検索 0 件 (本番処理でも AI を呼ばない)";
    else if (rls) skipReason = "権限検証は検索結果と送信予定の入力でローカル判定できるため AI を呼ばない";
    const rec: QuestionRecord = {
      id: q.id, category: q.category, question: q.question, userRole: rls ? "hr-only" : "all-departments",
      retrieved: found.chunks.map((c) => ({ fileName: c.fileName, department: c.department, similarity: Number(c.similarity.toFixed(4)) })),
      apiCall: skipReason ? "none" : "planned", skipReason,
      inputTokensUpper: inputUpper, maxCostUsd: skipReason ? 0 : maxCallCostUsd(price, inputUpper, maxOutput),
      violations, state: skipReason ? "skipped" : "planned",
    };
    if (rls) {
      // 対照: 全部署の利用者なら同じ質問で権限外 (人事以外) の文書が見える = 検証が空振りでないことの確認
      const control = await searchAsUser(db, await mintUserToken(allDept, jwtSecret), q.question, embedder, DEFAULT_SEARCH_OPTIONS);
      const otherDept = [...new Set(control.chunks.filter((c) => !allowed.includes(c.department)).map((c) => docKeyOf(c.fileName)))];
      rec.reason = `対照 (全部署の利用者) では権限外の文書 ${otherDept.join(",") || "なし"} が検索される`;
    }
    plans.push({ rec, expectedDocKeys: q.expectedDocKeys, allowed, prompt, chunks: found.chunks });
  }
  await db.close();

  const plannedMax = plans.reduce((a, p) => a + p.rec.maxCostUsd, 0);
  const plannedCalls = plans.filter((p) => p.rec.apiCall === "planned").length;
  console.log(`モデル: ${model} (単価 入力 $${price.inputPerMTok}/出力 $${price.outputPerMTok} per MTok, 確認日 ${price.checkedAt})`);
  console.log(`質問: ${ids.join(",")} / 出力上限 ${maxOutput} tokens/回 (思考を含む) / 予算 ${usd(budget.budgetUsd)}`);
  for (const p of plans) {
    const r = p.rec;
    console.log(`  Q${r.id} [${r.userRole}] 参考文書 ${r.retrieved.length} 件 (${[...new Set(r.retrieved.map((x) => docKeyOf(x.fileName)))].join(",") || "-"})`
      + (r.skipReason ? ` → API なし: ${r.skipReason}` : ` → API 1 回 / 入力上限 ${r.inputTokensUpper} + 出力上限 ${maxOutput} tokens / 最大 ${usd(r.maxCostUsd)}`));
    if (r.violations.length) console.log(`    ⚠ ${r.violations.join(" / ")}`);
    if (r.category === "rls") console.log(`    ${r.reason}`);
  }
  console.log(`API 呼び出し: 最大 ${plannedCalls} 回 / 最大想定費用 合計 ${usd(plannedMax)} (予算 ${usd(budget.budgetUsd)})`);
  console.log("※ Haiku 5.5 にはサーバー側フォールバックがないため、拒否時の別モデル再生成による追加課金は発生しません (拒否はそのまま失敗として記録)。");

  const startedAt = new Date();
  const report: EvalReport = {
    kind: "claude-eval", mode: execute ? "execute" : "estimate", status: execute ? "running" : "estimated",
    startedAt: startedAt.toISOString(), model, questionIds: ids, maxOutputTokens: maxOutput, price,
    budgetUsd: budget.budgetUsd, plannedMaxCostUsd: plannedMax, spentUsd: 0, apiCalls: 0,
    questions: plans.map((p) => p.rec),
  };
  mkdirSync(REPORT_DIR, { recursive: true });
  const file = path.join(REPORT_DIR, reportFileName(report.mode, startedAt));
  const save = () => {
    report.spentUsd = Number(budget.spent.toFixed(6));
    writeReport(file, report);
  };

  // 権限検証 (API なし) の判定はどちらのモードでも行う
  for (const p of plans) {
    if (p.rec.apiCall !== "none") continue;
    // 回答すべき質問で AI を呼ばなかった場合は judge が失敗にする (answered 以外は NG)
    const status = p.prompt ? "not_called" : "no_result";
    const j = judge({ category: p.rec.category, expectedDocKeys: p.expectedDocKeys }, { status, citations: [], violations: p.rec.violations });
    p.rec.ok = j.ok;
    p.rec.reason = p.rec.category === "rls" ? `${j.reason}。${p.rec.reason ?? ""}` : j.reason;
    p.rec.status = status;
  }

  if (plannedMax > budget.budgetUsd) {
    report.status = execute ? "aborted" : "estimated";
    report.note = "最大想定費用が予算を超えるため実行しない";
    save();
    fail(`最大想定費用 ${usd(plannedMax)} が予算 ${usd(budget.budgetUsd)} を超えるため中止します (記録: ${path.relative(process.cwd(), file)})`);
  }
  if (!execute) {
    save();
    console.log(`\n見積もりのみ (API 呼び出しなし)。記録: ${path.relative(process.cwd(), file)}`);
    console.log("実行には --execute --i-understand-this-is-paid と ANTHROPIC_API_KEY が必要です。");
    return;
  }

  // 2) 実行 (有料)。開始前に記録を作り、中断されても「呼び出し中だった質問」が分かるようにする
  let inFlight: QuestionRecord | null = null;
  const onSignal = (sig: string) => {
    if (inFlight) {
      inFlight.state = "error";
      inFlight.error = `${sig} で中断 (課金された可能性があるため最大想定費用で計上)`;
      inFlight.costUsd = inFlight.maxCostUsd;
      inFlight.costEstimated = true;
      budget.record(inFlight.maxCostUsd);
    }
    report.status = "interrupted";
    report.finishedAt = new Date().toISOString();
    save();
    process.exit(130);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  save();
  console.log(`\n実行記録: ${path.relative(process.cwd(), file)}`);

  const gen = new ClaudeAnswerGenerator({ model, maxTokens: maxOutput, apiKey: apiKey!.key, maxRetries: 0 });
  let stopped: string | null = null;
  for (const p of plans) {
    const r = p.rec;
    if (r.apiCall === "none") continue;
    if (stopped) {
      r.state = "not_run";
      r.apiCall = "none";
      r.skipReason = stopped;
      continue;
    }
    if (!budget.canAfford(r.maxCostUsd)) {
      stopped = `予算不足 (残り ${usd(budget.remaining)} < 最大想定 ${usd(r.maxCostUsd)})`;
      r.state = "not_run";
      r.apiCall = "none";
      r.skipReason = stopped;
      report.status = "aborted";
      save();
      continue;
    }
    r.state = "calling";
    r.apiCall = "started";
    inFlight = r;
    report.apiCalls++;
    save();
    try {
      const { draft, usage } = await gen.generateWithUsage({ question: r.question, history: [], chunks: p.chunks });
      const cost = actualCostUsd(price, usage, r.maxCostUsd);
      budget.record(cost.usd);
      const v = verifyAnswer(draft, p.chunks);
      const answerText = v.status === "answered" ? renderAnswer(v) : "";
      r.violations = findIsolationViolations({
        allowedDepartments: p.allowed, allDocuments, chunks: p.chunks, prompt: p.prompt,
        answerText, citations: v.citations,
      });
      const j = judge({ category: r.category, expectedDocKeys: p.expectedDocKeys }, { status: v.status, citations: v.citations, violations: r.violations });
      Object.assign(r, {
        apiCall: "completed", state: "done", usage, costUsd: cost.usd, costEstimated: cost.estimated, status: v.status,
        answerText, citations: v.citations.map((c) => c.fileName), rejectedClaims: v.rejected.length, ok: j.ok, reason: j.reason,
      });
    } catch (e) {
      // 応答があった失敗 (拒否・出力切れ・形式不正) は使用量で、それ以外は最大想定費用で計上。再試行はしない
      const usage = e instanceof GenerationError ? e.usage : undefined;
      const cost = actualCostUsd(price, usage, r.maxCostUsd);
      budget.record(cost.usd);
      Object.assign(r, {
        apiCall: "failed", state: "error", usage, costUsd: cost.usd, costEstimated: cost.estimated, ok: false,
        error: e instanceof GenerationError ? `generation_${e.code}` : `${(e as Error).name}: ${(e as Error).message}`.slice(0, 300),
        reason: "API 呼び出しが失敗",
      });
      // 応答自体が得られない失敗 (認証・通信・API エラー) は他の質問でも繰り返す可能性が高いので以降を呼ばない
      if (!(e instanceof GenerationError)) {
        stopped = "前の質問で API エラーが発生したため停止";
        report.status = "aborted";
      }
    }
    inFlight = null;
    save();
    console.log(`Q${r.id}: ${r.status ?? r.error} / ${r.ok ? "OK" : "NG"} / ${usd(r.costUsd ?? 0)}${r.costEstimated ? " (推定)" : ""} / ${r.reason}`);
  }
  if (report.status === "running") report.status = "completed";
  report.finishedAt = new Date().toISOString();
  save();
  for (const r of report.questions.filter((x) => x.apiCall === "none" && x.state === "skipped")) console.log(`Q${r.id}: API なし / ${r.ok ? "OK" : "NG"} / ${r.reason}`);
  console.log(`\n状態: ${report.status} / API 呼び出し ${report.apiCalls} 回 / 費用 ${usd(report.spentUsd)} (予算 ${usd(budget.budgetUsd)})`);
  console.log(`記録: ${path.relative(process.cwd(), file)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
