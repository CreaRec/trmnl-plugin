import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  listAddMany,
  listDelete,
  listRead,
  listUpdate,
  type ListItem,
} from "./list-store.js";

function jsonText(data: unknown): { content: { type: "text"; text: string }[] } {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message: string): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function publicItem(item: ListItem): {
  id: string;
  content: string;
  order: number;
  created_at: string;
  updated_at: string;
} {
  return {
    id: item.id,
    content: item.content,
    order: item.order,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
}

/** Build a fresh MCP server with the four list tools (stateless per request). */
export function createListMcpServer(dbPath?: string): McpServer {
  const server = new McpServer({
    name: "trmnl-plugin-list",
    version: "0.3.1",
  });

  server.registerTool(
    "list_read",
    {
      title: "Read list",
      description:
        "Return all items from the fridge list, ordered by the `order` field ascending. Use this to see the current list before adding, updating, or deleting.",
      inputSchema: {},
    },
    async () => {
      const items = (await listRead(dbPath)).map(publicItem);
      return jsonText({ items });
    },
  );

  server.registerTool(
    "list_add",
    {
      title: "Add list item(s)",
      description:
        "Add one or more items to the fridge list. Pass `content` as a string or an array of strings. Optional `position` is a 0-based index among current items (omit to append). Returns the created item(s).",
      inputSchema: {
        content: z
          .union([z.string(), z.array(z.string())])
          .describe("Item text, or an array of texts to add in order"),
        position: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Optional 0-based insert position among current items; omit to append",
          ),
      },
    },
    async (args) => {
      try {
        const raw = args.content;
        const contents = (Array.isArray(raw) ? raw : [raw]).map((c) =>
          String(c),
        );
        if (contents.length === 0) {
          return errorResult("content_required");
        }
        const created = (
          await listAddMany({
            contents,
            position: args.position,
            dbPath,
          })
        ).map(publicItem);
        return jsonText(
          created.length === 1 ? { item: created[0] } : { items: created },
        );
      } catch (err) {
        return errorResult(
          err instanceof Error ? err.message : "list_add_failed",
        );
      }
    },
  );

  server.registerTool(
    "list_delete",
    {
      title: "Delete list item(s)",
      description:
        "Delete list item(s) by id. Accepts a single `id` string or an `ids` array. Returns which ids were deleted and which were missing.",
      inputSchema: {
        id: z
          .string()
          .optional()
          .describe("Single item id to delete"),
        ids: z
          .array(z.string())
          .optional()
          .describe("Multiple item ids to delete"),
      },
    },
    async (args) => {
      const ids: string[] = [];
      if (args.ids) ids.push(...args.ids);
      if (args.id) ids.push(args.id);
      if (ids.length === 0) {
        return errorResult("id_required");
      }
      const result = await listDelete(ids, dbPath);
      return jsonText(result);
    },
  );

  server.registerTool(
    "list_update",
    {
      title: "Update list item",
      description:
        "Update an existing list item by `id`. Set `content` and/or `order` (sort key). Returns the updated item.",
      inputSchema: {
        id: z.string().describe("Item id to update"),
        content: z
          .string()
          .optional()
          .describe("New item text"),
        order: z
          .number()
          .int()
          .optional()
          .describe("New sort order (lower appears first)"),
      },
    },
    async (args) => {
      try {
        const item = await listUpdate({
          id: args.id,
          content: args.content,
          order: args.order,
          dbPath,
        });
        return jsonText({ item: publicItem(item) });
      } catch (err) {
        return errorResult(
          err instanceof Error ? err.message : "list_update_failed",
        );
      }
    },
  );

  return server;
}

export function resolveMcpToken(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env.MCP_TOKEN?.trim();
  return raw || null;
}

/** If MCP_TOKEN is set, require Authorization: Bearer <token>. */
export function isAuthorizedMcpRequest(
  req: IncomingMessage,
  expected: string | null = resolveMcpToken(),
): boolean {
  if (!expected) return true;
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  return match[1] === expected;
}

async function readJsonBody(
  req: IncomingMessage,
  limitBytes = 1_000_000,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limitBytes) {
      throw new Error("body_too_large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw) as unknown;
}

/**
 * Handle Streamable HTTP MCP at `/mcp` (stateless: new server+transport per request).
 */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: { dbPath?: string } = {},
): Promise<void> {
  if (!isAuthorizedMcpRequest(req)) {
    res.writeHead(401, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  const method = req.method?.toUpperCase() ?? "GET";
  if (method !== "POST" && method !== "GET" && method !== "DELETE") {
    res.writeHead(405, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  let body: unknown;
  try {
    body = method === "POST" ? await readJsonBody(req) : undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : "invalid_body";
    const status = message === "body_too_large" ? 413 : 400;
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32700, message },
        id: null,
      }),
    );
    return;
  }

  const server = createListMcpServer(options.dbPath);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "internal_error",
          },
          id: null,
        }),
      );
    }
  }
}
