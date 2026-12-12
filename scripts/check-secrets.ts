/**
 * 秘密情報チェック: Git 管理対象 (追跡中 + 未追跡で無視されていないファイル) を走査し、
 * API キー・トークン・秘密鍵・実在しうるメールアドレスの混入を検出する。
 *   npm run secrets:check
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PATTERNS: [string, RegExp][] = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{10,}/],
  ["Slack token", /xox[abposr]-[A-Za-z0-9-]{10,}/],
  ["Slack signing secret (hex32 assigned)", /SLACK_SIGNING_SECRET\s*=\s*[0-9a-f]{32}/i],
  ["Supabase/JWT (long JWT)", /eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/],
  ["AWS access key", /AKIA[0-9A-Z]{16}/],
  ["Private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["Postgres URL with password", /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/],
  ["Email address", /[A-Za-z0-9._%+-]+@(?!example\.invalid\b|anthropic\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
];
const SKIP = [/^package-lock\.json$/, /\.(png|ico|jpg|pdf|docx|wasm)$/i];

const files = execSync("git ls-files --cached --others --exclude-standard", { encoding: "utf8" })
  .split("\n").map((f) => f.trim()).filter((f) => f && !SKIP.some((r) => r.test(f)));
const findings: string[] = [];
for (const f of files) {
  let text: string;
  try {
    text = readFileSync(f, "utf8");
  } catch {
    continue;
  }
  text.split("\n").forEach((line, i) => {
    for (const [name, re] of PATTERNS) if (re.test(line)) findings.push(`${f}:${i + 1} ${name}`);
  });
}
// 教材・ローカル生成物が Git 対象に入っていないこと
for (const f of files) if (/^(data|\.local)\//.test(f) || /^\.env(?!\.example$)/.test(f)) findings.push(`${f} must not be tracked`);

if (findings.length) {
  console.error(`秘密情報の疑い ${findings.length} 件:\n${findings.join("\n")}`);
  process.exit(1);
}
console.log(`秘密情報チェック OK (${files.length} ファイル)`);
