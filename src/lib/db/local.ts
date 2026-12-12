import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { verifyUserToken } from "@/lib/auth/user-token";
import type { Database, Queryable } from "./types";

/**
 * ローカル検証用 DB (PGlite = WASM 版 PostgreSQL)。Docker 不要・外部通信なし。
 * Supabase 互換の shim と本番と同じマイグレーション SQL を適用し、RLS を実際に効かせて検証する。
 */
export interface LocalDatabase extends Database {
  pg: PGlite;
  close(): Promise<void>;
}

const ROOT = process.cwd();

export async function applySqlFiles(pg: PGlite, root = ROOT): Promise<void> {
  await pg.exec(await readFile(path.join(root, "supabase/local/shim.sql"), "utf8"));
  const dir = path.join(root, "supabase/migrations");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    await pg.exec(await readFile(path.join(dir, file), "utf8"));
  }
}

export async function createLocalDatabase(opts: { jwtSecret: string; dataDir?: string }): Promise<LocalDatabase> {
  const pg = await PGlite.create({ dataDir: opts.dataDir, extensions: { vector } });
  const initialized = await pg.query<{ exists: boolean }>(
    "select exists (select 1 from pg_namespace where nspname = 'app') as exists",
  );
  if (!initialized.rows[0]?.exists) await applySqlFiles(pg);

  const wrap = (tx: Queryable): Queryable => ({
    query: async <T>(sql: string, params?: unknown[]) => {
      const r = await tx.query<T>(sql, params);
      return { rows: r.rows };
    },
  });

  return {
    pg,
    async asService(fn) {
      return pg.transaction(async (tx) => {
        await tx.exec("set local role service_role");
        return fn(wrap(tx));
      });
    },
    async asUser(token, fn) {
      // 署名・期限・aud を検証してから、sub だけを DB に渡す
      const { userId } = await verifyUserToken(token, opts.jwtSecret);
      return pg.transaction(async (tx) => {
        await tx.exec("set local role authenticated");
        await tx.query("select set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ sub: userId, role: "authenticated" }),
        ]);
        return fn(wrap(tx));
      });
    },
    close: () => pg.close(),
  };
}
