import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LocalDatabase } from "@/lib/db/local";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { LocalFolderConnector } from "@/lib/ingest/source";
import { runIngestion } from "@/lib/ingest/run";
import { makeDocx, newDb } from "./helpers";

const embedder = new HashingEmbedder();
let db: LocalDatabase;
let dir: string;

beforeAll(async () => {
  ({ db } = await newDb());
  dir = await mkdtemp(path.join(tmpdir(), "rag-ingest-"));
});
afterAll(async () => {
  await db?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("取り込みバッチ (差分・削除・拒否・ログ)", () => {
  it("新規 → 変更なし → 更新 → 削除 を判定し ingestion_log / runs に記録する", async () => {
    const conn = new LocalFolderConnector(dir);
    await writeFile(path.join(dir, "a.docx"), await makeDocx([{ p: "部署: 営業 / 作成: 2024年 / 機密度: 社外秘" }, { h: "1. 概要" }, { p: "初版" }]));
    await writeFile(path.join(dir, "bad.docx"), await makeDocx([{ p: "部署情報のない文書" }]));
    await writeFile(path.join(dir, "ignored.pptx"), "not ingested");

    const r1 = await runIngestion(db, conn, embedder);
    expect(r1.counts).toMatchObject({ created: 1, rejected: 1, failed: 0 });
    expect(r1.items.find((i) => i.fileName === "bad.docx")?.detail).toBe("department missing");
    expect(r1.status).toBe("succeeded");

    const r2 = await runIngestion(db, conn, embedder);
    expect(r2.counts).toMatchObject({ unchanged: 1, created: 0 });

    await writeFile(path.join(dir, "a.docx"), await makeDocx([{ p: "部署: 営業 / 作成: 2024年 / 機密度: 社外秘" }, { h: "1. 概要" }, { p: "第2版" }]));
    const r3 = await runIngestion(db, conn, embedder);
    expect(r3.counts.updated).toBe(1);
    const content = await db.asService((q) => q.query<{ content: string }>("select content from public.document_chunks"));
    expect(content.rows.map((x) => x.content).join()).toContain("第2版");
    expect(content.rows.map((x) => x.content).join()).not.toContain("初版");

    await rm(path.join(dir, "a.docx"));
    const r4 = await runIngestion(db, conn, embedder);
    expect(r4.counts.deleted).toBe(1);
    const docs = await db.asService((q) => q.query<{ status: string; n: number }>(
      "select d.status, (select count(*)::int from public.document_chunks c where c.document_id = d.id) as n from public.documents d",
    ));
    expect(docs.rows).toEqual([{ status: "deleted", n: 0 }]);

    const runs = await db.asService((q) => q.query<{ status: string }>("select status from public.ingestion_runs order by started_at"));
    expect(runs.rows).toHaveLength(4);
    const logs = await db.asService((q) => q.query<{ action: string }>("select action from public.ingestion_log order by id"));
    expect(logs.rows.map((x) => x.action)).toEqual(["created", "rejected", "unchanged", "rejected", "updated", "rejected", "rejected", "deleted"]);
  });

  it("メタデータ不備になった既存文書は検索対象から外す", async () => {
    const conn = new LocalFolderConnector(dir);
    await writeFile(path.join(dir, "b.docx"), await makeDocx([{ p: "部署: IT / 機密度: 社外秘" }, { p: "本文" }]));
    await runIngestion(db, conn, embedder);
    await writeFile(path.join(dir, "b.docx"), await makeDocx([{ p: "部署: IT / 機密度: 未設定" }, { p: "本文" }]));
    const r = await runIngestion(db, conn, embedder);
    expect(r.items.find((i) => i.fileName === "b.docx")?.action).toBe("rejected");
    const d = await db.asService((q) => q.query<{ status: string }>("select status from public.documents where source_id = 'b.docx'"));
    expect(d.rows[0].status).toBe("deleted");
  });
});
