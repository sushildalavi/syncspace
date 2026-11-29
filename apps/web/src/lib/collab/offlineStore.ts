import { openDB, type IDBPDatabase } from "idb";

export type PendingUpdate = { updateId: string; payload: string; createdAt: number };

/**
 * Durable queue of local updates the server hasn't acknowledged yet, so edits survive a
 * reload while offline. Falls back to memory where IndexedDB is unavailable.
 *
 * Entries belong to one account and one document: a browser can be shared, and what one person
 * typed must never be shown to, or sent by, whoever signs in after them.
 */
export class OfflineStore {
  private db: Promise<IDBPDatabase | null>;
  private readonly memory = new Map<string, PendingUpdate>();

  private readonly prefix: string;

  constructor(userId: string, private readonly documentId: string) {
    this.prefix = `${userId}/${documentId}:`;
    this.db =
      typeof indexedDB === "undefined"
        ? Promise.resolve(null)
        : openDB("syncspace-offline", 3, {
            upgrade(db) {
              // Version 2 entries do not say who typed them, so they can't safely be sent as anyone.
              if (db.objectStoreNames.contains("pending")) db.deleteObjectStore("pending");
              db.createObjectStore("pending");
            }
          }).catch(() => null);
  }

  private key(updateId: string): string {
    return this.prefix + updateId;
  }

  async put(update: PendingUpdate): Promise<void> {
    this.memory.set(update.updateId, update);
    const db = await this.db;
    await db?.put("pending", { ...update, documentId: this.documentId }, this.key(update.updateId)).catch(() => undefined);
  }

  async remove(updateId: string): Promise<void> {
    this.memory.delete(updateId);
    const db = await this.db;
    await db?.delete("pending", this.key(updateId)).catch(() => undefined);
  }

  async loadAll(): Promise<PendingUpdate[]> {
    const db = await this.db;
    if (!db) return [...this.memory.values()];
    const range = IDBKeyRange.bound(this.prefix, `${this.prefix}￿`);
    const rows = (await db.getAll("pending", range).catch(() => [])) as Array<PendingUpdate & { documentId: string }>;
    return rows.sort((a, b) => a.createdAt - b.createdAt).map(({ updateId, payload, createdAt }) => ({ updateId, payload, createdAt }));
  }
}
