import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HashingEmbedder } from "@/lib/embedding/embedder";
import { chunkBlocks, PREAMBLE_SECTION, splitLongText } from "@/lib/ingest/chunker";
import { detectFileType, extractDocument, looksLikeHeading, UnsupportedFileError } from "@/lib/ingest/extract";
import { extractMetadata, parseHeaderLine } from "@/lib/ingest/metadata";
import { normalizeText } from "@/lib/ingest/normalize";
import { prepareDocument } from "@/lib/ingest/pipeline";
import type { TextBlock } from "@/lib/ingest/types";
import { DEMO_DOCS } from "../fixtures/demo-corpus";
import { DEMO_DIR, hasMaterial, makeDocx, MATERIAL_DIR } from "./helpers";

const embedder = new HashingEmbedder();

describe("テキスト正規化・見出し推定", () => {
  it("PDF の康熙部首などを NFKC で通常の漢字に戻す", () => {
    expect(normalizeText("⾏程 ⽅針")).toBe("行程 方針");
  });

  it("番号付き見出しを検出し、数値で始まる本文は見出しにしない", () => {
    expect(looksLikeHeading("1. 背景")).toBe(true);
    expect(looksLikeHeading("4. 数値目標")).toBe(true);
    expect(looksLikeHeading("2.1 詳細")).toBe(true);
    expect(looksLikeHeading("第3章 結論")).toBe(true);
    expect(looksLikeHeading("3.5億円の削減効果")).toBe(false);
    expect(looksLikeHeading("12ヶ月で実施")).toBe(false);
    expect(looksLikeHeading("1. これは句点で終わる本文です。")).toBe(false);
  });

  it("対象外の形式 (pptx / doc / 画像) は拒否する", () => {
    expect(() => detectFileType("a.pptx")).toThrow(UnsupportedFileError);
    expect(() => detectFileType("a.doc")).toThrow(UnsupportedFileError);
    expect(() => detectFileType("a.png")).toThrow(UnsupportedFileError);
    expect(detectFileType("A.PDF")).toBe("pdf");
  });
});

describe("PDF 取り込み (公開用の自作サンプル 4 文書)", () => {
  const files = DEMO_DOCS.map((d) => [d.fileName, d.department, d.createdYear, d.clientName] as const);

  it.each(files)("%s: メタデータ・節・ページを抽出する", async (file, dept, year, client) => {
    const data = new Uint8Array(await readFile(path.join(DEMO_DIR, file)));
    const r = await prepareDocument({ fileName: file, data, embedder });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.doc.fileType).toBe("pdf");
    expect(r.doc.pageCount).toBe(1);
    expect(r.doc.metadata).toMatchObject({ department: dept, confidentiality: 2, createdYear: year, clientName: client });
    expect(r.doc.metadata.title).toContain("概要版");
    const sections = r.doc.chunks.map((c) => c.sectionTitle);
    expect(sections[0]).toBe(PREAMBLE_SECTION);
    expect(sections.slice(1).every((s) => /^\d\. /.test(s))).toBe(true);
    expect(r.doc.chunks).toHaveLength(6);
    expect(r.doc.chunks.every((c) => c.pageStart === 1 && c.pageEnd === 1)).toBe(true);
    expect(r.doc.chunks.every((c) => c.embedding.length === 384)).toBe(true);
    expect(r.doc.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("PDF 抽出本文が元の本文を欠落なく含む (数値・固有名詞)。康熙部首は通常の漢字に戻す", async () => {
    for (const d of DEMO_DOCS) {
      const data = new Uint8Array(await readFile(path.join(DEMO_DIR, d.fileName)));
      const r = await prepareDocument({ fileName: d.fileName, data, embedder });
      if (!r.ok) throw new Error(r.reason);
      const all = r.doc.chunks.map((c) => c.content).join("").normalize("NFKC").replace(/\s/g, "");
      expect(all).not.toMatch(/[\u2F00-\u2FDF]/);
      for (const line of d.lines.slice(3)) if (!/^\d\. /.test(line)) expect(all, d.fileName).toContain(line.normalize("NFKC").replace(/\s/g, ""));
    }
  });
});

describe.skipIf(!hasMaterial)("PDF 取り込み (教材・ローカルのみ)", () => {
  // 教材の内容はテストに書かない。PDF の抽出結果を、教材に同梱の Markdown 版のヘッダ行と照合する
  const pdfs = hasMaterial ? readdirSync(MATERIAL_DIR).filter((f) => f.endsWith(".pdf")) : [];

  it("すべての PDF が取り込め、部署・機密度・作成年・客先が Markdown 版のヘッダ行と一致する", async () => {
    expect(pdfs.length).toBeGreaterThan(0);
    for (const file of pdfs) {
      const r = await prepareDocument({ fileName: file, data: new Uint8Array(await readFile(path.join(MATERIAL_DIR, file))), embedder });
      if (!r.ok) throw new Error(`${file}: ${r.reason}`);
      expect(r.doc.chunks.length, file).toBeGreaterThan(1);
      expect(r.doc.chunks.every((c) => c.pageStart !== null && c.pageStart >= 1 && c.pageStart <= r.doc.pageCount!), file).toBe(true);
      const md = await readFile(path.join(MATERIAL_DIR, file.replace(/\.pdf$/, ".md")), "utf8").catch(() => null);
      if (!md) continue;
      const header = md.split("\n").map((l) => parseHeaderLine(l.replace(/\*/g, "").trim())).find(Boolean)!;
      expect(r.doc.metadata.clientName, file).toBe(header["客先"]);
      expect(r.doc.metadata.createdYear, file).toBe(Number.parseInt(header["作成"], 10));
    }
  });
});

describe("Word 取り込み", () => {
  it("見出し単位で分割し、見出し前の本文も失わない", async () => {
    const data = await makeDocx([
      { h: "テスト提案書", level: 1 },
      { p: "部署: 営業 / 客先: テスト社 / 作成: 2025年 / 機密度: 極秘" },
      { p: "冒頭の説明文です。" },
      { h: "1. 背景" },
      { p: "背景の本文。" },
      { h: "2. 施策" },
      { p: "施策Aを実施する。" },
      { p: "施策Bを実施する。" },
    ]);
    const r = await prepareDocument({ fileName: "test.docx", data, embedder });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.doc.fileType).toBe("docx");
    expect(r.doc.pageCount).toBeNull();
    expect(r.doc.metadata).toEqual({ title: "テスト提案書", department: "sales", confidentiality: 3, createdYear: 2025, clientName: "テスト社" });
    expect(r.doc.chunks.map((c) => c.sectionTitle)).toEqual(["テスト提案書", "1. 背景", "2. 施策"]);
    expect(r.doc.chunks[0].content).toContain("冒頭の説明文です。");
    expect(r.doc.chunks[2].content).toBe("施策Aを実施する。\n施策Bを実施する。");
    expect(r.doc.chunks.every((c) => c.pageStart === null)).toBe(true);
  });

  it("見出しのない Word でも本文を失わない", async () => {
    const data = await makeDocx([{ p: "部署: IT / 作成: 2024年 / 機密度: 社外秘" }, { p: "見出しのない本文1。" }, { p: "見出しのない本文2。" }]);
    const extracted = await extractDocument("plain.docx", data);
    const meta = extractMetadata(extracted, "plain.docx");
    expect(meta.ok).toBe(true);
    const chunks = chunkBlocks(extracted.blocks, "plain");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].sectionTitle).toBe("plain");
    expect(chunks[0].content).toContain("見出しのない本文1。");
    expect(chunks[0].content).toContain("見出しのない本文2。");
  });

  it("部署や機密度が不明な文書は取り込まない (fail closed)", async () => {
    const noMeta = await makeDocx([{ h: "メタデータなし", level: 1 }, { p: "本文" }]);
    expect(await prepareDocument({ fileName: "x.docx", data: noMeta, embedder })).toEqual({ ok: false, reason: "department missing" });
    const badDept = await makeDocx([{ p: "部署: 経理 / 機密度: 社外秘" }]);
    expect(await prepareDocument({ fileName: "x.docx", data: badDept, embedder })).toMatchObject({ ok: false, reason: "unknown department: 経理" });
    const badConf = await makeDocx([{ p: "部署: 人事 / 機密度: ふつう" }]);
    expect(await prepareDocument({ fileName: "x.docx", data: badConf, embedder })).toMatchObject({ ok: false });
  });

  it("取り込み元 (SharePoint 列) のメタデータを本文ヘッダより優先する", async () => {
    const data = await makeDocx([{ p: "部署: 営業 / 機密度: 社内公開" }, { p: "本文" }]);
    const r = await prepareDocument({ fileName: "x.docx", data, embedder, hints: { department: "人事", confidentiality: "極秘", createdYear: "2026" } });
    expect(r.ok && r.doc.metadata).toMatchObject({ department: "hr", confidentiality: 3, createdYear: 2026 });
  });
});

describe("チャンキング", () => {
  it("長い節は上限以下に分割し、重なりを持たせ、ページ範囲を保持する", () => {
    const sentence = "これは長い本文の一文です。";
    const blocks: TextBlock[] = [
      { kind: "heading", text: "1. 長い節", page: 1 },
      ...Array.from({ length: 40 }, (_, i) => ({ kind: "paragraph" as const, text: sentence.repeat(3), page: i < 20 ? 1 : 2 })),
    ];
    const chunks = chunkBlocks(blocks, "doc", { maxChars: 300, overlapChars: 50 });
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.every((c) => c.content.length <= 300)).toBe(true);
    expect(chunks.every((c) => c.sectionTitle === "1. 長い節")).toBe(true);
    expect(chunks[0].pageStart).toBe(1);
    expect(chunks.at(-1)!.pageEnd).toBe(2);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i));
    const total = blocks.filter((b) => b.kind === "paragraph").map((b) => b.text).join("").length;
    expect(chunks.map((c) => c.content.replace(/\n/g, "")).join("").length).toBeGreaterThanOrEqual(total);
  });

  it("改行のない長大な1段落も文境界で分割し、内容を失わない", () => {
    const text = "あ".repeat(250) + "。" + "い".repeat(250) + "。" + "う".repeat(250) + "。";
    const pieces = splitLongText(text, { maxChars: 300, overlapChars: 30 });
    expect(pieces.every((p) => p.length <= 300)).toBe(true);
    expect(pieces.join("")).toContain("あ".repeat(250) + "。");
    expect(pieces.join("")).toContain("う".repeat(250) + "。");
  });

  it("overlap >= maxChars は設定エラー", () => {
    expect(() => chunkBlocks([{ kind: "paragraph", text: "a", page: null }], "d", { maxChars: 10, overlapChars: 10 })).toThrow();
  });

  it("ヘッダ行の解析", () => {
    expect(parseHeaderLine("部署: 戦略 / 客先: 物流会社E / 作成: 2025年 / 機密度: 社外秘")).toEqual({
      部署: "戦略", 客先: "物流会社E", 作成: "2025年", 機密度: "社外秘",
    });
    expect(parseHeaderLine("ふつうの本文")).toBeNull();
  });
});
