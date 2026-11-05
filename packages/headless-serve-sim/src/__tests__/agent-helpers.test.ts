import { describe, expect, test } from "bun:test";
import type { AxSnapshot } from "../ax-shared";
import { findElement, formatElements, numberElements } from "../agent/elements";
import { linePath, pinchPaths } from "../agent/gestures";
import { keyComboEvents } from "../agent/keys";

describe("key combos", () => {
  test("a named key is pressed and released", () => {
    expect(keyComboEvents("enter")).toEqual([
      { type: "down", usage: 0x28 },
      { type: "up", usage: 0x28 },
    ]);
  });

  test("modifiers wrap the key, released in reverse", () => {
    expect(keyComboEvents("cmd+shift+z")).toEqual([
      { type: "down", usage: 0xe3 },
      { type: "down", usage: 0xe1 },
      { type: "down", usage: 0x1d },
      { type: "up", usage: 0x1d },
      { type: "up", usage: 0xe1 },
      { type: "up", usage: 0xe3 },
    ]);
  });

  test("an unknown key names the valid ones", () => {
    expect(() => keyComboEvents("hyper")).toThrow(/Unknown key "hyper".*enter/);
  });
});

describe("gesture paths", () => {
  test("a line runs from start to end at the frame rate", () => {
    const path = linePath({ x: 0, y: 0 }, { x: 1, y: 0.5 }, 48);
    expect(path).toHaveLength(4);
    expect(path[0]).toEqual({ x: 0, y: 0 });
    expect(path.at(-1)).toEqual({ x: 1, y: 0.5 });
  });

  test("a pinch moves two fingers apart around the centre", () => {
    const [a, b] = pinchPaths({ x: 0.5, y: 0.5 }, 0.1, 0.3, 32);
    expect(a[0]!.x).toBeCloseTo(0.4);
    expect(b[0]!.x).toBeCloseTo(0.6);
    expect(a.at(-1)!.x).toBeCloseTo(0.2);
    expect(b.at(-1)!.x).toBeCloseTo(0.8);
    expect(a.every((p) => p.y === 0.5)).toBe(true);
  });
});

const snapshot: AxSnapshot = {
  screen: { width: 970, height: 1389 },
  elements: [
    {
      id: "0.0",
      path: "0.0",
      label: "General",
      value: "",
      role: "Button",
      type: "Button",
      enabled: true,
      frame: { x: 16, y: 653, width: 368, height: 52 },
    },
    {
      id: "com.apple.settings.camera",
      path: "0.1",
      label: "Camera",
      value: "",
      role: "Button",
      type: "Button",
      enabled: true,
      frame: { x: 16, y: 861, width: 368, height: 52 },
    },
    {
      id: "0.2",
      path: "0.2",
      label: "Camera, On",
      value: "1",
      role: "Switch",
      type: "Switch",
      enabled: false,
      frame: { x: 420, y: 300, width: 530, height: 52 },
    },
  ],
};

describe("elements", () => {
  test("are numbered and listed compactly with their frames", () => {
    expect(formatElements(numberElements(snapshot))).toBe(
      [
        'e1 Button "General" (16,653 368x52)',
        'e2 Button "Camera" id=com.apple.settings.camera (16,861 368x52)',
        'e3 Switch "Camera, On" value=1 disabled (420,300 530x52)',
      ].join("\n"),
    );
  });

  test("text matches prefer an exact label, then a prefix, then a whole word", () => {
    const els = numberElements(snapshot);
    expect(findElement(els, "camera")?.ref).toBe("e2");
    expect(findElement(els, "Camera, O")?.ref).toBe("e3");
    expect(findElement(els, "On")?.ref).toBe("e3");
    expect(findElement(els, "eneral")).toBeUndefined();
    expect(findElement(els, "e3")?.ref).toBe("e3");
    expect(findElement(els, "com.apple.settings.camera")?.ref).toBe("e2");
    expect(findElement(els, "Wallpaper")).toBeUndefined();
  });

  test("a word in a sentence of text does not name an element", () => {
    const els = numberElements({
      ...snapshot,
      elements: [
        {
          ...snapshot.elements[0]!,
          label: "Your location is used to improve search results in Maps.",
          type: "StaticText",
        },
      ],
    });
    expect(findElement(els, "Search")).toBeUndefined();
  });

  test("among several matches the shortest label wins", () => {
    const els = numberElements({
      ...snapshot,
      elements: [
        { ...snapshot.elements[0]!, label: "Search History" },
        { ...snapshot.elements[0]!, label: "Search", frame: { x: 0, y: 0, width: 10, height: 10 } },
      ],
    });
    expect(findElement(els, "sear")?.label).toBe("Search");
  });
});
