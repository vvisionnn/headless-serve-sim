import { describe, expect, test } from "bun:test";
import { createPhysicalBackend } from "../backend/physical";
import { createScriptedHostCommands } from "../test-support/scripted-host-commands";

const UDID = "00008112-0001193E21FB401E";
const APP_URL = "file:///private/var/containers/Bundle/Application/5608/Bokin.app/";

function json(result: unknown) {
  return { result: { stdout: JSON.stringify({ result }) } };
}

const apps = json({
  apps: [
    { bundleIdentifier: "dev.andy.Bokin.beta", name: "Bokin Beta", version: "1.0.0", url: APP_URL },
    {
      bundleIdentifier: "com.apple.Preferences",
      name: "Settings",
      version: "1.0",
      url: "file:///Applications/Preferences.app/",
    },
  ],
});

function args(host: ReturnType<typeof createScriptedHostCommands>, i: number) {
  return host.calls[i]?.request.args;
}

describe("physical backend", () => {
  test("lists apps from devicectl", async () => {
    const host = createScriptedHostCommands([apps]);
    expect(await createPhysicalBackend(UDID, host).listApps()).toEqual([
      { bundleId: "dev.andy.Bokin.beta", name: "Bokin Beta", version: "1.0.0" },
      { bundleId: "com.apple.Preferences", name: "Settings", version: "1.0" },
    ]);
    expect(host.calls[0]?.request).toMatchObject({ executable: "xcrun" });
    expect(args(host, 0)).toEqual([
      "devicectl",
      "device",
      "info",
      "apps",
      "-d",
      UDID,
      "-q",
      "-j",
      "-",
      "--include-default-apps",
    ]);
  });

  test("launches with arguments and environment, replacing a running instance", async () => {
    const host = createScriptedHostCommands([json({})]);
    await createPhysicalBackend(UDID, host).launchApp("dev.andy.Bokin.beta", {
      args: ["-AppleLanguages", "(fr)"],
      env: { FEATURE: "1" },
    });
    expect(args(host, 0)).toEqual([
      "devicectl",
      "device",
      "process",
      "launch",
      "-d",
      UDID,
      "-q",
      "-j",
      "-",
      "--terminate-existing",
      "--environment-variables",
      '{"FEATURE":"1"}',
      "dev.andy.Bokin.beta",
      "--",
      "-AppleLanguages",
      "(fr)",
    ]);
  });

  test("terminates the process running from the app's bundle", async () => {
    const host = createScriptedHostCommands([
      apps,
      json({
        runningProcesses: [
          { executable: "file:///sbin/launchd", processIdentifier: 1 },
          { executable: `${APP_URL}Bokin`, processIdentifier: 4242 },
        ],
      }),
      json({}),
    ]);
    await createPhysicalBackend(UDID, host).terminateApp("dev.andy.Bokin.beta");
    expect(args(host, 2)).toEqual([
      "devicectl",
      "device",
      "process",
      "terminate",
      "-d",
      UDID,
      "-q",
      "-j",
      "-",
      "--pid",
      "4242",
    ]);
  });

  test("terminating an app that is not running is a no-op", async () => {
    const host = createScriptedHostCommands([apps, json({ runningProcesses: [] })]);
    await createPhysicalBackend(UDID, host).terminateApp("dev.andy.Bokin.beta");
    expect(host.calls).toHaveLength(2);
  });

  test("writes the clipboard through stdin and reads it back", async () => {
    const host = createScriptedHostCommands([json({}), { result: { stdout: "hello\n" } }]);
    const backend = createPhysicalBackend(UDID, host);
    await backend.setClipboard("hello");
    expect(host.calls[0]?.request).toMatchObject({ input: "hello" });
    expect(args(host, 0)).toEqual([
      "devicectl",
      "device",
      "pasteboard",
      "copy",
      "-d",
      UDID,
      "-q",
      "-j",
      "-",
    ]);
    expect(await backend.getClipboard()).toBe("hello\n");
    expect(args(host, 1)).toEqual(["devicectl", "device", "pasteboard", "paste", "-d", UDID, "-q"]);
  });

  test("explains a clipboard synced from another device, which cannot be read", async () => {
    const host = createScriptedHostCommands([
      {
        result: {
          exitCode: 1,
          stderr:
            "ERROR: The pasteboard contains type 'com.apple.is-remote-clipboard' indicating its contents are transient, confidential, or already synchronized by another mechanism, and was not synchronized. (com.apple.dt.CoreDeviceError error 26006 (0x6596))",
        },
      },
    ]);
    await expect(createPhysicalBackend(UDID, host).getClipboard()).rejects.toThrow(
      "copied on another device (Universal Clipboard)",
    );
  });

  test("simulates and clears a location", async () => {
    const host = createScriptedHostCommands([json({}), json({})]);
    const backend = createPhysicalBackend(UDID, host);
    await backend.setLocation(37.33, -122.01);
    await backend.clearLocation();
    expect(args(host, 0)).toEqual([
      "devicectl",
      "device",
      "simulate",
      "location",
      "coordinate",
      "-d",
      UDID,
      "-q",
      "-j",
      "-",
      "--latitude=37.33",
      "--longitude=-122.01",
    ]);
    expect(args(host, 1)).toEqual([
      "devicectl",
      "device",
      "simulate",
      "location",
      "clear",
      "-d",
      UDID,
      "-q",
      "-j",
      "-",
    ]);
  });

  test("lists crash logs newest first", async () => {
    const host = createScriptedHostCommands([
      json({
        files: [
          {
            name: "Old.ips",
            relativePath: "Old.ips",
            metadata: { lastModDate: "2026-10-06T15:36:33.000Z", size: 10 },
          },
          {
            name: "New.ips",
            relativePath: "New.ips",
            metadata: { lastModDate: "2026-11-01T01:00:00.000Z", size: 20 },
          },
          {
            name: "Search",
            relativePath: "DiagnosticLogs/Search",
            resources: { isDirectory: true },
            metadata: { lastModDate: "2026-11-02T01:00:00.000Z" },
          },
        ],
      }),
    ]);
    expect(await createPhysicalBackend(UDID, host).listCrashes()).toEqual([
      { name: "New.ips", date: "2026-11-01T01:00:00.000Z", size: 20 },
      { name: "Old.ips", date: "2026-10-06T15:36:33.000Z", size: 10 },
    ]);
  });

  test("reports devicectl's error message", async () => {
    const host = createScriptedHostCommands([
      { result: { exitCode: 1, stderr: "ERROR: The specified device was not found." } },
    ]);
    await expect(createPhysicalBackend(UDID, host).openUrl("https://example.com")).rejects.toThrow(
      "The specified device was not found.",
    );
  });
});
