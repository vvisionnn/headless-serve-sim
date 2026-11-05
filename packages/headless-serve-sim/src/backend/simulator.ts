import { copyFileSync, cpSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { HostCommands } from "../runtime/host-commands";
import { textSizeName } from "./text-size";
import type { AppInfo, CrashReport, DeviceBackend, LaunchOptions } from "./types";

const SIMCTL_TIMEOUT_MS = 120_000;
/** Only the start of a report is read to tell which simulator it came from. */
const CRASH_HEADER_BYTES = 64 * 1024;

interface SimulatorBackendOptions {
  /** Where macOS writes crash reports, including those of simulated apps. */
  crashDir?: string;
}

/** A simulator, managed with `xcrun simctl`. */
export function createSimulatorBackend(
  udid: string,
  host: HostCommands,
  options: SimulatorBackendOptions = {},
): DeviceBackend {
  const crashDir = options.crashDir ?? join(homedir(), "Library/Logs/DiagnosticReports");
  const simctl = async (
    args: readonly string[],
    opts: { input?: string; env?: NodeJS.ProcessEnv; tolerate?: RegExp } = {},
  ): Promise<string> => {
    const result = await host.run({
      executable: "xcrun",
      args: ["simctl", ...args],
      timeoutMs: SIMCTL_TIMEOUT_MS,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
    if (result.exitCode !== 0) {
      const message = result.stderr.toString().trim() || result.stdout.toString().trim();
      if (opts.tolerate?.test(message)) return "";
      throw new Error(message || `simctl ${args[0]} failed`);
    }
    return result.stdout.toString();
  };
  const crashFiles = () => {
    let names: string[] = [];
    try {
      names = readdirSync(crashDir).filter((n) => n.endsWith(".ips"));
    } catch {
      return [];
    }
    const marker = `CoreSimulator/Devices/${udid}`;
    return names.filter((name) => {
      try {
        return readFileSync(join(crashDir, name))
          .subarray(0, CRASH_HEADER_BYTES)
          .toString()
          .includes(marker);
      } catch {
        return false;
      }
    });
  };

  return {
    udid,
    kind: "simulator",
    async screenshot(destination) {
      await simctl(["io", udid, "screenshot", destination]);
    },
    async listApps(): Promise<AppInfo[]> {
      const plist = await simctl(["listapps", udid]);
      const converted = await host.run({
        executable: "plutil",
        args: ["-convert", "json", "-o", "-", "-"],
        input: plist,
      });
      if (converted.exitCode !== 0) throw new Error("could not read the simulator's app list");
      const apps = JSON.parse(converted.stdout.toString()) as Record<
        string,
        { CFBundleDisplayName?: string; CFBundleName?: string; CFBundleShortVersionString?: string }
      >;
      return Object.entries(apps).map(([bundleId, a]) => ({
        bundleId,
        name: a.CFBundleDisplayName ?? a.CFBundleName ?? bundleId,
        ...(a.CFBundleShortVersionString ? { version: a.CFBundleShortVersionString } : {}),
      }));
    },
    async launchApp(bundleId: string, launch: LaunchOptions = {}) {
      const env = launch.env
        ? {
            ...process.env,
            ...Object.fromEntries(
              Object.entries(launch.env).map(([k, v]) => [`SIMCTL_CHILD_${k}`, v]),
            ),
          }
        : undefined;
      await simctl(
        ["launch", "--terminate-running-process", udid, bundleId, ...(launch.args ?? [])],
        {
          ...(env ? { env } : {}),
        },
      );
    },
    async terminateApp(bundleId) {
      await simctl(["terminate", udid, bundleId], { tolerate: /found nothing to terminate/i });
    },
    async installApp(path) {
      await simctl(["install", udid, path]);
    },
    async uninstallApp(bundleId) {
      await simctl(["uninstall", udid, bundleId]);
    },
    async openUrl(url) {
      await simctl(["openurl", udid, url]);
    },
    async setAppearance(appearance) {
      await simctl(["ui", udid, "appearance", appearance]);
    },
    async setAccessibility(options) {
      if (options.voiceOver !== undefined) {
        throw new Error(
          "VoiceOver is not available in the Simulator; use Accessibility Inspector, or a physical device.",
        );
      }
      if (options.textSize)
        await simctl(["ui", udid, "content_size", textSizeName(options.textSize)]);
    },
    async setLocation(latitude, longitude) {
      await simctl(["location", udid, "set", `${latitude},${longitude}`]);
    },
    async clearLocation() {
      await simctl(["location", udid, "clear"]);
    },
    async getClipboard() {
      return simctl(["pbpaste", udid]);
    },
    async setClipboard(text) {
      await simctl(["pbcopy", udid], { input: text });
    },
    async listCrashes(): Promise<CrashReport[]> {
      return crashFiles()
        .map((name) => {
          const stat = statSync(join(crashDir, name));
          return { name, date: stat.mtime.toISOString(), size: stat.size };
        })
        .sort((a, b) => b.date.localeCompare(a.date));
    },
    async getCrash(name, destination) {
      if (!crashFiles().includes(name))
        throw new Error(`No crash report named ${name} for this simulator`);
      copyFileSync(join(crashDir, name), destination);
    },
    async downloadAppContainer(bundleId, destination) {
      const path = (await simctl(["get_app_container", udid, bundleId, "data"])).trim();
      cpSync(path, destination, { recursive: true });
    },
  };
}
