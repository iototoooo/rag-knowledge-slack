"use client";

import { useEffect, useState, type FormEvent } from "react";

interface DevUser {
  key: string;
  label: string;
}
interface CitationView {
  ref: number;
  fileName: string;
  title: string;
  pages: string;
  sectionTitle: string | null;
}
interface AskResponse {
  status: "answered" | "no_result" | "no_answer" | "rejected" | "error";
  message: string | null;
  claims: { text: string; refs: number[] }[];
  citations: CitationView[];
}

type Session = { state: "loading" } | { state: "disabled" } | { state: "dev"; users: DevUser[]; current: string | null };
type Result = { state: "idle" } | { state: "loading" } | { state: "error"; message: string } | { state: "done"; data: AskResponse };

export function SearchApp() {
  const [session, setSession] = useState<Session>({ state: "loading" });
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<Result>({ state: "idle" });

  useEffect(() => {
    fetch("/api/dev/session", { cache: "no-store" })
      .then(async (r) => (r.ok ? setSession({ state: "dev", ...(await r.json()) }) : setSession({ state: "disabled" })))
      .catch(() => setSession({ state: "disabled" }));
  }, []);

  async function switchUser(key: string) {
    setResult({ state: "idle" });
    const r = await fetch("/api/dev/session", {
      method: key ? "POST" : "DELETE",
      headers: { "content-type": "application/json" },
      body: key ? JSON.stringify({ user: key }) : undefined,
    });
    if (r.ok && session.state === "dev") setSession({ ...session, current: (await r.json()).current });
  }

  async function ask(e: FormEvent) {
    e.preventDefault();
    if (!question.trim()) return;
    setResult({ state: "loading" });
    try {
      const r = await fetch("/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question }),
      });
      if (r.status === 401) return setResult({ state: "error", message: "ログインが必要です。" });
      const data = (await r.json()) as AskResponse;
      if (!Array.isArray(data.claims)) return setResult({ state: "error", message: "エラーが発生しました。時間をおいて再度お試しください。" });
      setResult({ state: "done", data });
    } catch {
      setResult({ state: "error", message: "通信エラーが発生しました。" });
    }
  }

  const loggedIn = session.state === "dev" && session.current !== null;

  return (
    <div className="mt-6 space-y-6">
      {session.state === "dev" && (
        <section className="rounded border border-amber-300 bg-amber-50 p-4 text-sm" aria-label="開発用の利用者切り替え">
          <label className="font-medium" htmlFor="dev-user">
            開発用の利用者切り替え (ローカル専用)
          </label>
          <select
            id="dev-user"
            className="mt-2 block w-full rounded border border-zinc-300 bg-white p-2"
            value={session.current ?? ""}
            onChange={(e) => switchUser(e.target.value)}
          >
            <option value="">(未ログイン)</option>
            {session.users.map((u) => (
              <option key={u.key} value={u.key}>
                {u.label}
              </option>
            ))}
          </select>
          <p className="mt-2 text-xs text-zinc-600">閲覧できる部署・機密度はデータベースの所属情報で決まります。</p>
        </section>
      )}
      {session.state === "disabled" && (
        <p className="rounded border border-zinc-300 p-4 text-sm">ログインが必要です (本番の認証は未設定のため検索できません)。</p>
      )}

      <form onSubmit={ask} className="space-y-3">
        <label htmlFor="question" className="block text-sm font-medium">
          質問
        </label>
        <textarea
          id="question"
          className="block h-24 w-full rounded border border-zinc-300 p-3"
          maxLength={500}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="例: 回線費用の削減効果は？"
        />
        <button
          type="submit"
          disabled={!loggedIn || result.state === "loading" || !question.trim()}
          className="rounded bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-40"
        >
          {result.state === "loading" ? "検索中…" : "検索・回答"}
        </button>
      </form>

      <section aria-live="polite">
        {result.state === "loading" && <p className="text-sm text-zinc-600">検索中です…</p>}
        {result.state === "error" && <p className="rounded border border-red-300 bg-red-50 p-4 text-sm text-red-800">{result.message}</p>}
        {result.state === "done" && <AnswerView data={result.data} />}
      </section>
    </div>
  );
}

function AnswerView({ data }: { data: AskResponse }) {
  if (data.status !== "answered") {
    const tone = data.status === "error" || data.status === "rejected" ? "border-red-300 bg-red-50 text-red-800" : "border-zinc-300 bg-zinc-50";
    return <p className={`rounded border p-4 text-sm ${tone}`}>{data.message}</p>;
  }
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-sm font-semibold">回答</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
          {data.claims.map((c, i) => (
            <li key={i}>
              {c.text} <span className="text-zinc-500">{c.refs.map((r) => `[${r}]`).join("")}</span>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h2 className="text-sm font-semibold">出典</h2>
        <ol className="mt-2 space-y-1 text-sm">
          {data.citations.map((c) => (
            <li key={c.ref}>
              [{c.ref}] {c.fileName} {c.pages}
              {c.sectionTitle ? ` 「${c.sectionTitle}」` : ""}
              <span className="text-zinc-500"> — {c.title}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
