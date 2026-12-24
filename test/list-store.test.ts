import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildShoppingPayload,
  closeListStore,
  listAdd,
  listAddMany,
  listDelete,
  listRead,
  listUpdate,
} from "../src/list-store.js";

let dbPath: string;

beforeEach(() => {
  closeListStore();
  delete process.env.HA_URL;
  delete process.env.HA_TOKEN;
  delete process.env.HA_TODO_ENTITY;
  dbPath = path.join(
    os.tmpdir(),
    `trmnl-list-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
  );
});

afterEach(() => {
  closeListStore();
  delete process.env.HA_URL;
  delete process.env.HA_TOKEN;
  delete process.env.HA_TODO_ENTITY;
  try {
    fs.unlinkSync(dbPath);
  } catch {
    // ignore
  }
});

describe("list-store", () => {
  it("adds, reads ordered, updates, and deletes items", async () => {
    const a = await listAdd({ content: "Milk", dbPath });
    const b = await listAdd({ content: "Eggs", dbPath });
    expect(a.id).toMatch(/^\d+$/);
    expect((await listRead(dbPath)).map((i) => i.content)).toEqual([
      "Milk",
      "Eggs",
    ]);

    const updated = await listUpdate({
      id: a.id,
      content: "Oat milk",
      order: 10,
      dbPath,
    });
    expect(updated.content).toBe("Oat milk");
    expect(updated.order).toBe(10);
    expect((await listRead(dbPath)).map((i) => i.content)).toEqual([
      "Eggs",
      "Oat milk",
    ]);

    const del = await listDelete([a.id, "999"], dbPath);
    expect(del.deleted).toEqual([a.id]);
    expect(del.missing).toEqual(["999"]);
    expect((await listRead(dbPath)).map((i) => i.content)).toEqual(["Eggs"]);
    expect(b.content).toBe("Eggs");
  });

  it("inserts at position and supports multi-add", async () => {
    await listAdd({ content: "A", dbPath });
    await listAdd({ content: "C", dbPath });
    await listAdd({ content: "B", position: 1, dbPath });
    expect((await listRead(dbPath)).map((i) => i.content)).toEqual([
      "A",
      "B",
      "C",
    ]);

    const created = await listAddMany({
      contents: ["D", "E"],
      position: 1,
      dbPath,
    });
    expect(created.map((i) => i.content)).toEqual(["D", "E"]);
    expect((await listRead(dbPath)).map((i) => i.content)).toEqual([
      "A",
      "D",
      "E",
      "B",
      "C",
    ]);
  });

  it("rejects empty content and missing updates", async () => {
    await expect(listAdd({ content: "  ", dbPath })).rejects.toThrow(
      "content_required",
    );
    const item = await listAdd({ content: "X", dbPath });
    await expect(listUpdate({ id: item.id, dbPath })).rejects.toThrow(
      "nothing_to_update",
    );
    await expect(
      listUpdate({ id: "999", content: "Nope", dbPath }),
    ).rejects.toThrow("not_found");
  });

  it("builds shopping payload without cache; always configured", async () => {
    await listAdd({ content: "Bread", dbPath });
    const payload = await buildShoppingPayload({
      dbPath,
      label: "ToDo list",
    });
    expect(payload).toEqual({
      label: "ToDo list",
      items: [
        { id: expect.stringMatching(/^\d+$/), content: "Bread", order: 1 },
      ],
      configured: true,
      error: null,
    });

    await listAdd({ content: "Butter", dbPath });
    const again = await buildShoppingPayload({ dbPath, label: "ToDo list" });
    expect(again.items.map((i) => i.content)).toEqual(["Bread", "Butter"]);
    expect(again.configured).toBe(true);
  });

  it("defaults shopping label to ToDo list when omitted", async () => {
    expect((await buildShoppingPayload({ dbPath })).label).toBe("ToDo list");
  });
});
