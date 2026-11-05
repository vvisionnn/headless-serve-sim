import type { KeyEvent } from "../text-to-keys";
import { FRAME_MS, type Point } from "./gestures";

/** Wire tags of the helpers' `/ws` input protocol. */
const TAG_TOUCH = 0x03;
const TAG_BUTTON = 0x04;
const TAG_MULTITOUCH = 0x05;
const TAG_KEY = 0x06;
const TAG_ORIENTATION = 0x07;
/** Key events go out a few milliseconds apart so none are coalesced. */
const KEY_GAP_MS = 4;
const CONNECT_TIMEOUT_MS = 5000;

export type TouchPhase = "begin" | "move" | "end";

/** Somewhere to send input: one device helper's WebSocket. */
export interface InputSink {
  send(tag: number, payload: object): Promise<void>;
  close(): void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A WebSocket to the helper kept open across actions, so an action costs a
 * message, not a connection. Reopened transparently if it drops.
 */
export function openInputSink(wsUrl: string): InputSink {
  let ws: WebSocket | null = null;
  let opening: Promise<WebSocket> | null = null;
  const connect = () => {
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
    opening ??= new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      socket.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`Could not reach the device helper at ${wsUrl}`));
      }, CONNECT_TIMEOUT_MS);
      socket.onopen = () => {
        clearTimeout(timer);
        ws = socket;
        resolve(socket);
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`Could not reach the device helper at ${wsUrl}`));
      };
      socket.onclose = () => {
        if (ws === socket) ws = null;
      };
    }).finally(() => {
      opening = null;
    });
    return opening;
  };
  return {
    async send(tag, payload) {
      const socket = await connect();
      const json = new TextEncoder().encode(JSON.stringify(payload));
      const msg = new Uint8Array(1 + json.length);
      msg[0] = tag;
      msg.set(json, 1);
      socket.send(msg);
    },
    close() {
      ws?.close();
      ws = null;
    },
  };
}

/** Input actions in normalized interface coordinates (0..1 of the upright screen). */
export class DeviceInput {
  constructor(private readonly sink: InputSink) {}

  touch(type: TouchPhase, p: Point) {
    return this.sink.send(TAG_TOUCH, { type, x: p.x, y: p.y, space: "interface" });
  }

  /** One finger along `path`, a sample per frame. */
  async stroke(path: readonly Point[], holdMs = 0) {
    if (path.length === 0) return;
    await this.touch("begin", path[0]!);
    if (holdMs > 0) await sleep(holdMs);
    for (const p of path.slice(1)) {
      await sleep(FRAME_MS);
      await this.touch("move", p);
    }
    await sleep(FRAME_MS);
    await this.touch("end", path.at(-1)!);
  }

  async tap(p: Point, holdMs = 50) {
    await this.touch("begin", p);
    await sleep(holdMs);
    await this.touch("end", p);
  }

  /** Two fingers along paths of equal length. */
  async twoFinger(a: readonly Point[], b: readonly Point[]) {
    const send = (type: TouchPhase, i: number) =>
      this.sink.send(TAG_MULTITOUCH, {
        type,
        x1: a[i]!.x,
        y1: a[i]!.y,
        x2: b[i]!.x,
        y2: b[i]!.y,
        space: "interface",
      });
    await send("begin", 0);
    for (let i = 1; i < a.length; i++) {
      await sleep(FRAME_MS);
      await send("move", i);
    }
    await sleep(FRAME_MS);
    await send("end", a.length - 1);
  }

  async keys(events: readonly KeyEvent[]) {
    for (const ev of events) {
      await this.sink.send(TAG_KEY, ev);
      await sleep(KEY_GAP_MS);
    }
  }

  button(name: string) {
    return this.sink.send(TAG_BUTTON, { button: name });
  }

  orientation(orientation: string) {
    return this.sink.send(TAG_ORIENTATION, { orientation });
  }

  close() {
    this.sink.close();
  }
}
