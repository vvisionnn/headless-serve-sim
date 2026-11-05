import { normalizeAxTree, type RawAxeNode } from "../ax";
import type { AxSnapshot } from "../ax-shared";
import type { DeviceBackend, Orientation } from "../backend/types";
import type { DeviceKind } from "../device";
import { textToKeyEvents, UnsupportedCharacterError } from "../text-to-keys";
import { centerOf, findElement, numberElements, type NumberedElement } from "./elements";
import { linePath, pinchPaths, type Point } from "./gestures";
import { DeviceInput, type InputSink } from "./input";
import { keyComboEvents } from "./keys";

/** A phone's accessibility service can take a few seconds to build its tree,
 *  and the helper may need to ask twice after the screen changes. */
const AX_HELPER_TIMEOUT_MS = 9000;
const AX_FETCH_TIMEOUT_MS = AX_HELPER_TIMEOUT_MS + 3000;
const SCREENSHOT_TIMEOUT_MS = 15_000;
/** Pause after input so the next observation sees its effect. */
const SETTLE_MS = 250;
/** Buttons that start a system transition, which swallows input until it
 *  ends (Home: about 300-400 ms on a simulator). */
const TRANSITION_BUTTONS = new Set(["home", "app_switcher", "lock", "siri"]);
const TRANSITION_SETTLE_MS = 700;

export interface DeviceSummary {
  udid: string;
  name: string;
  kind: DeviceKind;
  state: string;
  osVersion?: string | null;
  model?: string | null;
  connection?: string;
  /** A helper is already streaming it (from the CLI or the preview). */
  serving?: boolean;
}

export interface ServerInfo {
  url: string;
  wsUrl: string;
}

/** What the agent needs from the machine; the CLI provides the real one. */
export interface AgentHost {
  listDevices(): Promise<DeviceSummary[]>;
  resolveDevice(nameOrUdid: string): string | null;
  /** Start (or find) the device's helper. */
  ensureServer(udid: string): Promise<ServerInfo>;
  backend(udid: string, kind: DeviceKind): DeviceBackend;
  bootSimulator(udid: string): Promise<void>;
  shutdownSimulator(udid: string): Promise<void>;
  openInput(wsUrl: string): InputSink;
  fetch(url: string, init?: { signal?: AbortSignal }): Promise<Response>;
  /** The screen as PNG, for a simulator (phones serve it from their helper). */
  simulatorScreenshot(udid: string): Promise<Uint8Array>;
  /** Re-encode a PNG as JPEG at `width` x `height`. */
  toJpeg(png: Uint8Array, width: number, height: number): Promise<Uint8Array>;
}

interface Selected {
  udid: string;
  name: string;
  kind: DeviceKind;
  server: ServerInfo;
  input: DeviceInput;
  backend: DeviceBackend;
  /** Changed by something other than our input, e.g. an app launch. */
  changed: boolean;
  snapshot: { at: number; tree: AxSnapshot; elements: NumberedElement[]; raw: RawAxeNode[] } | null;
  /** The screen in points, kept across actions: only a turn changes it. */
  screen: { width: number; height: number } | null;
}

export interface ElementTarget {
  /** An element ref ("e12"), identifier, or label text. */
  element?: string;
  /** Screen points, as in list_elements and screenshots. */
  x?: number;
  y?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One agent's view of one selected device: observe it, act on it. */
export class DeviceAgent {
  private selected: Selected | null = null;

  constructor(private readonly host: AgentHost) {}

  async listDevices() {
    return this.host.listDevices();
  }

  async select(nameOrUdid: string): Promise<Selected> {
    const udid = this.host.resolveDevice(nameOrUdid);
    if (!udid)
      throw new Error(
        `No device named "${nameOrUdid}". Call list_devices to see what is available.`,
      );
    if (this.selected?.udid === udid) return this.selected;
    const devices = await this.host.listDevices();
    const info = devices.find((d) => d.udid === udid);
    if (!info)
      throw new Error(
        `Device ${udid} is not available. Call list_devices to see what is available.`,
      );
    if (info.kind === "simulator" && info.state !== "Booted") await this.host.bootSimulator(udid);
    const server = await this.host.ensureServer(udid);
    this.selected?.input.close();
    this.selected = {
      udid,
      name: info.name,
      kind: info.kind,
      server,
      input: new DeviceInput(this.host.openInput(server.wsUrl)),
      backend: this.host.backend(udid, info.kind),
      changed: false,
      snapshot: null,
      screen: null,
    };
    return this.selected;
  }

  /** The selected device, or the only one in use when exactly one is. */
  async device(): Promise<Selected> {
    if (this.selected) return this.selected;
    const devices = await this.host.listDevices();
    const candidates = devices.filter((d) => d.kind === "physical" || d.state === "Booted");
    if (candidates.length === 1) return this.select(candidates[0]!.udid);
    const served = candidates.filter((d) => d.serving);
    if (served.length === 1) return this.select(served[0]!.udid);
    throw new Error(
      candidates.length === 0
        ? "No device is connected or booted. Call list_devices, then select_device (or start_simulator)."
        : "Several devices are available. Call list_devices, then select_device to pick one.",
    );
  }

  forget(udid: string) {
    if (this.selected?.udid === udid) {
      this.selected.input.close();
      this.selected = null;
    }
  }

  // ─── Observation ───

  async snapshot(): Promise<{ tree: AxSnapshot; elements: NumberedElement[]; raw: RawAxeNode[] }> {
    const d = await this.device();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AX_FETCH_TIMEOUT_MS);
    try {
      const fresh = d.changed ? "&fresh=1" : "";
      d.changed = false;
      const res = await this.host.fetch(
        `${d.server.url}/ax?timeoutMs=${AX_HELPER_TIMEOUT_MS}${fresh}`,
        {
          signal: controller.signal,
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(`Accessibility is unavailable: ${body.message ?? `HTTP ${res.status}`}`);
      }
      const raw = (await res.json()) as RawAxeNode[];
      const tree = normalizeAxTree(raw);
      const snap = { at: Date.now(), tree, elements: numberElements(tree), raw };
      d.snapshot = snap;
      d.screen = tree.screen;
      return snap;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The screen size in points: known from an earlier tree and turned with
   *  the interface (the helper reports its orientation in milliseconds, a
   *  device's tree can take seconds), else from a fresh tree. */
  async screen(): Promise<{ width: number; height: number }> {
    const d = await this.device();
    if (d.snapshot) return d.snapshot.tree.screen;
    if (!d.screen) return (await this.snapshot()).tree.screen;
    const res = await this.host.fetch(`${d.server.url}/config`).catch(() => null);
    const config = res?.ok ? ((await res.json()) as { orientation?: string }) : {};
    if (!config.orientation) return d.screen;
    const landscape = config.orientation.startsWith("landscape");
    const { width, height } = d.screen;
    if (landscape !== width > height) d.screen = { width: height, height: width };
    return d.screen;
  }

  async screenshotPng(): Promise<Uint8Array> {
    const d = await this.device();
    if (d.kind === "simulator") return this.host.simulatorScreenshot(d.udid);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SCREENSHOT_TIMEOUT_MS);
    try {
      const res = await this.host.fetch(`${d.server.url}/screenshot`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Screenshot failed: HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }
  }

  /** A JPEG sized to the screen in points, so its pixels are tap coordinates. */
  async screenshotJpeg(): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
    const [png, screen] = await Promise.all([this.screenshotPng(), this.screen()]);
    const width = Math.round(screen.width);
    const height = Math.round(screen.height);
    return { jpeg: await this.host.toJpeg(png, width, height), width, height };
  }

  async foregroundApp(): Promise<{
    bundleId: string | null;
    name: string | null;
    pid: number | null;
  }> {
    const d = await this.device();
    if (d.kind === "simulator") {
      const res = await this.host.fetch(`${d.server.url}/foreground`);
      if (!res.ok) throw new Error(`Could not tell the foreground app: HTTP ${res.status}`);
      const info = (await res.json()) as { bundleId?: string; pid?: number; name?: string };
      return { bundleId: info.bundleId ?? null, name: info.name ?? null, pid: info.pid ?? null };
    }
    const { raw } = await this.snapshot();
    const root = raw[0] as (RawAxeNode & { pid?: number }) | undefined;
    const pid = root?.pid ?? null;
    const app = pid !== null ? await d.backend.appForProcess?.(pid) : null;
    return { bundleId: app?.bundleId ?? null, name: app?.name ?? root?.AXLabel ?? null, pid };
  }

  // ─── Targets ───

  /** Resolve an element or point to normalized interface coordinates. */
  async point(target: ElementTarget): Promise<{ at: Point; described: string }> {
    if (target.element !== undefined) {
      const el = await this.element(target.element);
      const c = centerOf(el);
      return { at: await this.normalize(c), described: `${el.ref} "${el.label}"` };
    }
    if (target.x === undefined || target.y === undefined)
      throw new Error("Give an element, or both x and y.");
    return {
      at: await this.normalize({ x: target.x, y: target.y }),
      described: `(${target.x}, ${target.y})`,
    };
  }

  async element(query: string): Promise<NumberedElement> {
    const d = await this.device();
    // Element refs name the last listing; anything else is looked up fresh.
    const fromLast =
      /^e\d+$/.test(query) && d.snapshot ? findElement(d.snapshot.elements, query) : undefined;
    if (fromLast) return fromLast;
    const { elements } = await this.snapshot();
    const el = findElement(elements, query);
    if (!el)
      throw new Error(
        `No element matches "${query}". Call list_elements to see what is on screen.`,
      );
    return el;
  }

  async normalize(p: Point): Promise<Point> {
    const s = await this.screen();
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    return { x: clamp(p.x / s.width), y: clamp(p.y / s.height) };
  }

  // ─── Actions (all coordinates normalized) ───

  private async acted<T>(action: Promise<T>, settleMs = SETTLE_MS): Promise<T> {
    const result = await action;
    const d = await this.device();
    d.snapshot = null; // the screen may have changed
    await sleep(settleMs);
    return result;
  }

  async tap(at: Point, count = 1) {
    const d = await this.device();
    await this.acted(
      (async () => {
        for (let i = 0; i < count; i++) {
          await d.input.tap(at);
          if (i + 1 < count) await sleep(80);
        }
      })(),
    );
  }

  async longPress(at: Point, durationMs: number) {
    const d = await this.device();
    await this.acted(d.input.tap(at, durationMs));
  }

  async drag(from: Point, to: Point, durationMs: number, holdMs = 0) {
    const d = await this.device();
    await this.acted(d.input.stroke(linePath(from, to, durationMs), holdMs));
  }

  async pinch(center: Point, scale: number, durationMs: number) {
    const d = await this.device();
    const start = scale >= 1 ? 0.08 : 0.3;
    const end = Math.min(0.45, Math.max(0.03, start * scale));
    const [a, b] = pinchPaths(center, start, end, durationMs);
    await this.acted(d.input.twoFinger(a, b));
  }

  async gesture(points: readonly Point[], durationMs: number) {
    const d = await this.device();
    if (points.length < 2) throw new Error("A gesture needs at least two points.");
    const path: Point[] = [];
    const per = durationMs / (points.length - 1);
    for (let i = 1; i < points.length; i++) {
      const seg = linePath(points[i - 1]!, points[i]!, per);
      path.push(...(i === 1 ? seg : seg.slice(1)));
    }
    await this.acted(d.input.stroke(path));
  }

  /** Types text: keys for what a US keyboard has, the clipboard for the rest. */
  async type(text: string) {
    const d = await this.device();
    try {
      const events = textToKeyEvents(text);
      await this.acted(d.input.keys(events));
    } catch (err) {
      if (!(err instanceof UnsupportedCharacterError)) throw err;
      await d.backend.setClipboard(text);
      await this.acted(d.input.keys(keyComboEvents("cmd+v")));
    }
  }

  async pressKey(combo: string) {
    const d = await this.device();
    await this.acted(d.input.keys(keyComboEvents(combo)));
  }

  async pressButton(name: string) {
    const d = await this.device();
    await this.acted(
      d.input.button(name),
      TRANSITION_BUTTONS.has(name) ? TRANSITION_SETTLE_MS : SETTLE_MS,
    );
  }

  async rotate(orientation: Orientation) {
    const d = await this.device();
    await this.acted(d.input.orientation(orientation));
  }

  async backend(): Promise<DeviceBackend> {
    return (await this.device()).backend;
  }

  /** Run a backend action that changes what is on screen. */
  async changeScreen<T>(action: (backend: DeviceBackend) => Promise<T>): Promise<T> {
    const d = await this.device();
    const result = await action(d.backend);
    d.snapshot = null;
    d.changed = true;
    return result;
  }
}
