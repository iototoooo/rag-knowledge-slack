import { SearchApp } from "./_components/search-app";

export default function Home() {
  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-10 font-sans">
      <h1 className="text-2xl font-semibold">社内ナレッジ検索</h1>
      <p className="mt-1 text-sm text-zinc-600">閲覧権限のある社内資料だけを根拠に回答し、出典を表示します。</p>
      <SearchApp />
    </main>
  );
}
