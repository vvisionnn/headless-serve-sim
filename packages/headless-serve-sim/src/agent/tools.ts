import type { McpTool, McpToolResult } from "../mcp/server";
import type { CommandRequest, CommandResult, CommandTask } from "../runtime/host-commands";
import { TEXT_SIZE_NAMES } from "../backend/text-size";
import type { Orientation } from "../backend/types";
import { DeviceAgent, type AgentHost, type ElementTarget } from "./agent";
import { centerOf, columns, findElement, formatElements, type NumberedElement } from "./elements";
import type { Point } from "./gestures";

export interface TeamInfo {
  id: string;
  name: string;
}

/** The agent host plus what the build, record and config tools need. */
export interface ToolHost extends AgentHost {
  run(request: CommandRequest): Promise<CommandResult>;
  start(request: CommandRequest): CommandTask;
  tempPath(name: string): string;
  readFile(path: string): Uint8Array;
  writeFile(path: string, data: Uint8Array): void;
  listTeams(): Promise<TeamInfo[]>;
  developmentTeam(): string | null;
  saveDevelopmentTeam(team: string): void;
}

const DEFAULT_SWIPE_MS = 300;
const DEFAULT_LONG_PRESS_MS = 800;
const WAIT_POLL_MS = 500;
const MAX_CRASH_CHARS = 60_000;
const BUILD_TIMEOUT_MS = 30 * 60_000;

const text = (t: string): McpToolResult => ({ content: [{ type: "text", text: t }] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const targetProps = {
  element: {
    type: "string",
    description: 'An element ref from list_elements ("e12"), its identifier, or its label text.',
  },
  x: { type: "number", description: "X in screen points (as in list_elements and screenshots)." },
  y: { type: "number", description: "Y in screen points." },
};

const ACCEPT_LABELS = [
  "allow",
  "allow while using app",
  "allow once",
  "ok",
  "continue",
  "open",
  "yes",
];
const DISMISS_LABELS = [
  "don’t allow",
  "don't allow",
  "cancel",
  "not now",
  "close",
  "dismiss",
  "no",
  "later",
];

function schema(properties: Record<string, unknown>, required: string[] = []) {
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

function direction(d: string): Point {
  switch (d) {
    case "up":
      return { x: 0, y: -1 };
    case "down":
      return { x: 0, y: 1 };
    case "left":
      return { x: -1, y: 0 };
    case "right":
      return { x: 1, y: 0 };
    default:
      throw new Error(`Unknown direction "${d}". Use up, down, left or right.`);
  }
}

/**
 * Every tool the MCP server offers, for simulators and physical devices
 * alike. Coordinates are screen points: the space of list_elements frames and
 * of take_screenshot images.
 */
export function createTools(host: ToolHost): McpTool[] {
  const agent = new DeviceAgent(host);
  let recording: { task: CommandTask | null; path: string; url: string } | null = null;

  const tapTarget = async (args: ElementTarget, count = 1) => {
    const { at, described } = await agent.point(args);
    await agent.tap(at, count);
    return described;
  };

  /** Swipe within the screen's middle band so system edges are not triggered. */
  const swipeDirection = async (
    dir: string,
    distance: number,
    durationMs: number,
    around?: ElementTarget,
  ) => {
    const v = direction(dir);
    const center =
      around?.element || around?.x !== undefined
        ? (await agent.point(around)).at
        : { x: 0.5, y: 0.5 };
    const half = Math.min(0.4, distance / 2);
    const from = { x: center.x - v.x * half, y: center.y - v.y * half };
    const to = { x: center.x + v.x * half, y: center.y + v.y * half };
    await agent.drag(from, to, durationMs);
  };

  const scroll = (dir: string, amount: number, around?: ElementTarget) =>
    // Content scrolls down when the finger moves up.
    swipeDirection(
      { up: "down", down: "up", left: "right", right: "left" }[dir] ?? dir,
      amount,
      350,
      around,
    );

  const visible = (
    els: NumberedElement[],
    screen: { width: number; height: number },
    query: string,
  ) => {
    const el = findElement(els, query);
    if (!el) return undefined;
    const c = centerOf(el);
    return c.x >= 0 && c.y >= 0 && c.x <= screen.width && c.y <= screen.height ? el : undefined;
  };

  const tools: McpTool[] = [
    // ─── Devices ───
    {
      name: "list_devices",
      description:
        "List simulators and connected physical iPhones/iPads, with which one is selected.",
      inputSchema: schema({}),
      async run() {
        const devices = await agent.listDevices();
        if (devices.length === 0) return text("No simulators or devices found.");
        return text(
          devices
            .map((d) =>
              [
                d.kind === "physical" ? "📱" : "🖥",
                d.name,
                d.udid,
                d.kind,
                d.kind === "physical" ? d.connection : d.state,
                d.osVersion ? `iOS ${d.osVersion}` : "",
              ]
                .filter(Boolean)
                .join(" | "),
            )
            .join("\n"),
        );
      },
    },
    {
      name: "select_device",
      description:
        "Select the simulator or physical device to drive, by name or UDID. Boots a simulator if needed.",
      inputSchema: schema({ device: { type: "string" } }, ["device"]),
      async run(args) {
        const d = await agent.select(args.device);
        return text(`Selected ${d.name} (${d.udid}, ${d.kind}).`);
      },
    },
    {
      name: "get_device_info",
      description: "The selected device: name, kind, OS, screen size in points, orientation.",
      inputSchema: schema({}),
      async run() {
        const d = await agent.device();
        const info = (await agent.listDevices()).find((x) => x.udid === d.udid);
        const screen = await agent.screen();
        const config = (await (
          await host.fetch(`${d.server.url}/config`)
        )
          .json()
          .catch(() => ({}))) as {
          interfaceOrientation?: string;
        };
        return text(
          JSON.stringify(
            {
              name: d.name,
              udid: d.udid,
              kind: d.kind,
              model: info?.model ?? null,
              osVersion: info?.osVersion ?? null,
              connection: info?.connection ?? null,
              screen: {
                width: Math.round(screen.width),
                height: Math.round(screen.height),
                unit: "points",
              },
              orientation: config.interfaceOrientation ?? null,
            },
            null,
            2,
          ),
        );
      },
    },
    {
      name: "start_simulator",
      description: "Boot a simulator (by name or UDID) and select it.",
      inputSchema: schema({ device: { type: "string" } }, ["device"]),
      async run(args) {
        const d = await agent.select(args.device);
        if (d.kind !== "simulator")
          throw new Error(`${d.name} is a physical device, not a simulator.`);
        return text(`Booted and selected ${d.name}.`);
      },
    },
    {
      name: "shut_down_simulator",
      description: "Shut down a simulator (the selected one when none is given).",
      inputSchema: schema({ device: { type: "string" } }),
      async run(args) {
        const udid = args.device ? host.resolveDevice(args.device) : (await agent.device()).udid;
        if (!udid) throw new Error(`No simulator named "${args.device}".`);
        const info = (await agent.listDevices()).find((d) => d.udid === udid);
        if (info?.kind !== "simulator") throw new Error("Only simulators can be shut down.");
        agent.forget(udid);
        await host.shutdownSimulator(udid);
        return text(`Shut down ${info.name}.`);
      },
    },

    // ─── Observation ───
    {
      name: "take_screenshot",
      description:
        "See the screen. The image is sized in screen points, so a pixel position is a tap coordinate.",
      inputSchema: schema({}),
      async run() {
        const shot = await agent.screenshotJpeg();
        return {
          content: [
            {
              type: "image",
              data: Buffer.from(shot.jpeg).toString("base64"),
              mimeType: "image/jpeg",
            },
            { type: "text", text: `Screen: ${shot.width}x${shot.height} points.` },
          ],
        };
      },
    },
    {
      name: "save_screenshot",
      description: "Save a full-resolution PNG screenshot to a file.",
      inputSchema: schema({ path: { type: "string", description: "Destination .png path." } }, [
        "path",
      ]),
      async run(args) {
        host.writeFile(args.path, await agent.screenshotPng());
        return text(`Saved ${args.path}.`);
      },
    },
    {
      name: "list_elements",
      description:
        "List what is on screen from the accessibility tree: refs (e1…), types, labels, identifiers, values and frames in points.",
      inputSchema: schema({
        filter: {
          type: "string",
          description: "Only elements whose label, identifier or type contains this.",
        },
      }),
      async run(args) {
        const { elements, tree } = await agent.snapshot();
        const q = args.filter?.toLowerCase();
        const shown = q
          ? elements.filter((e) =>
              `${e.label} ${e.id} ${e.type} ${e.value}`.toLowerCase().includes(q),
            )
          : elements;
        const header = `Screen ${Math.round(tree.screen.width)}x${Math.round(tree.screen.height)} points, ${shown.length} elements.`;
        return text(`${header}\n${formatElements(shown)}`);
      },
    },
    {
      name: "get_foreground_app",
      description: "The app in front: bundle identifier, name and process id.",
      inputSchema: schema({}),
      async run() {
        const app = await agent.foregroundApp();
        // SpringBoard owns the home screen and system alerts, which cover apps.
        const note =
          app.bundleId === "com.apple.springboard"
            ? "\nThe home screen or a system alert is in front; call list_elements to see which."
            : "";
        return text(JSON.stringify(app) + note);
      },
    },
    {
      name: "wait_for",
      description:
        "Wait until an element (by text, identifier or ref) appears — or disappears with gone=true.",
      inputSchema: schema(
        {
          element: { type: "string" },
          gone: { type: "boolean" },
          timeout_ms: { type: "number", description: "Default 10000." },
        },
        ["element"],
      ),
      async run(args) {
        const deadline = Date.now() + (args.timeout_ms ?? 10_000);
        for (;;) {
          const { elements } = await agent.snapshot();
          const el = findElement(elements, args.element);
          if (args.gone ? !el : el) {
            return text(
              args.gone ? `"${args.element}" is gone.` : `Found ${el!.ref} "${el!.label}".`,
            );
          }
          if (Date.now() >= deadline) {
            throw new Error(
              `Timed out waiting for "${args.element}" to ${args.gone ? "disappear" : "appear"}.`,
            );
          }
          await sleep(WAIT_POLL_MS);
        }
      },
    },
    {
      name: "start_recording",
      description: "Start recording the screen to an .mp4 file; stop with stop_recording.",
      inputSchema: schema({ path: { type: "string", description: "Destination .mp4 path." } }, [
        "path",
      ]),
      async run(args) {
        if (recording) throw new Error(`Already recording to ${recording.path}.`);
        const d = await agent.device();
        if (d.kind === "physical") {
          // Recorded by the device's helper from its own stream.
          const res = await host.fetch(
            `${d.server.url}/record/start?path=${encodeURIComponent(args.path)}`,
          );
          if (!res.ok) throw new Error(`Could not start recording: ${await res.text()}`);
          recording = { task: null, path: args.path, url: d.server.url };
        } else {
          const task = host.start({
            executable: "xcrun",
            args: ["simctl", "io", d.udid, "recordVideo", "--codec=h264", "--force", args.path],
          });
          recording = { task, path: args.path, url: d.server.url };
        }
        return text(`Recording to ${args.path}.`);
      },
    },
    {
      name: "stop_recording",
      description: "Stop the screen recording and finish the file.",
      inputSchema: schema({}),
      async run() {
        if (!recording) throw new Error("Not recording.");
        const { task, path, url } = recording;
        recording = null;
        if (task) {
          task.stop("SIGINT");
          await task.result;
          return text(`Saved ${path}.`);
        }
        const res = await host.fetch(`${url}/record/stop`);
        if (!res.ok) throw new Error(`Recording failed: ${await res.text()}`);
        const summary = (await res.json()) as { frames: number; durationMs: number };
        return text(
          `Saved ${path}: ${summary.frames} frames, ${(summary.durationMs / 1000).toFixed(1)} s.`,
        );
      },
    },

    // ─── Touch ───
    {
      name: "tap",
      description: "Tap an element (ref, identifier or label) or a point in screen points.",
      inputSchema: schema(targetProps),
      async run(args) {
        return text(`Tapped ${await tapTarget(args)}.`);
      },
    },
    {
      name: "tap_text",
      description: "Tap the element whose label best matches the text.",
      inputSchema: schema({ text: { type: "string" } }, ["text"]),
      async run(args) {
        return text(`Tapped ${await tapTarget({ element: args.text })}.`);
      },
    },
    {
      name: "double_tap",
      description: "Double-tap an element or a point.",
      inputSchema: schema(targetProps),
      async run(args) {
        return text(`Double-tapped ${await tapTarget(args, 2)}.`);
      },
    },
    {
      name: "long_press",
      description: "Touch and hold an element or a point.",
      inputSchema: schema({
        ...targetProps,
        duration_ms: { type: "number", description: "Default 800." },
      }),
      async run(args) {
        const { at, described } = await agent.point(args);
        await agent.longPress(at, args.duration_ms ?? DEFAULT_LONG_PRESS_MS);
        return text(`Long-pressed ${described}.`);
      },
    },
    {
      name: "swipe",
      description:
        "Swipe in a direction (the finger's direction), across the screen or around an element.",
      inputSchema: schema(
        {
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          distance: { type: "number", description: "Fraction of the screen, default 0.5." },
          duration_ms: { type: "number", description: "Default 300." },
          ...targetProps,
        },
        ["direction"],
      ),
      async run(args) {
        await swipeDirection(
          args.direction,
          args.distance ?? 0.5,
          args.duration_ms ?? DEFAULT_SWIPE_MS,
          args,
        );
        return text(`Swiped ${args.direction}.`);
      },
    },
    {
      name: "drag",
      description:
        "Drag from one point (or element) to another, optionally holding first: sliders, lists, maps, canvases, drag and drop in apps. The iOS 27 simulator does not let home-screen icons be rearranged, even with Device Hub's own mouse input.",
      inputSchema: schema({
        from_element: { type: "string" },
        from_x: { type: "number" },
        from_y: { type: "number" },
        to_element: { type: "string" },
        to_x: { type: "number" },
        to_y: { type: "number" },
        duration_ms: { type: "number", description: "Default 600." },
        hold_ms: {
          type: "number",
          description: "Hold before moving, e.g. 600 to pick up a dragged item.",
        },
      }),
      async run(args) {
        const from = await agent.point({
          element: args.from_element,
          x: args.from_x,
          y: args.from_y,
        });
        const to = await agent.point({ element: args.to_element, x: args.to_x, y: args.to_y });
        await agent.drag(from.at, to.at, args.duration_ms ?? 600, args.hold_ms ?? 0);
        return text(`Dragged ${from.described} to ${to.described}.`);
      },
    },
    {
      name: "scroll",
      description:
        "Scroll content in a direction (the content's direction: down shows what is below).",
      inputSchema: schema(
        {
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          amount: { type: "number", description: "Fraction of the screen, default 0.5." },
          ...targetProps,
        },
        ["direction"],
      ),
      async run(args) {
        await scroll(args.direction, args.amount ?? 0.5, args);
        return text(`Scrolled ${args.direction}.`);
      },
    },
    {
      name: "scroll_to",
      description: "Scroll until an element with the text is on screen.",
      inputSchema: schema(
        {
          element: { type: "string" },
          direction: {
            type: "string",
            enum: ["up", "down", "left", "right"],
            description: "Default down.",
          },
          max_scrolls: { type: "number", description: "Default 10." },
        },
        ["element"],
      ),
      async run(args) {
        const max = args.max_scrolls ?? 10;
        // Where to scroll: each column of the layout in turn (a split view's
        // sidebar scrolls apart from its detail), moving on when one stops
        // changing what is on screen.
        let columnIndex = 0;
        let before: string | null = null;
        for (let i = 0; i <= max; i++) {
          const { elements, tree } = await agent.snapshot();
          const el = visible(elements, tree.screen, args.element);
          if (el) return text(`Found ${el.ref} "${el.label}" after ${i} scrolls.`);
          if (i === max) break;
          const { width, height } = tree.screen;
          // Already in the tree but off screen: scroll its own column towards it.
          const offscreen = findElement(elements, args.element);
          if (offscreen) {
            const c = centerOf(offscreen);
            const x = Math.min(width, Math.max(0, c.x));
            const dir = c.y > height ? "down" : c.y < 0 ? "up" : c.x > width ? "right" : "left";
            await scroll(dir, 0.6, { x, y: height / 2 });
            continue;
          }
          const xs = columns(elements, tree.screen);
          const now = elements.map((e) => e.label).join("\n");
          if (now === before) columnIndex++;
          if (columnIndex >= xs.length)
            throw new Error(
              `"${args.element}" is not on screen, and scrolling no longer changes it. Call list_elements to see what is there.`,
            );
          before = now;
          await scroll(args.direction ?? "down", 0.6, { x: xs[columnIndex]!, y: height / 2 });
        }
        throw new Error(`"${args.element}" did not appear after ${max} scrolls.`);
      },
    },
    {
      name: "pinch",
      description: "Pinch to zoom: scale > 1 zooms in (fingers apart), < 1 zooms out.",
      inputSchema: schema(
        { scale: { type: "number" }, ...targetProps, duration_ms: { type: "number" } },
        ["scale"],
      ),
      async run(args) {
        const center =
          args.element || args.x !== undefined ? (await agent.point(args)).at : { x: 0.5, y: 0.5 };
        await agent.pinch(center, args.scale, args.duration_ms ?? 400);
        return text(`Pinched to ${args.scale}x.`);
      },
    },
    {
      name: "gesture",
      description: "A one-finger path through points (screen points), e.g. to draw.",
      inputSchema: schema(
        {
          points: {
            type: "array",
            items: {
              type: "object",
              properties: { x: { type: "number" }, y: { type: "number" } },
              required: ["x", "y"],
            },
          },
          duration_ms: { type: "number", description: "Default 500." },
        },
        ["points"],
      ),
      async run(args) {
        const points = await Promise.all((args.points as Point[]).map((p) => agent.normalize(p)));
        await agent.gesture(points, args.duration_ms ?? 500);
        return text(`Drew a ${points.length}-point gesture.`);
      },
    },
    {
      name: "go_back",
      description: "Go back: the navigation bar's back button, else an edge swipe.",
      inputSchema: schema({}),
      async run() {
        const { elements, tree } = await agent.snapshot();
        const back = elements.find(
          (e) =>
            e.type === "Button" &&
            e.frame.y < tree.screen.height * 0.15 &&
            (/^back$/i.test(e.label) ||
              /backbutton/i.test(e.id) ||
              e.label.toLowerCase() === "back"),
        );
        if (back) {
          await agent.tap(await agent.normalize(centerOf(back)));
          return text(`Tapped ${back.ref} "${back.label}".`);
        }
        await agent.drag({ x: 0.005, y: 0.5 }, { x: 0.7, y: 0.5 }, 300);
        return text("Swiped from the left edge.");
      },
    },

    // ─── Keyboard and buttons ───
    {
      name: "type_text",
      description:
        "Type text into the focused field. Any Unicode text works (non-keyboard characters are pasted).",
      inputSchema: schema({ text: { type: "string" } }, ["text"]),
      async run(args) {
        await agent.type(args.text);
        return text(`Typed ${JSON.stringify(args.text)}.`);
      },
    },
    {
      name: "fill",
      description: "Tap a field, replace its contents with text.",
      inputSchema: schema({ ...targetProps, text: { type: "string" } }, ["text"]),
      async run(args) {
        const described = await tapTarget(args);
        await agent.pressKey("cmd+a");
        await agent.pressKey("delete");
        await agent.type(args.text);
        return text(`Filled ${described} with ${JSON.stringify(args.text)}.`);
      },
    },
    {
      name: "press_key",
      description:
        'Press a key or combo: "enter", "delete", "tab", "escape", arrows, or "cmd+a" style combos.',
      inputSchema: schema({ key: { type: "string" } }, ["key"]),
      async run(args) {
        await agent.pressKey(args.key);
        return text(`Pressed ${args.key}.`);
      },
    },
    {
      name: "hide_keyboard",
      description: "Dismiss the on-screen keyboard.",
      inputSchema: schema({}),
      async run() {
        const { elements } = await agent.snapshot();
        const done = elements.find((e) => /^(done|hide keyboard|dismiss keyboard)$/i.test(e.label));
        if (done) {
          await agent.tap(await agent.normalize(centerOf(done)));
          return text(`Tapped ${done.ref} "${done.label}".`);
        }
        await agent.pressKey("escape");
        return text("Pressed escape.");
      },
    },
    {
      name: "press_button",
      description:
        "Press a hardware button: home, lock, siri, volume_up, volume_down, mute, app_switcher.",
      inputSchema: schema(
        {
          button: {
            type: "string",
            enum: ["home", "lock", "siri", "volume_up", "volume_down", "mute", "app_switcher"],
          },
        },
        ["button"],
      ),
      async run(args) {
        await agent.pressButton(args.button);
        return text(`Pressed ${args.button}.`);
      },
    },
    {
      name: "rotate",
      description: "Rotate the interface.",
      inputSchema: schema(
        {
          orientation: {
            type: "string",
            enum: ["portrait", "portrait_upside_down", "landscape_left", "landscape_right"],
          },
        },
        ["orientation"],
      ),
      async run(args) {
        await agent.rotate(args.orientation as Orientation);
        return text(`Rotated to ${args.orientation}.`);
      },
    },
    {
      name: "handle_alert",
      description: 'Answer a system alert: "accept", "dismiss", or a button label.',
      inputSchema: schema({ action: { type: "string" } }, ["action"]),
      async run(args) {
        const { elements } = await agent.snapshot();
        const action = String(args.action).toLowerCase();
        const labels =
          action === "accept" ? ACCEPT_LABELS : action === "dismiss" ? DISMISS_LABELS : [action];
        const buttons = elements.filter((e) => e.type === "Button" || e.type === "Group");
        const button =
          labels.map((l) => buttons.find((e) => e.label.toLowerCase() === l)).find(Boolean) ??
          (action !== "accept" && action !== "dismiss" ? findElement(buttons, action) : undefined);
        if (!button)
          throw new Error(
            `No alert button for "${args.action}". Call list_elements to see the alert.`,
          );
        await agent.tap(await agent.normalize(centerOf(button)));
        return text(`Tapped ${button.ref} "${button.label}".`);
      },
    },

    // ─── Apps ───
    {
      name: "list_apps",
      description: "Installed apps: bundle identifier, name, version.",
      inputSchema: schema({}),
      async run() {
        const apps = await (await agent.backend()).listApps();
        return text(
          apps
            .map((a) => `${a.bundleId} | ${a.name}${a.version ? ` | ${a.version}` : ""}`)
            .join("\n"),
        );
      },
    },
    {
      name: "launch_app",
      description:
        "Launch (or relaunch) an app, optionally with arguments, environment and a locale like fr_FR.",
      inputSchema: schema(
        {
          bundle_id: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          env: { type: "object", additionalProperties: { type: "string" } },
          locale: { type: "string" },
        },
        ["bundle_id"],
      ),
      async run(args) {
        const extra = args.locale
          ? [
              "-AppleLanguages",
              `(${String(args.locale).split(/[_-]/)[0]})`,
              "-AppleLocale",
              args.locale,
            ]
          : [];
        await agent.changeScreen((b) =>
          b.launchApp(args.bundle_id, {
            args: [...(args.args ?? []), ...extra],
            ...(args.env ? { env: args.env } : {}),
          }),
        );
        return text(`Launched ${args.bundle_id}.`);
      },
    },
    {
      name: "terminate_app",
      description: "Quit a running app.",
      inputSchema: schema({ bundle_id: { type: "string" } }, ["bundle_id"]),
      async run(args) {
        await agent.changeScreen((b) => b.terminateApp(args.bundle_id));
        return text(`Terminated ${args.bundle_id}.`);
      },
    },
    {
      name: "install_app",
      description: "Install an .app (or .ipa on a device).",
      inputSchema: schema({ path: { type: "string" } }, ["path"]),
      async run(args) {
        await agent.changeScreen((b) => b.installApp(args.path));
        return text(`Installed ${args.path}.`);
      },
    },
    {
      name: "uninstall_app",
      description: "Remove an app.",
      inputSchema: schema({ bundle_id: { type: "string" } }, ["bundle_id"]),
      async run(args) {
        await agent.changeScreen((b) => b.uninstallApp(args.bundle_id));
        return text(`Uninstalled ${args.bundle_id}.`);
      },
    },
    {
      name: "open_settings",
      description: "Open the Settings app.",
      inputSchema: schema({}),
      async run() {
        await agent.changeScreen((b) => b.launchApp("com.apple.Preferences"));
        return text("Opened Settings.");
      },
    },
    {
      name: "open_url",
      description: "Open a URL or deep link.",
      inputSchema: schema({ url: { type: "string" } }, ["url"]),
      async run(args) {
        await agent.changeScreen((b) => b.openUrl(args.url));
        return text(`Opened ${args.url}.`);
      },
    },
    {
      name: "build_and_run",
      description:
        "Build an Xcode project or workspace scheme for the selected device, install and launch it. Devices need a signing team: if none is set, this explains how to pick one.",
      inputSchema: schema(
        {
          project: { type: "string", description: "Path to .xcodeproj or .xcworkspace." },
          scheme: { type: "string" },
          configuration: { type: "string", description: "Default Debug." },
          team: {
            type: "string",
            description: "Apple development team ID for signing (remembered).",
          },
        },
        ["project", "scheme"],
      ),
      async run(args) {
        const d = await agent.device();
        let team: string | null = args.team ?? null;
        if (team) host.saveDevelopmentTeam(team);
        team ??= host.developmentTeam();
        if (d.kind === "physical" && !team) {
          const teams = await host.listTeams();
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: [
                  "No signing team is configured for physical devices.",
                  "Ask the user which Apple development team to sign with, then call build_and_run again with `team`.",
                  teams.length
                    ? `Teams signed in to Xcode:\n${teams.map((t) => `- ${t.id} (${t.name})`).join("\n")}`
                    : "No teams are signed in to Xcode; the user can add an account in Xcode › Settings › Accounts.",
                ].join("\n"),
              },
            ],
          };
        }
        const container = String(args.project).endsWith(".xcworkspace") ? "-workspace" : "-project";
        const derived = host.tempPath("DerivedData");
        const base = [
          "xcodebuild",
          container,
          args.project,
          "-scheme",
          args.scheme,
          "-configuration",
          args.configuration ?? "Debug",
          "-destination",
          `id=${d.udid}`,
          "-derivedDataPath",
          derived,
        ];
        const signing = team
          ? ["-allowProvisioningUpdates", `DEVELOPMENT_TEAM=${team}`, "CODE_SIGN_STYLE=Automatic"]
          : [];
        const build = await host.run({
          executable: "xcrun",
          args: [...base, ...signing, "build"],
          timeoutMs: BUILD_TIMEOUT_MS,
          maxOutputBytes: 16 * 1024 * 1024,
        });
        if (build.exitCode !== 0) {
          const out = `${build.stdout}\n${build.stderr}`;
          const errors = out
            .split("\n")
            .filter((l) => /error:|BUILD FAILED/.test(l))
            .slice(-25)
            .join("\n");
          throw new Error(`Build failed:\n${errors || out.slice(-4000)}`);
        }
        const settings = await host.run({
          executable: "xcrun",
          args: [...base, ...signing, "-showBuildSettings", "-json"],
        });
        const all = JSON.parse(settings.stdout.toString()) as Array<{
          buildSettings: Record<string, string>;
        }>;
        const app = all.map((s) => s.buildSettings).find((s) => s.WRAPPER_EXTENSION === "app");
        if (!app) throw new Error("Built, but found no app target in the scheme.");
        const path = `${app.TARGET_BUILD_DIR}/${app.WRAPPER_NAME}`;
        await agent.changeScreen(async (b) => {
          await b.installApp(path);
          await b.launchApp(app.PRODUCT_BUNDLE_IDENTIFIER!);
        });
        return text(`Built, installed and launched ${app.PRODUCT_BUNDLE_IDENTIFIER} on ${d.name}.`);
      },
    },

    // ─── Settings ───
    {
      name: "set_appearance",
      description: "Switch light or dark mode.",
      inputSchema: schema({ appearance: { type: "string", enum: ["light", "dark"] } }, [
        "appearance",
      ]),
      async run(args) {
        await agent.changeScreen((b) => b.setAppearance(args.appearance));
        return text(`Appearance is ${args.appearance}.`);
      },
    },
    {
      name: "set_accessibility",
      description: "Set the text size (Dynamic Type) and, on a device, VoiceOver.",
      inputSchema: schema({
        text_size: { type: "string", enum: TEXT_SIZE_NAMES },
        voice_over: { type: "boolean" },
      }),
      async run(args) {
        await agent.changeScreen((b) =>
          b.setAccessibility({
            ...(args.text_size ? { textSize: args.text_size } : {}),
            ...(args.voice_over !== undefined ? { voiceOver: args.voice_over } : {}),
          }),
        );
        return text("Accessibility settings applied.");
      },
    },
    {
      name: "set_location",
      description: "Simulate the device's GPS location.",
      inputSchema: schema({ latitude: { type: "number" }, longitude: { type: "number" } }, [
        "latitude",
        "longitude",
      ]),
      async run(args) {
        await (await agent.backend()).setLocation(args.latitude, args.longitude);
        return text(`Location set to ${args.latitude}, ${args.longitude}.`);
      },
    },
    {
      name: "clear_location",
      description: "Stop simulating a location.",
      inputSchema: schema({}),
      async run() {
        await (await agent.backend()).clearLocation();
        return text("Location simulation cleared.");
      },
    },
    {
      name: "get_clipboard",
      description: "Read the device clipboard as text.",
      inputSchema: schema({}),
      async run() {
        return text(await (await agent.backend()).getClipboard());
      },
    },
    {
      name: "set_clipboard",
      description: "Put text on the device clipboard.",
      inputSchema: schema({ text: { type: "string" } }, ["text"]),
      async run(args) {
        await (await agent.backend()).setClipboard(args.text);
        return text("Clipboard set.");
      },
    },

    // ─── Diagnostics ───
    {
      name: "list_crashes",
      description: "Crash reports on the device, newest first.",
      inputSchema: schema({
        filter: { type: "string", description: "Only names containing this, e.g. the app name." },
      }),
      async run(args) {
        const crashes = await (await agent.backend()).listCrashes();
        const q = args.filter?.toLowerCase();
        const shown = (q ? crashes.filter((c) => c.name.toLowerCase().includes(q)) : crashes).slice(
          0,
          100,
        );
        return text(
          shown.length
            ? shown.map((c) => `${c.name} | ${c.date ?? ""}`).join("\n")
            : "No crash reports.",
        );
      },
    },
    {
      name: "get_crash",
      description: "Read a crash report by name (from list_crashes).",
      inputSchema: schema({ name: { type: "string" } }, ["name"]),
      async run(args) {
        const path = host.tempPath(`crash-${Date.now()}.ips`);
        await (await agent.backend()).getCrash(args.name, path);
        const report = new TextDecoder().decode(host.readFile(path));
        return text(
          report.length > MAX_CRASH_CHARS
            ? `${report.slice(0, MAX_CRASH_CHARS)}\n… (truncated)`
            : report,
        );
      },
    },
    {
      name: "download_app_container",
      description: "Copy an app's data container (Documents, Library, tmp) to a local directory.",
      inputSchema: schema({ bundle_id: { type: "string" }, destination: { type: "string" } }, [
        "bundle_id",
        "destination",
      ]),
      async run(args) {
        await (await agent.backend()).downloadAppContainer(args.bundle_id, args.destination);
        return text(`Copied ${args.bundle_id}'s container to ${args.destination}.`);
      },
    },

    // ─── Coordination ───
    {
      name: "request_human_action",
      description:
        "When something needs a person (Face ID, a passcode, a physical action), describe it; then ask the user and wait for them to confirm.",
      inputSchema: schema({ instruction: { type: "string" } }, ["instruction"]),
      async run(args) {
        return text(
          `Ask the user to: ${args.instruction}\nWait for them to confirm it is done before continuing, then take a screenshot to check.`,
        );
      },
    },
  ];

  const byName = new Map(tools.map((t) => [t.name, t]));
  tools.push({
    name: "batch_commands",
    description:
      "Run several tool calls in order, stopping at the first failure. Each command is {tool, arguments}.",
    inputSchema: schema(
      {
        commands: {
          type: "array",
          items: {
            type: "object",
            properties: { tool: { type: "string" }, arguments: { type: "object" } },
            required: ["tool"],
          },
        },
      },
      ["commands"],
    ),
    async run(args) {
      const content: McpToolResult["content"] = [];
      for (const [i, cmd] of (
        args.commands as Array<{ tool: string; arguments?: Record<string, unknown> }>
      ).entries()) {
        const tool = byName.get(cmd.tool);
        if (!tool || tool.name === "batch_commands") {
          return {
            isError: true,
            content: [...content, { type: "text", text: `${i + 1}. Unknown tool ${cmd.tool}` }],
          };
        }
        try {
          const result = await tool.run(cmd.arguments ?? {});
          for (const c of result.content)
            content.push(c.type === "text" ? { ...c, text: `${i + 1}. ${c.text}` } : c);
          if (result.isError) return { isError: true, content };
        } catch (err) {
          content.push({
            type: "text",
            text: `${i + 1}. ${cmd.tool} failed: ${err instanceof Error ? err.message : err}`,
          });
          return { isError: true, content };
        }
      }
      return { content };
    },
  });
  return tools;
}
