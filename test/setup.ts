import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";
import { closeListStore } from "../src/list-store.js";

const tmpDb = path.join(
  os.tmpdir(),
  `trmnl-vitest-list-${process.pid}.db`,
);

beforeAll(() => {
  process.env.LIST_DB_PATH = tmpDb;
  delete process.env.HA_URL;
  delete process.env.HA_TOKEN;
  delete process.env.HA_TODO_ENTITY;
});

afterAll(() => {
  closeListStore();
  try {
    fs.unlinkSync(tmpDb);
  } catch {
    // ignore
  }
});
