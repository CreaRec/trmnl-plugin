import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  haListAdd,
  haListAddMany,
  haListDelete,
  haListRead,
  haListUpdate,
  resolveHaTodoConfig,
} from "./ha-todo.js";
import { DEFAULT_SHOPPING_LABEL } from "./studio-layout.js";

export type ListItem = {
  id: string;
  content: string;
  order: number;
  created_at: string;
  updated_at: string;
};

export type ShoppingItem = {
  id: string;
  content: string;
  order: number;
};

/** TRMNL / Studio shopping block payload (block id stays `shopping`). */
export type ShoppingPayload = {
  label: string;
  items: ShoppingItem[];
  configured: boolean;
  error: string | null;
};

const DEFAULT_DB_PATH = "/data/list.db";

type ListDb = Database.Database;

let sharedDb: ListDb | null = null;
let sharedDbPath: string | null = null;

export function resolveListDbPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = env.LIST_DB_PATH?.trim();
  return raw || DEFAULT_DB_PATH;
}

function mapRow(row: {
  id: number | string;
  content: string;
  order: number;
  created_at: string;
  updated_at: string;
}): ListItem {
  return {
    id: String(row.id),
    content: String(row.content ?? ""),
    order: Number(row.order),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function ensureParentDir(dbPath: string): void {
  const dir = path.dirname(dbPath);
  if (dir && dir !== ".") {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Open (or reuse) the SQLite list database and ensure the schema exists. */
export function openListStore(dbPath?: string): ListDb {
  const resolved = dbPath ?? resolveListDbPath();
  if (sharedDb && sharedDbPath === resolved) {
    return sharedDb;
  }
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
    sharedDbPath = null;
  }
  ensureParentDir(resolved);
  const db = new Database(resolved);
  db.exec(`
    CREATE TABLE IF NOT EXISTS list_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      "order" INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_list_items_order ON list_items("order");
  `);
  sharedDb = db;
  sharedDbPath = resolved;
  return db;
}

/** Close the shared store (tests). */
export function closeListStore(): void {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
    sharedDbPath = null;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function sqliteListRead(dbPath?: string): ListItem[] {
  const db = openListStore(dbPath);
  const rows = db
    .prepare(
      `SELECT id, content, "order", created_at, updated_at
       FROM list_items
       ORDER BY "order" ASC, id ASC`,
    )
    .all() as {
      id: number;
      content: string;
      order: number;
      created_at: string;
      updated_at: string;
    }[];
  return rows.map(mapRow);
}

function nextOrder(db: ListDb): number {
  const row = db
    .prepare(`SELECT COALESCE(MAX("order"), 0) AS max_order FROM list_items`)
    .get() as { max_order: number } | undefined;
  return Number(row?.max_order ?? 0) + 1;
}

export type ListAddOptions = {
  content: string;
  /** 0-based insert position among current items; omit to append. */
  position?: number;
  dbPath?: string;
};

function sqliteListAdd(options: ListAddOptions): ListItem {
  const content = options.content.trim();
  if (!content) {
    throw new Error("content_required");
  }

  const db = openListStore(options.dbPath);
  const items = sqliteListRead(options.dbPath);
  const ts = nowIso();

  let order: number;
  if (
    options.position != null &&
    Number.isFinite(options.position) &&
    options.position >= 0
  ) {
    const pos = Math.min(Math.floor(options.position), items.length);
    if (pos < items.length) {
      order = items[pos]!.order;
      db.prepare(
        `UPDATE list_items SET "order" = "order" + 1, updated_at = ? WHERE "order" >= ?`,
      ).run(ts, order);
    } else {
      order = nextOrder(db);
    }
  } else {
    order = nextOrder(db);
  }

  const result = db
    .prepare(
      `INSERT INTO list_items (content, "order", created_at, updated_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(content, order, ts, ts);

  const id = Number(result.lastInsertRowid);
  const row = db
    .prepare(
      `SELECT id, content, "order", created_at, updated_at FROM list_items WHERE id = ?`,
    )
    .get(id) as {
      id: number;
      content: string;
      order: number;
      created_at: string;
      updated_at: string;
    };
  return mapRow(row);
}

export type ListAddManyOptions = {
  contents: string[];
  position?: number;
  dbPath?: string;
};

function sqliteListAddMany(options: ListAddManyOptions): ListItem[] {
  const created: ListItem[] = [];
  let position = options.position;
  for (const content of options.contents) {
    const item = sqliteListAdd({
      content,
      position,
      dbPath: options.dbPath,
    });
    created.push(item);
    if (position != null && Number.isFinite(position)) {
      position = Math.floor(position) + 1;
    }
  }
  return created;
}

function sqliteListDelete(
  ids: string | string[],
  dbPath?: string,
): { deleted: string[]; missing: string[] } {
  const list = (Array.isArray(ids) ? ids : [ids])
    .map((id) => String(id).trim())
    .filter(Boolean);
  const db = openListStore(dbPath);
  const deleted: string[] = [];
  const missing: string[] = [];

  const del = db.prepare(`DELETE FROM list_items WHERE id = ?`);
  for (const id of list) {
    if (!/^\d+$/.test(id)) {
      missing.push(id);
      continue;
    }
    const result = del.run(Number(id));
    if (result.changes > 0) deleted.push(id);
    else missing.push(id);
  }
  return { deleted, missing };
}

export type ListUpdateOptions = {
  id: string;
  content?: string;
  order?: number;
  dbPath?: string;
};

function sqliteListUpdate(options: ListUpdateOptions): ListItem {
  const id = String(options.id).trim();
  if (!/^\d+$/.test(id)) {
    throw new Error("invalid_id");
  }

  const hasContent = options.content !== undefined;
  const hasOrder = options.order !== undefined;
  if (!hasContent && !hasOrder) {
    throw new Error("nothing_to_update");
  }

  const db = openListStore(options.dbPath);
  const existing = db
    .prepare(
      `SELECT id, content, "order", created_at, updated_at FROM list_items WHERE id = ?`,
    )
    .get(Number(id)) as
    | {
        id: number;
        content: string;
        order: number;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (!existing) {
    throw new Error("not_found");
  }

  let content = String(existing.content);
  let order = Number(existing.order);
  if (hasContent) {
    const trimmed = String(options.content ?? "").trim();
    if (!trimmed) throw new Error("content_required");
    content = trimmed;
  }
  if (hasOrder) {
    if (!Number.isFinite(options.order)) throw new Error("invalid_order");
    order = Math.floor(options.order as number);
  }

  const ts = nowIso();
  db.prepare(
    `UPDATE list_items SET content = ?, "order" = ?, updated_at = ? WHERE id = ?`,
  ).run(content, order, ts, Number(id));

  return {
    id,
    content,
    order,
    created_at: String(existing.created_at),
    updated_at: ts,
  };
}

/**
 * Read all list items. Uses Home Assistant when HA_URL + HA_TOKEN are set;
 * otherwise SQLite (`LIST_DB_PATH` / `dbPath`).
 */
export async function listRead(dbPath?: string): Promise<ListItem[]> {
  const ha = resolveHaTodoConfig();
  if (ha) return haListRead(ha);
  return sqliteListRead(dbPath);
}

export async function listAdd(options: ListAddOptions): Promise<ListItem> {
  const ha = resolveHaTodoConfig();
  if (ha) return haListAdd(ha, options.content);
  return sqliteListAdd(options);
}

/** Add one or more items; returns created items in insert order. */
export async function listAddMany(
  options: ListAddManyOptions,
): Promise<ListItem[]> {
  const ha = resolveHaTodoConfig();
  if (ha) return haListAddMany(ha, options.contents);
  return sqliteListAddMany(options);
}

export async function listDelete(
  ids: string | string[],
  dbPath?: string,
): Promise<{ deleted: string[]; missing: string[] }> {
  const ha = resolveHaTodoConfig();
  if (ha) return haListDelete(ha, ids);
  return sqliteListDelete(ids, dbPath);
}

export async function listUpdate(
  options: ListUpdateOptions,
): Promise<ListItem> {
  const ha = resolveHaTodoConfig();
  if (ha) {
    return haListUpdate(ha, {
      id: options.id,
      content: options.content,
      order: options.order,
    });
  }
  return sqliteListUpdate(options);
}

/** Build the TRMNL shopping block from the active list backend (no cache). */
export async function buildShoppingPayload(
  options: { dbPath?: string; label?: string } = {},
): Promise<ShoppingPayload> {
  const label =
    typeof options.label === "string" && options.label.trim()
      ? options.label.trim()
      : DEFAULT_SHOPPING_LABEL;
  try {
    const items = (await listRead(options.dbPath)).map(
      ({ id, content, order }) => ({
        id,
        content,
        order,
      }),
    );
    return {
      label,
      items,
      configured: true,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "list_read_failed";
    return {
      label,
      items: [],
      configured: true,
      error: message,
    };
  }
}
