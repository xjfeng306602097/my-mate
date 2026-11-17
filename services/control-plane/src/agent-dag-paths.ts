
export function pathParts(path: string): string[] {
  return path
    .trim()
    .replace(/^\$\.?/u, "")
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function valueAtPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of pathParts(path)) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
