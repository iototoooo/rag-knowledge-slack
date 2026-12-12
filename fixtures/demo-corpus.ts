/**
 * 公開用の自作サンプルデータ。教材とは別に一から作った架空の内容で、登場する会社・数値はすべて創作。
 * 自動テスト・E2E・教材がない環境でのローカル起動に使う。教材 (data/samples, Git 管理外) の代わりではなく、
 * 同じ形式 (部署別 4 文書 + 12 問の CSV) で動作を検証するためのもの。
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makePdf } from "./pdf";

const NOTICE = "※ 公開デモ用に作った架空の資料。登場する会社・数値はすべて創作。";

export interface DemoDoc {
  fileName: string;
  key: string;
  department: "strategy" | "hr" | "it" | "sales";
  createdYear: number;
  clientName: string;
  /** 1 ページ目の行 (表題・ヘッダ行・注記・番号付きの節) */
  lines: string[];
}

export const DEMO_DOCS: DemoDoc[] = [
  {
    fileName: "demo-doc1-logistics.pdf", key: "demo-doc1", department: "strategy", createdYear: 2025, clientName: "物流会社E",
    lines: [
      "物流会社E向け 配送業務改革 提案書（概要版）",
      "部署: 戦略 / 客先: 物流会社E / 作成: 2025年 / 機密度: 社外秘",
      NOTICE,
      "1. 背景",
      "物流会社E（全国24拠点）の配送業務を見直し、配車計画の自動化と倉庫作業の効率化を支援する。",
      "2. 課題",
      "配車計画づくりに毎日およそ3時間を要し、特定の担当者に作業が偏っている",
      "拠点ごとに配送実績の記録様式がばらばらで、全社で比べられない",
      "3. 施策",
      "最適化ツールで配車計画づくりを自動化（4か月）",
      "配送実績の記録様式を全拠点でそろえる（8か月）",
      "4. 投資対効果",
      "配車計画づくりを3時間から45分へ（75%削減）",
      "燃料費と人件費をあわせて年間およそ8,000万円の削減を見込む",
      "投資はおよそ3年で回収できる見通し",
      "5. 体制",
      "期間12か月。コンサル3名と物流会社E側の推進チーム5名",
    ],
  },
  {
    fileName: "demo-doc2-onboarding.pdf", key: "demo-doc2", department: "hr", createdYear: 2025, clientName: "食品メーカーF",
    lines: [
      "新入社員オンボーディング 評価報告書（概要版）",
      "部署: 人事 / 客先: 食品メーカーF / 作成: 2025年 / 機密度: 社外秘",
      NOTICE,
      "1. 評価の目的",
      "食品メーカーF（従業員850名）の新入社員受け入れを、アンケートと面談で振り返った。回収は91%。",
      "2. 主な結果",
      "受け入れの取り組みに対する満足度スコアは66点（満点100）",
      "新入社員の満足度が最も落ち込むのは配属後3か月目で、スコアは52点",
      "3. 原因の分析",
      "配属先で気軽に相談できる相手が決まっていない",
      "配属前研修が2週間しかなく、仕事の全体像がつかみにくい",
      "4. 提言",
      "メンター制度を設ける（先輩社員1名が半年間つく）",
      "配属前研修を4週間に延ばす",
      "配属から3か月間は毎月フォロー面談を行う",
      "5. 見込まれる変化",
      "入社1年以内の早期離職率を15%→9%に下げる",
    ],
  },
  {
    fileName: "demo-doc3-network.pdf", key: "demo-doc3", department: "it", createdYear: 2024, clientName: "保険会社G",
    lines: [
      "社内ネットワーク刷新 完了報告書（概要版）",
      "部署: IT / 客先: 保険会社G / 作成: 2024年 / 機密度: 社外秘",
      NOTICE,
      "1. 対象と範囲",
      "保険会社Gの全国36拠点を結ぶ社内ネットワークを刷新した。対象機器は280台。",
      "2. 刷新の方法",
      "拠点間の専用線を SD-WAN へ切り替え",
      "認証基盤は Keycloak を導入し、社員アカウントを統合",
      "切り替え作業は4回の週末に分散し、業務への影響を抑えた",
      "3. 成果",
      "ネットワーク刷新により、回線費用は月額260万円→182万円に下がった（30%削減）",
      "通信障害の件数が月12件から月3件へ減少",
      "新拠点の開設にかかる準備期間が6週間から2週間へ短縮",
      "4. 切り替え時の問題",
      "切り替え直後に一部拠点で通信速度が低下 → 回線の帯域設定を見直して解消",
      "5. 次の一手",
      "無線LANの認証も Keycloak へ統合し、回線契約を年次で見直す",
    ],
  },
  {
    fileName: "demo-doc4-ec.pdf", key: "demo-doc4", department: "sales", createdYear: 2025, clientName: "家電量販店H",
    lines: [
      "家電量販店H EC強化 提案書（概要版）",
      "部署: 営業 / 客先: 家電量販店H / 作成: 2025年 / 機密度: 社外秘",
      NOTICE,
      "1. 提案の背景",
      "家電量販店H（全国52店舗）のEC売上を伸ばし、店舗とECの在庫をつなぐための打ち手をまとめた。",
      "2. 現状の分析",
      "EC売上比率は12%にとどまり、同規模の競合を下回る",
      "購入手続きの途中でやめてしまう割合が70%と高い",
      "3. 打ち手",
      "店舗在庫をECに表示し、店舗受け取りを可能にする",
      "会員ランク制度とポイント還元を連動させる",
      "配送の共同化で物流費を年間1,500万円減らす",
      "4. 数値目標",
      "EC売上比率 12% → 20%、途中でやめる割合 70% → 55%",
      "5. 費用と期間",
      "初期費用 2,400万円、9か月で実装",
    ],
  },
];

/** 質問 CSV (列: 番号,質問,正解文書,正解の根拠,種別)。12 問すべて自作 */
export const DEMO_QUESTIONS_CSV = [
  "番号,質問,正解文書,正解の根拠,種別",
  "1,投資対効果を試算した物流会社向けの提案はありますか？,demo-doc1-logistics,\"年間およそ8,000万円の削減見込み\",答えあり:戦略",
  "2,配車計画づくりの時間はどこまで縮まる見込み？,demo-doc1-logistics,3時間から45分へ,答えあり:戦略",
  "3,新入社員の満足度がいちばん下がるのは入社後いつ頃？,demo-doc2-onboarding,配属後3か月目(52点),答えあり:人事",
  "4,早期離職を防ぐために報告書が勧めていることは？,demo-doc2-onboarding,メンター・研修延長・毎月の面談,答えあり:人事",
  "5,ネットワーク刷新の後、回線費用は月額いくらになった？,demo-doc3-network,月額182万円(30%減),答えあり:IT",
  "6,ネットワーク刷新で採用した認証の仕組みは？,demo-doc3-network,Keycloak,答えあり:IT",
  "7,家電量販店のEC強化でどんな打ち手を提案している？,demo-doc4-ec,在庫表示・会員ランク・配送共同化,答えあり:営業",
  "8,EC売上比率は何%まで引き上げる目標？,demo-doc4-ec,20%,答えあり:営業",
  "9,費用削減の効果に触れている文書をまとめて挙げて。,demo-doc1 / demo-doc3 / demo-doc4,3文書が削減額を記載,答えあり:横断",
  "10,航空会社向けに作った提案資料は存在する？,—,どの文書にも航空の話はない,答えなし:根拠外",
  "11,地震への備えについて提案した内容は？,—,どの文書にも地震の話はない,答えなし:根拠外",
  "12,IT部のネットワーク刷新報告書を、人事部の社員が探すと検索結果に出る？,—,人事部の権限ではIT部の文書は出ないのが正しい,権限確認(RLS)",
].join("\n") + "\n";

export const DEMO_QUESTIONS_FILE = "demo-questions.csv";

/** テストで使う代表的な質問と、IT 文書の内容が他部署へ漏れていないかを見る目印 */
export const DEMO = {
  it: DEMO_DOCS[2],
  hr: DEMO_DOCS[1],
  itCostQuestion: "ネットワーク刷新の後、回線費用は月額いくらになった？",
  itCostSection: "3. 成果",
  itCostClaim: /30%削減/,
  itCostFigures: /260万円|182万円|30%削減/,
  itAuthQuestion: "ネットワーク刷新で採用した認証の仕組みは？",
  itFollowUp: "他に刷新したものは？",
  hrQuestion: "新入社員の満足度がいちばん下がるのは入社後いつ頃？",
  hrAnswer: /配属後3か月目/,
  strategyQuestion: "投資対効果を試算した物流会社向けの提案はありますか？",
  salesQuestion: "EC売上比率は何%まで引き上げる目標？",
  salesQuestion2: "家電量販店のEC強化でどんな打ち手を提案している？",
  crossQuestion: "費用削減の効果に触れている文書をまとめて挙げて。",
  noAnswerQuestion: "航空会社向けに作った提案資料は存在する？",
  /** IT 文書に固有の語・数値・ファイル名 (他部署の利用者の応答に出てはならない) */
  itLeak: /demo-doc3|doc3-network|Keycloak|SD-WAN|260万円|ネットワーク刷新 完了報告書/,
} as const;

/** PDF の抽出結果で実際に起きる康熙部首 (例: 行 → ⾏) を再現し、正規化の検証に使う */
const KANGXI: Record<string, string> = { 行: "⾏", 方: "⽅" };
const withKangxi = (s: string) => s.replace(/[行方]/g, (c) => KANGXI[c]);

/** 公開用サンプル (PDF 4 件 + 質問 CSV) を dir に書き出す。以前に書き出した自作サンプルのファイルだけを先に消す (他のファイルには触れない) */
export function writeDemoCorpus(dir: string): string {
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (/^demo-doc\d+-[\w-]+\.pdf$/.test(f) || f === DEMO_QUESTIONS_FILE) rmSync(path.join(dir, f));
  for (const d of DEMO_DOCS) writeFileSync(path.join(dir, d.fileName), makePdf([d.lines.map(withKangxi)]));
  writeFileSync(path.join(dir, DEMO_QUESTIONS_FILE), DEMO_QUESTIONS_CSV, "utf8");
  return dir;
}
