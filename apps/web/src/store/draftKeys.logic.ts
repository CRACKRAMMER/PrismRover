// A branch always belongs to one base document, never another branch.
export function draftOwner(marker: string, key: string): string | undefined {
  if (!key.startsWith('["' + marker + '",')) return;
  try {
    const parts: unknown = JSON.parse(key);
    if (
      Array.isArray(parts) &&
      parts.length === 3 &&
      parts[0] === marker &&
      typeof parts[1] === "string" &&
      typeof parts[2] === "string" &&
      /^[a-f0-9]{32}$/.test(parts[2])
    )
      return parts[1];
  } catch {
    // Unrecognised keys never enter the draft picker.
  }
}
