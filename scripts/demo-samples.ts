/**
 * 公開用の自作サンプル (架空の PDF 4 件 + 質問 CSV 12 問) を書き出す。教材がない環境での起動・評価用。
 *   npm run demo:samples                 … .local/demo-samples に生成
 *   npm run demo:samples -- <フォルダ>
 */
import path from "node:path";
import { writeDemoCorpus } from "../fixtures/demo-corpus";

const dir = writeDemoCorpus(path.resolve(process.argv[2] ?? ".local/demo-samples"));
console.log(`公開用サンプルを書き出しました: ${path.relative(process.cwd(), dir) || "."}`);
console.log("ローカル起動: npm run dev:local -- --demo / 評価: npm run eval:local -- --samples <フォルダ>");
