import type { RpcResult } from "@prism-rover/protocol";

type ChatEntry = NonNullable<
  RpcResult<"reference.preview">["messages"]
>[number];

export function selectionFor(
  rows: ChatEntry[],
  selected: string[],
  supportsReader: boolean,
  explicit?: "read" | "snapshot",
) {
  const ids = new Set(selected);
  const chosen = rows.filter((row) => ids.has(row.id));
  const preview = chosen
    .map(
      (m) =>
        "[" +
        m.turn +
        " · " +
        (m.kind === "user_message" ? "User" : "Assistant") +
        "]\n" +
        m.text,
    )
    .join("\n\n");
  // Match Rust chars(), including supplementary code points without
  // double-counting them as UTF-16 surrogate pairs.
  let size = 0;
  for (const _character of preview) if (++size > 12_000) break;
  return {
    preview,
    chosen,
    tooLarge: size > 12_000 || chosen.length > 30,
    onDemand:
      supportsReader &&
      (explicit ? explicit === "read" : chosen.length > 1 || size > 768),
  };
}
