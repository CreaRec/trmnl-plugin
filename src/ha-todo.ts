import type { ListItem } from "./list-store.js";

export type HaTodoConfig = {
  url: string;
  token: string;
  entityId: string;
};

const DEFAULT_ENTITY = "todo.shopping_list";
const HA_TIMEOUT_MS = 8_000;

type HaTodoRawItem = {
  uid?: string;
  summary?: string;
  status?: string;
};

/** When both HA_URL and HA_TOKEN are set, the list backend is Home Assistant. */
export function resolveHaTodoConfig(
  env: NodeJS.ProcessEnv = process.env,
): HaTodoConfig | null {
  const url = env.HA_URL?.trim();
  const token = env.HA_TOKEN?.trim();
  if (!url || !token) return null;
  return {
    url: url.replace(/\/+$/, ""),
    token,
    entityId: env.HA_TODO_ENTITY?.trim() || DEFAULT_ENTITY,
  };
}

export function isHaListBackend(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveHaTodoConfig(env) != null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function mapHaItems(rawItems: HaTodoRawItem[]): ListItem[] {
  const ts = nowIso();
  return rawItems.map((item, index) => {
    const summary = String(item.summary ?? "").trim();
    const uid = String(item.uid ?? "").trim();
    return {
      id: uid || summary,
      content: summary,
      order: index + 1,
      created_at: ts,
      updated_at: ts,
    };
  });
}

/** Extract todo items from HA get_items response (both wrapped shapes). */
export function extractHaTodoItems(
  body: unknown,
  entityId: string,
): HaTodoRawItem[] {
  if (body == null || typeof body !== "object") return [];
  const root = body as Record<string, unknown>;
  const serviceResponse =
    root.service_response && typeof root.service_response === "object"
      ? (root.service_response as Record<string, unknown>)
      : root;

  const entityPayload = serviceResponse[entityId];
  if (entityPayload && typeof entityPayload === "object") {
    const items = (entityPayload as { items?: unknown }).items;
    if (Array.isArray(items)) return items as HaTodoRawItem[];
  }

  // Defensive: some HA versions nest under entity_id key variations
  for (const value of Object.values(serviceResponse)) {
    if (value && typeof value === "object" && Array.isArray((value as { items?: unknown }).items)) {
      return (value as { items: HaTodoRawItem[] }).items;
    }
  }
  return [];
}

async function haServiceCall(
  config: HaTodoConfig,
  service: string,
  body: Record<string, unknown>,
  options: { returnResponse?: boolean } = {},
): Promise<unknown> {
  const path = options.returnResponse
    ? `/api/services/todo/${service}?return_response`
    : `/api/services/todo/${service}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HA_TIMEOUT_MS);
  try {
    const res = await fetch(`${config.url}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      const snippet = text.trim().slice(0, 200);
      throw new Error(
        `ha_http_${res.status}${snippet ? `: ${snippet}` : ""}`,
      );
    }
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  } catch (err) {
    if (err instanceof Error) {
      if (err.name === "AbortError") {
        throw new Error("ha_unreachable: timeout");
      }
      if (err.message.startsWith("ha_")) throw err;
      throw new Error(`ha_unreachable: ${err.message}`);
    }
    throw new Error("ha_unreachable");
  } finally {
    clearTimeout(timer);
  }
}

export async function haListRead(config: HaTodoConfig): Promise<ListItem[]> {
  const body = await haServiceCall(
    config,
    "get_items",
    { entity_id: config.entityId, status: "needs_action" },
    { returnResponse: true },
  );
  return mapHaItems(extractHaTodoItems(body, config.entityId));
}

export async function haListAdd(
  config: HaTodoConfig,
  content: string,
): Promise<ListItem> {
  const trimmed = content.trim();
  if (!trimmed) throw new Error("content_required");

  const before = await haListRead(config);
  const beforeIds = new Set(before.map((i) => i.id));

  await haServiceCall(config, "add_item", {
    entity_id: config.entityId,
    item: trimmed,
  });

  const after = await haListRead(config);
  const created = after.find(
    (i) => !beforeIds.has(i.id) && i.content === trimmed,
  );
  if (created) return created;

  // Fallback: match by summary if uid was stable/reused
  const bySummary = [...after].reverse().find((i) => i.content === trimmed);
  if (bySummary) return bySummary;

  throw new Error("ha_add_item_not_found");
}

export async function haListAddMany(
  config: HaTodoConfig,
  contents: string[],
): Promise<ListItem[]> {
  const created: ListItem[] = [];
  for (const content of contents) {
    created.push(await haListAdd(config, content));
  }
  return created;
}

function resolveHaItemKey(
  items: ListItem[],
  idOrSummary: string,
): { key: string; item: ListItem } | null {
  const needle = idOrSummary.trim();
  if (!needle) return null;
  const byId = items.find((i) => i.id === needle);
  if (byId) return { key: byId.id, item: byId };
  const bySummary = items.find((i) => i.content === needle);
  if (bySummary) return { key: bySummary.id || bySummary.content, item: bySummary };
  return null;
}

export async function haListDelete(
  config: HaTodoConfig,
  ids: string | string[],
): Promise<{ deleted: string[]; missing: string[] }> {
  const list = (Array.isArray(ids) ? ids : [ids])
    .map((id) => String(id).trim())
    .filter(Boolean);
  const current = await haListRead(config);
  const deleted: string[] = [];
  const missing: string[] = [];

  for (const id of list) {
    const resolved = resolveHaItemKey(current, id);
    if (!resolved) {
      missing.push(id);
      continue;
    }
    await haServiceCall(config, "remove_item", {
      entity_id: config.entityId,
      item: resolved.key,
    });
    deleted.push(id);
    // Keep local view in sync for subsequent ids in the same call
    const idx = current.findIndex((i) => i.id === resolved.item.id);
    if (idx >= 0) current.splice(idx, 1);
  }
  return { deleted, missing };
}

export async function haListUpdate(
  config: HaTodoConfig,
  options: { id: string; content?: string; order?: number },
): Promise<ListItem> {
  const id = String(options.id).trim();
  const hasContent = options.content !== undefined;
  const hasOrder = options.order !== undefined;
  if (!hasContent && !hasOrder) {
    throw new Error("nothing_to_update");
  }
  if (!hasContent && hasOrder) {
    throw new Error("order_not_supported");
  }

  const trimmed = String(options.content ?? "").trim();
  if (!trimmed) throw new Error("content_required");

  const current = await haListRead(config);
  const resolved = resolveHaItemKey(current, id);
  if (!resolved) throw new Error("not_found");

  await haServiceCall(config, "update_item", {
    entity_id: config.entityId,
    item: resolved.key,
    rename: trimmed,
  });

  const after = await haListRead(config);
  const updated =
    after.find((i) => i.id === resolved.item.id && i.content === trimmed) ??
    after.find((i) => i.content === trimmed);
  if (!updated) {
    // uid may change on rename in some HA versions — synthesize from request
    return {
      id: resolved.item.id,
      content: trimmed,
      order: resolved.item.order,
      created_at: resolved.item.created_at,
      updated_at: nowIso(),
    };
  }
  return updated;
}
