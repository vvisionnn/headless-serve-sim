export interface SimDevice {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  deviceTypeIdentifier?: string;
}

export function parseSimctlList(stdout: string): SimDevice[] {
  try {
    const parsed = JSON.parse(stdout);
    const out: SimDevice[] = [];
    for (const [runtime, devs] of Object.entries<any[]>(parsed.devices ?? {})) {
      const runtimeName = runtime
        .replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, "")
        .replace(/-/g, ".");
      for (const d of devs) {
        if (d.isAvailable) {
          out.push({
            udid: d.udid,
            name: d.name,
            state: d.state,
            runtime: runtimeName,
            ...(typeof d.deviceTypeIdentifier === "string"
              ? { deviceTypeIdentifier: d.deviceTypeIdentifier }
              : {}),
          });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function deviceKind(name: string): number {
  const n = name.toLowerCase();
  if (n.includes("iphone")) return 0;
  if (n.includes("ipad")) return 1;
  if (n.includes("watch")) return 2;
  if (n.includes("vision")) return 3;
  return 4;
}

export function runtimeOrder(runtime: string): number {
  const r = runtime.toLowerCase();
  if (r.startsWith("ios")) return 0;
  if (r.startsWith("ipados")) return 1;
  if (r.startsWith("watchos")) return 2;
  if (r.startsWith("visionos") || r.startsWith("xros")) return 3;
  return 4;
}

/** "iOS.27.0" (simctl's id, dots for dashes) → "iOS 27.0" for display. */
export function runtimeLabel(runtime: string): string {
  return runtime.replace(/^([A-Za-z]+)\.(?=\d)/, "$1 ");
}

/** A physical iPhone/iPad's UDID (`00008112-0001193E21FB401E`, or 40 hex digits). */
export function isPhysicalUdid(udid: string): boolean {
  return /^(?:[0-9A-F]{8}-[0-9A-F]{16}|[0-9A-F]{40})$/i.test(udid);
}

/** Connected phones first: they need no booting, so they are ready to stream. */
export function withPhones(
  sims: SimDevice[],
  phones: ReadonlyArray<{ udid: string; name?: string | null; osVersion?: string | null }>,
): SimDevice[] {
  return [
    ...phones.map((p) => ({
      udid: p.udid,
      name: p.name ?? p.udid,
      state: "Booted",
      runtime: `iOS.${p.osVersion ?? ""}`,
    })),
    ...sims.filter((s) => !phones.some((p) => p.udid === s.udid)),
  ];
}
