import { grantDepartment } from "@/lib/admin/access";
import type { Confidentiality, Department } from "@/lib/domain";
import type { Database } from "@/lib/db/types";

export { linkSlackUser } from "@/lib/admin/access";

/** ローカル検証用の架空ユーザー (実在の個人情報は使わない) */
export async function seedUser(
  db: Database,
  user: { id: string; email: string; departments: { department: Department; maxConfidentiality?: Confidentiality }[] },
): Promise<void> {
  // auth.users はローカル shim のみ (本番は Supabase Auth が管理)
  await db.asService((q) => q.query("insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing", [user.id, user.email]));
  for (const d of user.departments) await grantDepartment(db, user.id, d.department, d.maxConfidentiality ?? 2, "local-seed");
}
