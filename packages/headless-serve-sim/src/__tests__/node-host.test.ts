import { describe, expect, test } from "bun:test";
import { createNodeToolHost, type Lifecycle } from "../agent/node-host";
import type { DeviceDiscovery } from "../device";
import { createScriptedHostCommands } from "../test-support/scripted-host-commands";

const discovery = {} as DeviceDiscovery;
const lifecycle = { served: () => new Set<string>() } as unknown as Lifecycle;

describe("node tool host", () => {
  test("lists the signing teams Xcode knows", async () => {
    // Xcode's whole defaults domain holds dates and data that JSON cannot,
    // so only the teams are converted.
    const teams = {
      "1EEFF180-C234-4FE3-9003-F50C41E2133C": [{ teamID: "89992K22Z7", teamName: "Andy Wen" }],
    };
    const host = createScriptedHostCommands([
      { result: { stdout: "<plist/>" } },
      { result: { stdout: JSON.stringify(teams) } },
    ]);
    const tools = createNodeToolHost(host, discovery, lifecycle);
    expect(await tools.listTeams()).toEqual([{ id: "89992K22Z7", name: "Andy Wen" }]);
    expect(host.calls[1]?.request.args).toContain("IDEProvisioningTeamByIdentifier");
  });
});
