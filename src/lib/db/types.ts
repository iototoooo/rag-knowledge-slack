export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * DB 接続の権限コンテキスト。
 * - asUser: 検証済みJWTの sub を auth.uid() として authenticated ロールで実行 (RLS 適用)
 * - asService: service_role (RLS 回避)。取り込み・監査ログ書き込み・Slack連携解決専用。
 *   利用者向け検索・回答コンテキスト取得には使わないこと。
 *
 * ローカル: PGlite 実装 (src/lib/db/local.ts)
 * 本番予定: Supabase Postgres へ pg 接続し、トランザクション内で
 *           `set local role authenticated` + `set_config('request.jwt.claims', ...)` を行う
 *           (PostgREST と同じ方式)。リポジトリ層の SQL はそのまま使える。
 */
export interface Database {
  asService<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  asUser<T>(token: string, fn: (q: Queryable) => Promise<T>): Promise<T>;
}
