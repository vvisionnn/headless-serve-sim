import type { AxElement, AxSnapshot } from "../ax-shared";

/** An element with a short reference the agent can pass back ("e12"). */
export interface NumberedElement extends AxElement {
  ref: string;
}

export function numberElements(snapshot: AxSnapshot): NumberedElement[] {
  return snapshot.elements.map((e, i) => ({ ...e, ref: `e${i + 1}` }));
}

const round = (n: number) => Math.round(n);
/** Labels longer than this are sentences of text, not names of controls. */
const MAX_NAME_WORDS = 6;

export function formatElement(e: NumberedElement): string {
  const parts = [e.ref, e.type || "Element"];
  if (e.label) parts.push(JSON.stringify(e.label));
  if (e.id && e.id !== e.path && !/^\d+(\.\d+)*$/.test(e.id)) parts.push(`id=${e.id}`);
  if (e.value) parts.push(`value=${e.value}`);
  if (!e.enabled) parts.push("disabled");
  const f = e.frame;
  parts.push(`(${round(f.x)},${round(f.y)} ${round(f.width)}x${round(f.height)})`);
  return parts.join(" ");
}

export function formatElements(elements: readonly NumberedElement[]): string {
  return elements.map(formatElement).join("\n");
}

/**
 * The element a query names: its ref ("e3") or identifier, else the best
 * label match — exact, then prefix, then substring, case-insensitive.
 */
export function findElement(
  elements: readonly NumberedElement[],
  query: string,
): NumberedElement | undefined {
  const q = query.trim().toLowerCase();
  const byRef = elements.find((e) => e.ref === q || e.id.toLowerCase() === q);
  if (byRef) return byRef;
  const label = (e: NumberedElement) => e.label.toLowerCase();
  // The shortest label among matches: the likeliest to be what was named.
  const best = (match: (l: string) => boolean) =>
    elements
      .filter((e) => match(label(e)))
      .reduce<NumberedElement | undefined>(
        (a, e) => (a && a.label.length <= e.label.length ? a : e),
        undefined,
      );
  // A word inside a sentence of text does not name an element; a short label
  // ("Location Services, 14 while using") may contain the name as words.
  const words = new RegExp(`(^|\\W)${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|\\W)`);
  return (
    best((l) => l === q) ??
    best((l) => l.startsWith(q)) ??
    best((l) => l.split(/\s+/).length <= MAX_NAME_WORDS && words.test(l))
  );
}

export function centerOf(e: AxElement): { x: number; y: number } {
  return { x: e.frame.x + e.frame.width / 2, y: e.frame.y + e.frame.height / 2 };
}

/** Elements narrower than this share of the screen belong to a column. */
const COLUMN_MAX_WIDTH = 0.6;
/** Left edges this close (in points) start the same column. */
const COLUMN_EDGE = 40;
/** A column holds at least this many elements. */
const COLUMN_MIN_ELEMENTS = 3;

/** The x (points) of each column of content on screen, the one at the screen's
 *  centre first, then the fullest. A layout with none gives the centre. */
export function columns(
  elements: readonly AxElement[],
  screen: { width: number; height: number },
): number[] {
  const groups = new Map<number, number[]>();
  for (const e of elements) {
    const f = e.frame;
    if (f.width > screen.width * COLUMN_MAX_WIDTH || f.y + f.height < 0 || f.y > screen.height)
      continue;
    const key = Math.round(f.x / COLUMN_EDGE);
    groups.set(key, [...(groups.get(key) ?? []), f.x + f.width / 2]);
  }
  const middle = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  const found = [...groups.values()]
    .filter((xs) => xs.length >= COLUMN_MIN_ELEMENTS)
    .sort((a, b) => b.length - a.length)
    .map(middle);
  const centre = screen.width / 2;
  const nearest = (x: number) => Math.abs(x - centre);
  const first = found.length ? found.reduce((a, x) => (nearest(x) < nearest(a) ? x : a)) : centre;
  return [first, ...found.filter((x) => x !== first)];
}
