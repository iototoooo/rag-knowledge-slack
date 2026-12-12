import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { SourceMetadataHints } from "./metadata";

/**
 * 取り込み元の抽象。月次差分同期はこのインターフェースで行う。
 *
 * 本番 (未接続・Phase: 次工程): SharePointConnector
 *   - Microsoft Graph `GET /drives/{drive-id}/root/delta` を前回の delta_token から呼ぶ
 *   - 変更/追加: driveItem の列 (部署・機密度・作成年・客先) を hints に詰める
 *   - 削除: `deleted` facet を持つ item を deleted: true で返す
 *   - 次回トークン (@odata.deltaLink) を nextDeltaToken として返し ingestion_runs に保存
 *   - 認証はアプリ登録 (Sites.Selected) を想定。資格情報は環境変数/Secret 管理のみ
 */
export interface SourceChange {
  sourceId: string;
  fileName: string;
  modifiedAt: Date | null;
  deleted: boolean;
  hints?: SourceMetadataHints;
  read(): Promise<Uint8Array>;
}

export interface SourceListing {
  changes: SourceChange[];
  nextDeltaToken: string | null;
  /** true の場合、一覧にない既存文書は削除されたとみなす (ローカルフォルダの全件走査) */
  isFullSnapshot: boolean;
}

export interface SourceConnector {
  readonly system: "local" | "sharepoint";
  listChanges(deltaToken: string | null): Promise<SourceListing>;
}

/** ローカルフォルダ (教材・開発用)。全件を列挙し、内容ハッシュで差分判定する */
export class LocalFolderConnector implements SourceConnector {
  readonly system = "local" as const;
  constructor(
    private readonly dir: string,
    private readonly extensions: string[] = [".pdf", ".docx"],
  ) {}

  async listChanges(): Promise<SourceListing> {
    const names = (await readdir(this.dir)).filter((n) => this.extensions.includes(path.extname(n).toLowerCase())).sort();
    const changes: SourceChange[] = [];
    for (const name of names) {
      const full = path.join(this.dir, name);
      const s = await stat(full);
      if (!s.isFile()) continue;
      changes.push({
        sourceId: name,
        fileName: name,
        modifiedAt: s.mtime,
        deleted: false,
        read: async () => new Uint8Array(await readFile(full)),
      });
    }
    return { changes, nextDeltaToken: null, isFullSnapshot: true };
  }
}
