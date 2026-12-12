/**
 * ローカル評価: 評価データ (既定は教材の data/samples) を PGlite に取り込み、12問で Recall@5 / 該当なし / RLS を確認する。
 * 評価データのフォルダには文書 (PDF/Word) と質問 CSV (番号,質問,正解文書,正解の根拠,種別) を 1 つ置く。
 * 外部通信なし (有料 API・Supabase・Slack には接続しない)。
 *   npm run eval:local                          … 教材の PDF を取り込み
 *   npm run eval:local -- --md                  … 対照として Markdown 版を取り込み
 *   npm run eval:local -- --samples <フォルダ>   … 別の評価データ (例: npm run demo:samples で作る公開用サンプル)
 * 結果は .local/reports/ に Markdown で保存 (Git 管理外)。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { mintUserToken } from "@/lib/auth/user-token";
import { createLocalDatabase } from "@/lib/db/local";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { findIsolationViolations, type DocumentRef } from "@/lib/eval/claude-eval";
import { docKeyOf, findQuestionsCsv, parseEvalQuestions, recallAtK, reciprocalRank } from "@/lib/eval/recall";
import type { Department } from "@/lib/domain";
import { LocalFolderConnector } from "@/lib/ingest/source";
import { runIngestion } from "@/lib/ingest/run";
import { seedUser } from "@/lib/local/seed";
import { answerQuestion } from "@/lib/rag/answer";
import { EvidenceMockGenerator } from "@/lib/rag/evidence";
import { DEFAULT_SEARCH_OPTIONS, searchAsUser } from "@/lib/rag/search";

const samplesArg = process.argv.indexOf("--samples");
const SAMPLES = path.resolve(samplesArg >= 0 ? process.argv[samplesArg + 1] : "data/samples");
const K = 5;

async function main() {
  const useMd = process.argv.includes("--md");
  const csvPath = findQuestionsCsv(SAMPLES);
  if (!csvPath) {
    console.error(`評価データが見つかりません (質問 CSV が 1 つ必要): ${SAMPLES} (README の「公開データと教材データ」を参照。教材がない場合は --samples .local/demo-samples)`);
    process.exit(1);
  }

  const jwtSecret = randomBytes(32).toString("hex"); // 実行ごとの使い捨て (保存しない)
  const db = await createLocalDatabase({ jwtSecret });
  const embedder = new HashingEmbedder();
  const out: string[] = [];
  const log = (s = "") => {
    console.log(s);
    out.push(s);
  };

  // ---- 取り込み
  const ingest = await runIngestion(db, new LocalFolderConnector(SAMPLES, useMd ? [".md"] : [".pdf", ".docx"]), embedder);
  log(`# ローカル評価レポート (${new Date().toISOString()})`);
  log(`\n- 取り込み形式: ${useMd ? "Markdown (対照)" : "PDF/Word"} / 埋め込み: ${embedder.name} / K=${K} / min_similarity=${DEFAULT_SEARCH_OPTIONS.minSimilarity}`);
  log(`\n## 取り込み結果 (status=${ingest.status})\n`);
  log("| ファイル | 結果 | チャンク数 | 備考 |\n|---|---|---|---|");
  for (const i of ingest.items) log(`| ${i.fileName} | ${i.action} | ${i.chunkCount ?? "-"} | ${i.detail ?? ""} |`);

  const docs = await db.asService((q) =>
    q.query<{ file_name: string; title: string; department: string; confidentiality: number; created_year: number; client_name: string; page_count: number | null }>(
      "select file_name, title, department, confidentiality, created_year, client_name, page_count from public.documents order by file_name",
    ),
  );
  log("\n## メタデータ\n\n| ファイル | タイトル | 部署 | 機密度 | 作成年 | 客先 | ページ |\n|---|---|---|---|---|---|---|");
  for (const d of docs.rows) log(`| ${d.file_name} | ${d.title} | ${d.department} | ${d.confidentiality} | ${d.created_year} | ${d.client_name} | ${d.page_count ?? "-"} |`);

  const chunks = await db.asService((q) =>
    q.query<{ file_name: string; chunk_index: number; section_title: string; page_start: number | null; char_count: number }>(
      `select d.file_name, c.chunk_index, c.section_title, c.page_start, c.char_count
       from public.document_chunks c join public.documents d on d.id = c.document_id order by d.file_name, c.chunk_index`,
    ),
  );
  log("\n## チャンク一覧\n\n| ファイル | # | 節 | ページ | 文字数 |\n|---|---|---|---|---|");
  for (const c of chunks.rows) log(`| ${docKeyOf(c.file_name)} | ${c.chunk_index} | ${c.section_title} | ${c.page_start ?? "-"} | ${c.char_count} |`);

  // ---- 評価用ユーザー (架空)
  const evaluator = randomUUID();
  const hrUser = randomUUID();
  await seedUser(db, {
    id: evaluator,
    email: "evaluator@example.invalid",
    departments: (["strategy", "operations", "it", "hr", "sales", "admin"] as const).map((department) => ({ department })),
  });
  await seedUser(db, { id: hrUser, email: "hr-member@example.invalid", departments: [{ department: "hr" }] });

  const questions = parseEvalQuestions(await readFile(csvPath, "utf8"));
  const evalToken = await mintUserToken(evaluator, jwtSecret, 300);
  const deps = { db, jwtSecret, embedder, generator: new EvidenceMockGenerator() };
  const short = (f: string) => docKeyOf(f).replace(/^[a-z0-9]+-/i, "");
  const allDocuments: DocumentRef[] = docs.rows.map((d) => ({ fileName: d.file_name, title: d.title, department: d.department as Department }));

  // ① 検索 (Recall@5) と ② 回答 (根拠判定 + 出典検証) を分けて記録する
  log("\n## 質問別結果\n\n| # | 種別 | 正解 | 上位5チャンク (類似度) | Recall@5 | 回答 | 出典 | 判定 |\n|---|---|---|---|---|---|---|---|");
  const recalls: number[] = [];
  const rrs: number[] = [];
  let answeredOk = 0;
  let noAnswerOk = 0;
  for (const qn of questions) {
    if (qn.category === "rls") {
      // Q12: 人事部メンバーとして IT 部の文書を探す (検索経路・回答経路の両方)
      const hrToken = await mintUserToken(hrUser, jwtSecret, 300);
      // 探す質問: Q12 本文 + IT 部の文書が正解の質問 (内容をスクリプトに書かず、CSV と DB から決める)
      const itKeys = new Set(allDocuments.filter((d) => d.department === "it").map((d) => docKeyOf(d.fileName)));
      const probes = [qn.question, ...questions.filter((x) => x.category === "answerable" && x.expectedDocKeys.length === 1 && itKeys.has(x.expectedDocKeys[0])).map((x) => x.question)];
      const hits = [];
      for (const p of probes) hits.push(...(await searchAsUser(db, hrToken, p, embedder)).chunks);
      const answers = [];
      for (const p of probes) answers.push(await answerQuestion(deps, { kind: "local", userId: hrUser }, p));
      const violations = findIsolationViolations({
        allowedDepartments: ["hr"], allDocuments, chunks: hits, prompt: null,
        answerText: answers.map((x) => x.text).join("\n"), citations: answers.flatMap((x) => x.citations),
      });
      const ok = itKeys.size > 0 && probes.length > 1 && violations.length === 0;
      if (!ok) for (const v of violations) log(`  - ${v}`);
      log(`| ${qn.id} | RLS | 他部署不可 | 人事: ${[...new Set(hits.map((h) => short(h.fileName)))].join(",") || "なし"} | - | ${answers.map((a) => a.status).join("/")} | ${[...new Set(answers.flatMap((a) => a.citations.map((c) => short(c.fileName))))].join(",") || "-"} | ${ok ? `OK (${probes.length}問で人事以外の文書: 検索0・出典0・本文0)` : "NG"} |`);
      continue;
    }
    const { chunks: hits } = await searchAsUser(db, evalToken, qn.question, embedder, { ...DEFAULT_SEARCH_OPTIONS, topK: K });
    const files = hits.map((h) => h.fileName);
    const shown = hits.map((h) => `${short(h.fileName)}(${h.similarity.toFixed(2)})`).join(" ");
    const ans = await answerQuestion(deps, { kind: "local", userId: evaluator }, qn.question);
    const cited = [...new Set(ans.citations.map((c) => short(c.fileName)))].join(",") || "-";
    if (qn.category === "answerable") {
      const r = recallAtK(files, qn.expectedDocKeys, K);
      recalls.push(r);
      rrs.push(reciprocalRank(files, qn.expectedDocKeys));
      const citesExpected = ans.status === "answered" && ans.citations.some((c) => qn.expectedDocKeys.includes(docKeyOf(c.fileName)));
      if (citesExpected) answeredOk++;
      log(`| ${qn.id} | 該当あり | ${qn.expectedDocKeys.map((k) => short(k)).join(",")} | ${shown} | ${r.toFixed(2)} | ${ans.status} | ${cited} | 検索${r === 1 ? "OK" : "NG"} / 回答${citesExpected ? "OK" : "NG"} |`);
    } else {
      const ok = ans.status === "no_answer" || ans.status === "no_result";
      if (ok) noAnswerOk++;
      log(`| ${qn.id} | 該当なし | - | ${shown || "なし"} | - | ${ans.status} | ${cited} | ${ok ? "OK (関連文書は取得されたが根拠なし→回答を控えた)" : "NG (根拠なしで回答)"} |`);
    }
  }

  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const recall = mean(recalls);
  const hits1 = recalls.filter((r) => r === 1).length;
  log(`\n## 集計\n\n- Recall@${K} (該当あり ${recalls.length}問): **${(recall * 100).toFixed(1)}%** (完全一致 ${hits1}/${recalls.length}問、目標 80% 以上: ${recall >= 0.8 ? "達成" : "未達"})`);
  log(`- MRR: ${mean(rrs).toFixed(3)}`);
  log(`- 該当あり質問で正解文書を出典に含む回答: ${answeredOk}/${recalls.length}`);
  log(`- 該当なし質問で回答を控えた数: ${noAnswerOk}/${questions.filter((q) => q.category === "no_answer").length}`);
  const logs = await db.asService((q) => q.query<{ n: number }>("select count(*)::int as n from public.query_logs"));
  log(`- 監査ログ記録数: ${logs.rows[0].n}`);
  log("\n注: 埋め込み・根拠判定ともにローカルのモック (文字 bigram ハッシュ / 焦点語の照合)。実 Claude での評価は未実施です。");

  await mkdir(".local/reports", { recursive: true });
  const file = path.join(".local/reports", `eval-${useMd ? "md" : "pdf"}-${Date.now()}.md`);
  await writeFile(file, out.join("\n") + "\n", "utf8");
  console.log(`\nレポート: ${file}`);
  await db.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
