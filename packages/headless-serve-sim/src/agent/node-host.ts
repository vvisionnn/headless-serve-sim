import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { createPhysicalBackend } from "../backend/physical";
import { createSimulatorBackend } from "../backend/simulator";
import type { DeviceDiscovery, SimctlDevicesJson } from "../device";
import type { HostCommands } from "../runtime/host-commands";
import type { DeviceSummary, ServerInfo } from "./agent";
import { openInputSink } from "./input";
import type { TeamInfo, ToolHost } from "./tools";

const SCREENSHOT_QUALITY = 70;
const CONFIG_FILE = join(homedir(), ".config", "headless-serve-sim", "config.json");
const WORK_DIR = join(tmpdir(), "headless-serve-sim", "agent");

interface AgentConfig {
  developmentTeam?: string;
}

function readConfig(): AgentConfig {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as AgentConfig;
  } catch {
    return {};
  }
}

/** Device lifecycle the CLI owns (boot, helper processes). */
export interface Lifecycle {
  ensureServer(udid: string): Promise<ServerInfo>;
  bootSimulator(udid: string): Promise<void>;
  shutdownSimulator(udid: string): Promise<void>;
  /** Devices a helper is running for. */
  served(): Set<string>;
}

export function createNodeToolHost(
  host: HostCommands,
  discovery: DeviceDiscovery,
  lifecycle: Lifecycle,
): ToolHost {
  const { served, ...deviceLifecycle } = lifecycle;
  const work = (name: string) => {
    mkdirSync(WORK_DIR, { recursive: true });
    return join(WORK_DIR, name);
  };
  const ok = async (executable: string, args: string[], input?: string) => {
    const result = await host.run({
      executable,
      args,
      timeoutMs: 60_000,
      ...(input !== undefined ? { input } : {}),
    });
    if (result.exitCode !== 0)
      throw new Error(result.stderr.toString().trim() || `${executable} failed`);
    return result.stdout;
  };

  return {
    ...deviceLifecycle,
    async listDevices(): Promise<DeviceSummary[]> {
      const serving = served();
      const sims: DeviceSummary[] = [];
      try {
        const data = JSON.parse(
          (await ok("xcrun", ["simctl", "list", "devices", "available", "-j"])).toString(),
        ) as SimctlDevicesJson;
        for (const [runtime, devices] of Object.entries(data.devices)) {
          const os = runtime.match(/SimRuntime\.(\w+)-(\d+)-(\d+)/);
          for (const d of devices) {
            sims.push({
              udid: d.udid,
              name: d.name,
              kind: "simulator",
              state: d.state,
              osVersion: os ? `${os[2]}.${os[3]}` : null,
              serving: serving.has(d.udid),
            });
          }
        }
      } catch {}
      const phones = discovery.listPhysicalDevices().map(
        (p): DeviceSummary => ({
          udid: p.udid,
          name: p.name ?? p.udid,
          kind: "physical",
          state: "connected",
          osVersion: p.osVersion,
          model: p.model,
          connection: p.connection,
          serving: serving.has(p.udid),
        }),
      );
      // Phones first: if one is plugged in, that is usually what the user means.
      return [
        ...phones,
        ...sims.sort((a, b) => Number(b.state === "Booted") - Number(a.state === "Booted")),
      ];
    },
    resolveDevice: (q) => discovery.resolveDevice(q),
    backend: (udid, kind) =>
      kind === "physical" ? createPhysicalBackend(udid, host) : createSimulatorBackend(udid, host),
    openInput: (wsUrl) => openInputSink(wsUrl),
    fetch: (url, init) => fetch(url, init),
    async simulatorScreenshot(udid) {
      const path = work(`shot-${udid}.png`);
      await ok("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", path]);
      return readFileSync(path);
    },
    async toJpeg(png, width, height) {
      const input = work(`in-${process.pid}.png`);
      const output = work(`out-${process.pid}.jpg`);
      writeFileSync(input, png);
      await ok("sips", [
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        String(SCREENSHOT_QUALITY),
        "-z",
        String(height),
        String(width),
        input,
        "--out",
        output,
      ]);
      return readFileSync(output);
    },
    run: (request) => host.run(request),
    start: (request) => host.start(request),
    tempPath: work,
    readFile: (path) => readFileSync(path),
    writeFile(path, data) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
    },
    async listTeams(): Promise<TeamInfo[]> {
      try {
        const xml = (await ok("defaults", ["export", "com.apple.dt.Xcode", "-"])).toString();
        // Only the teams: the whole domain holds dates and data JSON cannot.
        const byAccount = JSON.parse(
          (
            await ok(
              "plutil",
              ["-extract", "IDEProvisioningTeamByIdentifier", "json", "-o", "-", "-"],
              xml,
            )
          ).toString(),
        ) as Record<string, Array<{ teamID: string; teamName: string }>>;
        const teams = new Map<string, string>();
        for (const list of Object.values(byAccount)) {
          for (const t of list) teams.set(t.teamID, t.teamName);
        }
        return [...teams].map(([id, name]) => ({ id, name }));
      } catch {
        return [];
      }
    },
    developmentTeam: () => readConfig().developmentTeam ?? null,
    saveDevelopmentTeam(team) {
      mkdirSync(dirname(CONFIG_FILE), { recursive: true });
      writeFileSync(
        CONFIG_FILE,
        `${JSON.stringify({ ...readConfig(), developmentTeam: team }, null, 2)}\n`,
      );
    },
  };
}
