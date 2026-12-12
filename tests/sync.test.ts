import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintUserToken } from "@/lib/auth/user-token";
import type { LocalDatabase } from "@/lib/db/local";
import { IngestionAlreadyRunningError, startIngestionRun } from "@/lib/db/repository";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { runIngestion } from "@/lib/ingest/run";
import { driveItemToChange, SharePointDeltaConnector, type SharePointTransport } from "@/lib/ingest/sharepoint";
import { seedUser } from "@/lib/local/seed";
import { searchAsUser } from "@/lib/rag/search";
import { makeDocx, newDb, uid } from "./helpers";

const embedder = new HashingEmbedder();
const noSleep = { sleep: async () => undefined };

/**
 * Graph の driveItem delta を模した偽 transport (外部接続なし)。
 * 変更はトークン (連番) 以降のものだけを返し、ページ分割 (nextLink) も再現する。
 */
class FakeSharePoint implements SharePointTransport {
  private log: { seq: number; item: Record<string, unknown> }[] = [];
  private seq = 0;
  files = new Map<string, Uint8Array>();
  downloadFailures = new Map<string, number>();
  pageSize = 2;
  listCalls: (string | null)[] = [];

  put(id: string, name: string, data: Uint8Array, fields: Record<string, string>) {
    this.files.set(id, data);
    this.log.push({ seq: ++this.seq, item: { id, name, file: {}, lastModifiedDateTime: new Date().toISOString(), listItem: { fields } } });
  }
  remove(id: string) {
    this.files.delete(id);
    this.log.push({ seq: ++this.seq, item: { id, deleted: { state: "deleted" } } });
  }
  raw(item: Record<string, unknown>) {
    this.log.push({ seq: ++this.seq, item });
  }

  async getDeltaPage(cursor: string | null) {
    this.listCalls.push(cursor);
    const [since, offset] = cursor?.startsWith("next:") ? cursor.slice(5).split(":").map(Number) : [cursor ? Number(cursor.slice(6)) : 0, 0];
    const pending = this.log.filter((e) => e.seq > since);
    const page = pending.slice(offset, offset + this.pageSize).map((e) => e.item);
    const more = offset + this.pageSize < pending.length;
    return more
      ? { value: page, "@odata.nextLink": `next:${since}:${offset + this.pageSize}` }
      : { value: page, "@odata.deltaLink": `delta:${this.seq}` };
  }
  async download(id: string) {
    const f = this.downloadFailures.get(id) ?? 0;
    if (f > 0) {
      this.downloadFailures.set(id, f - 1);
      throw new Error(`transient download error ${id}`);
    }
    const d = this.files.get(id);
    if (!d) throw new Error("not found");
    return d;
  }
}

const doc = (dept: string, body: string) => makeDocx([{ p: `部署: ${dept} / 作成: 2025年 / 機密度: 社外秘` }, { h: "1. 概要" }, { p: body }]);
const cols = (Department: string, Confidentiality = "社外秘") => ({ Department, Confidentiality, CreatedYear: "2025", Client: "テスト社" });

let db: LocalDatabase;
let secret: string;
const sp = new FakeSharePoint();
const connector = new SharePointDeltaConnector(sp);
const itUser = uid();
const run = () => runIngestion(db, connector, embedder, noSleep);
const visibleTitles = async () => {
  const t = await mintUserToken(itUser, secret);
  return (await searchAsUser(db, t, "量子暗号 移行計画 サーバー更改", embedder, { topK: 20, minSimilarity: -1 })).chunks.map((c) => c.fileName);
};

beforeAll(async () => {
  ({ db, secret } = await newDb());
  await seedUser(db, { id: itUser, email: "it@example.invalid", departments: [{ department: "it" }] });
});
afterAll(async () => db?.close());

describe("SharePoint 差分同期 (偽 transport でローカル検証)", () => {
  it("初回: ページングを辿って新規ファイルを検出し、delta token を保存する", async () => {
    sp.put("item-a", "量子暗号.docx", await doc("IT", "量子暗号の移行計画"), cols("IT"));
    sp.put("item-b", "サーバー更改.docx", await doc("IT", "サーバー更改の手順"), cols("IT"));
    sp.put("item-c", "提案.pptx", new Uint8Array([1]), cols("IT")); // Phase 2 の形式は無視
    sp.raw({ id: "folder-1", name: "フォルダ", folder: {} });
    const r = await run();
    expect(r.status).toBe("succeeded");
    expect(r.counts).toMatchObject({ created: 2 });
    expect(sp.listCalls).toEqual([null, "next:0:2"]);
    const token = await db.asService((q) => q.query<{ delta_token: string }>("select delta_token from public.ingestion_runs order by started_at desc limit 1"));
    expect(token.rows[0].delta_token).toBe("delta:4");
    expect(await visibleTitles()).toEqual(expect.arrayContaining(["量子暗号.docx", "サーバー更改.docx"]));
  });

  it("差分なしの再実行は何もしない (前回 token から取得)", async () => {
    sp.listCalls = [];
    const r = await run();
    expect(r.items).toEqual([]);
    expect(sp.listCalls).toEqual(["delta:4"]);
  });

  it("更新ファイルを再取り込みし、同じ内容の再通知は unchanged", async () => {
    sp.put("item-a", "量子暗号.docx", await doc("IT", "量子暗号の移行計画 第2版"), cols("IT"));
    sp.put("item-b", "サーバー更改.docx", sp.files.get("item-b")!, cols("IT"));
    const r = await run();
    expect(r.counts).toMatchObject({ updated: 1, unchanged: 1 });
    const c = await db.asService((q) => q.query<{ content: string }>(
      "select c.content from public.document_chunks c join public.documents d on d.id = c.document_id where d.source_id = 'item-a'"));
    expect(c.rows.map((x) => x.content).join()).toContain("第2版");
  });

  it("権限変更 (SharePoint 列の機密度・部署) を再埋め込みなしで反映し、検索から外れる", async () => {
    const before = await db.asService((q) => q.query<{ id: string }>("select c.id from public.document_chunks c join public.documents d on d.id = c.document_id where d.source_id = 'item-b'"));
    sp.put("item-b", "サーバー更改.docx", sp.files.get("item-b")!, cols("IT", "極秘"));
    const r = await run();
    expect(r.counts.metadata_updated).toBe(1);
    expect(await visibleTitles()).not.toContain("サーバー更改.docx");
    const after = await db.asService((q) => q.query<{ id: string }>("select c.id from public.document_chunks c join public.documents d on d.id = c.document_id where d.source_id = 'item-b'"));
    expect(after.rows).toEqual(before.rows); // チャンクは作り直していない

    sp.put("item-b", "サーバー更改.docx", sp.files.get("item-b")!, cols("人事"));
    await run();
    expect(await visibleTitles()).not.toContain("サーバー更改.docx");
    sp.put("item-b", "サーバー更改.docx", sp.files.get("item-b")!, cols("IT"));
    await run();
    expect(await visibleTitles()).toContain("サーバー更改.docx");
  });

  it("列の機密度が不正な値になった文書は検索から外す (fail closed)", async () => {
    sp.put("item-b", "サーバー更改.docx", sp.files.get("item-b")!, cols("IT", "未設定"));
    const r = await run();
    expect(r.items[0]).toMatchObject({ action: "rejected" });
    expect(await visibleTitles()).not.toContain("サーバー更改.docx");
    sp.put("item-b", "サーバー更改.docx", await doc("IT", "サーバー更改の手順 改"), cols("IT"));
    await run();
  });

  it("削除された文書は検索対象から除外する", async () => {
    sp.remove("item-a");
    const r = await run();
    expect(r.counts.deleted).toBe(1);
    expect(await visibleTitles()).not.toContain("量子暗号.docx");
  });

  it("一時的なダウンロード失敗は再試行で回復する", async () => {
    sp.put("item-d", "障害対応.docx", await doc("IT", "障害対応の手順"), cols("IT"));
    sp.downloadFailures.set("item-d", 2);
    const r = await run();
    expect(r.counts.created).toBe(1);
  });

  it("失敗が残った場合は token を進めない (failed/partial)。次回の実行で同じ差分を再取得して回復する", async () => {
    sp.put("item-e", "移行報告.docx", await doc("IT", "移行報告の本文"), cols("IT"));
    sp.downloadFailures.set("item-e", 10);
    const r1 = await run();
    expect(r1.status).toBe("failed"); // 成功した処理がなく失敗のみ
    expect(r1.counts.failed).toBe(1);
    const tokens = await db.asService((q) => q.query<{ status: string; delta_token: string }>(
      "select status, delta_token from public.ingestion_runs order by started_at desc limit 2"));
    expect(tokens.rows[0].delta_token).toBe(tokens.rows[1].delta_token);

    sp.downloadFailures.set("item-e", 0);
    const r2 = await run();
    expect(r2.status).toBe("succeeded");
    expect(r2.counts.created).toBe(1);
  });

  it("途中停止した run は heartbeat 途絶で aborted とし、再開時は token を進めずに処理する (二重取り込みなし)", async () => {
    // 停止を再現: running のまま残った run を作る
    await db.asService((q) => q.query("insert into public.ingestion_runs (source, status, heartbeat_at) values ('sharepoint', 'running', now() - interval '2 hours')"));
    sp.put("item-f", "再開テスト.docx", await doc("IT", "再開テストの本文"), cols("IT"));
    const r = await run();
    expect(r.abortedRuns).toBe(1);
    expect(r.counts.created).toBe(1);
    const again = await run();
    expect(again.items).toEqual([]);
    const n = await db.asService((q) => q.query<{ n: number }>("select count(*)::int n from public.documents where source_id = 'item-f'"));
    expect(n.rows[0].n).toBe(1);
  });

  it("同一ソースの同時実行は拒否する", async () => {
    await db.asService((q) => q.query("insert into public.ingestion_runs (source, status) values ('sharepoint', 'running')"));
    await expect(run()).rejects.toBeInstanceOf(IngestionAlreadyRunningError);
    await expect(db.asService((q) => startIngestionRun(q, "sharepoint"))).rejects.toBeInstanceOf(IngestionAlreadyRunningError);
    await db.asService((q) => q.query("update public.ingestion_runs set status = 'aborted' where status = 'running'"));
  });

  it("同じ一覧内に同じ item が重複しても1回だけ取り込む", async () => {
    sp.put("item-g", "重複.docx", await doc("IT", "重複テスト"), cols("IT"));
    sp.put("item-g", "重複.docx", sp.files.get("item-g")!, cols("IT"));
    const r = await run();
    expect(r.counts).toMatchObject({ created: 1, skipped_duplicate: 1 });
  });

  it("driveItem の変換: 列のメタデータを hints に、不正な item は無視", () => {
    const c = driveItemToChange({ id: "x", name: "a.pdf", file: {}, listItem: { fields: { Department: "営業", Confidentiality: "極秘", CreatedYear: 2024 } } }, sp);
    expect(c?.hints).toMatchObject({ department: "営業", confidentiality: "極秘", createdYear: "2024" });
    expect(driveItemToChange({ name: "no-id" }, sp)).toBeNull();
    expect(driveItemToChange({ id: "y", name: "a.xlsx", file: {} }, sp)).toBeNull();
  });
});
