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
  dbPath = path.join(
    os.tmpdir(),
    `trmnl-list-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
  );
});

afterEach(() => {
  closeListStore();
  try {
    fs.unlinkSync(dbPath);
  } catch {
    // ignore
  }
});

describe("list-store", () => {
  it("adds, reads ordered, updates, and deletes items", () => {
    const a = listAdd({ content: "Milk", dbPath });
    const b = listAdd({ content: "Eggs", dbPath });
    expect(a.id).toMatch(/^\d+$/);
    expect(listRead(dbPath).map((i) => i.content)).toEqual(["Milk", "Eggs"]);

    const updated = listUpdate({
      id: a.id,
      content: "Oat milk",
      order: 10,
      dbPath,
    });
    expect(updated.content).toBe("Oat milk");
    expect(updated.order).toBe(10);
    expect(listRead(dbPath).map((i) => i.content)).toEqual(["Eggs", "Oat milk"]);

    const del = listDelete([a.id, "999"], dbPath);
    expect(del.deleted).toEqual([a.id]);
    expect(del.missing).toEqual(["999"]);
    expect(listRead(dbPath).map((i) => i.content)).toEqual(["Eggs"]);
    expect(b.content).toBe("Eggs");
  });

  it("inserts at position and supports multi-add", () => {
    listAdd({ content: "A", dbPath });
    listAdd({ content: "C", dbPath });
    listAdd({ content: "B", position: 1, dbPath });
    expect(listRead(dbPath).map((i) => i.content)).toEqual(["A", "B", "C"]);

    const created = listAddMany({
      contents: ["D", "E"],
      position: 1,
      dbPath,
    });
    expect(created.map((i) => i.content)).toEqual(["D", "E"]);
    expect(listRead(dbPath).map((i) => i.content)).toEqual([
      "A",
      "D",
      "E",
      "B",
      "C",
    ]);
  });

  it("rejects empty content and missing updates", () => {
    expect(() => listAdd({ content: "  ", dbPath })).toThrow("content_required");
    const item = listAdd({ content: "X", dbPath });
    expect(() => listUpdate({ id: item.id, dbPath })).toThrow("nothing_to_update");
    expect(() =>
      listUpdate({ id: "999", content: "Nope", dbPath }),
    ).toThrow("not_found");
  });

  it("builds shopping payload without cache; always configured", () => {
    listAdd({ content: "Bread", dbPath });
    const payload = buildShoppingPayload({
      dbPath,
      label: "ToDo list",
    });
    expect(payload).toEqual({
      label: "ToDo list",
      items: [{ id: expect.stringMatching(/^\d+$/), content: "Bread", order: 1 }],
      configured: true,
      error: null,
    });

    listAdd({ content: "Butter", dbPath });
    const again = buildShoppingPayload({ dbPath, label: "ToDo list" });
    expect(again.items.map((i) => i.content)).toEqual(["Bread", "Butter"]);
    expect(again.configured).toBe(true);
  });

  it("defaults shopping label to ToDo list when omitted", () => {
    expect(buildShoppingPayload({ dbPath }).label).toBe("ToDo list");
  });
});
