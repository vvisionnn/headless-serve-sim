import type { HostCommands } from "./runtime/host-commands";
import { createNodeHostCommands } from "./runtime/node-host-commands";

export interface SimctlDeviceInfo {
  udid: string;
  name: string;
  state: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
}

export interface SimctlDevicesJson {
  devices: Record<string, SimctlDeviceInfo[]>;
}

export interface DefaultStreamDevice {
  udid: string;
  name: string;
  state: string;
}

/** A phone or tablet reachable over USB or the network. */
export interface PhysicalDevice {
  udid: string;
  name: string | null;
  model: string | null;
  osVersion: string | null;
  connection: "usb" | "network";
}

export type DeviceKind = "simulator" | "physical";

export interface DeviceDiscovery {
  findBootedDevice(): string | null;
  pickDefaultStreamDevices(): DefaultStreamDevice[];
  resolveDevice(nameOrUDID: string): string | null;
  listPhysicalDevices(): PhysicalDevice[];
}

const SIMULATOR_UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
/** `00008112-0001193E21FB401E` since the A12, 40 hex digits before it. */
const PHYSICAL_UDID = /^(?:[0-9A-F]{8}-[0-9A-F]{16}|[0-9A-F]{40})$/i;

/** A simulator's or a physical device's UDID. */
export function isDeviceUdid(udid: string): boolean {
  return SIMULATOR_UDID.test(udid) || PHYSICAL_UDID.test(udid);
}

export function deviceKind(udid: string): DeviceKind {
  return PHYSICAL_UDID.test(udid) ? "physical" : "simulator";
}

/** Path of the physical-device helper, or null where it isn't available. */
export type DeviceHelperPath = () => string | null;

function simctlDevices(host: HostCommands, bootedOnly = false): SimctlDevicesJson {
  const args = ["simctl", "list", "devices"];
  if (bootedOnly) args.push("booted");
  args.push("-j");
  const result = host.run({ executable: "xcrun", args }, "sync");
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString() || "simctl list devices failed");
  }
  return JSON.parse(result.stdout.toString()) as SimctlDevicesJson;
}

export function createDeviceDiscovery(
  host: HostCommands,
  deviceHelper: DeviceHelperPath = () => null,
): DeviceDiscovery {
  const listPhysicalDevices = (): PhysicalDevice[] => {
    const helper = deviceHelper();
    if (!helper) return [];
    try {
      const result = host.run({ executable: helper, args: ["list"], timeoutMs: 10_000 }, "sync");
      if (result.exitCode !== 0) return [];
      return JSON.parse(result.stdout.toString()) as PhysicalDevice[];
    } catch {
      return [];
    }
  };
  return {
    listPhysicalDevices,
    findBootedDevice(): string | null {
      try {
        const data = simctlDevices(host, true);
        let fallback: string | null = null;
        for (const [runtime, devices] of Object.entries(data.devices)) {
          for (const device of devices) {
            if (device.state !== "Booted") continue;
            if (/iOS/i.test(runtime)) return device.udid;
            fallback ??= device.udid;
          }
        }
        return fallback;
      } catch {
        return null;
      }
    },
    pickDefaultStreamDevices(): DefaultStreamDevice[] {
      try {
        return pickDefaultStreamDevicesFromList(simctlDevices(host));
      } catch {
        return [];
      }
    },
    resolveDevice(nameOrUDID: string): string | null {
      if (SIMULATOR_UDID.test(nameOrUDID) || PHYSICAL_UDID.test(nameOrUDID)) {
        return nameOrUDID;
      }
      try {
        const data = simctlDevices(host);
        for (const runtime of Object.values(data.devices)) {
          for (const device of runtime) {
            if (device.name.toLowerCase() === nameOrUDID.toLowerCase()) return device.udid;
          }
        }
      } catch {}
      const wanted = nameOrUDID.toLowerCase();
      return listPhysicalDevices().find((d) => d.name?.toLowerCase() === wanted)?.udid ?? null;
    },
  };
}

let productionDeviceHelper: DeviceHelperPath = () => null;

/** Where the CLI finds its physical-device helper (it may need extracting first). */
export function useDeviceHelper(path: DeviceHelperPath): void {
  productionDeviceHelper = path;
}

const productionHost = createNodeHostCommands();
const productionDeviceDiscovery = createDeviceDiscovery(productionHost, () =>
  productionDeviceHelper(),
);

/** Like {@link listPhysicalDevices}, without blocking the event loop. */
export async function listPhysicalDevicesAsync(): Promise<PhysicalDevice[]> {
  const helper = productionDeviceHelper();
  if (!helper) return [];
  try {
    const result = await productionHost.run({
      executable: helper,
      args: ["list"],
      timeoutMs: 10_000,
    });
    return result.exitCode === 0 ? (JSON.parse(result.stdout.toString()) as PhysicalDevice[]) : [];
  } catch {
    return [];
  }
}

/** Discovery for callers that handle an unresolved device themselves. */
export function deviceDiscovery(): DeviceDiscovery {
  return productionDeviceDiscovery;
}

/** Phones and tablets reachable over USB or the network. */
export function listPhysicalDevices(): PhysicalDevice[] {
  return productionDeviceDiscovery.listPhysicalDevices();
}

/**
 * UDID of a booted simulator, or null if none is booted. Prefers an iOS device
 * — a machine may also have a booted watchOS/tvOS sim, which `headless-serve-sim`'s
 * tooling doesn't target.
 */
export function findBootedDevice(): string | null {
  return productionDeviceDiscovery.findBootedDevice();
}

function iosRuntimeVersion(runtime: string): [number, number] {
  const m = runtime.match(/SimRuntime\.iOS-(\d+)-(\d+)/i);
  return [Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)];
}

/**
 * Pick the default simulator for a new stream without attaching to a simulator
 * the user already has booted. Returns null if no shutdown iPhone exists; the
 * caller should then ask for an explicit device instead of silently touching a
 * running simulator.
 */
export function pickDefaultStreamDevicesFromList(data: SimctlDevicesJson): DefaultStreamDevice[] {
  const candidates: Array<DefaultStreamDevice & { runtime: string }> = [];
  for (const [runtime, devices] of Object.entries(data.devices)) {
    if (!/SimRuntime\.iOS-/i.test(runtime)) continue;
    for (const device of devices) {
      if (device.isAvailable === false) continue;
      if (device.state !== "Shutdown") continue;
      const isIPhone =
        /^iPhone\b/i.test(device.name) ||
        /SimDeviceType\.iPhone-/i.test(device.deviceTypeIdentifier ?? "");
      if (!isIPhone) continue;
      candidates.push({
        udid: device.udid,
        name: device.name,
        state: device.state,
        runtime,
      });
    }
  }
  candidates.sort((a, b) => {
    const [aMajor, aMinor] = iosRuntimeVersion(a.runtime);
    const [bMajor, bMinor] = iosRuntimeVersion(b.runtime);
    return bMajor - aMajor || bMinor - aMinor || a.name.localeCompare(b.name);
  });
  return candidates.map((picked) => ({
    udid: picked.udid,
    name: picked.name,
    state: picked.state,
  }));
}

export function pickDefaultStreamDeviceFromList(
  data: SimctlDevicesJson,
): DefaultStreamDevice | null {
  return pickDefaultStreamDevicesFromList(data)[0] ?? null;
}

export function pickDefaultStreamDevices(): DefaultStreamDevice[] {
  return productionDeviceDiscovery.pickDefaultStreamDevices();
}

/**
 * Resolve a device name or UDID to a UDID. A UDID is returned as-is; a name is
 * matched case-insensitively against `simctl list devices`. Exits the process
 * with a clear error when the name cannot be resolved.
 */
export function resolveDevice(nameOrUDID: string): string {
  const udid = productionDeviceDiscovery.resolveDevice(nameOrUDID);
  if (udid) return udid;
  console.error(`Could not resolve device: ${nameOrUDID}`);
  process.exit(1);
}
