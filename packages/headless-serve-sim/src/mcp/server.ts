import type { Readable, Writable } from "node:stream";

/**
 * A Model Context Protocol server over stdio: newline-delimited JSON-RPC 2.0.
 * Only tools are offered. Calls run one at a time, in the order they arrive,
 * so actions on a device never interleave.
 */

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, any>): Promise<McpToolResult>;
}

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

interface Request {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: any;
}

export async function serveMcp(
  input: Readable,
  output: Writable,
  info: { name: string; version: string },
  tools: readonly McpTool[],
): Promise<void> {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const send = (message: object) => output.write(`${JSON.stringify(message)}\n`);

  const handle = async (req: Request): Promise<object | undefined> => {
    switch (req.method) {
      case "initialize": {
        const asked = req.params?.protocolVersion;
        return {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: info,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        };
      case "tools/call": {
        const tool = byName.get(req.params?.name);
        if (!tool)
          return {
            content: [{ type: "text", text: `Unknown tool: ${req.params?.name}` }],
            isError: true,
          };
        try {
          return await tool.run(req.params?.arguments ?? {});
        } catch (err) {
          return {
            content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          };
        }
      }
      default:
        return undefined;
    }
  };

  let buf = "";
  let queue = Promise.resolve();
  const dispatch = (line: string) => {
    let req: Request;
    try {
      req = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    queue = queue.then(async () => {
      const result = await handle(req);
      if (req.id === undefined) return; // a notification
      if (result === undefined) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        });
      } else {
        send({ jsonrpc: "2.0", id: req.id, result });
      }
    });
  };

  await new Promise<void>((resolve) => {
    input.on("data", (chunk) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) dispatch(line);
      }
    });
    input.on("end", resolve);
    input.on("close", resolve);
  });
  await queue;
}
