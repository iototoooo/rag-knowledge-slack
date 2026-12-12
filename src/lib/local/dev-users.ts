import type { Department } from "@/lib/domain";

/**
 * ローカル開発専用の固定テスト利用者 (架空。実在の個人ではない)。
 * Web 画面の利用者切り替えはこの一覧の key だけを受け付け、権限は DB の所属 (user_departments) から決まる。
 * 部署名をリクエストで指定して権限を変える経路は存在しない。
 */
export interface DevWebUser {
  key: string;
  label: string;
  userId: string;
  departments: Department[];
}

export const DEV_WEB_USERS: readonly DevWebUser[] = [
  { key: "dev-strategy", label: "戦略部 テスト利用者", userId: "00000000-0000-4000-8000-000000000011", departments: ["strategy"] },
  { key: "dev-hr", label: "人事部 テスト利用者", userId: "00000000-0000-4000-8000-000000000012", departments: ["hr"] },
  { key: "dev-it", label: "IT部 テスト利用者", userId: "00000000-0000-4000-8000-000000000013", departments: ["it"] },
  { key: "dev-sales", label: "営業部 テスト利用者", userId: "00000000-0000-4000-8000-000000000014", departments: ["sales"] },
  { key: "dev-operations", label: "業務部 テスト利用者", userId: "00000000-0000-4000-8000-000000000015", departments: ["operations"] },
  { key: "dev-admin", label: "管理部 テスト利用者", userId: "00000000-0000-4000-8000-000000000016", departments: ["admin"] },
  // 横断検索 (教材 Q9) 確認用: 複数部署に所属する利用者
  { key: "dev-cross", label: "複数部署 (戦略・IT・営業) テスト利用者", userId: "00000000-0000-4000-8000-000000000017", departments: ["strategy", "it", "sales"] },
];

export function findDevWebUser(key: unknown): DevWebUser | null {
  return typeof key === "string" ? (DEV_WEB_USERS.find((u) => u.key === key) ?? null) : null;
}
