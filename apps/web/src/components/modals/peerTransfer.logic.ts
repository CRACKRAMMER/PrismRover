import type { PeerThreadHandoffBundle as Bundle } from "@prism-rover/protocol";

export const handoffLimit = 8 * 1024 * 1024;
const text = (s: unknown): s is string => typeof s === "string";

// This only enables a review screen. The host independently checks the
// envelope, the allowed projection and the checksum before it changes state.
export function inspectTransfer(raw: string): Bundle | null {
  if (
    raw.length > handoffLimit ||
    new TextEncoder().encode(raw).length > handoffLimit
  )
    return null;
  try {
    const b = JSON.parse(raw) as Bundle;
    const git = b.gitBundle;
    if (
      b.bundleVersion !== 1 ||
      !text(b.sourceNode) ||
      !text(b.thread.title) ||
      !text(b.thread.provider) ||
      !Array.isArray(b.events) ||
      b.events.length > 500 ||
      !text(b.checksumSha256) ||
      !/^[0-9a-f]{64}$/.test(b.checksumSha256) ||
      (git != null &&
        (!text(git.headSha) ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(git.headSha) ||
          !text(git.stagedPatch) ||
          !text(git.unstagedPatch) ||
          !Array.isArray(git.untrackedFiles) ||
          git.untrackedFiles.length > 1024 ||
          git.untrackedFiles.some(
            (f) =>
              !text(f?.relPath) ||
              f.relPath.length > 1024 ||
              !text(f.contentBase64) ||
              !Number.isSafeInteger(f.sizeBytes) ||
              f.sizeBytes < 0 ||
              f.sizeBytes > 2 * 1024 * 1024,
          ) ||
          !Array.isArray(git.skippedFiles) ||
          git.skippedFiles.length > 1024))
    )
      return null;
    return b;
  } catch {
    return null;
  }
}
