export interface Point {
  x: number;
  y: number;
}

/** One touch sample per display frame. */
export const FRAME_MS = 16;

/** Evenly spaced samples from `from` to `to`, one per frame. */
export function linePath(from: Point, to: Point, durationMs: number): Point[] {
  const steps = Math.max(1, Math.ceil(durationMs / FRAME_MS));
  return Array.from({ length: steps + 1 }, (_, i) => ({
    x: from.x + ((to.x - from.x) * i) / steps,
    y: from.y + ((to.y - from.y) * i) / steps,
  }));
}

/** Two horizontal finger paths around `center`, each `startRadius` → `endRadius` away. */
export function pinchPaths(
  center: Point,
  startRadius: number,
  endRadius: number,
  durationMs: number,
): [Point[], Point[]] {
  const left = linePath(
    { x: center.x - startRadius, y: center.y },
    { x: center.x - endRadius, y: center.y },
    durationMs,
  );
  const right = linePath(
    { x: center.x + startRadius, y: center.y },
    { x: center.x + endRadius, y: center.y },
    durationMs,
  );
  return [left, right];
}
