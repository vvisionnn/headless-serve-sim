import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { serveMcp, type McpTool } from "../mcp/server";

/** Feed requests to the server and collect its responses, one JSON object per line. */
async function exchange(tools: McpTool[], requests: object[]): Promise<any[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: any[] = [];
  let buf = "";
  output.on("data", (chunk) => {
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
    }
  });
  const done = serveMcp(input, output, { name: "headless-serve-sim", version: "test" }, tools);
  for (const r of requests) input.write(`${JSON.stringify(r)}\n`);
  input.end();
  await done;
  return lines;
}

const echo: McpTool = {
  name: "echo",
  description: "Echo the text back",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  async run(args) {
    return { content: [{ type: "text", text: String(args.text) }] };
  },
};

const broken: McpTool = {
  name: "broken",
  description: "Always fails",
  inputSchema: { type: "object", properties: {} },
  async run() {
    throw new Error("device not connected");
  },
};

describe("MCP server", () => {
  test("answers initialize with its tool capability and identity", async () => {
    const [res] = await exchange(
      [echo],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        },
      ],
    );
    expect(res).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "headless-serve-sim" },
      },
    });
  });

  test("lists tools with their schemas", async () => {
    const [res] = await exchange([echo], [{ jsonrpc: "2.0", id: 2, method: "tools/list" }]);
    expect(res.result.tools).toEqual([
      { name: "echo", description: "Echo the text back", inputSchema: echo.inputSchema },
    ]);
  });

  test("calls a tool and returns its content", async () => {
    const [res] = await exchange(
      [echo],
      [
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "echo", arguments: { text: "hi" } },
        },
      ],
    );
    expect(res.result).toEqual({ content: [{ type: "text", text: "hi" }] });
  });

  test("a failing tool is a tool error the agent can read, not a protocol error", async () => {
    const [res] = await exchange(
      [broken],
      [{ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "broken", arguments: {} } }],
    );
    expect(res.result).toEqual({
      content: [{ type: "text", text: "device not connected" }],
      isError: true,
    });
  });

  test("an unknown method is a JSON-RPC error; notifications get no reply", async () => {
    const lines = await exchange(
      [echo],
      [
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 5, method: "nope" },
        { jsonrpc: "2.0", id: 6, method: "ping" },
      ],
    );
    expect(lines).toEqual([
      { jsonrpc: "2.0", id: 5, error: { code: -32601, message: "Method not found: nope" } },
      { jsonrpc: "2.0", id: 6, result: {} },
    ]);
  });

  test("an older client gets the protocol version it asked for when supported", async () => {
    const [res] = await exchange(
      [echo],
      [
        {
          jsonrpc: "2.0",
          id: 7,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {} },
        },
      ],
    );
    expect(res.result.protocolVersion).toBe("2024-11-05");
  });
});
