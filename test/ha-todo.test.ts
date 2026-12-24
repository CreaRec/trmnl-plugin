import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractHaTodoItems,
  isHaListBackend,
  resolveHaTodoConfig,
} from "../src/ha-todo.js";
import {
  buildShoppingPayload,
  closeListStore,
  listAdd,
  listAddMany,
  listDelete,
  listRead,
  listUpdate,
} from "../src/list-store.js";

const HA_URL = "http://homeassistant.local:8123";
const HA_TOKEN = "test-token";
const ENTITY = "todo.shopping_list";

type MockItem = { uid: string; summary: string; status?: string };

function getItemsResponse(items: MockItem[]) {
  return {
    service_response: {
      [ENTITY]: { items },
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ha-todo helpers", () => {
  afterEach(() => {
    delete process.env.HA_URL;
    delete process.env.HA_TOKEN;
    delete process.env.HA_TODO_ENTITY;
  });

  it("resolveHaTodoConfig requires both URL and token", () => {
    expect(resolveHaTodoConfig({})).toBeNull();
    expect(resolveHaTodoConfig({ HA_URL })).toBeNull();
    expect(resolveHaTodoConfig({ HA_TOKEN })).toBeNull();
    expect(
      resolveHaTodoConfig({ HA_URL, HA_TOKEN, HA_TODO_ENTITY: "todo.other" }),
    ).toEqual({
      url: HA_URL,
      token: HA_TOKEN,
      entityId: "todo.other",
    });
    expect(resolveHaTodoConfig({ HA_URL: `${HA_URL}/`, HA_TOKEN })).toEqual({
      url: HA_URL,
      token: HA_TOKEN,
      entityId: ENTITY,
    });
    expect(isHaListBackend({ HA_URL, HA_TOKEN })).toBe(true);
    expect(isHaListBackend({})).toBe(false);
  });

  it("extractHaTodoItems handles wrapped and top-level shapes", () => {
    const items = [{ uid: "a", summary: "Milk" }];
    expect(
      extractHaTodoItems(
        { service_response: { [ENTITY]: { items } } },
        ENTITY,
      ),
    ).toEqual(items);
    expect(
      extractHaTodoItems({ [ENTITY]: { items } }, ENTITY),
    ).toEqual(items);
    expect(extractHaTodoItems(null, ENTITY)).toEqual([]);
    expect(extractHaTodoItems({ service_response: {} }, ENTITY)).toEqual([]);
  });
});

describe("HA list backend", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let store: MockItem[];

  beforeEach(() => {
    closeListStore();
    process.env.HA_URL = HA_URL;
    process.env.HA_TOKEN = HA_TOKEN;
    delete process.env.HA_TODO_ENTITY;
    store = [];
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const auth = (init?.headers as Record<string, string>)?.Authorization;

      expect(auth).toBe(`Bearer ${HA_TOKEN}`);
      expect(
        (init?.headers as Record<string, string>)?.["Content-Type"],
      ).toBe("application/json");

      if (url.includes("/api/services/todo/get_items")) {
        expect(body).toEqual({
          entity_id: ENTITY,
          status: "needs_action",
        });
        expect(url).toContain("return_response");
        return jsonResponse(getItemsResponse(store));
      }

      if (url.includes("/api/services/todo/add_item")) {
        const summary = String(body.item);
        const uid = `uid-${store.length + 1}-${summary}`;
        store.push({ uid, summary, status: "needs_action" });
        return jsonResponse([]);
      }

      if (url.includes("/api/services/todo/remove_item")) {
        const key = String(body.item);
        const idx = store.findIndex((i) => i.uid === key || i.summary === key);
        if (idx >= 0) store.splice(idx, 1);
        return jsonResponse([]);
      }

      if (url.includes("/api/services/todo/update_item")) {
        const key = String(body.item);
        const rename = String(body.rename);
        const item = store.find((i) => i.uid === key || i.summary === key);
        if (item) item.summary = rename;
        return jsonResponse([]);
      }

      return jsonResponse({ error: "unexpected" }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.HA_URL;
    delete process.env.HA_TOKEN;
    delete process.env.HA_TODO_ENTITY;
    closeListStore();
  });

  it("list_read maps HA items to existing shape", async () => {
    store = [
      { uid: "u1", summary: "Milk", status: "needs_action" },
      { uid: "u2", summary: "Eggs", status: "needs_action" },
    ];
    const items = await listRead();
    expect(items).toEqual([
      {
        id: "u1",
        content: "Milk",
        order: 1,
        created_at: expect.any(String),
        updated_at: expect.any(String),
      },
      {
        id: "u2",
        content: "Eggs",
        order: 2,
        created_at: expect.any(String),
        updated_at: expect.any(String),
      },
    ]);
  });

  it("list_read falls back to summary when uid missing", async () => {
    store = [{ uid: "", summary: "Bread" } as MockItem];
    const items = await listRead();
    expect(items[0]).toMatchObject({ id: "Bread", content: "Bread", order: 1 });
  });

  it("list_add supports single string and array", async () => {
    const one = await listAdd({ content: "Milk" });
    expect(one).toMatchObject({ content: "Milk", order: 1 });
    expect(one.id).toMatch(/^uid-/);

    const many = await listAddMany({ contents: ["Eggs", "Butter"] });
    expect(many.map((i) => i.content)).toEqual(["Eggs", "Butter"]);
    expect((await listRead()).map((i) => i.content)).toEqual([
      "Milk",
      "Eggs",
      "Butter",
    ]);

    const addCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("add_item"),
    );
    expect(addCalls).toHaveLength(3);
  });

  it("list_delete removes by id and reports missing", async () => {
    store = [
      { uid: "u1", summary: "Milk" },
      { uid: "u2", summary: "Eggs" },
    ];
    const result = await listDelete(["u1", "missing-id"]);
    expect(result).toEqual({ deleted: ["u1"], missing: ["missing-id"] });
    expect(store.map((i) => i.uid)).toEqual(["u2"]);

    const removeBodies = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("remove_item"))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(removeBodies).toEqual([{ entity_id: ENTITY, item: "u1" }]);
  });

  it("list_update renames via HA update_item", async () => {
    store = [{ uid: "u1", summary: "Milk" }];
    const updated = await listUpdate({ id: "u1", content: "Oat milk" });
    expect(updated).toMatchObject({ id: "u1", content: "Oat milk" });
    expect(store[0]?.summary).toBe("Oat milk");

    const updateBodies = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("update_item"))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(updateBodies).toEqual([
      { entity_id: ENTITY, item: "u1", rename: "Oat milk" },
    ]);
  });

  it("buildShoppingPayload reads from HA backend", async () => {
    store = [
      { uid: "u1", summary: "Apples" },
      { uid: "u2", summary: "Bananas" },
    ];
    const payload = await buildShoppingPayload({ label: "Groceries" });
    expect(payload).toEqual({
      label: "Groceries",
      items: [
        { id: "u1", content: "Apples", order: 1 },
        { id: "u2", content: "Bananas", order: 2 },
      ],
      configured: true,
      error: null,
    });
  });

  it("buildShoppingPayload surfaces HA errors", async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error("ECONNREFUSED");
    });
    const payload = await buildShoppingPayload({ label: "ToDo list" });
    expect(payload.configured).toBe(true);
    expect(payload.items).toEqual([]);
    expect(payload.error).toMatch(/ha_unreachable/);
  });

  it("rejects empty add content", async () => {
    await expect(listAdd({ content: "  " })).rejects.toThrow("content_required");
  });
});
