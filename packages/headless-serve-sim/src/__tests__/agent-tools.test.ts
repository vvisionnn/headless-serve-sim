import { describe, expect, test } from "bun:test";
import type { DeviceBackend } from "../backend/types";
import { createTools, type ToolHost } from "../agent/tools";
import type { McpTool } from "../mcp/server";

const PHONE = "00008112-0001193E21FB401E";

const tree = [
  {
    AXUniqueId: null,
    AXLabel: "Settings",
    AXValue: null,
    enabled: true,
    frame: { x: 0, y: 0, width: 1000, height: 2000 },
    role_description: "",
    type: "Application",
    pid: 1634,
    children: [
      {
        AXUniqueId: "com.apple.settings.general",
        AXLabel: "General",
        AXValue: null,
        enabled: true,
        frame: { x: 100, y: 500, width: 200, height: 100 },
        role_description: "Button",
        type: "Button",
        children: [],
      },
    ],
  },
];

function fakeHost(overrides: Partial<ToolHost> = {}) {
  const sent: Array<{ tag: number; payload: any }> = [];
  const backendCalls: string[] = [];
  const backend = new Proxy({} as DeviceBackend, {
    get: (_t, prop: string) =>
      prop === "udid"
        ? PHONE
        : prop === "kind"
          ? "physical"
          : async (...args: unknown[]) => {
              backendCalls.push(`${prop}(${args.map((a) => JSON.stringify(a)).join(",")})`);
              return prop === "listApps" ? [] : undefined;
            },
  });
  const host: ToolHost = {
    async listDevices() {
      return [
        { udid: PHONE, name: "iPad", kind: "physical", state: "connected", connection: "usb" },
      ];
    },
    resolveDevice: (q) => (q === "iPad" || q === PHONE ? PHONE : null),
    async ensureServer() {
      return { url: "http://helper", wsUrl: "ws://helper/ws" };
    },
    backend: () => backend,
    async bootSimulator() {},
    async shutdownSimulator() {},
    openInput: () => ({
      async send(tag, payload) {
        sent.push({ tag, payload });
      },
      close() {},
    }),
    async fetch(url) {
      if (url.startsWith("http://helper/ax")) return new Response(JSON.stringify(tree));
      return new Response("{}", { status: 404 });
    },
    async simulatorScreenshot() {
      return new Uint8Array();
    },
    async toJpeg() {
      return new Uint8Array([1, 2, 3]);
    },
    async run() {
      throw new Error("no commands in tests");
    },
    start() {
      throw new Error("no commands in tests");
    },
    tempPath: (name) => `/tmp/${name}`,
    readFile: () => new Uint8Array(),
    writeFile() {},
    async listTeams() {
      return [{ id: "89992K22Z7", name: "Andy Wen" }];
    },
    developmentTeam: () => null,
    saveDevelopmentTeam() {},
    ...overrides,
  };
  const tools = new Map(createTools(host).map((t) => [t.name, t] as [string, McpTool]));
  const call = (name: string, args: Record<string, unknown> = {}) => tools.get(name)!.run(args);
  return { call, sent, backendCalls, tools };
}

describe("agent tools", () => {
  test("tap_text taps the matching element's centre, selecting the only device", async () => {
    const { call, sent } = await fakeHost();
    const res = await call("tap_text", { text: "general" });
    expect(res.content[0]).toEqual({ type: "text", text: 'Tapped e1 "General".' });
    expect(sent.map((s) => [s.tag, s.payload.type])).toEqual([
      [0x03, "begin"],
      [0x03, "end"],
    ]);
    expect(sent[0]!.payload).toMatchObject({ x: 0.2, y: 0.275, space: "interface" });
  });

  test("with several devices, the one already being served is used", async () => {
    const { call, sent } = await fakeHost({
      async listDevices() {
        return [
          {
            udid: "00008160-001958E93C50000A",
            name: "iPhone",
            kind: "physical",
            state: "connected",
          },
          { udid: PHONE, name: "iPad", kind: "physical", state: "connected", serving: true },
        ];
      },
    });
    await call("press_button", { button: "home" });
    expect(sent).toHaveLength(1);
  });

  test("list_elements lists elements with refs and frames in points", async () => {
    const { call } = await fakeHost();
    const res = await call("list_elements");
    expect(res.content[0]).toEqual({
      type: "text",
      text: 'Screen 1000x2000 points, 1 elements.\ne1 Button "General" id=com.apple.settings.general (100,500 200x100)',
    });
  });

  test("type_text pastes text a keyboard cannot type", async () => {
    const { call, sent, backendCalls } = await fakeHost();
    await call("type_text", { text: "héllo 👋" });
    expect(backendCalls).toEqual(['setClipboard("héllo 👋")']);
    expect(sent.map((s) => [s.tag, s.payload.type, s.payload.usage])).toEqual([
      [0x06, "down", 0xe3],
      [0x06, "down", 0x19],
      [0x06, "up", 0x19],
      [0x06, "up", 0xe3],
    ]);
  });

  test("build_and_run on a device without a team asks the agent to have the user pick one", async () => {
    const { call } = await fakeHost();
    const res = await call("build_and_run", { project: "App.xcodeproj", scheme: "App" });
    expect(res.isError).toBe(true);
    const message = (res.content[0] as { text: string }).text;
    expect(message).toContain("Ask the user which Apple development team");
    expect(message).toContain("89992K22Z7 (Andy Wen)");
  });

  test("rotate turns the device through its helper, in interface orientation names", async () => {
    const { call, sent, backendCalls } = await fakeHost();
    await call("rotate", { orientation: "landscape_left" });
    expect(sent).toEqual([{ tag: 0x07, payload: { orientation: "landscape_left" } }]);
    expect(backendCalls).toEqual([]);
  });

  test("get_foreground_app names the app from its process on a device", async () => {
    const { call, backendCalls } = await fakeHost();
    const res = await call("get_foreground_app");
    expect(backendCalls).toEqual(["appForProcess(1634)"]);
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({
      bundleId: null,
      name: "Settings",
      pid: 1634,
    });
  });

  test("get_foreground_app says when the system, not an app, is in front", async () => {
    const SIM = "E0EC11D4-8F5A-4074-9501-A4EC5F91E44C";
    const { call } = await fakeHost({
      async listDevices() {
        return [{ udid: SIM, name: "iPhone", kind: "simulator", state: "Booted" }];
      },
      resolveDevice: () => SIM,
      async fetch(url) {
        if (url.endsWith("/foreground"))
          return new Response(JSON.stringify({ bundleId: "com.apple.springboard", pid: 7 }));
        return new Response(JSON.stringify(tree));
      },
    });
    const res = await call("get_foreground_app");
    expect((res.content[0] as { text: string }).text).toContain(
      "The home screen or a system alert is in front",
    );
  });

  test("after launching an app the next tree is fetched fresh", async () => {
    const urls: string[] = [];
    const { call } = await fakeHost({
      async fetch(url) {
        urls.push(url);
        return new Response(JSON.stringify(tree));
      },
    });
    await call("launch_app", { bundle_id: "com.example.app" });
    await call("list_elements");
    await call("list_elements");
    expect(urls.filter((u) => u.includes("/ax")).map((u) => u.includes("fresh=1"))).toEqual([
      true,
      false,
    ]);
  });

  test("scroll_to scrolls the column an off-screen element is in, towards it", async () => {
    // A split view: the element is in the sidebar (x 0..300), below the screen.
    const at = (y: number) => [
      {
        ...tree[0],
        children: [
          {
            ...tree[0]!.children[0]!,
            AXLabel: "Privacy",
            frame: { x: 0, y, width: 300, height: 100 },
          },
        ],
      },
    ];
    const trees = [at(2500), at(1500)];
    const { call, sent } = await fakeHost({
      async fetch(url) {
        return new Response(JSON.stringify(url.includes("/ax") ? (trees.shift() ?? at(1500)) : {}));
      },
    });
    const res = await call("scroll_to", { element: "Privacy" });
    expect((res.content[0] as { text: string }).text).toContain("after 1 scrolls");
    const touches = sent.filter((s) => s.tag === 0x03);
    expect(touches[0]!.payload.x).toBeCloseTo(0.15);
    // The finger moves up, so the content moves up and shows what is below.
    expect(touches.at(-1)!.payload.y).toBeLessThan(touches[0]!.payload.y);
  });

  test("scroll_to tries the next column when scrolling stops changing the screen", async () => {
    // A split view whose sidebar (x 0..300) holds the target, not yet in the tree.
    const item = (label: string, x: number, y: number) => ({
      ...tree[0]!.children[0]!,
      AXLabel: label,
      frame: { x, y, width: 280, height: 50 },
    });
    const sidebar = (labels: string[]) => labels.map((l, i) => item(l, 10, 100 + i * 60));
    const detail = ["B1", "B2", "B3", "B4"].map((l, i) => item(l, 400, 100 + i * 60));
    let sidebarScrolls = 0;
    let lastBeginX = 0;
    const { call } = await fakeHost({
      openInput: () => ({
        async send(tag, payload) {
          if (tag !== 0x03) return;
          const touch = payload as { type: string; x: number };
          if (touch.type === "begin") lastBeginX = touch.x;
          if (touch.type === "end" && lastBeginX < 0.3) sidebarScrolls++;
        },
        close() {},
      }),
      async fetch() {
        const side = sidebarScrolls > 0 ? ["A4", "A5", "Target"] : ["A1", "A2", "A3"];
        return new Response(
          JSON.stringify([{ ...tree[0], children: [...sidebar(side), ...detail] }]),
        );
      },
    });
    const res = await call("scroll_to", { element: "Target" });
    expect((res.content[0] as { text: string }).text).toContain('"Target"');
    expect(sidebarScrolls).toBe(1);
  });

  test("scroll_to stops when nothing scrolls any more, and says so", async () => {
    const { call } = await fakeHost();
    await expect(call("scroll_to", { element: "Nowhere", max_scrolls: 20 })).rejects.toThrow(
      '"Nowhere" is not on screen, and scrolling no longer changes it',
    );
  });

  test("once the screen size is known, taps at points and screenshots skip the accessibility tree", async () => {
    const urls: string[] = [];
    let orientation = "portrait";
    const { call, sent } = await fakeHost({
      async fetch(url) {
        urls.push(url);
        if (url.endsWith("/config")) return new Response(JSON.stringify({ orientation }));
        if (url.endsWith("/screenshot")) return new Response(new Uint8Array([1]));
        return new Response(JSON.stringify(tree));
      },
    });
    await call("list_elements");
    urls.length = 0;
    await call("press_button", { button: "home" });
    await call("tap", { x: 500, y: 1000 });
    await call("take_screenshot");
    expect(urls.filter((u) => u.includes("/ax"))).toEqual([]);
    expect(sent.at(-1)!.payload).toMatchObject({ x: 0.5, y: 0.5 });
    // Turned sideways, the known size turns with it.
    orientation = "landscape_left";
    await call("tap", { x: 1000, y: 500 });
    expect(sent.at(-1)!.payload).toMatchObject({ x: 0.5, y: 0.5 });
    expect(urls.filter((u) => u.includes("/ax"))).toEqual([]);
  });

  test("after a button that animates the system, the next action waits for it", async () => {
    // Home's transition swallows input for ~300-400 ms (measured on a simulator).
    const { call } = await fakeHost();
    let t = Date.now();
    await call("press_button", { button: "home" });
    expect(Date.now() - t).toBeGreaterThanOrEqual(650);
    t = Date.now();
    await call("press_button", { button: "volume_up" });
    expect(Date.now() - t).toBeLessThan(500);
  });

  test("batch_commands stops at the first failure", async () => {
    const { call, sent } = await fakeHost();
    const res = await call("batch_commands", {
      commands: [
        { tool: "press_button", arguments: { button: "home" } },
        { tool: "tap_text", arguments: { text: "Nowhere" } },
        { tool: "press_button", arguments: { button: "home" } },
      ],
    });
    expect(res.isError).toBe(true);
    expect(sent.filter((s) => s.tag === 0x04)).toHaveLength(1);
    expect((res.content.at(-1) as { text: string }).text).toContain(
      '2. tap_text failed: No element matches "Nowhere"',
    );
  });
});
