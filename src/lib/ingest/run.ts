import {
  findDocumentHash, finishIngestionRun, getDocumentMetadata, heartbeatIngestionRun, listActiveSourceIds, logIngestion,
  markDocumentDeleted, startIngestionRun, updateDocumentMetadata, upsertDocument, type IngestionAction,
} from "@/lib/db/repository";
import type { Database } from "@/lib/db/types";
import { parseConfidentiality, parseDepartment } from "@/lib/domain";
import type { Embedder } from "@/lib/embedding/embedder";
import type { SourceMetadataHints } from "./metadata";
import { prepareDocument, sha256Hex } from "./pipeline";
import type { SourceChange, SourceConnector } from "./source";

export interface IngestionSummary {
  runId: string;
  status: "succeeded" | "partial" | "failed";
  counts: Record<IngestionAction, number>;
  items: { fileName: string; action: IngestionAction; detail?: string; chunkCount?: number }[];
  abortedRuns: number;
}

export interface IngestionOptions {
  /** ファイル読み込み (SharePoint ダウンロード) の再試行回数 */
  readAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

async function readWithRetry(change: SourceChange, attempts: number, sleep: (ms: number) => Promise<void>): Promise<Uint8Array> {
  for (let i = 1; ; i++) {
    try {
      return await change.read();
    } catch (e) {
      if (i >= attempts) throw e;
      await sleep(200 * 2 ** (i - 1));
    }
  }
}

/** 取り込み元の列だけで部署・機密度が確定する場合の解釈 (不正値は null = 拒否扱い) */
function parseHintClassification(h: SourceMetadataHints | undefined) {
  if (!h?.department || !h.confidentiality) return undefined;
  const department = parseDepartment(h.department);
  const confidentiality = parseConfidentiality(h.confidentiality);
  if (!department || !confidentiality) return null;
  const y = h.createdYear === undefined || h.createdYear === "" ? null : Number(String(h.createdYear).match(/\d{4}/)?.[0]);
  return { department, confidentiality, createdYear: Number.isFinite(y) ? y : null };
}

/**
 * 取り込みバッチ (service_role)。
 * - 新規/更新: 内容ハッシュで判定。同一内容で取り込み元の列 (部署・機密度) だけ変われば metadata_updated
 * - 削除: deleted 通知 or 全件走査で見つからない文書を論理削除 (検索対象外)
 * - 失敗: ファイル単位で failed を記録して続行。失敗があれば delta token を進めず、次回再取得する
 * - 停止後の再開: 途中で止まった run は heartbeat 途絶で aborted。token は進んでいないため次回同じ変更を再取得し、
 *   処理済みのものはハッシュ一致で unchanged になる (冪等)
 * - 二重取り込み: 同一ソースの同時実行は DB で拒否。同一一覧内の重複 ID はスキップ
 */
export async function runIngestion(
  db: Database,
  connector: SourceConnector,
  embedder: Embedder,
  opts: IngestionOptions = {},
): Promise<IngestionSummary> {
  const readAttempts = opts.readAttempts ?? 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { runId, previousDeltaToken, abortedRuns } = await db.asService((q) => startIngestionRun(q, connector.system));
  const counts: Record<IngestionAction, number> = {
    created: 0, updated: 0, metadata_updated: 0, unchanged: 0, deleted: 0, rejected: 0, failed: 0, skipped_duplicate: 0,
  };
  const items: IngestionSummary["items"] = [];
  const record = async (sourceId: string, fileName: string, documentId: string | null, action: IngestionAction, detail?: string, chunkCount?: number) => {
    counts[action]++;
    items.push({ fileName, action, detail, chunkCount });
    await db.asService(async (q) => {
      await logIngestion(q, { runId, sourceId, fileName, documentId, action, detail, chunkCount });
      await heartbeatIngestionRun(q, runId);
    });
  };

  let listing;
  try {
    listing = await connector.listChanges(previousDeltaToken);
  } catch (e) {
    await db.asService((q) => finishIngestionRun(q, runId, "failed", previousDeltaToken, counts));
    throw e;
  }

  const seen = new Set<string>();
  for (const change of listing.changes) {
    if (seen.has(change.sourceId)) {
      await record(change.sourceId, change.fileName, null, "skipped_duplicate");
      continue;
    }
    seen.add(change.sourceId);
    try {
      const existing = await db.asService((q) => findDocumentHash(q, connector.system, change.sourceId));
      if (change.deleted) {
        if (existing && existing.status !== "deleted") {
          await db.asService((q) => markDocumentDeleted(q, existing.id));
          await record(change.sourceId, change.fileName, existing.id, "deleted");
        }
        continue;
      }
      const data = await readWithRetry(change, readAttempts, sleep);
      if (existing && existing.status === "active" && existing.contentHash === sha256Hex(data)) {
        const cls = parseHintClassification(change.hints);
        if (cls === null) {
          await db.asService((q) => markDocumentDeleted(q, existing.id));
          await record(change.sourceId, change.fileName, existing.id, "rejected", "invalid classification in source columns");
          continue;
        }
        if (cls) {
          const changed = await db.asService(async (q) => {
            const cur = await getDocumentMetadata(q, existing.id);
            return updateDocumentMetadata(q, existing.id, {
              ...cls,
              createdYear: cls.createdYear ?? cur.createdYear,
              clientName: change.hints?.clientName?.trim() || cur.clientName,
              title: change.hints?.title?.trim() || cur.title,
            });
          });
          if (changed) {
            await record(change.sourceId, change.fileName, existing.id, "metadata_updated", `${cls.department}/${cls.confidentiality}`);
            continue;
          }
        }
        await record(change.sourceId, change.fileName, existing.id, "unchanged");
        continue;
      }
      const prepared = await prepareDocument({ fileName: change.fileName, data, hints: change.hints, embedder });
      if (!prepared.ok) {
        // 既存版があれば検索から外す (メタデータ不備のまま古い版を見せ続けない)
        if (existing && existing.status === "active") await db.asService((q) => markDocumentDeleted(q, existing.id));
        await record(change.sourceId, change.fileName, existing?.id ?? null, "rejected", prepared.reason);
        continue;
      }
      const { doc } = prepared;
      const documentId = await db.asService((q) =>
        upsertDocument(q, {
          sourceSystem: connector.system,
          sourceId: change.sourceId,
          fileName: change.fileName,
          fileType: doc.fileType,
          title: doc.metadata.title,
          department: doc.metadata.department,
          confidentiality: doc.metadata.confidentiality,
          createdYear: doc.metadata.createdYear,
          clientName: doc.metadata.clientName,
          contentHash: doc.contentHash,
          pageCount: doc.pageCount,
          sourceModifiedAt: change.modifiedAt,
          chunks: doc.chunks,
        }),
      );
      await record(change.sourceId, change.fileName, documentId, existing ? "updated" : "created", undefined, doc.chunks.length);
    } catch (e) {
      await record(change.sourceId, change.fileName, null, "failed", e instanceof Error ? e.message : String(e));
    }
  }

  if (listing.isFullSnapshot) {
    const active = await db.asService((q) => listActiveSourceIds(q, connector.system));
    for (const doc of active.filter((d) => !seen.has(d.sourceId))) {
      await db.asService((q) => markDocumentDeleted(q, doc.id));
      await record(doc.sourceId, doc.fileName, doc.id, "deleted", "not found in source");
    }
  }

  const ok = counts.created + counts.updated + counts.metadata_updated + counts.unchanged + counts.deleted;
  const status = counts.failed > 0 ? (ok > 0 || counts.rejected > 0 ? "partial" : "failed") : "succeeded";
  // 失敗があれば token を進めない (= 次回同じ差分を再取得して再試行)
  const token = status === "succeeded" ? listing.nextDeltaToken : previousDeltaToken;
  await db.asService((q) => finishIngestionRun(q, runId, status, token, counts));
  return { runId, status, counts, items, abortedRuns };
}
