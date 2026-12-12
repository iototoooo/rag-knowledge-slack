import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "社内ナレッジ検索 (案件7)",
  description: "RAG ナレッジ検索 + Slack 連携ボット (ローカル開発版)",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="ja" className="h-full antialiased">
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
