import type { State } from "@prism-rover/extension-api";

// In-process providers are reviewed build-time adapters. Only accept the
// caller's JSON selection, never the provider's ambient document or extra keys.
export function snapshot<T>(value: T): T {
  const raw = JSON.stringify(value);
  if (!raw) throw Error("Reference unavailable");
  if (new TextEncoder().encode(raw).length > 16_384)
    throw Error("Extension context exceeds 16 KiB");
  return JSON.parse(raw);
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  )
    return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.hasOwn(b, key) && sameJson((a as State)[key], (b as State)[key]),
    )
  );
}

export function checkedSelection(
  data: State | undefined,
  expected: readonly State[],
): State {
  const output = snapshot(data);
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    throw Error("Reference unavailable");
  }
  if (expected.length === 1 && sameJson(output, expected[0])) return output;
  const [field, ...extra] = Object.keys(output);
  if (
    !extra.length &&
    ["references", "items", "selected"].includes(field) &&
    sameJson(output[field], expected)
  )
    return output;
  throw Error("Extension context differs from the selected references");
}
