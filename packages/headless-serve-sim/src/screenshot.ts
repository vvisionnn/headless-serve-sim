import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { deviceKind, findBootedDevice, resolveDevice } from "./device";
import type { HostCommands } from "./runtime/host-commands";
import { createNodeHostCommands } from "./runtime/node-host-commands";
import { activeDisplayId } from "./active-display";
import { stateFileForDevice } from "./state";

// ─── Argument parsing ───
//
// `screenshot [path] [--type <png|jpeg|tiff|bmp>] [--display <screen-id|internal|external>]
//             [--mask <ignored|alpha|black>] [-d <udid|name>] [-q]`
//
// Single-action verb (no sub-verbs). Captures the simulator display to a PNG (or
// the chosen --type) via `xcrun simctl io <udid> screenshot`. At most ONE
// positional is allowed (the output path); when omitted the ENTRY generates a
// timestamped default filename — the parser stays deterministic (no Date.now).

export const SCREENSHOT_TYPES = ["png", "jpeg", "tiff", "bmp"] as const;
export const SCREENSHOT_DISPLAYS = ["internal", "external"] as const;
export const SCREENSHOT_MASKS = ["ignored", "alpha", "black"] as const;

export type ScreenshotType = (typeof SCREENSHOT_TYPES)[number];
export type ScreenshotDisplay = (typeof SCREENSHOT_DISPLAYS)[number] | `${number}`;
export type ScreenshotMask = (typeof SCREENSHOT_MASKS)[number];

export interface ParsedScreenshot {
  path?: string;
  type: ScreenshotType;
  display?: ScreenshotDisplay;
  mask?: ScreenshotMask;
  device?: string;
  quiet: boolean;
}

function isType(v: string): v is ScreenshotType {
  return (SCREENSHOT_TYPES as readonly string[]).includes(v);
}
function isDisplay(v: string): v is ScreenshotDisplay {
  return (SCREENSHOT_DISPLAYS as readonly string[]).includes(v) || /^[1-9]\d*$/.test(v);
}
function isMask(v: string): v is ScreenshotMask {
  return (SCREENSHOT_MASKS as readonly string[]).includes(v);
}

export function parseScreenshotArgs(args: string[]): ParsedScreenshot | { error: string } {
  let device: string | undefined;
  let type: ScreenshotType = "png";
  let display: ScreenshotDisplay | undefined;
  let mask: ScreenshotMask | undefined;
  let quiet = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === "-d" || a === "--device") {
      device = args[++i];
      if (device === undefined) return { error: "Missing value for -d/--device" };
    } else if (a === "-q" || a === "--quiet") {
      quiet = true;
    } else if (a.startsWith("-") && a !== "-") {
      // Split a possible `--flag=value` form.
      const eq = a.indexOf("=");
      const flag = eq >= 0 ? a.slice(0, eq) : a;
      let value: string | undefined;
      if (eq >= 0) {
        value = a.slice(eq + 1);
      } else if (flag === "--type" || flag === "--display" || flag === "--mask") {
        value = args[++i];
        if (value === undefined) return { error: `Missing value for ${flag}` };
      }
      if (flag === "--type") {
        if (value === undefined || !isType(value)) {
          return { error: `Invalid --type "${value}". Allowed: ${SCREENSHOT_TYPES.join(", ")}` };
        }
        type = value;
      } else if (flag === "--display") {
        if (value === undefined || !isDisplay(value)) {
          return {
            error: `Invalid --display "${value}". Allowed: ${SCREENSHOT_DISPLAYS.join(", ")}`,
          };
        }
        display = value;
      } else if (flag === "--mask") {
        if (value === undefined || !isMask(value)) {
          return { error: `Invalid --mask "${value}". Allowed: ${SCREENSHOT_MASKS.join(", ")}` };
        }
        mask = value;
      } else {
        return { error: `Unknown flag: ${flag}` };
      }
    } else {
      positional.push(a);
    }
  }

  if (positional.length > 1) {
    return {
      error: `Unexpected argument: ${positional[1]} (did you forget -d before a device name?)`,
    };
  }

  return { path: positional[0], type, display, mask, device, quiet };
}

// ─── Command entry ───

// Map an image --type onto the on-disk extension for the default filename so
// `file` and downstream tools agree with the bytes simctl writes.
function extForType(type: ScreenshotType): string {
  return type === "jpeg" ? "jpg" : type;
}

interface ScreenshotCaptureOptions {
  now?: () => number;
  cwd?: () => string;
  resolvePath?: (...paths: string[]) => string;
  activeDisplay?: (udid: string) => Promise<ScreenshotDisplay | undefined>;
  /** A physical device's screen as PNG, from its helper. */
  devicePng?: (udid: string) => Promise<Uint8Array>;
  writeFile?: (path: string, data: Uint8Array) => void;
}

export interface ScreenshotCaptureModule {
  capture(udid: string, request: ParsedScreenshot): Promise<string>;
}

export function createScreenshotCapture(
  host: HostCommands,
  options: ScreenshotCaptureOptions = {},
): ScreenshotCaptureModule {
  const now = options.now ?? Date.now;
  const cwd = options.cwd ?? process.cwd;
  const resolvePath = options.resolvePath ?? resolve;

  return {
    async capture(udid, request) {
      const outPath = request.path
        ? resolvePath(request.path)
        : resolvePath(cwd(), `screenshot-${now()}.${extForType(request.type)}`);
      if (deviceKind(udid) === "physical") {
        if (request.type !== "png" || request.display || request.mask)
          throw new Error(
            "A physical device's screenshot is a PNG of its screen; --type, --display and --mask are for simulators.",
          );
        if (!options.devicePng || !options.writeFile)
          throw new Error("Physical devices are unavailable here.");
        options.writeFile(outPath, await options.devicePng(udid));
        return outPath;
      }
      const args = ["simctl", "io", udid, "screenshot", "--type", request.type];
      const display = request.display ?? (await options.activeDisplay?.(udid));
      if (display) args.push("--display", display);
      if (request.mask) args.push("--mask", request.mask);
      args.push(outPath);

      const result = await host.run({
        executable: "xcrun",
        args,
        stdio: "capture",
      });
      if (result.exitCode !== 0 || result.timedOut) {
        throw new Error(
          result.stderr.toString().trim() ||
            `Host command failed with exit code ${result.exitCode ?? "unknown"}`,
        );
      }
      return outPath;
    },
  };
}

/** The PNG a physical device's running helper serves. */
async function helperScreenshot(udid: string): Promise<Uint8Array> {
  let url: string;
  try {
    url = (JSON.parse(readFileSync(stateFileForDevice(udid), "utf8")) as { url: string }).url;
  } catch {
    throw new Error(`No helper is running for ${udid}. Run \`headless-serve-sim ${udid}\` first.`);
  }
  const res = await fetch(`${url}/screenshot`);
  if (!res.ok) throw new Error(`Screenshot failed: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

let productionCapture: ScreenshotCaptureModule | null = null;

function productionScreenshotCapture(): ScreenshotCaptureModule {
  if (!productionCapture) {
    const host = createNodeHostCommands();
    productionCapture = createScreenshotCapture(host, {
      activeDisplay: (udid) => activeDisplayId(host, udid),
      devicePng: helperScreenshot,
      writeFile: (path, data) => writeFileSync(path, data),
    });
  }
  return productionCapture;
}

export async function screenshot(args: string[]): Promise<void> {
  const parsed = parseScreenshotArgs(args);

  if ("error" in parsed) {
    console.error(parsed.error);
    console.error(
      "\nUsage:\n" +
        "  headless-serve-sim screenshot [path] [--type <png|jpeg|tiff|bmp>]\n" +
        "                                [--display <screen-id|internal|external>]\n" +
        "                                [--mask <ignored|alpha|black>] [-d <udid|name>]\n" +
        "\nCaptures the simulator display. Defaults to a PNG named\n" +
        "screenshot-<timestamp>.png in the current directory when no path is given.",
    );
    process.exit(1);
  }

  const udid = parsed.device ? resolveDevice(parsed.device) : findBootedDevice();
  if (!udid) {
    console.error("No booted simulator. Boot one or pass -d <udid|name>.");
    process.exit(1);
  }

  let outPath: string;
  try {
    outPath = await productionScreenshotCapture().capture(udid, parsed);
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (parsed.quiet) {
    console.log(JSON.stringify({ udid, path: outPath, type: parsed.type }));
  } else {
    console.log(`📸 saved screenshot → ${outPath}`);
  }
  process.exit(0);
}
