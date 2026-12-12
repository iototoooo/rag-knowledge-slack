/**
 * テスト・公開用データのための最小 PDF 生成 (外部ライブラリなし)。
 * Type0 フォント (Identity-H・埋め込みなし) + ToUnicode (CID = UTF-16 コード単位) で日本語テキストを書く。
 * 表示用ではなく、テキスト抽出 (unpdf) の検証用。1 要素 = 1 行、pages の 1 要素 = 1 ページ。
 * 全角幅 (8pt) で計算し、ページ幅を超える行は抽出時に欠けるためエラーにする。
 */
const FONT_SIZE = 8;
const MARGIN = 30;
const MAX_CHARS = Math.floor((595 - MARGIN * 2) / FONT_SIZE);
export function makePdf(pages: string[][]): Uint8Array {
  const objs: string[] = [];
  const add = (s: string) => objs.push(s);
  const hex = (s: string) =>
    [...s].map((ch) => {
      const cp = ch.codePointAt(0)!;
      if (cp > 0xffff) throw new Error("BMP 外の文字は使えません");
      return cp.toString(16).padStart(4, "0");
    }).join("");
  const cmap = [
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def /CMapType 2 def",
    "1 begincodespacerange <0000> <FFFF> endcodespacerange",
    "1 beginbfrange <0000> <FFFF> <0000> endbfrange",
    "endcmap CMapName currentdict /CMap defineresource pop end end",
  ].join("\n");
  const catalog = add("");
  const pagesObj = add("");
  const toUni = add(`<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
  const desc = add("<< /Type /FontDescriptor /FontName /DemoGothic /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>");
  const cid = add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /DemoGothic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${desc} 0 R /DW 1000 /CIDToGIDMap /Identity >>`);
  const font = add(`<< /Type /Font /Subtype /Type0 /BaseFont /DemoGothic /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${toUni} 0 R >>`);
  const kids: number[] = [];
  for (const lines of pages) {
    for (const l of lines) if ([...l].length > MAX_CHARS) throw new Error(`1 行は ${MAX_CHARS} 文字まで: ${l}`);
    if (lines.length > 50) throw new Error("1 ページは 50 行まで");
    const body = lines.map((l, i) => `BT /F1 ${FONT_SIZE} Tf ${MARGIN} ${810 - i * 15} Td <${hex(l)}> Tj ET`).join("\n");
    const content = add(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}
