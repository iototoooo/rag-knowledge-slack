import { toVectorLiteral } from "@/lib/embedding/embedder";
import type { Confidentiality, Department } from "@/lib/domain";
import type { Queryable } from "./types";

// ---------------------------------------------------------------------
// 取り込み (service_role コンテキストで呼ぶ)
// ---------------------------------------------------------------------
export interface DocumentUpsert {
  sourceSystem: "local" | "sharepoint";
  sourceId: string;
  fileName: string;
  fileType: "pdf" | "docx" | "md";
  title: string;
  department: Department;
  confidentiality: Confidentiality;
  createdYear: number | null;
  clientName: string | null;
  contentHash: string;
  pageCount: number | null;
  sourceModifiedAt: Date | null;
  chunks: {
    chunkIndex: number;
    sectionTitle: string;
    pageStart: number | null;
    pageEnd: number | null;
    content: string;
    embedding: number[];
  }[];
}

export async function findDocumentHash(
  q: Queryable,
  sourceSystem: string,
  sourceId: string,
): Promise<{ id: string; contentHash: string; status: string } | null> {
  const r = await q.query<{ id: string; content_hash: string; status: string }>(
    "select id, content_hash, status from public.documents where source_system = $1 and source_id = $2",
    [sourceSystem, sourceId],
  );
  const row = r.rows[0];
  return row ? { id: row.id, contentHash: row.content_hash, status: row.status } : null;
}

/** 文書を作成/更新し、チャンクを入れ替える。呼び出し側のトランザクション内で実行される前提 */
export async function upsertDocument(q: Queryable, d: DocumentUpsert): Promise<string> {
  const r = await q.query<{ id: string }>(
    `insert into public.documents
       (source_system, source_id, file_name, file_type, title, department, confidentiality,
        created_year, client_name, content_hash, page_count, source_modified_at, status, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'active', now())
     on conflict (source_system, source_id) do update set
       file_name = excluded.file_name, file_type = excluded.file_type, title = excluded.title,
       department = excluded.department, confidentiality = excluded.confidentiality,
       created_year = excluded.created_year, client_name = excluded.client_name,
       content_hash = excluded.content_hash, page_count = excluded.page_count,
       source_modified_at = excluded.source_modified_at, status = 'active', updated_at = now()
     returning id`,
    [
      d.sourceSystem, d.sourceId, d.fileName, d.fileType, d.title, d.department, d.confidentiality,
      d.createdYear, d.clientName, d.contentHash, d.pageCount, d.sourceModifiedAt,
    ],
  );
  const id = r.rows[0].id;
  await q.query("delete from public.document_chunks where document_id = $1", [id]);
  for (const c of d.chunks) {
    await q.query(
      `insert into public.document_chunks
         (document_id, chunk_index, section_title, page_start, page_end, content, char_count, embedding)
       values ($1,$2,$3,$4,$5,$6,$7,$8::extensions.vector)`,
      [id, c.chunkIndex, c.sectionTitle, c.pageStart, c.pageEnd, c.content, c.content.length, toVectorLiteral(c.embedding)],
    );
  }
  return id;
}

/** 削除はチャンクを消して論理削除 (監査ログの document_id 参照を残すため) */
export async function markDocumentDeleted(q: Queryable, documentId: string): Promise<void> {
  await q.query("delete from public.document_chunks where document_id = $1", [documentId]);
  await q.query("update public.documents set status = 'deleted', updated_at = now() where id = $1", [documentId]);
}

export async function listActiveSourceIds(q: Queryable, sourceSystem: string): Promise<{ id: string; sourceId: string; fileName: string }[]> {
  const r = await q.query<{ id: string; source_id: string; file_name: string }>(
    "select id, source_id, file_name from public.documents where source_system = $1 and status = 'active'",
    [sourceSystem],
  );
  return r.rows.map((x) => ({ id: x.id, sourceId: x.source_id, fileName: x.file_name }));
}

export class IngestionAlreadyRunningError extends Error {}

/** 停止とみなすまでの heartbeat 途絶時間 */
export const STALE_RUN_MINUTES = 60;

/**
 * 実行開始。停止したまま残った running を aborted にしてから、同一ソースで1件だけ running を作る
 * (部分一意インデックスにより並行実行は失敗 = 二重取り込み防止)。
 * 前回トークンは succeeded / partial の最新から引き継ぐ (partial は失敗分を再取得できるよう前回トークンのまま保存)。
 */
export async function startIngestionRun(q: Queryable, source: string): Promise<{ runId: string; previousDeltaToken: string | null; abortedRuns: number }> {
  const aborted = await q.query<{ id: string }>(
    `update public.ingestion_runs set status = 'aborted', finished_at = now()
     where source = $1 and status = 'running' and heartbeat_at < now() - make_interval(mins => $2) returning id`,
    [source, STALE_RUN_MINUTES],
  );
  const prev = await q.query<{ delta_token: string | null }>(
    `select delta_token from public.ingestion_runs
     where source = $1 and status in ('succeeded', 'partial') order by started_at desc, finished_at desc limit 1`,
    [source],
  );
  try {
    const r = await q.query<{ id: string }>("insert into public.ingestion_runs (source) values ($1) returning id", [source]);
    return { runId: r.rows[0].id, previousDeltaToken: prev.rows[0]?.delta_token ?? null, abortedRuns: aborted.rows.length };
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new IngestionAlreadyRunningError(`ingestion already running for ${source}`);
    throw e;
  }
}

export async function heartbeatIngestionRun(q: Queryable, runId: string): Promise<void> {
  await q.query("update public.ingestion_runs set heartbeat_at = now() where id = $1 and status = 'running'", [runId]);
}

/** 内容は同じで、取り込み元の列 (部署・機密度等) だけが変わった場合の反映。チャンク・埋め込みは再生成しない */
export async function updateDocumentMetadata(
  q: Queryable,
  documentId: string,
  m: { department: Department; confidentiality: Confidentiality; createdYear: number | null; clientName: string | null; title: string },
): Promise<boolean> {
  const r = await q.query<{ id: string }>(
    `update public.documents set department = $2, confidentiality = $3, created_year = $4, client_name = $5, title = $6,
       status = 'active', updated_at = now()
     where id = $1 and (department, confidentiality, created_year, client_name, title, status)
       is distinct from ($2, $3, $4, $5, $6, 'active') returning id`,
    [documentId, m.department, m.confidentiality, m.createdYear, m.clientName, m.title],
  );
  return r.rows.length > 0;
}

export async function getDocumentMetadata(q: Queryable, documentId: string): Promise<{ title: string; createdYear: number | null; clientName: string | null }> {
  const r = await q.query<{ title: string; created_year: number | null; client_name: string | null }>(
    "select title, created_year, client_name from public.documents where id = $1",
    [documentId],
  );
  return { title: r.rows[0].title, createdYear: r.rows[0].created_year, clientName: r.rows[0].client_name };
}

export async function finishIngestionRun(
  q: Queryable,
  runId: string,
  status: "succeeded" | "partial" | "failed" | "aborted",
  deltaToken: string | null,
  stats: Record<string, number>,
): Promise<void> {
  await q.query(
    "update public.ingestion_runs set finished_at = now(), status = $2, delta_token = $3, stats = $4::jsonb where id = $1",
    [runId, status, deltaToken, JSON.stringify(stats)],
  );
}

export type IngestionAction = "created" | "updated" | "metadata_updated" | "unchanged" | "deleted" | "rejected" | "failed" | "skipped_duplicate";

export async function logIngestion(
  q: Queryable,
  e: { runId: string; sourceId: string; fileName: string; documentId: string | null; action: IngestionAction; detail?: string; chunkCount?: number },
): Promise<void> {
  await q.query(
    `insert into public.ingestion_log (run_id, source_id, file_name, document_id, action, detail, chunk_count)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [e.runId, e.sourceId, e.fileName, e.documentId, e.action, e.detail?.slice(0, 1000) ?? null, e.chunkCount ?? null],
  );
}

// ---------------------------------------------------------------------
// 利用者コンテキスト (asUser で呼ぶ。RLS が効く)
// ---------------------------------------------------------------------
export interface MatchedChunk {
  chunkId: number;
  documentId: string;
  fileName: string;
  title: string;
  department: Department;
  confidentiality: Confidentiality;
  sectionTitle: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  content: string;
  similarity: number;
}

export async function matchChunks(
  q: Queryable,
  embedding: number[],
  matchCount: number,
  minSimilarity: number,
): Promise<MatchedChunk[]> {
  const r = await q.query<{
    chunk_id: string | number; document_id: string; file_name: string; title: string; department: Department;
    confidentiality: number; section_title: string | null; page_start: number | null; page_end: number | null;
    content: string; similarity: number;
  }>("select * from public.match_document_chunks($1::extensions.vector, $2, $3)", [
    toVectorLiteral(embedding), matchCount, minSimilarity,
  ]);
  return r.rows.map((x) => ({
    chunkId: Number(x.chunk_id),
    documentId: x.document_id,
    fileName: x.file_name,
    title: x.title,
    department: x.department,
    confidentiality: x.confidentiality as Confidentiality,
    sectionTitle: x.section_title,
    pageStart: x.page_start,
    pageEnd: x.page_end,
    content: x.content,
    similarity: Number(x.similarity),
  }));
}

export interface AccessGrant {
  department: Department;
  maxConfidentiality: Confidentiality;
}

/** 自分の所属 (RLS により自分の行しか返らない) */
export async function getMyAccess(q: Queryable): Promise<AccessGrant[]> {
  const r = await q.query<{ department: Department; max_confidentiality: number }>(
    "select department, max_confidentiality from public.user_departments",
  );
  return r.rows.map((x) => ({ department: x.department, maxConfidentiality: x.max_confidentiality as Confidentiality }));
}

// ---------------------------------------------------------------------
// Slack 連携・監査 (service_role)
// ---------------------------------------------------------------------
export async function resolveSlackUser(q: Queryable, teamId: string, slackUserId: string): Promise<string | null> {
  const r = await q.query<{ user_id: string }>(
    `select user_id from public.slack_user_links
     where slack_team_id = $1 and slack_user_id = $2 and revoked_at is null`,
    [teamId, slackUserId],
  );
  return r.rows[0]?.user_id ?? null;
}

export interface QueryLogEntry {
  userId: string | null;
  slackTeamId: string | null;
  slackUserId: string | null;
  slackChannelId: string | null;
  slackEventId: string | null;
  channelType: "mention" | "dm" | "thread" | "local" | "web";
  threadTs: string | null;
  question: string;
  resultStatus: "answered" | "no_result" | "no_answer" | "rejected" | "error";
  /** 検索時点の所属と機密度上限 (どの権限で検索したか) */
  accessSnapshot: AccessGrant[];
  retrievedDocumentIds: string[];
  retrievedChunkIds: number[];
  citedChunkIds: number[];
  topSimilarity: number | null;
  latencyMs: number;
  model: string | null;
  errorCode: string | null;
}

/** 監査ログ (service_role)。回答本文・文書本文は保存しない (ID のみ) */
export async function insertQueryLog(q: Queryable, e: QueryLogEntry): Promise<number> {
  const r = await q.query<{ id: string | number }>(
    `insert into public.query_logs
       (user_id, slack_team_id, slack_user_id, slack_channel_id, slack_event_id, channel_type, thread_ts, question,
        result_status, access_snapshot, retrieved_document_ids, retrieved_chunk_ids, cited_chunk_ids,
        top_similarity, latency_ms, model, error_code)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::uuid[],$12::bigint[],$13::bigint[],$14,$15,$16,$17) returning id`,
    [
      e.userId, e.slackTeamId, e.slackUserId, e.slackChannelId, e.slackEventId, e.channelType, e.threadTs,
      e.question.slice(0, 2000), e.resultStatus, JSON.stringify(e.accessSnapshot), e.retrievedDocumentIds,
      e.retrievedChunkIds, e.citedChunkIds, e.topSimilarity, e.latencyMs, e.model, e.errorCode,
    ],
  );
  return Number(r.rows[0].id);
}

// ---------------------------------------------------------------------
// スレッド会話履歴 (service_role)。同じスレッド かつ 同じ社内ユーザーの質問文のみ返す
// ---------------------------------------------------------------------
export interface ThreadKey {
  teamId: string;
  channelId: string;
  threadTs: string;
}

export async function loadThreadHistory(q: Queryable, key: ThreadKey, userId: string, limit = 3): Promise<string[]> {
  const r = await q.query<{ question: string }>(
    `select question from (
       select question, created_at, id from public.conversation_turns
       where slack_team_id = $1 and channel_id = $2 and thread_ts = $3 and user_id = $4
       order by created_at desc, id desc limit $5
     ) t order by created_at, id`,
    [key.teamId, key.channelId, key.threadTs, userId, limit],
  );
  return r.rows.map((x) => x.question);
}

export async function saveThreadTurn(q: Queryable, key: ThreadKey, userId: string, question: string, resultStatus: string): Promise<void> {
  await q.query(
    `insert into public.conversation_turns (slack_team_id, channel_id, thread_ts, user_id, question, result_status)
     values ($1,$2,$3,$4,$5,$6)`,
    [key.teamId, key.channelId, key.threadTs, userId, question.slice(0, 2000), resultStatus],
  );
}
