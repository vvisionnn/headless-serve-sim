import { readdirSync, readFileSync, existsSync, unlinkSync, watch, type FSWatcher } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createServer as createNetServer } from "net";
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import type { IncomingMessage, ServerResponse } from "http";
import type { Duplex } from "stream";
import type { DeviceFrameSpec } from "headless-serve-sim-client/simulator";
import { createAxStreamerCache } from "./ax";
import { cameraStatus } from "./camera-helper";
import type { PreviewInitialState } from "./preview-initial-state";
import { createEventLog, type EventLogDraft, type EventLogEntry } from "./event-log";
import {
  parseHelperProxyPath,
  proxiedHelperUrls,
  proxyHelperRequest,
  requestIsSecure,
  createHelperSocketProxy,
} from "./helper-proxy";
import { debugMw } from "./debug";
import { resolveInstalledDeviceMetadata, type DeviceMetadata } from "./device-metadata";
import { deviceKind, isDeviceUdid, listPhysicalDevicesAsync, type PhysicalDevice } from "./device";
import { createExecUpgradeHandler, type UiRequestHandler } from "./exec-ws";
import type { CommandResult, HostCommands } from "./runtime/host-commands";
import { createNodeHostCommands } from "./runtime/node-host-commands";
import { parseSimLogLevel, parseSimLogProcessId, startSimulatorLogStream } from "./sim-log-stream";
import { UI_OPTIONS, createUiSettings, normalizeUiValue, type UiOption } from "./ui-settings";
import { createDeviceMotion } from "./device-motion";
import { handleDeviceMotionRequest } from "./device-motion-request";
import { handleSimulatorControlRequest } from "./simulator-control-request";
import { createDeviceClipboard } from "./device-clipboard";

type SimReq = IncomingMessage;
type SimRes = ServerResponse;
type SimNext = (err?: unknown) => void;

// Injected at build time as a base64-encoded string via `define`
declare const __PREVIEW_HTML_B64__: string;
declare const __NATIVE_RECORDER_JS_B64__: string;
const STATE_DIR = join(tmpdir(), "headless-serve-sim");
// Last logged result of a GET /api selection, used to suppress the
// once-every-poll duplicate debugMw lines (the UI polls /api every ~2s).
let lastApiLogKey: string | undefined;
const DEVTOOLS_FRONTEND_REV = "854a02be78c7ffea104cb523636efa991bef5c5b";
const INSPECT_WEBKIT_START_PORT = 9222;

type WebKitBridgeTarget = {
  id: string;
  title: string;
  url: string;
  type: string;
  appName?: string;
  bundleId?: string;
  /** udid of the simulator hosting the target, when known. */
  udid?: string;
  inUseByOtherInspector?: boolean;
};

type WebKitBridge = {
  port: number;
  cdpUrl: string;
  listTargets(): Promise<WebKitBridgeTarget[]>;
  highlightTarget?(targetId: string, on: boolean): Promise<void>;
  releaseHighlight?(targetId?: string): void;
};

type InspectWebKitBridgeTarget = {
  targetId: string;
  title?: string;
  appName?: string;
  url?: string;
  type?: string;
  bundleId?: string;
  inUseByOtherInspector?: boolean;
  source?: { kind?: string; id?: string };
};

type CdpHttpListEntry = {
  id: string;
  title: string;
  url: string;
  type: string;
  description?: string;
};

type CdpHttpVersion = { Browser?: string };

type SimctlBootedList = {
  devices: Record<string, Array<{ udid: string; state: string }>>;
};

type SimctlAllList = {
  devices: Record<string, Array<Omit<SimctlDevice, "runtime">>>;
};

type ShutdownRequestBody = { udid?: string };
type StartRequestBody = { udid?: string };
type ReleaseRequestBody = { targetId?: string };
type HighlightRequestBody = { targetId?: string; on?: boolean };
type ExecRequestBody = { command?: string };

function commandSucceeded(result: CommandResult): boolean {
  return result.exitCode === 0 && result.signal === null && !result.timedOut;
}

function commandError(result: CommandResult, fallback: string): string {
  return result.stderr.toString().trim() || fallback;
}

async function runText(
  hostCommands: HostCommands,
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  maxOutputBytes?: number,
): Promise<string> {
  const result = await hostCommands.run({
    executable,
    args,
    stdio: "capture",
    timeoutMs,
    maxOutputBytes,
  });
  if (!commandSucceeded(result)) {
    throw new Error(commandError(result, `${executable} failed`));
  }
  return result.stdout.toString();
}

export interface ServeSimState {
  pid: number;
  port: number;
  device: string;
  url: string;
  streamUrl: string;
  wsUrl: string;
}

const axStreamerCache = createAxStreamerCache();

// Hard cap on the SSE line-assembly buffer for child-process stdout.
// A malformed log entry without a newline can't grow this beyond 1 MB;
// the partial line is dropped rather than retained indefinitely.
const SSE_LINE_BUFFER_LIMIT = 1024 * 1024;
let inspectWebKitBridge: Promise<WebKitBridge> | null = null;

// Known bundle IDs that are always React Native shells (used as a fallback
// before the app-container path resolves, since simctl can lag after launch).
const RN_BUNDLE_IDS = new Set<string>([
  "host.exp.Exponent", // Expo Go (App Store)
  "dev.expo.Exponent", // Expo Go dev builds
]);

const RN_MARKERS = [
  "Frameworks/React.framework",
  "Frameworks/hermes.framework",
  "Frameworks/Hermes.framework",
  "Frameworks/ExpoModulesCore.framework",
  "main.jsbundle",
];

// Processes that SpringBoard logs as "Foreground" but are not the visible
// user-facing app — widgets, extensions, background services. Emitting
// these to the client causes the app indicator to flicker as the user
// actually-foreground app switches mid-launch.
const NON_UI_BUNDLE_RE =
  /(WidgetRenderer|ExtensionHost|\.extension(\.|$)|Service|PlaceholderApp|InCallService|CallUI|InCallUI|com\.apple\.Preferences\.Cellular|com\.apple\.purplebuddy|com\.apple\.chrono|com\.apple\.shuttle|com\.apple\.usernotificationsui)/i;

function isUserFacingBundle(bundleId: string): boolean {
  return !NON_UI_BUNDLE_RE.test(bundleId);
}

export function parseForegroundAppLogMessage(
  message: string,
): { bundleId: string; pid: number } | null {
  // e.g. "[app<com.apple.mobilesafari>:43117] Setting process visibility to: Foreground"
  const match = /\[app<([^>]+)>:(\d+)\] Setting process visibility to: Foreground/.exec(message);
  if (!match) return null;
  return { bundleId: match[1]!, pid: parseInt(match[2]!, 10) };
}

export function foregroundAppIdentityKey(bundleId: string, pid?: number): string {
  return `${bundleId}\0${pid ?? ""}`;
}

export async function resolveForegroundAppState(
  bundleId: string,
  pid: number | undefined,
  isCurrent: (identity: string) => boolean,
  detect: (bundleId: string) => Promise<boolean>,
): Promise<{ bundleId: string; pid?: number; isReactNative: boolean } | null> {
  const identity = foregroundAppIdentityKey(bundleId, pid);
  const isReactNative = await detect(bundleId);
  return isCurrent(identity) ? { bundleId, pid, isReactNative } : null;
}

async function detectReactNative(
  hostCommands: HostCommands,
  udid: string,
  bundleId: string,
): Promise<boolean> {
  if (RN_BUNDLE_IDS.has(bundleId)) return Promise.resolve(true);
  const result = await hostCommands.run({
    executable: "xcrun",
    args: ["simctl", "get_app_container", udid, bundleId, "app"],
    stdio: "capture",
    timeoutMs: 2_000,
  });
  if (!commandSucceeded(result)) return false;
  const appPath = result.stdout.toString().trim();
  if (!appPath) return false;
  return RN_MARKERS.some((marker) => existsSync(join(appPath, marker)));
}

type InstalledApp = {
  CFBundleDisplayName?: string;
  CFBundleExecutable?: string;
  CFBundleIdentifier?: string;
  CFBundleName?: string;
};

function normalizeAppName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function matchInstalledAppByDisplayName(
  apps: Record<string, InstalledApp>,
  displayName: string,
): string | null {
  const wanted = normalizeAppName(displayName);
  if (!wanted) return null;

  for (const [bundleId, app] of Object.entries(apps)) {
    const names = [app.CFBundleDisplayName, app.CFBundleName, app.CFBundleExecutable].filter(
      (value): value is string => typeof value === "string",
    );
    if (names.some((name) => normalizeAppName(name) === wanted)) {
      return app.CFBundleIdentifier || bundleId;
    }
  }
  return null;
}

type BootedSnapshot = {
  at: number;
  booted: Set<string> | null;
  pending: Promise<Set<string> | null> | null;
};

async function getBootedUdids(
  hostCommands: HostCommands,
  snapshot: BootedSnapshot,
  now: () => number,
): Promise<Set<string> | null> {
  if (snapshot.booted && now() - snapshot.at < 1500) {
    return snapshot.booted;
  }
  if (snapshot.pending) return snapshot.pending;
  // Inventory refreshes must leave the event loop free to forward video. Share
  // one query across simultaneous page, metrics, and WebSocket requests.
  const pending = Promise.resolve().then(async () => {
    try {
      const result = await hostCommands.run({
        executable: "xcrun",
        args: ["simctl", "list", "devices", "booted", "-j"],
        stdio: "capture",
        timeoutMs: 3_000,
      });
      if (!commandSucceeded(result)) return null;
      const data = JSON.parse(result.stdout.toString()) as SimctlBootedList;
      const booted = new Set<string>();
      for (const runtime of Object.values(data.devices)) {
        for (const device of runtime) {
          if (device.state === "Booted") booted.add(device.udid);
        }
      }
      // Explicit shutdown may invalidate this lookup while the command runs.
      if (snapshot.pending !== pending) return null;
      snapshot.at = now();
      snapshot.booted = booted;
      return booted;
    } catch {
      return null;
    } finally {
      if (snapshot.pending === pending) snapshot.pending = null;
    }
  });
  snapshot.pending = pending;
  return pending;
}

async function readServeSimStates(
  hostCommands: HostCommands,
  stateDir: string,
  snapshot: BootedSnapshot,
  now: () => number,
): Promise<ServeSimState[]> {
  let files: string[];
  try {
    files = readdirSync(stateDir).filter((f) => f.startsWith("server-") && f.endsWith(".json"));
  } catch {
    return [];
  }
  const booted = await getBootedUdids(hostCommands, snapshot, now);
  const states: ServeSimState[] = [];
  for (const f of files) {
    const path = join(stateDir, f);
    try {
      const state: ServeSimState = JSON.parse(readFileSync(path, "utf-8"));
      if (!hostCommands.signal(state.pid, 0)) {
        debugMw("helper pid=%d gone, removing %s", state.pid, path);
        try {
          unlinkSync(path);
        } catch {}
        continue;
      }
      // Helper alive but its simulator was shut down — the MJPEG stream
      // would accept connections yet never produce frames, leaving the
      // preview stuck on "Connecting...". Recycle the stale state so the
      // caller can spawn a fresh helper bound to whatever is booted.
      // Phones have no boot state; their helper exits when the link is lost.
      if (booted && deviceKind(state.device) === "simulator" && !booted.has(state.device)) {
        debugMw(
          "recycling stale helper pid=%d (device %s no longer booted)",
          state.pid,
          state.device,
        );
        hostCommands.signal(state.pid, "SIGTERM");
        try {
          unlinkSync(path);
        } catch {}
        continue;
      }
      states.push(state);
    } catch {}
  }
  return states;
}

export function selectServeSimState(
  states: ServeSimState[],
  device?: string | null,
): ServeSimState | null {
  if (!device) return null;
  return states.find((state) => state.device === device) ?? null;
}

/** Upper bound on a single grid page, so a huge `limit` can't be used to force
 * the server to annotate the entire catalog in one response. */
const GRID_MAX_PAGE_SIZE = 1000;

function queryDevice(rawUrl: string): string | null {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return null;
  return new URLSearchParams(rawUrl.slice(qIndex + 1)).get("device");
}

type PhonePreviewRoute = {
  device: string;
  basePath: string;
  endpoint: "page" | "stream.avcc" | "stream.mjpeg" | "ws";
};

export function phonePreviewToken(secret: string, device: string): string {
  return createHmac("sha256", secret).update(device).digest("base64url");
}

/** How stale the list of connected phones may get before a rescan. */
const PHONE_RESCAN_MS = 3000;

export function parsePhonePreviewPath(path: string, secret: string): PhonePreviewRoute | null {
  const parts = path.split("/");
  if (parts[1] !== "phone") return null;
  let device: string;
  try {
    device = decodeURIComponent(parts[3] ?? "");
  } catch {
    return null;
  }
  if (!isDeviceUdid(device)) {
    return null;
  }
  const token = phonePreviewToken(secret, device);
  if (!safeEqualString(parts[2] ?? "", token)) return null;
  const endpoint = parts.length === 4 ? "page" : parts.length === 5 ? parts[4] : null;
  if (
    endpoint !== "page" &&
    endpoint !== "stream.avcc" &&
    endpoint !== "stream.mjpeg" &&
    endpoint !== "ws"
  ) {
    return null;
  }
  return {
    device,
    basePath: `/phone/${encodeURIComponent(token)}/${encodeURIComponent(device)}`,
    endpoint,
  };
}

/**
 * Parse `/grid/api` pagination params.
 *
 * `limit` absent means "the whole list", which keeps embedded mounts that
 * expect every device in one response working unchanged. Bad input is ignored
 * rather than rejected: a malformed page request should still render devices.
 */
export function parseGridPaging(rawUrl: string): { limit: number | null; offset: number } {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return { limit: null, offset: 0 };
  const params = new URLSearchParams(rawUrl.slice(qIndex + 1));
  const rawLimit = params.get("limit");
  const rawOffset = params.get("offset");
  const limit =
    rawLimit == null || !/^\d+$/.test(rawLimit)
      ? null
      : Math.min(Math.max(Number(rawLimit), 1), GRID_MAX_PAGE_SIZE);
  const offset = rawOffset == null || !/^\d+$/.test(rawOffset) ? 0 : Math.max(Number(rawOffset), 0);
  return { limit, offset };
}

function endpoint(base: string, path: string, device: string): string {
  const value = `${base}${path}`;
  return `${value}?device=${encodeURIComponent(device)}`;
}

/**
 * Rewrite the helper URLs in a state so they point at the hostname the request
 * came in on. The helper binds on `*:<port>`, so once the host portion matches
 * the dev-server origin, a remote viewer (LAN, or tunnel exposing the helper
 * port under the same hostname) can reach the stream. Loopback callers get
 * the state untouched.
 */
export function rewriteStateForRequestHost(
  state: ServeSimState,
  hostHeader: string | undefined,
): ServeSimState {
  if (!hostHeader) return state;
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return state;
  }
  // `URL.hostname` keeps brackets around IPv6 literals, so the IPv6 loopback
  // comparison is against the bracketed form rather than `::1`.
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]") {
    return state;
  }
  const rewrite = (s: string) => s.replace("127.0.0.1", hostname);
  return {
    ...state,
    url: rewrite(state.url),
    streamUrl: rewrite(state.streamUrl),
    wsUrl: rewrite(state.wsUrl),
  };
}

/** The panel input lands on, as the helper reports it. */
export interface HelperActiveDisplay {
  id: number;
  rotation: number;
  orientation: string;
  /** Raw panel pixels, when the helper knows them. */
  width?: number;
  height?: number;
}

/** The helper's live screen geometry (from its `/config` route). */
export interface HelperScreenConfig {
  width: number;
  height: number;
  orientation?: string;
  /** Real interface orientation; `orientation` stays "portrait" under device composition. */
  interfaceOrientation?: string;
  activeDisplay?: HelperActiveDisplay;
  displayId?: number;
  deviceComposition?: boolean;
  includeFrame?: boolean;
}

function parseActiveDisplay(raw: unknown): HelperActiveDisplay | null {
  if (!raw || typeof raw !== "object") return null;
  const { id, rotation, orientation, width, height } = raw as Record<string, unknown>;
  if (typeof id !== "number" || typeof rotation !== "number" || typeof orientation !== "string")
    return null;
  return {
    id,
    rotation,
    orientation,
    ...(typeof width === "number" && typeof height === "number" && width > 0 && height > 0
      ? { width, height }
      : {}),
  };
}

/**
 * Validate the helper's `/config` JSON. Returns null unless it carries positive
 * pixel dimensions, so a helper that answered before it knew the screen size
 * ({width:0}) is treated as "unknown" and the client keeps its generic fallback.
 */
export function parseScreenConfig(raw: unknown): HelperScreenConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const {
    width,
    height,
    orientation,
    interfaceOrientation,
    activeDisplay,
    displayId,
    deviceComposition,
    includeFrame,
  } = raw as Record<string, unknown>;
  if (typeof width !== "number" || typeof height !== "number") return null;
  if (!(width > 0) || !(height > 0)) return null;
  const active = parseActiveDisplay(activeDisplay);
  return {
    width,
    height,
    ...(typeof orientation === "string" ? { orientation } : {}),
    ...(typeof interfaceOrientation === "string" ? { interfaceOrientation } : {}),
    ...(active ? { activeDisplay: active } : {}),
    ...(typeof displayId === "number" ? { displayId } : {}),
    ...(deviceComposition === true ? { deviceComposition: true } : {}),
    ...(typeof includeFrame === "boolean" ? { includeFrame } : {}),
  };
}

/**
 * Pull the live screen config from the helper's `/config` so the very first
 * paint sizes the device frame correctly (no post-load resize). Best-effort: a
 * slow or absent helper resolves to null and the client uses its generic
 * fallback exactly as before, so the page never blocks on it.
 */
export async function fetchHelperScreenConfig(
  helperUrl: string,
  timeoutMs = 250,
): Promise<HelperScreenConfig | null> {
  try {
    const res = await fetch(`${helperUrl}/config`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return parseScreenConfig(await res.json());
  } catch {
    return null;
  }
}

/**
 * Serialize a value as JSON that is safe to embed inside an inline `<script>`.
 * `JSON.stringify` leaves `<`, `>`, `&` and the JS line terminators U+2028/U+2029
 * unescaped, so a value containing `</script>` (e.g. a maliciously renamed
 * simulator) would break out of the tag and run as markup — XSS, and the page
 * carries the `/exec` bearer token. Replacing those with `\uXXXX` escapes is
 * value-preserving (inside a JS string literal `<` === `<`) and the result
 * is still valid JSON, so `JSON.parse` on the client reads the identical object.
 */
export function htmlSafeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function previewConfigForState(
  state: ServeSimState,
  base: string,
  serveSimBin: string,
  execToken: string,
  screenConfig?: HelperScreenConfig | null,
  deviceMetadata?: {
    deviceName?: string;
    deviceTypeIdentifier?: string;
    deviceFrameSpec?: DeviceFrameSpec;
    deviceFrameSpecs?: DeviceFrameSpec[];
  } | null,
  initialState?: PreviewInitialState | null,
  proxy?: { base: string; host: string; secure: boolean } | null,
  codec?: "auto" | "mjpeg",
  phonePreview?: { token: string; origin: string } | null,
): ServeSimState & {
  basePath: string;
  logsEndpoint: string;
  appStateEndpoint: string;
  metricsEndpoint: string;
  cameraStatusEndpoint: string;
  eventLogEndpoint: string;
  eventLogStreamEndpoint: string;
  axEndpoint: string;
  devtoolsEndpoint: string;
  serveSimBin: string;
  gridApiEndpoint: string;
  gridStartEndpoint: string;
  gridShutdownEndpoint: string;
  gridMemoryEndpoint: string;
  previewEndpoint: string;
  execToken: string;
  initialState?: PreviewInitialState;
  codec?: "auto" | "mjpeg";
  phonePreviewUrl?: string;
  screenConfig?: HelperScreenConfig;
  deviceName?: string;
  deviceTypeIdentifier?: string;
  deviceFrameSpec?: DeviceFrameSpec;
  deviceFrameSpecs?: DeviceFrameSpec[];
} {
  const gridApiBase = (base === "" ? "" : base) + "/grid/api";
  const routed = proxy
    ? proxiedHelperUrls(proxy.base, state.device, { host: proxy.host, secure: proxy.secure })
    : null;
  return {
    ...state,
    ...(routed ?? {}),
    ...(screenConfig ? { screenConfig } : {}),
    ...(deviceMetadata?.deviceName ? { deviceName: deviceMetadata.deviceName } : {}),
    ...(deviceMetadata?.deviceTypeIdentifier
      ? { deviceTypeIdentifier: deviceMetadata.deviceTypeIdentifier }
      : {}),
    ...(deviceMetadata?.deviceFrameSpec ? { deviceFrameSpec: deviceMetadata.deviceFrameSpec } : {}),
    ...(deviceMetadata?.deviceFrameSpecs
      ? { deviceFrameSpecs: deviceMetadata.deviceFrameSpecs }
      : {}),
    basePath: base,
    logsEndpoint: `${endpoint(base, "/logs", state.device)}&token=${encodeURIComponent(execToken)}`,
    appStateEndpoint: endpoint(base, "/appstate", state.device),
    metricsEndpoint: endpoint(base, "/api/metrics", state.device),
    cameraStatusEndpoint: endpoint(base, "/camera/status", state.device),
    eventLogEndpoint: endpoint(base, "/events/log", state.device),
    // EventSource can't set an Authorization header, so the SSE URL carries the
    // token inline (same shape as logsEndpoint).
    eventLogStreamEndpoint: `${endpoint(base, "/events/log/stream", state.device)}&token=${encodeURIComponent(execToken)}`,
    axEndpoint: endpoint(base, "/ax", state.device),
    devtoolsEndpoint: endpoint(base, "/devtools", state.device),
    serveSimBin,
    gridApiEndpoint: gridApiBase,
    gridStartEndpoint: gridApiBase + "/start",
    gridShutdownEndpoint: gridApiBase + "/shutdown",
    gridMemoryEndpoint: gridApiBase + "/memory",
    previewEndpoint: base === "" ? "/" : base,
    execToken,
    ...(initialState ? { initialState } : {}),
    ...(codec && codec !== "auto" ? { codec } : {}),
    ...(phonePreview
      ? {
          phonePreviewUrl: `${phonePreview.origin}/phone/${phonePreviewToken(phonePreview.token, state.device)}/${encodeURIComponent(state.device)}`,
        }
      : {}),
  };
}

async function isLocalPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function existingInspectWebKitBridge(port: number): Promise<WebKitBridge | null> {
  const cdpUrl = `http://127.0.0.1:${port}`;
  try {
    const versionRes = await fetch(`${cdpUrl}/json/version`);
    if (!versionRes.ok) return null;
    const version = (await versionRes.json()) as CdpHttpVersion;
    if (version.Browser !== "Safari/inspect-webkit") return null;
    return {
      port,
      cdpUrl,
      async listTargets() {
        // Hitting the bridge over HTTP loses the rich fields available to
        // an in-process consumer (appName, inUseByOtherInspector). The id
        // shape `sim:<udid>:<appId>:<pageId>` and the description string
        // `<deviceLabel> (<bundleId>)` are all we have here.
        const listRes = await fetch(`${cdpUrl}/json/list`);
        const targets = (await listRes.json()) as CdpHttpListEntry[];
        return targets
          .filter((target) => target.id.startsWith("sim:"))
          .map((target) => {
            const idParts = target.id.split(":");
            const udid = idParts[1];
            const bundleId = target.description?.match(/\(([^)]+)\)/)?.[1];
            return {
              id: target.id,
              title: target.title || target.url || "Untitled",
              url: /^https?:/i.test(target.url) ? target.url : "about:blank",
              type: target.type || "page",
              udid,
              bundleId,
            };
          });
      },
    };
  } catch {
    return null;
  }
}

async function ensureInspectWebKitBridge(): Promise<WebKitBridge> {
  if (inspectWebKitBridge) {
    try {
      // Probe so a dead bridge gets retired instead of poisoning every call.
      await (await inspectWebKitBridge).listTargets();
      return inspectWebKitBridge;
    } catch {
      inspectWebKitBridge = null;
    }
  }
  inspectWebKitBridge = (async () => {
    const { startCdpServer } = await import("inspect-webkit");
    for (let port = INSPECT_WEBKIT_START_PORT; port < INSPECT_WEBKIT_START_PORT + 50; port++) {
      if (!(await isLocalPortFree(port))) {
        const existing = await existingInspectWebKitBridge(port);
        if (existing) return existing;
        continue;
      }
      try {
        // Bind explicitly to IPv4 127.0.0.1 to match what bridgeWsHost emits
        // (and what the DevTools frontend CSP whitelists). `localhost` resolves
        // to ::1 first on some setups, which would leave the iframe's
        // ws://127.0.0.1:9222 connection refused.
        const server = (await startCdpServer({ host: "127.0.0.1", port })) as Awaited<
          ReturnType<typeof startCdpServer>
        > & {
          highlightTarget?(targetId: string, on: boolean): Promise<void>;
          releaseHighlight?(targetId?: string): void;
        };
        return {
          port,
          cdpUrl: `http://127.0.0.1:${port}`,
          async listTargets() {
            return (server.getTargets() as InspectWebKitBridgeTarget[])
              .filter((target) => target.source?.kind === "simulator")
              .map((target) => {
                const url = target.url ?? "";
                return {
                  id: target.targetId,
                  title: target.title || target.appName || url || "Untitled",
                  url: /^https?:/i.test(url) ? url : "about:blank",
                  type: target.type || "page",
                  appName: target.appName,
                  bundleId: target.bundleId,
                  udid: target.source?.id,
                  inUseByOtherInspector: !!target.inUseByOtherInspector,
                };
              });
          },
          highlightTarget: server.highlightTarget?.bind(server),
          releaseHighlight: server.releaseHighlight?.bind(server),
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
          const existing = await existingInspectWebKitBridge(port);
          if (existing) return existing;
          continue;
        }
        throw err;
      }
    }
    throw new Error(
      `No available inspect-webkit port found in ${INSPECT_WEBKIT_START_PORT}-${INSPECT_WEBKIT_START_PORT + 49}`,
    );
  })().catch((err) => {
    inspectWebKitBridge = null;
    throw err;
  });
  return inspectWebKitBridge;
}

function devtoolsFrontendUrl(frontendBase: string, wsHost: string, targetId: string): string {
  const url = new URL(`${frontendBase}/inspector.html`, "http://headless-serve-sim.local");
  url.searchParams.set("ws", `${wsHost}/devtools/page/${targetId}`);
  return `${url.pathname}${url.search}`;
}

// The inspect-webkit bridge binds locally. Always emit `127.0.0.1` rather
// than `localhost` for the iframe's WS URL: the chrome-devtools-frontend
// inspector.html ships a CSP whose connect-src only whitelists
// `ws://127.0.0.1:*` (plus `'self'`, which doesn't cover the bridge's
// different port). A `ws://localhost:9222/...` connection from the iframe
// gets CSP-blocked and surfaces as "WebSocket disconnected."
// Non-local hostnames fall back to 127.0.0.1 since the bridge isn't
// reachable from off-host anyway.
function bridgeWsHost(_reqHost: string | undefined, bridgePort: number): string {
  return `127.0.0.1:${bridgePort}`;
}

let _html: string | null = null;
/**
 * Pure: derive a browser-usable CLI string from a resolved invocation. The
 * in-page tools re-derive the runtime from the extension (`.ts` → `bun <p>`,
 * `.js` → `node <p>`); a bare command (compiled binary / PATH) is used as-is.
 * Returns `headless-serve-sim` (resolved on PATH at exec time) when the entry
 * can't be pinpointed — e.g. embedded inside a host dev server.
 */
export function serveSimBinFor(invocation: { command: string; baseArgs: string[] } | null): string {
  if (!invocation) return "headless-serve-sim";
  return invocation.baseArgs.length > 0
    ? invocation.baseArgs[invocation.baseArgs.length - 1]!
    : invocation.command;
}

/**
 * Best-effort browser-usable command for the running headless-serve-sim CLI so
 * the in-page tools (camera, permissions, document import) can shell out to it
 * via /exec regardless of how the server was launched. Crucially this must NOT
 * be a `bun --compile` `/$bunfs/...` virtual path — /bin/sh can't exec it.
 */
function serveSimBinPath(hostCommands: HostCommands): string {
  return serveSimBinFor(resolveServeSimCommand(hostCommands));
}

function loadHtml(): string {
  if (!_html) {
    _html = Buffer.from(__PREVIEW_HTML_B64__, "base64").toString("utf-8");
  }
  return _html;
}

interface SimctlDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
  runtime: string;
}

async function listAllSimulators(hostCommands: HostCommands): Promise<SimctlDevice[]> {
  try {
    const output = await runText(hostCommands, "xcrun", ["simctl", "list", "devices", "-j"], 3_000);
    const data = JSON.parse(output) as SimctlAllList;
    const out: SimctlDevice[] = [];
    for (const [runtime, devices] of Object.entries(data.devices)) {
      // Keep this to touch-capable simulator families that headless-serve-sim can frame
      // and inject into. tvOS is intentionally left out for now.
      if (!/SimRuntime\.(iOS|watchOS|visionOS|xrOS)-/i.test(runtime)) continue;
      for (const d of devices) {
        if (d.isAvailable === false) continue;
        out.push({ ...d, runtime: runtime.replace(/^.*SimRuntime\./, "") });
      }
    }
    return out;
  } catch {
    return [];
  }
}

type SimulatorListSnapshot = {
  at: number;
  list: SimctlDevice[] | null;
  pending: Promise<SimctlDevice[]> | null;
};

/** How long one `simctl list` answers every poller (navigator, wall, palette). */
const SIMULATOR_LIST_TTL_MS = 500;

/**
 * `listAllSimulators`, shared: each call spawns simctl for 100–150ms, and the
 * navigator and the wall poll at once. Concurrent callers join the request in
 * flight, and a result stays fresh for a short TTL.
 */
function recentSimulators(
  hostCommands: HostCommands,
  snapshot: SimulatorListSnapshot,
  now: () => number,
): Promise<SimctlDevice[]> {
  if (snapshot.list && now() - snapshot.at < SIMULATOR_LIST_TTL_MS) {
    return Promise.resolve(snapshot.list);
  }
  if (snapshot.pending) return snapshot.pending;
  const pending = listAllSimulators(hostCommands).then((list) => {
    // A shutdown may invalidate this lookup while simctl runs.
    if (snapshot.pending === pending) {
      snapshot.at = now();
      snapshot.list = list;
      snapshot.pending = null;
    }
    return list;
  });
  snapshot.pending = pending;
  return pending;
}

// Default per-simulator footprint when we have no running sim to measure
// from — a fresh booted iOS sim with one app launched typically sits in
// the 1.2–1.8 GB range. Used as a fallback only.
const DEFAULT_PER_SIM_BYTES = 1.5 * 1024 * 1024 * 1024;

interface MemoryReport {
  totalBytes: number;
  availableBytes: number;
  runningSimulators: number;
  perSimAvgBytes: number;
  perSimSource: "measured" | "estimated";
  estimatedAdditional: number;
}

async function readSystemMemory(hostCommands: HostCommands): Promise<{
  totalBytes: number;
  availableBytes: number;
}> {
  try {
    const [memorySize, memoryPageSize, vmStat] = await Promise.all([
      runText(hostCommands, "sysctl", ["-n", "hw.memsize"], 1_500),
      runText(hostCommands, "sysctl", ["-n", "hw.pagesize"], 1_500),
      runText(hostCommands, "vm_stat", [], 1_500),
    ]);
    const totalBytes = Number(memorySize.trim());
    const pageSize = Number(memoryPageSize.trim());
    const pages = (re: RegExp) => {
      const m = vmStat.match(re);
      return m ? Number(m[1]) : 0;
    };
    // "Available" mirrors what Activity Monitor treats as reclaimable: free
    // + inactive + speculative pages. Excludes wired and active.
    const availablePages =
      pages(/Pages free:\s+(\d+)/) +
      pages(/Pages inactive:\s+(\d+)/) +
      pages(/Pages speculative:\s+(\d+)/);
    return {
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
      availableBytes: availablePages * (Number.isFinite(pageSize) ? pageSize : 4096),
    };
  } catch {
    return { totalBytes: 0, availableBytes: 0 };
  }
}

// Sum RSS across every process whose argv path includes a CoreSimulator
// device directory. Groups by UDID so we get a real per-sim footprint that
// covers launchd_sim plus all child processes the runtime spawns.
async function readSimulatorMemoryUsage(hostCommands: HostCommands): Promise<{
  perUdid: Record<string, number>;
  totalBytes: number;
}> {
  try {
    const output = await runText(
      hostCommands,
      "ps",
      ["-axo", "rss=,args="],
      3_000,
      8 * 1024 * 1024,
    );
    const perUdid: Record<string, number> = {};
    let totalBytes = 0;
    const re = /\/Devices\/([0-9A-F-]{36})\//i;
    for (const raw of output.split("\n")) {
      const line = raw.trimStart();
      if (!line) continue;
      const m = re.exec(line);
      if (!m) continue;
      const rssKb = Number(line.split(/\s+/, 1)[0]);
      if (!Number.isFinite(rssKb)) continue;
      const bytes = rssKb * 1024;
      const udid = m[1]!.toUpperCase();
      perUdid[udid] = (perUdid[udid] ?? 0) + bytes;
      totalBytes += bytes;
    }
    return { perUdid, totalBytes };
  } catch {
    return { perUdid: {}, totalBytes: 0 };
  }
}

async function buildMemoryReport(hostCommands: HostCommands): Promise<MemoryReport> {
  const [{ totalBytes, availableBytes }, usage] = await Promise.all([
    readSystemMemory(hostCommands),
    readSimulatorMemoryUsage(hostCommands),
  ]);
  const runningSimulators = Object.keys(usage.perUdid).length;
  const measuredAvg = runningSimulators > 0 ? usage.totalBytes / runningSimulators : 0;
  // Below ~256MB, the measurement is almost certainly catching a sim mid-boot
  // before its app processes are resident — fall back to the default so we
  // don't over-promise capacity.
  const perSimSource: MemoryReport["perSimSource"] =
    measuredAvg >= 256 * 1024 * 1024 ? "measured" : "estimated";
  const perSimAvgBytes = perSimSource === "measured" ? measuredAvg : DEFAULT_PER_SIM_BYTES;
  const estimatedAdditional =
    perSimAvgBytes > 0 ? Math.max(0, Math.floor(availableBytes / perSimAvgBytes)) : 0;
  return {
    totalBytes,
    availableBytes,
    runningSimulators,
    perSimAvgBytes,
    perSimSource,
    estimatedAdditional,
  };
}

/**
 * Pure core: resolve how to invoke the headless-serve-sim CLI from process
 * state — used both to spawn helpers (`--detach <udid>`) and to tell the
 * in-page tools how to shell out via /exec. Returns `{ command, baseArgs }`
 * ready for spawn(), or null when it can't be located. Order:
 *   1. Compiled standalone binary (`bun --compile`): argv[1] is a `/$bunfs/...`
 *      virtual path that doesn't exist on the real filesystem, so the binary
 *      itself (execPath, or a headless-serve-sim-named argv[0]) IS the CLI.
 *   2. argv[0] is the compiled binary directly (no bunfs entry in argv).
 *   3. `node /path/to/headless-serve-sim.js` (Node-compatible release build).
 *   4. `headless-serve-sim` on PATH (downloaded release, or embedded in a host dev
 *      server whose argv is unrelated to us).
 */
export function resolveServeSimInvocation(
  argv: readonly string[],
  execPath: string,
  exists: (p: string) => boolean,
  lookupOnPath: () => string | null,
): { command: string; baseArgs: string[] } | null {
  const arg0 = argv[0] ?? "";
  const arg1 = argv[1] ?? "";
  const isOurName = (p: string) => /(^|\/)headless-serve-sim$/.test(p);

  if (arg1.startsWith("/$bunfs/")) {
    // Our compiled standalone binary: the /$bunfs/ entry is named after our
    // build outfile ("headless-serve-sim"), so the on-disk binary (execPath) IS
    // the CLI — even if the file was renamed after the build. A foreign
    // bun-compiled host that merely embeds our middleware has a different entry
    // name and a non-headless-serve-sim execPath, so it must NOT be run as our
    // CLI — fall through to PATH (or the explicit serveSimBin option).
    if ((isOurName(arg1) || isOurName(execPath)) && exists(execPath)) {
      return { command: execPath, baseArgs: [] };
    }
  } else if (isOurName(arg0) && exists(arg0)) {
    // argv[0] is the binary directly.
    return { command: arg0, baseArgs: [] };
  } else if (arg1 && /(^|\/)headless-serve-sim(\.js)?$/.test(arg1) && exists(arg1)) {
    // node/bun running our entry (headless-serve-sim.js), or a
    // node_modules/.bin/headless-serve-sim link (an executable without `.js`).
    return { command: arg0, baseArgs: [arg1] };
  }

  const onPath = lookupOnPath();
  if (onPath) return { command: onPath, baseArgs: [] };
  return null;
}

function lookupServeSimOnPath(hostCommands: HostCommands): string | null {
  try {
    const result = hostCommands.run(
      {
        shell: "command -v headless-serve-sim",
        stdio: "capture",
        timeoutMs: 1_500,
      },
      "sync",
    );
    if (!commandSucceeded(result)) return null;
    const path = result.stdout.toString().trim();
    return path || null;
  } catch {
    return null;
  }
}

/**
 * Locate the headless-serve-sim CLI for spawning helpers and for the in-page
 * tools. Thin process-bound wrapper over {@link resolveServeSimInvocation}.
 */
function resolveServeSimCommand(
  hostCommands: HostCommands,
): { command: string; baseArgs: string[] } | null {
  return resolveServeSimInvocation(process.argv, process.execPath, existsSync, () =>
    lookupServeSimOnPath(hostCommands),
  );
}

export interface SimMiddlewareOptions {
  /** Base path to serve the preview at. Default: "/.sim" */
  basePath?: string;
  /** Pin this preview server to a specific simulator UDID. */
  device?: string;
  /**
   * Per-session bearer token gating the `/exec` shell-exec route.
   * Auto-generated if omitted. The token is injected into the preview HTML
   * so the in-page UI can call `/exec` same-origin; LAN attackers and
   * cross-origin pages cannot read it.
   */
  execToken?: string;
  /**
   * Explicit command the in-page tools use to invoke the headless-serve-sim CLI
   * via /exec (an absolute path to the binary, or a `.js`/`.ts` entry the tools
   * wrap with node/bun). Defaults to auto-detection; set this when embedding in
   * a host dev server where auto-detection can't see our own entry.
   */
  serveSimBin?: string;
  /** Override the helper state directory. Intended for isolated embedding/tests. */
  stateDir?: string;
  /** Override the clock used by the short-lived simulator snapshot cache. */
  now?: () => number;
  /** One-shot UI state applied when a preview page first loads. */
  initialState?: PreviewInitialState;
  /** Override the input event buffer. Intended for tests. */
  eventLog?: ReturnType<typeof createEventLog>;
  /**
   * Serve the device helpers through this origin at `<base>/helper/<udid>`,
   * so a remote viewer only needs the preview port reachable. Opt-in: a plain
   * `app.use(simMiddleware())` mount keeps the direct helper URLs, since the
   * host app owns its own upgrade handling.
   */
  proxyHelpers?: boolean;
  /**
   * Preview stream codec. "mjpeg" pins software JPEG for hosts that can't
   * encode H.264 (VMs, some CI runners); "auto" lets the page use H.264 when
   * the browser can decode it.
   */
  codec?: "auto" | "mjpeg";
  /** Restricted same-server phone preview. The secret is valid for this process only. */
  phonePreview?: {
    token: string;
    origin: string;
  };
  /** Preserve the explicit `--host` opt-in to the full desktop UI over the network. */
  allowRemoteAdmin?: boolean;
  /** Bind helpers spawned from this preview to a specific interface. */
  helperHost?: string;
  /** Override installed-device metadata lookup for `/grid/api/frame`. Intended for tests. */
  resolveDeviceMetadata?: (udid: string) => Promise<DeviceMetadata | undefined>;
  /** Connected iPhones/iPads to list beside the simulators. */
  physicalDevices?: () => Promise<PhysicalDevice[]>;
}

function safeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Whether a request came from this machine.
 *
 * The event log records key labels, so its history reveals typed text. Reads
 * are allowed unauthenticated over loopback — a local caller is already the
 * user's own shell — but require the token once the preview is bound to a
 * routable interface via `--host`.
 */
function upgradeOriginMatchesHost(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function isLoopbackRequest(req: SimReq): boolean {
  if (
    req.headers.forwarded ||
    req.headers["x-forwarded-for"] ||
    req.headers["x-forwarded-host"] ||
    req.headers["x-forwarded-proto"] ||
    req.headers["x-real-ip"]
  ) {
    return false;
  }
  const address = (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress;
  if (!address) return false;
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("127.")
  );
}

function isJsonContentType(value: string | undefined): boolean {
  if (!value) return false;
  // `application/json; charset=utf-8` etc. — only the media type matters.
  const mediaType = value.split(";", 1)[0]!.trim().toLowerCase();
  return mediaType === "application/json";
}

/**
 * Connect-style middleware that serves the simulator preview UI.
 *
 * Routes handled under `basePath` (default `/.sim`):
 *   GET  {basePath}         — the preview HTML page
 *   GET  {basePath}/api     — headless-serve-sim state JSON
 *   GET  {basePath}/logs    — SSE stream of simctl logs
 *   GET  {basePath}/ax      — SSE stream of normalized accessibility snapshots
 */
export function createSimMiddleware(hostCommands: HostCommands, options?: SimMiddlewareOptions) {
  const base = (options?.basePath ?? "/.sim").replace(/\/+$/, "");
  // Per-process random token. Anyone who can read the preview HTML same-origin
  // can call /exec; cross-origin pages and LAN clients cannot, because they
  // can't read this value (it's only injected into the preview page's config).
  const execToken = options?.execToken ?? randomBytes(32).toString("base64url");
  // One buffer per middleware instance, shared by the reporting route, the SSE
  // stream, and the CLI's read route — so all three see the same history.
  const eventLog = options?.eventLog ?? createEventLog();
  const proxyHelpers = options?.proxyHelpers ?? false;
  const codec = options?.codec ?? "auto";
  const phonePreview = options?.phonePreview ?? null;
  const resolveDeviceMetadata = options?.resolveDeviceMetadata ?? resolveInstalledDeviceMetadata;
  // Phones are rescanned in the background (a scan takes most of a second);
  // only the first listing waits for one.
  const scanPhones = options?.physicalDevices ?? listPhysicalDevicesAsync;
  let phones: PhysicalDevice[] | null = null;
  let phonesAt = 0;
  let phoneScan: Promise<void> | null = null;
  const connectedPhones = async (): Promise<PhysicalDevice[]> => {
    const rescan = () =>
      (phoneScan ??= scanPhones()
        .then((found) => {
          phones = found;
          phonesAt = Date.now();
        })
        .catch(() => {})
        .finally(() => {
          phoneScan = null;
        }));
    if (phones === null) await rescan();
    else if (Date.now() - phonesAt > PHONE_RESCAN_MS) void rescan();
    return phones ?? [];
  };
  /** Per-request proxy descriptor, or null when proxying is off. */
  const proxyFor = (req: SimReq): { base: string; host: string; secure: boolean } | null => {
    if (!proxyHelpers) return null;
    const host = req.headers?.host;
    if (!host) return null;
    return { base, host, secure: requestIsSecure(req.headers as Record<string, unknown>) };
  };
  const eventLogReadAllowed = (req: SimReq): boolean => {
    if (isLoopbackRequest(req)) return true;
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    if (match) return safeEqualString(match[1]!.trim(), execToken);
    // EventSource can't send headers, so the SSE stream authenticates with a
    // query token like /logs does.
    const token = new URL(req.url ?? "/", "http://localhost").searchParams.get("token");
    return !!token && safeEqualString(token, execToken);
  };
  // Resolved once per process: the command the in-page tools shell out to.
  const serveSimBin = options?.serveSimBin ?? serveSimBinPath(hostCommands);
  const stateDir = options?.stateDir ?? STATE_DIR;
  const uiSettings = createUiSettings(hostCommands);
  const deviceMotion = createDeviceMotion(hostCommands);
  const deviceClipboard = createDeviceClipboard(hostCommands);
  const now = options?.now ?? Date.now;
  const bootedSnapshot: BootedSnapshot = { at: 0, booted: null, pending: null };
  const readStates = () => readServeSimStates(hostCommands, stateDir, bootedSnapshot, now);
  const simulatorList: SimulatorListSnapshot = { at: 0, list: null, pending: null };
  const forgetSimulatorList = () => {
    simulatorList.at = 0;
    simulatorList.list = null;
    simulatorList.pending = null;
  };

  // Simulator-settings requests run in-process (just the underlying simctl /
  // ax-tool spawn) instead of round-tripping a full `node <cli>` exec per
  // sidebar interaction.
  const handleUiRequest: UiRequestHandler = async (payload) => {
    const p = (payload ?? {}) as {
      action?: string;
      device?: string;
      option?: string;
      value?: string;
    };
    if (p.action === "device-motion")
      return handleDeviceMotionRequest(deviceMotion, p, deviceClipboard);
    if (p.action === "simulator-control")
      return handleSimulatorControlRequest(hostCommands, p, deviceClipboard);
    if (typeof p.device !== "string" || !/^[0-9A-Za-z-]+$/.test(p.device)) {
      throw new Error("missing or invalid device udid");
    }
    if (p.option === undefined) {
      return { status: await uiSettings.status(p.device) };
    }
    if (!(p.option in UI_OPTIONS)) throw new Error(`unknown option: ${p.option}`);
    const option = p.option as UiOption;
    const value = typeof p.value === "string" ? normalizeUiValue(option, p.value) : null;
    if (value === null) throw new Error(`invalid value for ${option}: ${p.value}`);
    await uiSettings.set(p.device, option, value);
    return { ok: true };
  };

  const handleRequest = async (req: SimReq, res: SimRes, next?: SimNext) => {
    const rawUrl: string = req.url ?? "";
    const qIndex = rawUrl.indexOf("?");
    const url = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
    const selectedDevice = queryDevice(rawUrl) ?? options?.device ?? null;
    const devtoolsFrontendBase = base === "/" ? "/devtools-frontend" : `${base}/devtools-frontend`;
    const phoneRoute = phonePreview ? parsePhonePreviewPath(url, phonePreview.token) : null;

    if (phoneRoute?.endpoint === "page" && req.method === "GET") {
      const state = selectServeSimState(await readStates(), phoneRoute.device);
      if (!state) {
        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end("Simulator unavailable");
        return;
      }
      const host = req.headers.host;
      if (!host) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Missing Host header");
        return;
      }
      const secure = requestIsSecure(req.headers as Record<string, unknown>);
      const httpOrigin = `${secure ? "https" : "http"}://${host}`;
      const wsOrigin = `${secure ? "wss" : "ws"}://${host}`;
      const config = htmlSafeJson({
        mode: "phone",
        device: state.device,
        url: `${httpOrigin}${phoneRoute.basePath}`,
        wsUrl: `${wsOrigin}${phoneRoute.basePath}/ws`,
        ...(codec !== "auto" ? { codec } : {}),
      });
      const html = loadHtml().replace(
        "<!--__SIM_PREVIEW_CONFIG__-->",
        `<script>window.__SIM_PREVIEW__=${config}</script>`,
      );
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
          `img-src 'self' data: blob:; connect-src 'self' ${wsOrigin}; frame-ancestors 'none'`,
      });
      res.end(html);
      return;
    }

    if (
      phoneRoute &&
      (phoneRoute.endpoint === "stream.avcc" || phoneRoute.endpoint === "stream.mjpeg") &&
      req.method === "GET"
    ) {
      const state = selectServeSimState(await readStates(), phoneRoute.device);
      if (!state) {
        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end("Not found");
        return;
      }
      const query = qIndex === -1 ? "" : rawUrl.slice(qIndex);
      void proxyHelperRequest(state.url, `/${phoneRoute.endpoint}${query}`, req, res);
      return;
    }

    if (options?.allowRemoteAdmin === false && !isLoopbackRequest(req)) {
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end("Not found");
      return;
    }

    if (url === `${base}/native-stream-recorder.js` && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(Buffer.from(__NATIVE_RECORDER_JS_B64__, "base64"));
      return;
    }

    // Same-origin proxy for Chrome DevTools frontend assets. Loading the
    // appspot-hosted frontend directly works as a top-level tab, but is flaky
    // inside embedded browser iframes. Serving it from the preview origin keeps
    // the frontend's relative assets and CSP on the local page.
    if (url === devtoolsFrontendBase || url.startsWith(`${devtoolsFrontendBase}/`)) {
      void (async () => {
        const assetPath =
          url === devtoolsFrontendBase
            ? "inspector.html"
            : url.slice(devtoolsFrontendBase.length + 1);
        // Reject path-traversal segments before they reach the upstream URL.
        if (assetPath.split("/").some((seg) => seg === "..")) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Invalid asset path");
          return;
        }
        try {
          const upstream = await fetch(
            `https://chrome-devtools-frontend.appspot.com/serve_rev/@${DEVTOOLS_FRONTEND_REV}/${assetPath}${qIndex === -1 ? "" : rawUrl.slice(qIndex)}`,
          );
          const headers: Record<string, string> = {
            "Cache-Control": "public, max-age=604800",
          };
          const contentType = upstream.headers.get("content-type");
          if (contentType) headers["Content-Type"] = contentType;
          res.writeHead(upstream.status, headers);
          res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch (err) {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(err instanceof Error ? err.message : "Failed to load DevTools frontend");
        }
      })();
      return;
    }

    // Serve the preview page
    if (url === base || url === base + "/") {
      const states = await readStates();
      const state = selectServeSimState(states, selectedDevice);
      const baseHtml = loadHtml();

      const sendHtml = (html: string) => {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
      };

      if (!state) {
        // Empty-state UI still polls /exec (boot/list helpers), so the page
        // needs the bearer token even before a helper attaches. Inject a
        // minimal config with just the basePath + token.
        const minimal = htmlSafeJson({ basePath: base, execToken });
        sendHtml(
          baseHtml.replace(
            "<!--__SIM_PREVIEW_CONFIG__-->",
            `<script>window.__SIM_PREVIEW__=${minimal}</script>`,
          ),
        );
        return;
      }

      // Pull the helper's live screen config so __SIM_PREVIEW__ carries the real
      // device geometry — the frame then sizes correctly on the first paint
      // instead of rendering a generic fallback and resizing when the config
      // arrives over the control socket a moment later. Best-effort, so a slow
      // helper never blocks the page (fetchHelperScreenConfig resolves to null).
      void (async () => {
        const remoteState = rewriteStateForRequestHost(state, req.headers?.host);
        const [screenConfig, deviceMetadata] = await Promise.all([
          fetchHelperScreenConfig(state.url),
          resolveInstalledDeviceMetadata(state.device),
        ]);
        const config = htmlSafeJson(
          previewConfigForState(
            remoteState,
            base,
            serveSimBin,
            execToken,
            screenConfig,
            deviceMetadata,
            options?.initialState,
            proxyFor(req),
            codec,
            phonePreview,
          ),
        );
        sendHtml(
          baseHtml.replace(
            "<!--__SIM_PREVIEW_CONFIG__-->",
            `<script>window.__SIM_PREVIEW__=${config}</script>`,
          ),
        );
      })();
      return;
    }

    // Memory capacity estimate: how much room is left to boot more sims.
    if (url === base + "/grid/api/memory") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(await buildMemoryReport(hostCommands)));
      return;
    }

    // One simulator's installed frame spec, so the wall can draw every running
    // device in its real bezel. Resolved once per device type and cached.
    if (url === base + "/grid/api/frame") {
      const device = new URL(req.url ?? "/", "http://localhost").searchParams.get("device");
      if (!device) {
        res.writeHead(400, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "device is required" }));
        return;
      }
      void (async () => {
        const metadata = await resolveDeviceMetadata(device).catch(() => undefined);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ deviceFrameSpec: metadata?.deviceFrameSpec ?? null }));
      })();
      return;
    }

    // Camera-helper status, read straight off the helper's control socket.
    // The in-page Camera tool polls this on a timer; routing it through /exec
    // meant spawning a runtime + CLI per tick to read one line of JSON.
    if (url === base + "/camera/status") {
      const device = new URL(req.url ?? "/", "http://localhost").searchParams.get("device");
      const udid = device || selectServeSimState(await readStates(), selectedDevice)?.device;
      void (async () => {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        if (!udid) {
          res.end(JSON.stringify({ alive: false, error: "no device" }));
          return;
        }
        res.end(JSON.stringify(await cameraStatus(udid, hostCommands)));
      })();
      return;
    }

    // Device-scoped proxy to the helper's native foreground-app sampler. The
    // helper resolves the frontmost PID itself and reads Darwin process
    // counters, so the browser cannot select an unrelated host process.
    if (url === base + "/api/metrics") {
      const state = selectServeSimState(await readStates(), selectedDevice);
      if (!state) {
        res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "No headless-serve-sim device" }));
        return;
      }
      void (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2_000);
        try {
          const upstream = await fetch(`http://127.0.0.1:${state.port}/metrics`, {
            cache: "no-store",
            signal: controller.signal,
          });
          const body = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(upstream.status, {
            "Content-Type": upstream.headers.get("content-type") ?? "application/json",
            "Cache-Control": "no-store",
          });
          res.end(body);
        } catch {
          res.writeHead(502, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "App metrics helper unavailable" }));
        } finally {
          clearTimeout(timer);
        }
      })();
      return;
    }

    // Grid JSON: every supported simulator, annotated with running helper info if any.
    if (url === base + "/api/physical-devices") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(await connectedPhones()));
      return;
    }

    if (url === base + "/grid/api") {
      const states = await readStates();
      const helperByUdid = new Map(states.map((s) => [s.device, s] as const));
      const sims = await recentSimulators(hostCommands, simulatorList, now);
      const helperFor = (udid: string) => {
        const helper = helperByUdid.get(udid);
        const remoteHelper = helper ? rewriteStateForRequestHost(helper, req.headers?.host) : null;
        return remoteHelper
          ? {
              port: remoteHelper.port,
              url: remoteHelper.url,
              streamUrl: remoteHelper.streamUrl,
              wsUrl: remoteHelper.wsUrl,
            }
          : null;
      };
      const devices: Array<{
        device: string;
        name: string;
        deviceTypeIdentifier?: string;
        runtime: string;
        state: string;
        kind: "simulator" | "physical";
        connection?: "usb" | "network";
        helper: ReturnType<typeof helperFor>;
      }> = sims.map((d) => ({
        device: d.udid,
        name: d.name,
        deviceTypeIdentifier: d.deviceTypeIdentifier,
        runtime: d.runtime,
        state: d.state,
        kind: "simulator" as const,
        helper: helperFor(d.udid),
      }));
      // A phone needs no booting: it is ready whenever it is connected.
      for (const phone of await connectedPhones()) {
        devices.push({
          device: phone.udid,
          name: phone.name ?? phone.udid,
          runtime: `iOS.${phone.osVersion ?? ""}`,
          state: "Booted",
          kind: "physical",
          connection: phone.connection,
          helper: helperFor(phone.udid),
        });
      }
      // Stable order: family (iPhone, iPad, Watch, TV, Vision, other) →
      // state (helper > booted > shutdown) → alpha. Keeps the most
      // commonly used devices visible without scrolling.
      const familyRank = (name: string): number => {
        if (/iphone/i.test(name)) return 0;
        if (/ipad/i.test(name)) return 1;
        if (/watch/i.test(name)) return 2;
        if (/(apple\s*tv|^tv\b)/i.test(name)) return 3;
        if (/vision|reality/i.test(name)) return 4;
        return 5;
      };
      const stateRank = (x: (typeof devices)[number]) =>
        x.helper ? 0 : x.state === "Booted" ? 1 : 2;
      // The actively selected device ranks first regardless of family, so it
      // stays on the first page and the preview never paginates away from the
      // device it is currently streaming.
      const selectedRank = (x: (typeof devices)[number]) => (x.device === selectedDevice ? 0 : 1);
      devices.sort(
        (a, b) =>
          selectedRank(a) - selectedRank(b) ||
          familyRank(a.name) - familyRank(b.name) ||
          stateRank(a) - stateRank(b) ||
          a.name.localeCompare(b.name),
      );
      const { limit, offset } = parseGridPaging(rawUrl);
      const total = devices.length;
      const page = limit == null ? devices : devices.slice(offset, offset + limit);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      // `limit` absent keeps the original bare `{devices}` shape.
      res.end(
        JSON.stringify(limit == null ? { devices: page } : { devices: page, total, limit, offset }),
      );
      return;
    }

    // Shutdown a booted simulator. Any running helper for the device is reaped
    // by readServeSimStates() on the next /grid/api poll (it kills helpers
    // whose backing simulator is no longer in the booted set).
    if (url === base + "/grid/api/shutdown" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer | string) => {
        body += typeof chunk === "string" ? chunk : chunk.toString();
      });
      req.on("end", () => {
        let udid = "";
        try {
          udid = (JSON.parse(body) as ShutdownRequestBody).udid ?? "";
        } catch {}
        if (!/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(udid)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid or missing udid" }));
          return;
        }
        // Drop the snapshot so the next /grid/api call re-queries simctl
        // and prunes any helper bound to this now-shutdown device.
        bootedSnapshot.at = 0;
        bootedSnapshot.booted = null;
        bootedSnapshot.pending = null;
        forgetSimulatorList();
        void hostCommands
          .run({
            executable: "xcrun",
            args: ["simctl", "shutdown", udid],
            stdio: "capture",
            timeoutMs: 30_000,
          })
          .then((result) => {
            if (!commandSucceeded(result)) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: commandError(result, "simctl shutdown failed"),
                }),
              );
              return;
            }
            bootedSnapshot.at = 0;
            bootedSnapshot.booted = null;
            bootedSnapshot.pending = null;
            forgetSimulatorList();
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          })
          .catch((error: unknown) => {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          });
      });
      return;
    }

    // Start is an explicit user action and may boot. Attach is the passive
    // same-device reconnect path and is allowed only after the user has booted
    // that simulator themselves.
    const isAttachOnly = url === base + "/grid/api/attach";
    if ((url === base + "/grid/api/start" || isAttachOnly) && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer | string) => {
        body += typeof chunk === "string" ? chunk : chunk.toString();
      });
      req.on("end", async () => {
        let udid = "";
        try {
          udid = (JSON.parse(body) as StartRequestBody).udid ?? "";
        } catch {}
        if (!isDeviceUdid(udid)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid or missing udid" }));
          return;
        }
        if (isAttachOnly) {
          const selected = (await listAllSimulators(hostCommands)).find(
            (device) => device.udid === udid,
          );
          if (selected?.state !== "Booted") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Selected simulator is not booted" }));
            return;
          }
        }
        const resolved = resolveServeSimCommand(hostCommands);
        if (!resolved) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error:
                "headless-serve-sim CLI not found in PATH. Download the latest GitHub release and retry.",
            }),
          );
          return;
        }
        const child = hostCommands.start({
          executable: resolved.command,
          args: [
            ...resolved.baseArgs,
            "--detach",
            ...(isAttachOnly ? ["--attach-only"] : []),
            ...(options?.helperHost ? ["--helper-host", options.helperHost] : []),
            udid,
          ],
          stdio: "stream",
        });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (c: Buffer) => {
          stdout += c.toString();
        });
        child.stderr?.on("data", (c: Buffer) => {
          stderr += c.toString();
        });
        // A cold iOS simulator can take 60-90s to reach `bootstatus -b`
        // readiness; the prior 60s ceiling was killing headless-serve-sim mid-boot
        // and the helper never got a chance to spawn, so the click ended
        // with an error and no state file. 3 minutes is a comfortable
        // upper bound that covers slow first-boots without leaving a
        // wedged child around indefinitely.
        const timer = setTimeout(() => {
          child.stop("SIGTERM");
        }, 180_000);
        void child.result
          .then((result) => {
            clearTimeout(timer);
            // Start may have booted the simulator.
            forgetSimulatorList();
            if (commandSucceeded(result)) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, stdout: stdout.trim() }));
            } else {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error:
                    stderr.trim() ||
                    stdout.trim() ||
                    `headless-serve-sim exited with code ${result.exitCode}`,
                }),
              );
            }
          })
          .catch((error: unknown) => {
            clearTimeout(timer);
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          });
      });
      return;
    }

    // JSON API: start the inspect-webkit CDP bridge and list WebKit targets
    // for the selected simulator. The bridge itself serves /json/list and
    // /devtools/page/:id on localhost; the preview adds iframe-safe frontend
    // URLs so the browser UI can embed Chrome DevTools.
    if (url === base + "/devtools") {
      void (async () => {
        const states = await readStates();
        const state = selectServeSimState(states, selectedDevice);
        if (!state) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No headless-serve-sim device" }));
          return;
        }
        try {
          const bridge = await ensureInspectWebKitBridge();
          const bridgeTargets = await bridge.listTargets();
          const wsHost = bridgeWsHost(req.headers?.host, bridge.port);
          // inspect-webkit@0.0.3 only exposes `sim:<webinspectord-pid>` for
          // simulator targets, which can't be reconciled against a sim UDID.
          // Surface every booted sim's targets (Safari Develop-menu behavior)
          // until inspect-webkit grows a real UDID we can filter on.
          const targets = bridgeTargets.map((target) => ({
            ...target,
            webSocketDebuggerUrl: `ws://${wsHost}/devtools/page/${encodeURIComponent(target.id)}`,
            devtoolsFrontendUrl: devtoolsFrontendUrl(devtoolsFrontendBase, wsHost, target.id),
          }));
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(
            JSON.stringify({
              port: bridge.port,
              targets,
            }),
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Failed to start inspect-webkit",
            }),
          );
        }
      })();
      return;
    }

    // POST /devtools/release — drop hover-highlight CDP sessions so we don't
    // sit on a WIR slot when the picker is dismissed (or the tab is closed).
    // Optional body { targetId } releases just one; empty body releases all.
    if (url === base + "/devtools/release" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed: ReleaseRequestBody = body ? JSON.parse(body) : {};
          const bridge = await ensureInspectWebKitBridge();
          bridge.releaseHighlight?.(parsed.targetId);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Failed to release",
            }),
          );
        }
      });
      return;
    }

    // POST /devtools/highlight — flash an inspectable target in the
    // simulator the way Safari's Develop menu hover does. Body shape:
    // { targetId: string, on: boolean }.
    if (url === base + "/devtools/highlight" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", async () => {
        try {
          const { targetId, on } = JSON.parse(body || "{}") as HighlightRequestBody;
          if (!targetId) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing targetId" }));
            return;
          }
          const bridge = await ensureInspectWebKitBridge();
          if (!bridge.highlightTarget) {
            res.writeHead(501, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "highlightTarget not supported by inspect-webkit" }));
            return;
          }
          await bridge.highlightTarget(targetId, !!on);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Failed to highlight target",
            }),
          );
        }
      });
      return;
    }

    // JSON API: headless-serve-sim state
    if (url === base + "/api") {
      const states = await readStates();
      const state = selectServeSimState(states, selectedDevice);
      // The web UI polls /api every ~2s, so logging every hit floods the
      // debug stream with identical lines. Only log when the selection
      // result changes.
      const apiLogKey = `${selectedDevice ?? "(any)"}|${states.length}|${
        state ? `${state.device}@${state.port}` : "none"
      }`;
      if (apiLogKey !== lastApiLogKey) {
        lastApiLogKey = apiLogKey;
        debugMw(
          "GET /api selectedDevice=%s states=%d chose=%s",
          selectedDevice ?? "(any)",
          states.length,
          state ? `${state.device}@${state.port}` : "none",
        );
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      const remoteState = state ? rewriteStateForRequestHost(state, req.headers?.host) : null;
      void (async () => {
        // An in-place switch builds its stage from this alone, so carry the
        // helper's screen as the page does: a device held sideways then
        // arrives sideways instead of turning a moment later.
        const [screenConfig, deviceMetadata] = state
          ? await Promise.all([
              fetchHelperScreenConfig(state.url),
              resolveInstalledDeviceMetadata(state.device),
            ])
          : [null, undefined];
        res.end(
          JSON.stringify(
            remoteState
              ? previewConfigForState(
                  remoteState,
                  base,
                  serveSimBin,
                  execToken,
                  screenConfig,
                  deviceMetadata,
                  null,
                  proxyFor(req),
                  codec,
                  phonePreview,
                )
              : null,
          ),
        );
      })().catch(() => res.end(JSON.stringify(null)));
      return;
    }

    // SSE: headless-serve-sim state stream. Push replacement for the web UI's old ~1.5s
    // /api poll — the PreviewConfig only changes when a helper boots/shuts down
    // or the device selection changes, so we watch the state dir and emit only
    // on change instead of re-sending identical JSON on a fixed interval.
    if (url === base + "/api/events") {
      const computeConfig = async (): Promise<string> => {
        const states = await readStates();
        const state = selectServeSimState(states, selectedDevice);
        const remoteState = state ? rewriteStateForRequestHost(state, req.headers?.host) : null;
        const deviceMetadata = state
          ? await resolveInstalledDeviceMetadata(state.device)
          : undefined;
        return JSON.stringify(
          remoteState
            ? previewConfigForState(
                remoteState,
                base,
                serveSimBin,
                execToken,
                null,
                deviceMetadata,
                null,
                proxyFor(req),
                codec,
                phonePreview,
              )
            : null,
        );
      };

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");

      let closed = false;
      let lastSent: string | null = null;
      let computing = false;
      let recompute = false;
      let configGeneration = 0;
      const sendIfChanged = () => {
        if (closed || res.writableEnded) return;
        if (computing) {
          recompute = true;
          configGeneration++;
          return;
        }
        computing = true;
        const generation = ++configGeneration;
        void (async () => {
          try {
            const next = await computeConfig();
            if (
              !closed &&
              !res.writableEnded &&
              generation === configGeneration &&
              next !== lastSent
            ) {
              lastSent = next;
              res.write("data: " + next + "\n\n");
            }
          } finally {
            computing = false;
            if (recompute) {
              recompute = false;
              sendIfChanged();
            }
          }
        })().catch(() => {});
      };
      sendIfChanged();

      // Debounce filesystem events: a helper boot rewrites the state file a few
      // times in quick succession, and selectServeSimState also shells out to
      // refresh booted devices, so coalesce bursts into one recompute.
      let debounce: ReturnType<typeof setTimeout> | null = null;
      const onFsEvent = () => {
        if (debounce) return;
        debounce = setTimeout(() => {
          debounce = null;
          sendIfChanged();
        }, 150);
      };

      let watcher: FSWatcher | null = null;
      let watcherRetry: ReturnType<typeof setTimeout> | null = null;
      const ensureWatcher = () => {
        if (closed || res.writableEnded || watcher || watcherRetry) return;
        watcherRetry = setTimeout(() => {
          watcherRetry = null;
          if (closed || res.writableEnded || watcher) return;
          try {
            watcher = watch(STATE_DIR, onFsEvent);
            watcher.on("error", () => {
              watcher?.close();
              watcher = null;
              ensureWatcher();
            });
            sendIfChanged();
          } catch {
            ensureWatcher();
          }
        }, 250);
      };
      ensureWatcher();

      // Keep the connection alive through buffering proxies + catch any change
      // an fs event missed (e.g. dir created after we failed to watch it).
      const heartbeat = setInterval(() => {
        if (closed || res.writableEnded) return;
        res.write(":\n\n");
        ensureWatcher();
        sendIfChanged();
      }, 15000);

      req.on("close", () => {
        closed = true;
        if (debounce) clearTimeout(debounce);
        if (watcherRetry) clearTimeout(watcherRetry);
        clearInterval(heartbeat);
        watcher?.close();
      });
      return;
    }

    // SSE: normalized accessibility snapshot stream
    if (url === base + "/ax") {
      const states = await readStates();
      if (req.aborted || res.destroyed) return;
      const state = selectServeSimState(states, selectedDevice);
      if (!state) {
        res.writeHead(404);
        res.end("No headless-serve-sim device");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");
      axStreamerCache.prune(states.map((s) => s.device));
      const ax = axStreamerCache.get(state.device, state.port);
      const removeClient = ax.addClient(res);
      req.on("close", removeClient);
      return;
    }

    // POST /exec — run a shell command on the host. Gated by a per-process
    // bearer token injected only into the same-origin preview HTML, with
    // Content-Type + Origin checks to block CORS-simple CSRF (a malicious
    // page POSTing `text/plain` JSON to a dev server bound to a public iface)
    // and LAN attackers who can reach the port but can't read the token.
    // Input events are reported here by the preview page: headless-serve-sim's input
    // WebSocket goes browser → helper directly, so the server never sees the
    // events itself. Token-gated like /exec, since anything that can write here
    // can forge history the CLI will print.
    if (url === base + "/events/log" && req.method === "POST") {
      const authHeader = req.headers.authorization ?? "";
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      if (!match || !safeEqualString(match[1]!.trim(), execToken)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      let body = "";
      let aborted = false;
      req.on("data", (chunk: Buffer | string) => {
        body += typeof chunk === "string" ? chunk : chunk.toString();
        if (body.length > 1024 * 1024) {
          aborted = true;
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload Too Large" }));
          req.destroy();
        }
      });
      req.on("end", () => {
        if (aborted) return;
        let drafts: EventLogDraft[] = [];
        try {
          const parsed = JSON.parse(body) as { events?: EventLogDraft[] };
          drafts = Array.isArray(parsed.events) ? parsed.events : [];
        } catch {}
        let accepted = 0;
        for (const draft of drafts) {
          // Ignore malformed entries rather than failing the batch: one bad
          // event must not drop the good ones reported alongside it.
          if (!draft || typeof draft.kind !== "string") continue;
          const source = draft.source === "exec" || draft.source === "ui" ? draft.source : "hid";
          eventLog.append({ ...draft, source, kind: draft.kind });
          accepted++;
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, accepted }));
      });
      return;
    }

    // Read the buffer. `after` returns only newer entries so a poller doesn't
    // re-transfer the window each time.
    if (url === base + "/events/log" && (req.method ?? "GET") === "GET") {
      if (!eventLogReadAllowed(req)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const rawAfter = new URL(req.url ?? "/", "http://localhost").searchParams.get("after");
      const after = rawAfter && /^\d+$/.test(rawAfter) ? Number(rawAfter) : undefined;
      const device = selectedDevice;
      const entries = eventLog
        .list(after)
        .filter((entry) => !device || !entry.device || entry.device === device);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ events: entries }));
      return;
    }

    if (url === base + "/events/log/stream") {
      if (!eventLogReadAllowed(req)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");
      const device = selectedDevice;
      const send = (entry: EventLogEntry) => {
        if (res.writableEnded) return;
        if (device && entry.device && entry.device !== device) return;
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      };
      for (const entry of eventLog.list()) send(entry);
      const unsubscribe = eventLog.subscribe(send);
      const keepAlive = setInterval(() => {
        if (!res.writableEnded) res.write(":\n\n");
      }, 15_000);
      const stop = () => {
        clearInterval(keepAlive);
        unsubscribe();
      };
      req.on("close", stop);
      res.on("close", stop);
      return;
    }

    if ((url === base + "/exec" || url === base + "/exec/") && req.method === "POST") {
      // 1. Reject anything that isn't a JSON request, killing the
      //    `enctype="text/plain"` CORS-simple form-POST path.
      if (!isJsonContentType(req.headers["content-type"])) {
        res.writeHead(415, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stdout: "", stderr: "Unsupported Media Type", exitCode: 1 }));
        return;
      }
      // 2. If the browser supplied an Origin, require it match this server.
      //    Same-origin XHR from the preview page sets Origin to our own URL;
      //    a cross-origin page's Origin won't match.
      const origin = req.headers.origin;
      if (origin) {
        try {
          const originHost = new URL(origin).host;
          if (originHost !== req.headers.host) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ stdout: "", stderr: "Cross-origin request blocked", exitCode: 1 }),
            );
            return;
          }
        } catch {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ stdout: "", stderr: "Invalid Origin", exitCode: 1 }));
          return;
        }
      }
      // 3. Require the per-session bearer token. Cross-origin pages cannot
      //    read it from window.__SIM_PREVIEW__; non-browser callers must
      //    have copied it from the CLI output.
      const authHeader = req.headers.authorization ?? "";
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      if (!match || !safeEqualString(match[1]!.trim(), execToken)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stdout: "", stderr: "Unauthorized", exitCode: 1 }));
        return;
      }
      let body = "";
      let aborted = false;
      req.on("data", (chunk: Buffer | string) => {
        body += typeof chunk === "string" ? chunk : chunk.toString();
        // Cheap belt-and-braces cap so a runaway POST can't OOM the dev server.
        if (body.length > 4 * 1024 * 1024) {
          aborted = true;
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ stdout: "", stderr: "Payload Too Large", exitCode: 1 }));
          req.destroy();
        }
      });
      req.on("end", () => {
        if (aborted) return;
        let command = "";
        try {
          command = (JSON.parse(body) as ExecRequestBody).command ?? "";
        } catch {}
        if (!command) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ stdout: "", stderr: "Missing command", exitCode: 1 }));
          return;
        }
        void hostCommands
          .run({
            shell: command,
            stdio: "capture",
            maxOutputBytes: 16 * 1024 * 1024,
          })
          .then((result) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                stdout: result.stdout.toString(),
                stderr: result.stderr.toString(),
                exitCode: result.exitCode ?? 1,
              }),
            );
          })
          .catch((error: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                stdout: "",
                stderr: error instanceof Error ? error.message : String(error),
                exitCode: 1,
              }),
            );
          });
      });
      return;
    }

    // SSE: simctl log stream
    if (url === base + "/logs") {
      const params = new URLSearchParams(qIndex === -1 ? "" : rawUrl.slice(qIndex + 1));
      const token = params.get("token") ?? "";
      if (!safeEqualString(token, execToken)) {
        res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Unauthorized");
        return;
      }
      const level = parseSimLogLevel(params.get("level"));
      if (!level) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid log level");
        return;
      }
      const processId = parseSimLogProcessId(params.get("processId"));
      if (processId === undefined) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid process id");
        return;
      }
      const states = await readStates();
      if (req.aborted || res.destroyed) return;
      const state = selectServeSimState(states, selectedDevice);
      if (!state) {
        res.writeHead(404);
        res.end("No headless-serve-sim device");
        return;
      }
      const udid = state.device;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");
      const stop = startSimulatorLogStream({
        udid,
        level,
        processId,
        response: res,
        hostCommands,
      });
      req.once("aborted", stop);
      req.once("close", stop);
      res.once("close", stop);
      return;
    }

    // SSE: foreground-app change stream. Emits `{bundleId, pid}` events
    // parsed from SpringBoard's "Setting process visibility to: Foreground"
    // log line. Filtering is done here (not in the browser) so the SSE stream
    // stays narrow and the client can listen without rate-limit concerns.
    if (url === base + "/appstate") {
      const states = await readStates();
      if (req.aborted || res.destroyed) return;
      const state = selectServeSimState(states, selectedDevice);
      if (!state) {
        res.writeHead(404);
        res.end("No headless-serve-sim device");
        return;
      }
      const udid = state.device;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(":\n\n");

      // Bootstrap: SpringBoard's log feed is edge-triggered, so a fresh
      // subscriber would otherwise see nothing until the user re-foregrounds
      // an app (the bug: tools couldn't reconnect after a page reload). Ask
      // the helper's AX bridge for the current frontmost app via
      // `proc_pidpath`+Info.plist resolution and emit it before tailing.
      let lastAppIdentity = "";
      void (async () => {
        // The bootstrap is the ONLY way to surface an already-foreground app
        // (page opened/reconnected after the app launched — the SpringBoard
        // feed is edge-triggered and emits nothing until the next switch). A
        // single shot was fragile: the helper may still be coming up, or its AX
        // bridge briefly busy under a heavy RN app, and the 1.5s probe aborts —
        // stranding the UI on "waiting for an app to come to the foreground"
        // (and, downstream, leaving the Activity charts without a pid). Retry a
        // few times with backoff; stop once we emit or the log tail beats us.
        for (let attempt = 0; attempt < 6; attempt++) {
          if (res.writableEnded || lastAppIdentity) return;
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 1500);
            const r = await fetch(`http://127.0.0.1:${state.port}/foreground`, {
              signal: ctrl.signal,
            });
            clearTimeout(timer);
            if (r.ok) {
              const info = (await r.json()) as { bundleId?: string; pid?: number };
              if (info.bundleId && isUserFacingBundle(info.bundleId)) {
                if (res.writableEnded || lastAppIdentity) return;
                lastAppIdentity = foregroundAppIdentityKey(info.bundleId, info.pid);
                const appState = await resolveForegroundAppState(
                  info.bundleId,
                  info.pid,
                  (identity) => !res.writableEnded && identity === lastAppIdentity,
                  (bundleId) => detectReactNative(hostCommands, udid, bundleId),
                );
                if (!appState) return;
                res.write("data: " + JSON.stringify(appState) + "\n\n");
                return;
              }
            }
          } catch {
            // Helper not ready yet — fall through to the backoff and retry.
          }
          await new Promise((resolve) => setTimeout(resolve, 700));
        }
      })();

      const child = hostCommands.start({
        executable: "xcrun",
        args: [
          "simctl",
          "spawn",
          udid,
          "log",
          "stream",
          "--style",
          "ndjson",
          "--level",
          "info",
          "--predicate",
          'process == "SpringBoard" AND eventMessage CONTAINS "Setting process visibility to: Foreground"',
        ],
        stdio: "stream",
      });

      let closed = false;
      const emitApp = async (bundleId: string, pid?: number) => {
        if (!isUserFacingBundle(bundleId)) return;
        const identity = foregroundAppIdentityKey(bundleId, pid);
        if (identity === lastAppIdentity) return;
        lastAppIdentity = identity;
        const appState = await resolveForegroundAppState(
          bundleId,
          pid,
          (candidate) => !closed && candidate === lastAppIdentity,
          (candidate) => detectReactNative(hostCommands, udid, candidate),
        );
        if (appState) res.write("data: " + JSON.stringify(appState) + "\n\n");
      };

      let buf = "";
      child.stdout!.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg: string;
          try {
            msg = JSON.parse(line).eventMessage ?? "";
          } catch {
            continue;
          }
          const event = parseForegroundAppLogMessage(msg);
          if (!event) continue;
          void emitApp(event.bundleId, event.pid);
        }
        if (buf.length > SSE_LINE_BUFFER_LIMIT) buf = "";
      });

      void child.result.then(
        () => res.end(),
        () => {
          closed = true;
          try {
            res.end();
          } catch {}
        },
      );
      req.on("close", () => {
        closed = true;
        child.stdout?.destroy();
        child.stop();
      });
      return;
    }

    // Same-origin helper proxy, so a remote viewer needs only this port open.
    if (proxyHelpers) {
      const target = parseHelperProxyPath(base, url);
      if (target) {
        const helper = (await readStates()).find((state) => state.device === target.device);
        if (!helper) {
          res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "No helper for device" }));
          return;
        }
        const query = qIndex === -1 ? "" : rawUrl.slice(qIndex);
        void proxyHelperRequest(helper.url, `${target.path}${query}`, req, res);
        return;
      }
    }

    // Not ours — pass through
    if (next) next();
  };

  const middleware = (req: SimReq, res: SimRes, next?: SimNext) => {
    void handleRequest(req, res, next).catch((error: unknown) => {
      if (next) next(error);
      else res.destroy(error instanceof Error ? error : undefined);
    });
  };

  // WebSocket exec channel — same auth/origin policy as POST /exec, but off
  // the browser's per-origin HTTP connection pool so multiple preview tabs
  // (each holding MJPEG + SSE streams) can't starve actions. The built-in
  // preview server forwards `upgrade` events here. Existing in-page tools keep
  // using POST /exec; only the simulator-settings panel rides this channel.
  const tunnelHelperSocket = createHelperSocketProxy();
  const handleExecUpgrade = createExecUpgradeHandler({
    path: `${base}/exec-ws`,
    execToken,
    hostCommands,
    onUiRequest: handleUiRequest,
  });

  return Object.assign(middleware, {
    dispose: () => {
      deviceMotion.dispose();
      deviceClipboard.dispose();
    },
    handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
      const rawUrl = req.url ?? "";
      const qIndex = rawUrl.indexOf("?");
      const path = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
      const phoneRoute = phonePreview ? parsePhonePreviewPath(path, phonePreview.token) : null;
      if (phoneRoute?.endpoint === "ws") {
        if (!upgradeOriginMatchesHost(req)) {
          socket.destroy();
          return true;
        }
        void readStates()
          .then((states) => {
            if (socket.destroyed) return;
            const helper = states.find((state) => state.device === phoneRoute.device);
            if (!helper) {
              socket.destroy();
              return;
            }
            tunnelHelperSocket(helper.wsUrl, req, socket, head);
          })
          .catch(() => socket.destroy());
        return true;
      }
      if (options?.allowRemoteAdmin === false && !isLoopbackRequest(req)) {
        socket.destroy();
        return true;
      }
      if (handleExecUpgrade(req, socket, head)) return true;
      if (!proxyHelpers) return false;
      const target = parseHelperProxyPath(base, path);
      if (!target) return false;
      if (!upgradeOriginMatchesHost(req)) {
        socket.destroy();
        return true;
      }
      void readStates()
        .then((states) => {
          if (socket.destroyed) return;
          const helper = states.find((state) => state.device === target.device);
          if (!helper) {
            socket.destroy();
            return;
          }
          const helperOrigin = new URL(helper.wsUrl);
          const suffix = qIndex === -1 ? "" : rawUrl.slice(qIndex);
          tunnelHelperSocket(
            `${helperOrigin.protocol}//${helperOrigin.host}${target.path}${suffix}`,
            req,
            socket,
            head,
          );
        })
        .catch(() => socket.destroy());
      return true;
    },
  });
}

export function simMiddleware(options?: SimMiddlewareOptions) {
  return createSimMiddleware(createNodeHostCommands(), options);
}
