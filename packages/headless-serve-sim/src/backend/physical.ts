import type { HostCommands } from "../runtime/host-commands";
import { textSizeName } from "./text-size";
import type {
  AccessibilityOptions,
  AppInfo,
  Appearance,
  CrashReport,
  DeviceBackend,
  LaunchOptions,
} from "./types";

/** devicectl calls on a connected device complete in well under this. */
const DEVICECTL_TIMEOUT_MS = 120_000;

interface DevicectlApp {
  bundleIdentifier: string;
  name: string;
  version?: string;
  url?: string;
}

interface DevicectlProcess {
  executable?: string;
  processIdentifier: number;
}

interface DevicectlFile {
  name: string;
  relativePath?: string;
  metadata?: { lastModDate?: string; size?: number };
  resources?: { isDirectory?: boolean };
}

/** A physical iPhone or iPad, managed with `xcrun devicectl`. */
export function createPhysicalBackend(udid: string, host: HostCommands): DeviceBackend {
  const call = async (
    command: readonly string[],
    rest: readonly string[] = [],
    opts: { input?: string; json?: boolean } = {},
  ): Promise<string> => {
    const output = opts.json === false ? ["-q"] : ["-q", "-j", "-"];
    const result = await host.run({
      executable: "xcrun",
      args: ["devicectl", "device", ...command, "-d", udid, ...output, ...rest],
      timeoutMs: DEVICECTL_TIMEOUT_MS,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    });
    if (result.exitCode !== 0) {
      const message = result.stderr.toString().trim() || result.stdout.toString().trim();
      throw new Error(message.replace(/^ERROR:\s*/, "") || `devicectl ${command.join(" ")} failed`);
    }
    return result.stdout.toString();
  };
  const json = async <T>(command: readonly string[], rest: readonly string[] = []): Promise<T> => {
    const out = await call(command, rest);
    return (JSON.parse(out) as { result: T }).result;
  };
  const apps = async () =>
    (await json<{ apps: DevicectlApp[] }>(["info", "apps"], ["--include-default-apps"])).apps;
  const processes = async () =>
    (await json<{ runningProcesses: DevicectlProcess[] }>(["info", "processes"])).runningProcesses;

  return {
    udid,
    kind: "physical",
    async screenshot(destination) {
      await call(["capture", "screenshot"], ["--destination", destination]);
    },
    async listApps(): Promise<AppInfo[]> {
      return (await apps()).map((a) => ({
        bundleId: a.bundleIdentifier,
        name: a.name,
        ...(a.version ? { version: a.version } : {}),
      }));
    },
    async launchApp(bundleId: string, options: LaunchOptions = {}) {
      const env =
        options.env && Object.keys(options.env).length > 0
          ? ["--environment-variables", JSON.stringify(options.env)]
          : [];
      const args = options.args?.length ? ["--", ...options.args] : [];
      await call(["process", "launch"], ["--terminate-existing", ...env, bundleId, ...args]);
    },
    async terminateApp(bundleId) {
      const app = (await apps()).find((a) => a.bundleIdentifier === bundleId);
      if (!app?.url) throw new Error(`${bundleId} is not installed`);
      const running = (await processes()).find((p) => p.executable?.startsWith(app.url!));
      if (!running) return;
      await call(["process", "terminate"], ["--pid", String(running.processIdentifier)]);
    },
    async installApp(path) {
      await call(["install", "app"], [path]);
    },
    async uninstallApp(bundleId) {
      await call(["uninstall", "app"], [bundleId]);
    },
    async openUrl(url) {
      await call(["process", "openURL"], [url]);
    },
    async setAppearance(appearance: Appearance) {
      await call(["settings", "appearance"], ["--mode", appearance]);
    },
    async setAccessibility(options: AccessibilityOptions) {
      if (options.textSize)
        await call(["settings", "appearance"], ["--text-size", textSizeName(options.textSize)]);
      if (options.voiceOver !== undefined) {
        await call(["settings", "voiceover"], [options.voiceOver ? "--enable" : "--disable"]);
      }
    },
    async setLocation(latitude, longitude) {
      await call(
        ["simulate", "location", "coordinate"],
        [
          // The = form keeps a negative value from reading as a flag.
          `--latitude=${latitude}`,
          `--longitude=${longitude}`,
        ],
      );
    },
    async clearLocation() {
      await call(["simulate", "location", "clear"]);
    },
    async getClipboard() {
      try {
        return await call(["pasteboard", "paste"], [], { json: false });
      } catch (err) {
        if (!String(err).includes("is-remote-clipboard")) throw err;
        throw new Error(
          "The device's clipboard holds something copied on another device (Universal Clipboard), which iOS does not let tools read. Copy on the device itself, or call set_clipboard, then read it.",
        );
      }
    },
    async setClipboard(text) {
      await call(["pasteboard", "copy"], [], { input: text });
    },
    async listCrashes(): Promise<CrashReport[]> {
      const { files } = await json<{ files: DevicectlFile[] }>(
        ["info", "files"],
        ["--domain-type", "systemCrashLogs"],
      );
      return files
        .filter((f) => !f.resources?.isDirectory)
        .map((f) => ({
          name: f.relativePath ?? f.name,
          ...(f.metadata?.lastModDate ? { date: f.metadata.lastModDate } : {}),
          ...(f.metadata?.size !== undefined ? { size: f.metadata.size } : {}),
        }))
        .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
    },
    async getCrash(name, destination) {
      await call(
        ["copy", "from"],
        ["--domain-type", "systemCrashLogs", "--source", name, "--destination", destination],
      );
    },
    async appForProcess(pid) {
      const [installed, running] = await Promise.all([apps(), processes()]);
      const exe = running.find((p) => p.processIdentifier === pid)?.executable;
      const app = exe ? installed.find((a) => a.url && exe.startsWith(a.url)) : undefined;
      return app ? { bundleId: app.bundleIdentifier, name: app.name } : null;
    },
    async downloadAppContainer(bundleId, destination) {
      await call(
        ["copy", "from"],
        [
          "--domain-type",
          "appDataContainer",
          "--domain-identifier",
          bundleId,
          "--source",
          "/",
          "--destination",
          destination,
        ],
      );
    },
  };
}
