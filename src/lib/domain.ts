/** 6部署 (コードは DB の departments.code と一致させる) */
export const DEPARTMENTS = {
  strategy: "戦略",
  operations: "業務",
  it: "IT",
  hr: "人事",
  sales: "営業",
  admin: "管理",
} as const;

export type Department = keyof typeof DEPARTMENTS;

/** 機密度: 1=社内公開 / 2=社外秘 / 3=極秘 */
export type Confidentiality = 1 | 2 | 3;

export const CONFIDENTIALITY_LABELS: Record<Confidentiality, string> = {
  1: "社内公開",
  2: "社外秘",
  3: "極秘",
};

const DEPARTMENT_ALIASES: Record<string, Department> = {
  戦略: "strategy",
  戦略部: "strategy",
  業務: "operations",
  業務部: "operations",
  it: "it",
  it部: "it",
  人事: "hr",
  人事部: "hr",
  営業: "sales",
  営業部: "sales",
  管理: "admin",
  管理部: "admin",
};

const CONFIDENTIALITY_ALIASES: Record<string, Confidentiality> = {
  社内公開: 1,
  社内限: 1,
  社外秘: 2,
  極秘: 3,
  厳秘: 3,
};

export function isDepartment(value: string): value is Department {
  return Object.prototype.hasOwnProperty.call(DEPARTMENTS, value);
}

/** 部署表記 (日本語ラベル/コード) を正規化。不明な値は null (= 取り込み拒否) */
export function parseDepartment(raw: string): Department | null {
  const key = raw.normalize("NFKC").trim().toLowerCase();
  if (isDepartment(key)) return key;
  return DEPARTMENT_ALIASES[key] ?? null;
}

/** 機密度表記を正規化。不明な値は null (= 取り込み拒否。低い機密度に倒さない) */
export function parseConfidentiality(raw: string): Confidentiality | null {
  const key = raw.normalize("NFKC").trim();
  return CONFIDENTIALITY_ALIASES[key] ?? null;
}

/** 生成モデルが根拠なしと判断する際の出力語 (プロンプト内で使用) */
export const NO_ANSWER_TEXT = "該当情報なし";
/** 閲覧可能な文書から検索結果が1件も得られなかった場合 */
export const NO_RESULT_MESSAGE = "該当情報が見つかりませんでした。";
/** 関連しそうな文書はあったが、回答の根拠が確認できなかった場合 */
export const NO_EVIDENCE_MESSAGE = "該当情報なし: 閲覧可能な資料の中に、この質問に回答できる根拠が見つかりませんでした。";
