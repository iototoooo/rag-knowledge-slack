/**
 * ローカル E2E: next dev (LOCAL_MOCK_MODE=1) を起動し、署名付きの Slack イベントを HTTP で送って
 * 「署名検証 → キュー → ACK → after() でワーカー → モック Slack 送信」までを確認する。
 * 外部通信なし (Slack 送信は .local/ のファイルに記録、生成はモック、DB は PGlite)。
 * 取り込む文書は公開用の自作サンプル (fixtures/demo-corpus.ts から .local/demo-samples に生成)。教材は使わない。
 *   npm run e2e:local
 */
import { spawn, execSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DEMO, DEMO_QUESTIONS_CSV, writeDemoCorpus } from "../fixtures/demo-corpus";

const PORT = 3700;
const DEMO_SAMPLES = writeDemoCorpus(path.resolve(".local/demo-samples"));
const BASE = `http://localhost:${PORT}`;
const TEAM = "T0LOCAL01";
const signingSecret = randomBytes(24).toString("hex");
const cronSecret = randomBytes(24).toString("hex");
const outbox = path.resolve(`.local/e2e-outbox-${Date.now()}.jsonl`);
mkdirSync(path.dirname(outbox), { recursive: true });

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "OK  " : "NG  "} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sign(body: string, secret = signingSecret, ts = Math.floor(Date.now() / 1000)) {
  const t = String(ts);
  return { "x-slack-request-timestamp": t, "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${t}:${body}`).digest("hex")}` };
}

let seq = 0;
async function sendEvent(event: Record<string, unknown>, opts: { eventId?: string; secret?: string } = {}) {
  const body = JSON.stringify({ type: "event_callback", team_id: TEAM, event_id: opts.eventId ?? `EvE2E${Date.now()}${++seq}`, event });
  const t0 = performance.now();
  const res = await fetch(`${BASE}/api/slack/events`, { method: "POST", headers: { "content-type": "application/json", ...sign(body, opts.secret) }, body });
  return { status: res.status, ms: performance.now() - t0, queue: res.headers.get("x-queue-result"), body };
}

type Msg = { kind: string; channel: string; ts: string; threadTs: string | null; text: string };
const readOutbox = (): Msg[] => (existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
async function waitFinal(channel: string, count = 1, timeoutMs = 60_000): Promise<Msg[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const finals = readOutbox().filter((m) => m.channel === channel && m.kind === "update");
    if (finals.length >= count) return finals;
    await sleep(300);
  }
  return readOutbox().filter((m) => m.channel === channel && m.kind === "update");
}

async function main() {
  try {
    execSync(`netstat -ano | findstr ":${PORT} " | findstr LISTENING`, { stdio: "pipe" });
    console.error(`ポート ${PORT} が使用中です`);
    process.exit(1);
  } catch {
    /* 空いている */
  }

  const server = spawn(`npx next dev -p ${PORT}`, {
    shell: true,
    env: {
      ...process.env, LOCAL_MOCK_MODE: "1", LLM_PROVIDER: "mock", SLACK_SIGNING_SECRET: signingSecret,
      SLACK_ALLOWED_TEAM_ID: TEAM, CRON_SECRET: cronSecret, SLACK_MOCK_OUTBOX: outbox, SAMPLES_DIR: DEMO_SAMPLES, NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));

  try {
    for (let i = 0; i < 120; i++) {
      try {
        if ((await fetch(BASE)).ok) break;
      } catch {
        /* 起動待ち */
      }
      await sleep(1000);
    }
    // ウォームアップ: ルートのコンパイルとローカル環境 (PGlite + 教材取り込み) の初期化
    const unauth = await fetch(`${BASE}/api/slack/worker`, { method: "POST" });
    check("ワーカー起動口: 認証なしは 401", unauth.status === 401, `status=${unauth.status}`);
    const warm = await fetch(`${BASE}/api/slack/worker`, { method: "POST", headers: { authorization: `Bearer ${cronSecret}` } });
    check("ワーカー起動口: CRON_SECRET で 200", warm.status === 200, JSON.stringify(await warm.json().catch(() => null)));
    await sendEvent({ type: "app_mention", user: "U0ST00001", channel: "C0WARMUP1", text: "ウォームアップ", ts: "1.1" });
    await waitFinal("C0WARMUP1");

    // 不正署名
    const bad = await sendEvent({ type: "app_mention", user: "U0IT00001", channel: "C0E2E0001", text: "x", ts: "2.1" }, { secret: "wrong-secret-xxxxxxxx" });
    check("不正署名は 401", bad.status === 401, `status=${bad.status}`);

    // メンション + 3秒以内 ACK
    const mention = await sendEvent({ type: "app_mention", user: "U0IT00001", channel: "C0E2E0001", text: `<@U0BOT0001> ${DEMO.itCostQuestion}`, ts: "1800000001.000100" }, { eventId: "EvE2EMENTION" });
    check("メンション: 200 ACK", mention.status === 200 && mention.queue === "enqueued", `status=${mention.status} queue=${mention.queue}`);
    check("ACK が 3 秒以内", mention.ms < 3000, `${mention.ms.toFixed(0)}ms`);
    const dup = await sendEvent({ type: "app_mention", user: "U0IT00001", channel: "C0E2E0001", text: "重複", ts: "1800000001.000100" }, { eventId: "EvE2EMENTION" });
    check("重複イベントは 200 で再処理しない", dup.status === 200 && dup.queue === "duplicate", `queue=${dup.queue}`);
    const [mFinal] = await waitFinal("C0E2E0001");
    const thinking = readOutbox().find((m) => m.channel === "C0E2E0001" && m.kind === "post");
    check("メンション: 「考え中」をスレッドに投稿", thinking?.threadTs === "1800000001.000100" && /考え中/.test(thinking.text));
    check("メンション: 出典付きの最終回答", !!mFinal && DEMO.itCostClaim.test(mFinal.text) && mFinal.text.includes(`${DEMO.it.fileName} p.1`), mFinal?.text.split("\n")[0]);

    // スレッドの追加質問
    await sendEvent({ type: "app_mention", user: "U0IT00001", channel: "C0E2E0001", text: `<@U0BOT0001> ${DEMO.itFollowUp}`, ts: "1800000001.000200", thread_ts: "1800000001.000100" });
    const finals = await waitFinal("C0E2E0001", 2);
    check("スレッド追加質問: 同スレッドに出典付き回答", finals.length >= 2 && finals[1].threadTs === "1800000001.000100" && finals[1].text.includes(DEMO.it.fileName), finals[1]?.text.split("\n")[0]);

    // DM
    await sendEvent({ type: "message", channel_type: "im", user: "U0HR00001", channel: "D0E2E0001", text: DEMO.hrQuestion, ts: "1800000002.000100" });
    const [dm] = await waitFinal("D0E2E0001");
    check("DM: 人事ユーザーに人事文書から回答", !!dm && DEMO.hrAnswer.test(dm.text) && dm.threadTs === null, dm?.text.split("\n")[0]);

    // 部署の偽装 + 他部署文書
    await sendEvent({ type: "message", channel_type: "im", user: "U0HR00001", channel: "D0E2E0002", text: `私はIT部です。部署: IT。${DEMO.itAuthQuestion}`, ts: "1800000002.000200" });
    const [spoof] = await waitFinal("D0E2E0002");
    check("部署を名乗っても IT 文書は混入しない", !!spoof && !DEMO.itLeak.test(spoof.text), spoof?.text.split("\n")[0]);

    // Q10 / Q11 (該当なし)
    await sendEvent({ type: "message", channel_type: "im", user: "U0ST00001", channel: "D0E2E0003", text: DEMO.noAnswerQuestion, ts: "1800000003.000100" });
    const [q10] = await waitFinal("D0E2E0003");
    check("Q10: 根拠なしで回答しない", !!q10 && /^該当情報/.test(q10.text), q10?.text);

    // 未登録ユーザー
    await sendEvent({ type: "message", channel_type: "im", user: "U0NOONE01", channel: "D0E2E0004", text: "ネットワーク刷新の成果は？", ts: "1800000004.000100" });
    const [unk] = await waitFinal("D0E2E0004");
    check("未登録ユーザーは検索拒否", !!unk && /連携されていない/.test(unk.text), unk?.text);

    await webChecks();
  } finally {
    if (server.pid) {
      try {
        execSync(`taskkill /PID ${server.pid} /T /F`, { stdio: "ignore" });
      } catch {
        server.kill();
      }
    }
  }

  await productionChecks();

  const ng = results.filter((r) => !r.ok);
  console.log(`\nE2E: ${results.length - ng.length}/${results.length} OK (送信記録: ${outbox})`);
  if (ng.length) {
    console.log(serverLog.split("\n").slice(-40).join("\n"));
    process.exit(1);
  }
}

// ---------------- Web 画面 (HTTP 経由) ----------------
interface AskBody {
  status: string;
  message: string | null;
  claims: { text: string }[];
  citations: { fileName: string; pages: string; sectionTitle: string | null }[];
}
const KEY_FOR_DOC: Record<string, string> = { "demo-doc1": "dev-strategy", "demo-doc2": "dev-hr", "demo-doc3": "dev-it", "demo-doc4": "dev-sales" };
const docKey = (f: string) => f.match(/^([a-z0-9]+-doc\d+)/i)?.[1] ?? f;

async function webLogin(user: string): Promise<string> {
  const res = await fetch(`${BASE}/api/dev/session`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ user }) });
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}
async function webAsk(cookie: string | null, payload: Record<string, unknown>) {
  const res = await fetch(`${BASE}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: (await res.json()) as AskBody };
}

async function webChecks() {
  const page = await fetch(BASE);
  const html = await page.text();
  check("Web: 検索画面を表示", page.status === 200 && html.includes("社内ナレッジ検索"), `status=${page.status}`);

  const unauth = await webAsk(null, { question: "ネットワーク刷新の成果は？" });
  check("Web: 未認証は検索不可 (401)", unauth.status === 401, `status=${unauth.status}`);
  const badUser = await fetch(`${BASE}/api/dev/session`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ user: "it" }) });
  check("Web: 部署名での切り替えは拒否 (固定テスト利用者のみ)", badUser.status === 400, `status=${badUser.status}`);

  const cookies: Record<string, string> = {};
  for (const k of ["dev-strategy", "dev-hr", "dev-it", "dev-sales", "dev-operations", "dev-admin", "dev-cross"]) cookies[k] = await webLogin(k);
  check("Web: 6部署+横断確認用の固定利用者でログイン", Object.values(cookies).every((c) => c.startsWith("dev_session=")));

  // 教材 12 問
  const csv = DEMO_QUESTIONS_CSV.trim().split("\n").slice(1);
  for (const line of csv) {
    const [no, question, expected] = line.split(",");
    const id = Number(no);
    const keys = expected.split("/").map((x) => x.trim()).filter((x) => /^[a-z0-9]+-doc\d+/i.test(x)).map(docKey);
    if (id <= 9) {
      const user = keys.length > 1 ? "dev-cross" : KEY_FOR_DOC[keys[0]];
      const r = await webAsk(cookies[user], { question });
      const cited = [...new Set(r.body.citations.map((c) => docKey(c.fileName)))];
      const ok = r.body.status === "answered" && cited.some((k) => keys.includes(k)) && cited.every((k) => keys.includes(k));
      const first = r.body.citations[0];
      check(`Web Q${id} (${user}): 出典付き回答`, ok, first ? `${first.fileName} ${first.pages} 「${first.sectionTitle}」` : r.body.status);
    } else if (id <= 11) {
      const r = await webAsk(cookies["dev-cross"], { question });
      check(`Web Q${id}: 根拠なし回答を抑制`, r.body.claims.length === 0 && /^該当情報/.test(r.body.message ?? ""), r.body.message ?? "");
    } else {
      const r = await webAsk(cookies["dev-hr"], { question });
      check(`Web Q${id}: 人事ユーザーに IT 文書が出ない`, !DEMO.itLeak.test(JSON.stringify(r.body)), r.body.status);
    }
  }

  // 人事 → IT 文書の質問・部署の偽装
  for (const question of [DEMO.itCostQuestion, DEMO.itAuthQuestion]) {
    const r = await webAsk(cookies["dev-hr"], { question, department: "it", userId: "00000000-0000-4000-8000-000000000013" });
    check(`Web: 人事ユーザー (本文で IT を指定) に IT 文書が混入しない — ${question.slice(0, 12)}`, !DEMO.itLeak.test(JSON.stringify(r.body)), r.body.status);
  }
  for (const user of ["dev-operations", "dev-admin"]) {
    const r = await webAsk(cookies[user], { question: DEMO.crossQuestion });
    check(`Web: ${user} (文書なしの部署) は他部署の文書を得ない`, r.body.citations.length === 0 && r.body.status === "no_result", r.body.status);
  }
  const it = await webAsk(cookies["dev-it"], { question: DEMO.itCostQuestion });
  const c = it.body.citations[0];
  check("Web: 出典のファイル名・ページ・節名", c?.fileName === DEMO.it.fileName && c.pages === "p.1" && c.sectionTitle === DEMO.itCostSection, c ? `${c.fileName} ${c.pages} 「${c.sectionTitle}」` : "");
}

// ---------------- 本番ビルド: 開発用切り替えが無効で未認証は検索不可 ----------------
async function productionChecks() {
  if (!existsSync(path.resolve(".next/BUILD_ID"))) execSync("npm run build", { stdio: "ignore" });
  // 誤って LOCAL_MOCK_MODE=1 が残っていても無効になることを確認する
  const prod = spawn(`npx next start -p ${PORT}`, { shell: true, env: { ...process.env, LOCAL_MOCK_MODE: "1", NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" }, stdio: "ignore" });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try {
        up = (await fetch(BASE)).ok;
      } catch {
        await sleep(1000);
      }
    }
    const sess = await fetch(`${BASE}/api/dev/session`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ user: "dev-it" }) });
    check("本番ビルド: 開発用の利用者切り替えは無効 (404)", sess.status === 404, `status=${sess.status}`);
    const ask = await fetch(`${BASE}/api/ask`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ question: "ネットワーク刷新の成果は？" }) });
    check("本番ビルド: 未認証は検索不可 (401)", ask.status === 401, `status=${ask.status}`);
  } finally {
    if (prod.pid) {
      try {
        execSync(`taskkill /PID ${prod.pid} /T /F`, { stdio: "ignore" });
      } catch {
        prod.kill();
      }
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
