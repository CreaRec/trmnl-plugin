import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeListStore, listAdd, listRead } from "../src/list-store.js";
import { createServer } from "../src/server.js";

const servers: ReturnType<typeof createServer>[] = [];
let dbPath: string;

beforeEach(() => {
  closeListStore();
  dbPath = path.join(
    os.tmpdir(),
    `trmnl-mcp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
  );
  process.env.LIST_DB_PATH = dbPath;
  delete process.env.MCP_TOKEN;
  delete process.env.HA_URL;
  delete process.env.HA_TOKEN;
  delete process.env.HA_TODO_ENTITY;
});

afterEach(async () => {
  delete process.env.LIST_DB_PATH;
  delete process.env.MCP_TOKEN;
  delete process.env.HA_URL;
  delete process.env.HA_TOKEN;
  delete process.env.HA_TODO_ENTITY;
  closeListStore();
  try {
    fs.unlinkSync(dbPath);
  } catch {
    // ignore
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    ),
  );
});

async function listen(): Promise<string> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function mcpCall(
  base: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function parseMcpJson(res: Response): Promise<unknown> {
  const ctype = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ctype.includes("text/event-stream")) {
    const dataLines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines.at(-1);
    if (!last) throw new Error(`no SSE data in: ${text}`);
    return JSON.parse(last) as unknown;
  }
  return JSON.parse(text) as unknown;
}

describe("MCP /mcp list tools", () => {
  it("requires bearer token when MCP_TOKEN is set", async () => {
    process.env.MCP_TOKEN = "secret-token";
    const base = await listen();
    const denied = await mcpCall(base, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
    expect(denied.status).toBe(401);

    const ok = await mcpCall(
      base,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      },
      { Authorization: "Bearer secret-token" },
    );
    expect(ok.status).toBe(200);
  });

  it("lists tools and mutates the SQLite store", async () => {
    const base = await listen();

    const initRes = await mcpCall(base, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
    expect(initRes.status).toBe(200);
    const initBody = (await parseMcpJson(initRes)) as {
      result?: { serverInfo?: { name: string } };
    };
    expect(initBody.result?.serverInfo?.name).toBe("trmnl-plugin-list");

    const toolsRes = await mcpCall(base, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(toolsRes.status).toBe(200);
    const toolsBody = (await parseMcpJson(toolsRes)) as {
      result?: { tools?: { name: string }[] };
    };
    const names = (toolsBody.result?.tools ?? []).map((t) => t.name).sort();
    expect(names).toEqual([
      "list_add",
      "list_delete",
      "list_read",
      "list_update",
    ]);

    const addRes = await mcpCall(base, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "list_add",
        arguments: { content: ["Milk", "Eggs"] },
      },
    });
    expect(addRes.status).toBe(200);
    const addBody = (await parseMcpJson(addRes)) as {
      result?: { content?: { text?: string }[]; isError?: boolean };
    };
    expect(addBody.result?.isError).toBeFalsy();
    const added = JSON.parse(addBody.result?.content?.[0]?.text ?? "{}") as {
      items: { id: string; content: string }[];
    };
    expect(added.items.map((i) => i.content)).toEqual(["Milk", "Eggs"]);

    expect((await listRead(dbPath)).map((i) => i.content)).toEqual([
      "Milk",
      "Eggs",
    ]);

    const eggId = added.items[1]!.id;
    const updRes = await mcpCall(base, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "list_update",
        arguments: { id: eggId, content: "Free-range eggs", order: 0 },
      },
    });
    expect(updRes.status).toBe(200);

    const readRes = await mcpCall(base, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_read", arguments: {} },
    });
    const readBody = (await parseMcpJson(readRes)) as {
      result?: { content?: { text?: string }[] };
    };
    const read = JSON.parse(readBody.result?.content?.[0]?.text ?? "{}") as {
      items: { content: string }[];
    };
    expect(read.items.map((i) => i.content)).toEqual([
      "Free-range eggs",
      "Milk",
    ]);

    await mcpCall(base, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "list_delete",
        arguments: { ids: [eggId] },
      },
    });
    expect((await listRead(dbPath)).map((i) => i.content)).toEqual(["Milk"]);
  });

  it("poll shopping block reflects MCP writes immediately", async () => {
    process.env.TRMNL_POLL_TOKEN = "11111111-2222-4333-8444-555555555555";
    await listAdd({ content: "From store", dbPath });
    const base = await listen();
    const res = await fetch(
      `${base}/poll/11111111-2222-4333-8444-555555555555`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      shopping: { configured: boolean; items: { content: string }[] };
    };
    expect(body.shopping.configured).toBe(true);
    expect(body.shopping.items.map((i) => i.content)).toEqual(["From store"]);
    delete process.env.TRMNL_POLL_TOKEN;
  });
});
