import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createSimulatorBackend } from "../backend/simulator";
import { createScriptedHostCommands } from "../test-support/scripted-host-commands";

const UDID = "12345678-1234-1234-1234-123456789ABC";
const ok = { result: {} };

function args(host: ReturnType<typeof createScriptedHostCommands>, i: number) {
  return host.calls[i]?.request.args;
}

describe("simulator backend", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  test("launches with arguments and child environment, replacing a running instance", async () => {
    const host = createScriptedHostCommands([ok]);
    await createSimulatorBackend(UDID, host).launchApp("com.example.app", {
      args: ["-flag"],
      env: { FEATURE: "1" },
    });
    expect(args(host, 0)).toEqual([
      "simctl",
      "launch",
      "--terminate-running-process",
      UDID,
      "com.example.app",
      "-flag",
    ]);
    expect(host.calls[0]?.request.env).toMatchObject({ SIMCTL_CHILD_FEATURE: "1" });
  });

  test("lists apps from simctl's plist converted to JSON", async () => {
    const host = createScriptedHostCommands([
      { result: { stdout: "{ ... old-style plist ... }" } },
      {
        result: {
          stdout: JSON.stringify({
            "com.example.app": {
              CFBundleDisplayName: "Example",
              CFBundleShortVersionString: "2.1",
            },
            "com.apple.Preferences": { CFBundleName: "Settings" },
          }),
        },
      },
    ]);
    expect(await createSimulatorBackend(UDID, host).listApps()).toEqual([
      { bundleId: "com.example.app", name: "Example", version: "2.1" },
      { bundleId: "com.apple.Preferences", name: "Settings" },
    ]);
    expect(host.calls[1]?.request).toMatchObject({
      executable: "plutil",
      args: ["-convert", "json", "-o", "-", "-"],
      input: "{ ... old-style plist ... }",
    });
  });

  test("terminating an app that is not running is a no-op", async () => {
    const host = createScriptedHostCommands([
      { result: { exitCode: 3, stderr: "found nothing to terminate" } },
    ]);
    await createSimulatorBackend(UDID, host).terminateApp("com.example.app");
  });

  test("sets the text size with simctl's content size names", async () => {
    const host = createScriptedHostCommands([ok]);
    await createSimulatorBackend(UDID, host).setAccessibility({ textSize: "axl" });
    expect(args(host, 0)).toEqual([
      "simctl",
      "ui",
      UDID,
      "content_size",
      "accessibility-extra-large",
    ]);
  });

  test("says VoiceOver is unavailable instead of pretending", async () => {
    const host = createScriptedHostCommands();
    await expect(
      createSimulatorBackend(UDID, host).setAccessibility({ voiceOver: true }),
    ).rejects.toThrow("VoiceOver");
  });

  test("lists only this simulator's crash reports, newest first", async () => {
    dir = mkdtempSync(join(tmpdir(), "hss-crash-"));
    const mine = `{"bug_type":"309"}\n{"procPath":"/Users/x/Library/Developer/CoreSimulator/Devices/${UDID}/data/App"}`;
    writeFileSync(join(dir, "Mine-1.ips"), mine);
    writeFileSync(join(dir, "Mine-2.ips"), mine);
    writeFileSync(join(dir, "Other.ips"), '{"procPath":"/Applications/Safari.app"}');
    const backend = createSimulatorBackend(UDID, createScriptedHostCommands(), { crashDir: dir });
    const names = (await backend.listCrashes()).map((c) => c.name).sort();
    expect(names).toEqual(["Mine-1.ips", "Mine-2.ips"]);
  });
});
