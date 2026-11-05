import { describe, expect, test } from "bun:test";
import { parseSimctlList, runtimeLabel, withPhones } from "../client/utils/devices";

describe("parseSimctlList", () => {
  test("preserves the immutable device type identifier for renamed simulators", () => {
    expect(
      parseSimctlList(
        JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [
              {
                udid: "DEVICE-1",
                name: "My isolated simulator",
                state: "Booted",
                isAvailable: true,
                deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
              },
            ],
          },
        }),
      ),
    ).toEqual([
      {
        udid: "DEVICE-1",
        name: "My isolated simulator",
        state: "Booted",
        runtime: "iOS.26.2",
        deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
      },
    ]);
  });
});

test("runtime labels read like the OS name", () => {
  expect(runtimeLabel("iOS.27.0")).toBe("iOS 27.0");
  expect(runtimeLabel("watchOS.11.2")).toBe("watchOS 11.2");
  expect(runtimeLabel("xrOS.2.0")).toBe("xrOS 2.0");
});

test("connected phones join the device list as ready to stream", () => {
  const sims = [{ udid: "SIM", name: "iPhone 17", state: "Shutdown", runtime: "iOS.27.0" }];
  expect(
    withPhones(sims, [
      { udid: "00008112-0001193E21FB401E", name: "Andy’s iPad", osVersion: "27.2" },
    ]),
  ).toEqual([
    {
      udid: "00008112-0001193E21FB401E",
      name: "Andy’s iPad",
      state: "Booted",
      runtime: "iOS.27.2",
    },
    ...sims,
  ]);
});
