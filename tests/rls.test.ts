import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintUserToken } from "@/lib/auth/user-token";
import type { LocalDatabase } from "@/lib/db/local";
import { upsertDocument } from "@/lib/db/repository";
import type { Confidentiality, Department } from "@/lib/domain";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { seedUser } from "@/lib/local/seed";
import { searchAsUser } from "@/lib/rag/search";
import { newDb, uid } from "./helpers";

const embedder = new HashingEmbedder();
const DEPTS: Department[] = ["strategy", "operations", "it", "hr", "sales", "admin"];

let db: LocalDatabase;
let secret: string;
const users: Record<string, string> = {};

async function addDoc(dept: Department, conf: Confidentiality, title: string, body: string, status: "active" | "deleted" = "active") {
  const id = await db.asService((q) =>
    upsertDocument(q, {
      sourceSystem: "local", sourceId: `${dept}-${title}`, fileName: `${title}.pdf`, fileType: "pdf", title,
      department: dept, confidentiality: conf, createdYear: 2024, clientName: null,
      contentHash: "a".repeat(64), pageCount: 1, sourceModifiedAt: null,
      chunks: [{ chunkIndex: 0, sectionTitle: "本文", pageStart: 1, pageEnd: 1, content: body, embedding: embedder.embedOne(`${title}\n${body}`) }],
    }),
  );
  if (status === "deleted") await db.asService((q) => q.query("update public.documents set status = 'deleted' where id = $1", [id]));
  return id;
}

const token = (user: string) => mintUserToken(users[user], secret);
const asUser = async <T>(user: string, sql: string, params: unknown[] = []) =>
  db.asUser(await token(user), (q) => q.query<T>(sql, params));

beforeAll(async () => {
  ({ db, secret } = await newDb());
  // 6部署それぞれに 社外秘(2) の共通キーワード文書
  for (const d of DEPTS) await addDoc(d, 2, `${d}-報告書`, `共通キーワード 四半期レポート ${d} 部署の成果`);
  await addDoc("hr", 3, "hr-極秘人事評価", "極秘 人事評価 個別査定 四半期レポート");
  await addDoc("hr", 1, "hr-社内公開規程", "社内公開 就業規則 四半期レポート");
  await addDoc("it", 2, "it-削除済み", "削除済み 四半期レポート", "deleted");

  for (const d of DEPTS) {
    users[d] = uid();
    await seedUser(db, { id: users[d], email: `${d}@example.invalid`, departments: [{ department: d }] });
  }
  users.hrSecret = uid();
  await seedUser(db, { id: users.hrSecret, email: "hr-secret@example.invalid", departments: [{ department: "hr", maxConfidentiality: 3 }] });
  users.hrPublicOnly = uid();
  await seedUser(db, { id: users.hrPublicOnly, email: "hr-public@example.invalid", departments: [{ department: "hr", maxConfidentiality: 1 }] });
  users.multi = uid();
  await seedUser(db, { id: users.multi, email: "multi@example.invalid", departments: [{ department: "it" }, { department: "sales" }] });
  users.none = uid();
  await seedUser(db, { id: users.none, email: "none@example.invalid", departments: [] });
});

afterAll(async () => db?.close());

describe("6部署の RLS (documents / document_chunks / 検索関数)", () => {
  it.each(DEPTS)("%s 部署の利用者は自部署の有効文書だけが見える", async (dept) => {
    const docs = await asUser<{ department: string; title: string }>(dept, "select department, title from public.documents");
    expect(docs.rows.length).toBeGreaterThan(0);
    expect(docs.rows.every((r) => r.department === dept)).toBe(true);
    const chunks = await asUser<{ department: string }>(
      dept,
      "select d.department from public.document_chunks c join public.documents d on d.id = c.document_id",
    );
    expect(chunks.rows.every((r) => r.department === dept)).toBe(true);
    const { chunks: hits } = await searchAsUser(db, await token(dept), "共通キーワード 四半期レポート", embedder, { topK: 20, minSimilarity: -1 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.department === dept)).toBe(true);
  });

  it("人事部の利用者は IT 部の文書をどの経路でも取得できない", async () => {
    const t = await token("hr");
    const { chunks: hits } = await searchAsUser(db, t, "it-報告書 it 部署の成果", embedder, { topK: 20, minSimilarity: -1 });
    expect(hits.some((h) => h.department === "it")).toBe(false);
    const direct = await asUser("hr", "select * from public.documents where department = 'it'");
    expect(direct.rows).toHaveLength(0);
    const rawChunks = await asUser("hr", "select c.* from public.document_chunks c where c.content like '%it 部署%'");
    expect(rawChunks.rows).toHaveLength(0);
  });

  it("複数部署所属は所属部署の和集合のみ", async () => {
    const docs = await asUser<{ department: string }>("multi", "select distinct department from public.documents order by 1");
    expect(docs.rows.map((r) => r.department)).toEqual(["it", "sales"]);
  });

  it("所属なしの利用者は何も見えない", async () => {
    expect((await asUser("none", "select * from public.documents")).rows).toHaveLength(0);
    expect((await searchAsUser(db, await token("none"), "四半期レポート", embedder, { topK: 5, minSimilarity: -1 })).chunks).toEqual([]);
  });

  it("削除済み文書は同部署でも見えない", async () => {
    const r = await asUser<{ title: string }>("it", "select title from public.documents");
    expect(r.rows.map((x) => x.title)).not.toContain("it-削除済み");
  });
});

describe("機密度", () => {
  it("極秘(3)は部署が一致しても通常所属 (上限2) には見えない", async () => {
    const r = await asUser<{ title: string }>("hr", "select title from public.documents order by title");
    expect(r.rows.map((x) => x.title)).toEqual(["hr-報告書", "hr-社内公開規程"]);
  });
  it("極秘の明示付与 (上限3) があれば見える", async () => {
    const r = await asUser<{ title: string }>("hrSecret", "select title from public.documents");
    expect(r.rows.map((x) => x.title)).toContain("hr-極秘人事評価");
  });
  it("上限1の所属は社内公開のみ", async () => {
    const r = await asUser<{ title: string }>("hrPublicOnly", "select title from public.documents");
    expect(r.rows.map((x) => x.title)).toEqual(["hr-社内公開規程"]);
  });
});

describe("偽装・権限昇格の防止", () => {
  it("JWT に部署クレームを足しても権限は変わらない (sub のみ使用)", async () => {
    const forged = await new SignJWT({ role: "authenticated", department: "it", departments: DEPTS })
      .setProtectedHeader({ alg: "HS256" }).setSubject(users.hr).setIssuer("rag-knowledge-slack")
      .setAudience("authenticated").setIssuedAt().setExpirationTime("60s")
      .sign(new TextEncoder().encode(secret));
    const r = await db.asUser(forged, (q) => q.query<{ department: string }>("select distinct department from public.documents"));
    expect(r.rows.map((x) => x.department)).toEqual(["hr"]);
  });

  it("別の鍵で署名した JWT・期限切れ・role 不一致は拒否", async () => {
    const other = await mintUserToken(users.it, "x".repeat(64));
    await expect(db.asUser(other, async () => 1)).rejects.toThrow(/invalid token/);
    const expired = await new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" }).setSubject(users.it)
      .setIssuer("rag-knowledge-slack").setAudience("authenticated").setIssuedAt(1).setExpirationTime(2)
      .sign(new TextEncoder().encode(secret));
    await expect(db.asUser(expired, async () => 1)).rejects.toThrow(/invalid token/);
    const svc = await new SignJWT({ role: "service_role" }).setProtectedHeader({ alg: "HS256" }).setSubject(users.it)
      .setIssuer("rag-knowledge-slack").setAudience("authenticated").setIssuedAt().setExpirationTime("60s")
      .sign(new TextEncoder().encode(secret));
    await expect(db.asUser(svc, async () => 1)).rejects.toThrow(/invalid claims/);
    await expect(db.asUser("not-a-jwt", async () => 1)).rejects.toThrow(/invalid token/);
  });

  it("利用者は自分に部署を付与できない", async () => {
    await expect(
      asUser("hr", "insert into public.user_departments (user_id, department, max_confidentiality, granted_by) values ($1, 'it', 3, 'self')", [users.hr]),
    ).rejects.toThrow(/permission denied/);
    await expect(asUser("hr", "update public.user_departments set max_confidentiality = 3")).rejects.toThrow(/permission denied/);
  });

  it("他人の所属は見えない", async () => {
    const r = await asUser<{ user_id: string }>("hr", "select user_id from public.user_departments");
    expect(r.rows.map((x) => x.user_id)).toEqual([users.hr]);
  });
  // 注: 接続ロール (本番 authenticator / ローカル postgres) は SET ROLE で他ロールへ切替可能。
  //     よって「利用者に任意 SQL を実行させない (固定 SQL・RPC のみ)」ことが境界。docs/design.md 参照。

  it("Slack 連携表・監査ログ・取り込みログは利用者から参照/書込不可", async () => {
    for (const t of ["slack_user_links", "query_logs", "ingestion_log", "ingestion_runs"]) {
      await expect(asUser("hr", `select * from public.${t}`)).rejects.toThrow(/permission denied/);
    }
    await expect(
      asUser("hr", "insert into public.slack_user_links (slack_team_id, slack_user_id, user_id) values ('T123', 'U999', $1)", [users.hr]),
    ).rejects.toThrow(/permission denied/);
  });

  it("文書の追加・改ざんは利用者から不可", async () => {
    await expect(asUser("hr", "update public.documents set department = 'hr'")).rejects.toThrow(/permission denied/);
    await expect(asUser("hr", "delete from public.document_chunks")).rejects.toThrow(/permission denied/);
  });

  it("未認証 (sub なし) で検索関数を呼ぶとエラー", async () => {
    await expect(
      db.pg.transaction(async (tx) => {
        await tx.exec("set local role authenticated");
        return tx.query(`select * from public.match_document_chunks(array_fill(0.1, array[384])::extensions.vector, 5, 0)`);
      }),
    ).rejects.toThrow(/unauthenticated/);
  });

  it("anon ロールは検索関数も表も使えない", async () => {
    await expect(
      db.pg.transaction(async (tx) => {
        await tx.exec("set local role anon");
        return tx.query("select * from public.documents");
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it("検索関数の match_count 上限を超える要求は拒否", async () => {
    const vec = `[${embedder.embedOne("テスト").join(",")}]`;
    await expect(asUser("hr", "select * from public.match_document_chunks($1::extensions.vector, 1000, 0)", [vec])).rejects.toThrow(/match_count/);
  });

  it("service_role は RLS を回避する (= 利用者向け検索に使ってはならない根拠)", async () => {
    const r = await db.asService((q) => q.query<{ n: number }>("select count(distinct department)::int as n from public.documents"));
    expect(r.rows[0].n).toBe(6);
  });
});
