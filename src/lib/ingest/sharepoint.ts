import { z } from "zod";
import type { SourceChange, SourceConnector, SourceListing } from "./source";

/**
 * SharePoint (Microsoft Graph driveItem delta) 用の差分同期コネクタ。
 * 通信部分 (transport) は注入式。この工程では実接続せず、テストでは偽の transport で delta の挙動を再現する。
 * 次工程で Graph 用 transport (アプリ登録・Sites.Selected・トークン取得) を実装する。
 *
 * 対応する Graph の挙動:
 *   GET /drives/{drive-id}/root/delta[?token=...]
 *   → value[] (変更/追加/削除された item), @odata.nextLink (続きのページ), @odata.deltaLink (次回用)
 *   列 (部署・機密度など) は listItem.fields に入る前提 (列名は SHAREPOINT_COLUMN_MAP で対応付け)
 */
const driveItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  lastModifiedDateTime: z.string().optional(),
  deleted: z.object({}).passthrough().optional(),
  file: z.object({}).passthrough().optional(),
  folder: z.object({}).passthrough().optional(),
  listItem: z.object({ fields: z.record(z.string(), z.unknown()).optional() }).optional(),
});
export type DriveItem = z.infer<typeof driveItemSchema>;

const pageSchema = z.object({
  value: z.array(z.unknown()),
  "@odata.nextLink": z.string().optional(),
  "@odata.deltaLink": z.string().optional(),
});
export type DeltaPage = z.infer<typeof pageSchema>;

export interface SharePointTransport {
  /** cursor: null = 初回全件、それ以外は nextLink / deltaLink */
  getDeltaPage(cursor: string | null): Promise<unknown>;
  download(itemId: string): Promise<Uint8Array>;
}

/** SharePoint 列名 → メタデータ (実際の列名はテナントに合わせて設定) */
export const SHAREPOINT_COLUMN_MAP = {
  department: "Department",
  confidentiality: "Confidentiality",
  createdYear: "CreatedYear",
  clientName: "Client",
} as const;

const SUPPORTED = /\.(pdf|docx)$/i;
const MAX_PAGES = 1000;

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;
}

export function driveItemToChange(raw: unknown, transport: SharePointTransport): SourceChange | null {
  const parsed = driveItemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  if (item.folder) return null;
  const name = item.name ?? item.id;
  // 削除通知は名前が欠けることがあるため、拡張子に関係なく扱う (未登録 ID なら無視される)
  if (item.deleted) {
    return { sourceId: item.id, fileName: name, modifiedAt: null, deleted: true, read: async () => new Uint8Array() };
  }
  if (!item.file || !SUPPORTED.test(name)) return null; // pptx は Phase 2
  const f = item.listItem?.fields ?? {};
  return {
    sourceId: item.id,
    fileName: name,
    modifiedAt: item.lastModifiedDateTime ? new Date(item.lastModifiedDateTime) : null,
    deleted: false,
    hints: {
      department: str(f[SHAREPOINT_COLUMN_MAP.department]),
      confidentiality: str(f[SHAREPOINT_COLUMN_MAP.confidentiality]),
      createdYear: str(f[SHAREPOINT_COLUMN_MAP.createdYear]),
      clientName: str(f[SHAREPOINT_COLUMN_MAP.clientName]),
    },
    read: () => transport.download(item.id),
  };
}

export class SharePointDeltaConnector implements SourceConnector {
  readonly system = "sharepoint" as const;
  constructor(private readonly transport: SharePointTransport) {}

  async listChanges(deltaToken: string | null): Promise<SourceListing> {
    const changes: SourceChange[] = [];
    let cursor: string | null = deltaToken;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = pageSchema.parse(await this.transport.getDeltaPage(cursor));
      for (const raw of page.value) {
        const c = driveItemToChange(raw, this.transport);
        if (c) changes.push(c);
      }
      if (page["@odata.nextLink"]) {
        cursor = page["@odata.nextLink"];
        continue;
      }
      if (!page["@odata.deltaLink"]) throw new Error("delta response has neither nextLink nor deltaLink");
      return { changes, nextDeltaToken: page["@odata.deltaLink"], isFullSnapshot: false };
    }
    throw new Error("too many delta pages");
  }
}
