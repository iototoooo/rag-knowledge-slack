import type { Confidentiality, Department } from "@/lib/domain";
import type { Database } from "@/lib/db/types";

/**
 * 管理処理 (service_role = RLS を回避する強い権限)。
 * 通常利用者の検索経路 (src/lib/rag, src/lib/slack) からは import しない (tests/separation.test.ts で検査)。
 * 呼び出し元は管理者の運用スクリプト・取り込みバッチ・連携フローに限定する。
 */
export async function grantDepartment(db: Database, userId: string, department: Department, maxConfidentiality: Confidentiality, grantedBy: string): Promise<void> {
  await db.asService((q) =>
    q.query(
      `insert into public.user_departments (user_id, department, max_confidentiality, granted_by)
       values ($1, $2, $3, $4)
       on conflict (user_id, department) do update set max_confidentiality = excluded.max_confidentiality,
         granted_by = excluded.granted_by, granted_at = now()`,
      [userId, department, maxConfidentiality, grantedBy],
    ),
  );
}

export async function revokeDepartment(db: Database, userId: string, department: Department): Promise<void> {
  await db.asService((q) => q.query("delete from public.user_departments where user_id = $1 and department = $2", [userId, department]));
}

export async function linkSlackUser(db: Database, teamId: string, slackUserId: string, userId: string): Promise<void> {
  await db.asService((q) =>
    q.query(
      `insert into public.slack_user_links (slack_team_id, slack_user_id, user_id) values ($1, $2, $3)
       on conflict (slack_team_id, slack_user_id) do update set user_id = excluded.user_id, linked_at = now(), revoked_at = null`,
      [teamId, slackUserId, userId],
    ),
  );
}

export async function revokeSlackLink(db: Database, teamId: string, slackUserId: string): Promise<void> {
  await db.asService((q) =>
    q.query("update public.slack_user_links set revoked_at = now() where slack_team_id = $1 and slack_user_id = $2", [teamId, slackUserId]),
  );
}

/** 文書の機密度・部署の変更 (即時に検索・回答対象へ反映される。キャッシュは持たない) */
export async function setDocumentClassification(
  db: Database,
  documentId: string,
  change: { confidentiality?: Confidentiality; department?: Department },
): Promise<void> {
  await db.asService((q) =>
    q.query(
      `update public.documents set confidentiality = coalesce($2, confidentiality),
         department = coalesce($3, department), updated_at = now() where id = $1`,
      [documentId, change.confidentiality ?? null, change.department ?? null],
    ),
  );
}
