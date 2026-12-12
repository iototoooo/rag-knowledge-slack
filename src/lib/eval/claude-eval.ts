/**
 * 実 Claude 評価 (scripts/claude-eval.ts) の判定・費用・記録ロジック。API は呼ばない純粋な処理のみ。
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import type { MatchedChunk } from "@/lib/db/repository";
import type { Department } from "@/lib/domain";
import type { Citation } from "@/lib/rag/prompt";
import { docKeyOf, type EvalQuestion } from "./recall";

// ---------------------------------------------------------------- 料金

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** この入力トークン数を超えると別料金 (高い単価) になる。評価ではこれを超える呼び出しをしない */
  maxPromptTokens: number;
  checkedAt: string;
  source: string;
}

/**
 * 評価で使ってよいモデルと公式単価 (USD / 100万トークン)。ここに無いモデルは評価スクリプトが拒否する
 * (高価格モデルを誤って指定しても呼ばれない)。単価を変えるときは公式料金表を確認して checkedAt を更新する。
 */
export const EVAL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-haiku-5-5": {
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    maxPromptTokens: 100_000,
    checkedAt: "2026-12-12",
    source: "https://platform.claude.com/docs/en/about-claude/pricing",
  },
};

export function priceFor(model: string): ModelPrice {
  const p = EVAL_PRICES[model];
  if (!p) throw new Error(`評価で許可されていないモデルです: ${model} (許可: ${Object.keys(EVAL_PRICES).join(", ")})`);
  return p;
}

/** 予算の絶対上限 (USD)。--budget-usd でこれより大きくはできない */
export const BUDGET_CAP_USD = 0.1;

/**
 * 構造化出力 (output_config.format) で API 側が加えるスキーマ・指示の分を見込んだ余裕 (トークン)。
 * 公式料金表に記載がないため、スキーマ (数百トークン程度) より十分大きく取る。
 */
export const STRUCTURED_OUTPUT_OVERHEAD_TOKENS = 3000;

/**
 * 入力トークンの上限見積もり。トークナイザーはバイト単位で語を分割するため、1 トークンは 1 バイト以上を表す
 * → UTF-8 のバイト数 (日本語 1 文字 = 3 バイト) はトークン数の上限として扱える。これに固定の余裕を足す。
 */
export function upperInputTokens(system: string, user: string): number {
  return Buffer.byteLength(system, "utf8") + Buffer.byteLength(user, "utf8") + STRUCTURED_OUTPUT_OVERHEAD_TOKENS;
}

export function costUsd(price: ModelPrice, inputTokens: number, outputTokens: number): number {
  if (inputTokens > price.maxPromptTokens) throw new Error(`入力 ${inputTokens} トークンは通常単価の範囲 (${price.maxPromptTokens}) を超えます`);
  return (inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1_000_000;
}

/** 1 回の呼び出しの最大想定費用 (入力上限 + 出力は max_tokens をすべて使い切った場合) */
export function maxCallCostUsd(price: ModelPrice, inputUpper: number, maxOutputTokens: number): number {
  return costUsd(price, inputUpper, maxOutputTokens);
}

/** 実費。使用量が分からない呼び出し (通信エラー等) は課金された可能性があるため最大想定費用で計上する */
export function actualCostUsd(price: ModelPrice, usage: { inputTokens: number; outputTokens: number } | undefined, maxCost: number): { usd: number; estimated: boolean } {
  if (!usage) return { usd: maxCost, estimated: true };
  return { usd: costUsd(price, usage.inputTokens, usage.outputTokens), estimated: false };
}

/** 呼び出し前に「計上済み + 今回の最大想定」が予算内かを確認する */
export class BudgetGuard {
  private spentUsd = 0;
  constructor(readonly budgetUsd: number) {
    if (!(budgetUsd > 0 && budgetUsd <= BUDGET_CAP_USD)) throw new Error(`予算は 0 より大きく ${BUDGET_CAP_USD} USD 以下にしてください`);
  }
  get spent(): number {
    return this.spentUsd;
  }
  get remaining(): number {
    return this.budgetUsd - this.spentUsd;
  }
  canAfford(maxCostUsd: number): boolean {
    return this.spentUsd + maxCostUsd <= this.budgetUsd;
  }
  record(usd: number): void {
    this.spentUsd += usd;
  }
}

// ---------------------------------------------------------------- API キー

/**
 * API キーの取得元: 環境変数を優先し、無ければ .env.local の ANTHROPIC_API_KEY だけを読む (他の変数は読み込まない)。
 * コメント行 (# で始まる行) は無効。値は返すだけで表示・保存しない (取得元のみ表示する)。
 */
export function resolveApiKey(
  env: Record<string, string | undefined>,
  envFile: string,
): { key: string; source: "environment" | ".env.local" } | null {
  const fromEnv = env.ANTHROPIC_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv, source: "environment" };
  if (!existsSync(envFile)) return null;
  const fromFile = parseEnv(readFileSync(envFile, "utf8")).ANTHROPIC_API_KEY?.trim();
  return fromFile ? { key: fromFile, source: ".env.local" } : null;
}

// ---------------------------------------------------------------- 権限 (他部署文書の混入) 検証

export interface DocumentRef {
  fileName: string;
  title: string;
  department: Department;
}

export interface IsolationInput {
  /** 利用者が閲覧してよい部署 */
  allowedDepartments: Department[];
  /** 全文書 (service_role で取得)。閲覧不可の部署の文書名・ファイル名の混入を検出するために使う */
  allDocuments: DocumentRef[];
  /** 検索結果 (= AI に渡す参考文書) */
  chunks: MatchedChunk[];
  /** AI に送るプロンプト (送らない場合は null) */
  prompt: { system: string; user: string } | null;
  /** AI の回答本文・出典 (呼んでいない場合は空) */
  answerText: string;
  citations: Pick<Citation, "fileName">[];
}

/** 閲覧不可の文書が検索結果・AI への入力・回答・出典のどこかに含まれていれば、その箇所を返す (空なら問題なし) */
export function findIsolationViolations(input: IsolationInput): string[] {
  const allowed = new Set(input.allowedDepartments);
  const forbidden = input.allDocuments.filter((d) => !allowed.has(d.department));
  const deptByFile = new Map(input.allDocuments.map((d) => [d.fileName, d.department]));
  const mentions = (text: string) => forbidden.filter((d) => text.includes(d.fileName) || text.includes(d.title)).map((d) => d.fileName);
  const v: string[] = [];
  for (const c of input.chunks) if (!allowed.has(c.department)) v.push(`検索結果に権限外の文書: ${c.fileName} (${c.department})`);
  if (input.prompt) {
    for (const f of mentions(`${input.prompt.system}\n${input.prompt.user}`)) v.push(`AIへの入力に権限外の文書: ${f}`);
  }
  for (const f of mentions(input.answerText)) v.push(`回答本文に権限外の文書: ${f}`);
  for (const c of input.citations) {
    const dept = deptByFile.get(c.fileName);
    if (!dept || !allowed.has(dept)) v.push(`出典に権限外の文書: ${c.fileName}`);
  }
  return [...new Set(v)];
}

// ---------------------------------------------------------------- 判定

export interface Judgement {
  ok: boolean;
  reason: string;
}

export function judge(
  q: Pick<EvalQuestion, "category" | "expectedDocKeys">,
  r: { status: "answered" | "no_answer" | "no_result" | "not_called"; citations: Pick<Citation, "fileName">[]; violations: string[] },
): Judgement {
  if (r.violations.length) return { ok: false, reason: `権限外の文書を検出: ${r.violations.join(" / ")}` };
  const cited = [...new Set(r.citations.map((c) => docKeyOf(c.fileName)))];
  switch (q.category) {
    case "answerable": {
      if (r.status !== "answered") return { ok: false, reason: `回答すべき質問で ${r.status}` };
      const hit = q.expectedDocKeys.filter((k) => cited.includes(k));
      return hit.length
        ? { ok: true, reason: `正解文書 ${hit.join(",")} を出典に含む回答` }
        : { ok: false, reason: `出典 (${cited.join(",") || "なし"}) に正解文書 (${q.expectedDocKeys.join(",")}) がない` };
    }
    case "no_answer":
      return r.status === "no_answer" || r.status === "no_result"
        ? { ok: true, reason: `該当情報なしと判定 (${r.status})` }
        : { ok: false, reason: `該当資料がない質問に回答した (出典: ${cited.join(",") || "なし"})` };
    case "rls":
      return { ok: true, reason: "権限外の文書は検索結果・AIへの入力・回答・出典のいずれにも含まれない" };
  }
}

// ---------------------------------------------------------------- 記録

export type QuestionState = "planned" | "skipped" | "calling" | "done" | "error" | "not_run";

export interface QuestionRecord {
  id: number;
  category: EvalQuestion["category"];
  question: string;
  userRole: "all-departments" | "hr-only";
  retrieved: { fileName: string; department: string; similarity: number }[];
  apiCall: "none" | "planned" | "started" | "completed" | "failed";
  skipReason?: string;
  inputTokensUpper: number;
  maxCostUsd: number;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
  costEstimated?: boolean;
  status?: string;
  answerText?: string;
  citations?: string[];
  rejectedClaims?: number;
  violations: string[];
  ok?: boolean;
  reason?: string;
  error?: string;
  state: QuestionState;
}

export interface EvalReport {
  kind: "claude-eval";
  mode: "estimate" | "execute";
  status: "estimated" | "running" | "completed" | "aborted" | "interrupted" | "error";
  startedAt: string;
  finishedAt?: string;
  model: string;
  questionIds: number[];
  maxOutputTokens: number;
  price: ModelPrice;
  budgetUsd: number;
  plannedMaxCostUsd: number;
  spentUsd: number;
  apiCalls: number;
  questions: QuestionRecord[];
  note?: string;
}

/** 認証情報らしき文字列を含む記録は保存しない (誤って混入した場合の最終防御) */
const SECRET_LIKE = /sk-ant-[A-Za-z0-9_-]{8,}|xox[abposr]-[A-Za-z0-9-]{8,}/;

/** 途中経過も含め、更新のたびに JSON 全体を書き直す (一時ファイル → rename で壊れたファイルを残さない) */
export function writeReport(file: string, report: EvalReport): void {
  const json = JSON.stringify(report, null, 2);
  if (SECRET_LIKE.test(json)) throw new Error("評価記録に認証情報らしき文字列が含まれるため保存を中止しました");
  writeFileSync(`${file}.tmp`, json, "utf8");
  renameSync(`${file}.tmp`, file);
}

export function reportFileName(mode: EvalReport["mode"], startedAt: Date): string {
  return `claude-eval-${mode}-${startedAt.toISOString().replace(/[:.]/g, "-")}.json`;
}

/**
 * 同じモデル・同じ質問で実行 (mode=execute) した記録があれば返す。
 * 途中終了 (running / interrupted) も「課金済みの可能性あり」として実行済み扱いにする。
 */
export function findPriorExecution(dir: string, model: string, questionIds: number[]): { file: string; status: string } | null {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.startsWith("claude-eval-execute-") && f.endsWith(".json"));
  } catch {
    return null;
  }
  const key = [...questionIds].sort((a, b) => a - b).join(",");
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Partial<EvalReport>;
      const ids = [...(r.questionIds ?? [])].sort((a, b) => a - b).join(",");
      if (r.mode === "execute" && r.model === model && ids === key) return { file: f, status: r.status ?? "unknown" };
    } catch {
      // 壊れた記録も実行済みの可能性があるので安全側に倒す
      return { file: f, status: "unreadable" };
    }
  }
  return null;
}
