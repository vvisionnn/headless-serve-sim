/** Dynamic Type sizes by their short names (xs…xxxl, am…axxxl). Full names pass through. */
const TEXT_SIZES: Record<string, string> = {
  xs: "extra-small",
  s: "small",
  m: "medium",
  l: "large",
  xl: "extra-large",
  xxl: "extra-extra-large",
  xxxl: "extra-extra-extra-large",
  am: "accessibility-medium",
  al: "accessibility-large",
  axl: "accessibility-extra-large",
  axxl: "accessibility-extra-extra-large",
  axxxl: "accessibility-extra-extra-extra-large",
};

export const TEXT_SIZE_NAMES = Object.values(TEXT_SIZES);

export function textSizeName(size: string): string {
  const name = TEXT_SIZES[size.toLowerCase()] ?? size.toLowerCase();
  if (!TEXT_SIZE_NAMES.includes(name)) {
    throw new Error(`Unknown text size "${size}". Use one of: ${TEXT_SIZE_NAMES.join(", ")}`);
  }
  return name;
}
