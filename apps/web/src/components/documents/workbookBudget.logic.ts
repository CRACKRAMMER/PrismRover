import JSZip from "jszip";

export type WorkbookCheck = "ok" | "limit" | "invalid" | "unavailable";
export const workbookLimits = {
  entries: 2048,
  expanded: 64 * 1024 * 1024,
};

// The compressed file limit does not bound the XML handed to the renderer.
// Stream the STORE representation (including its headers) to a byte counter
// in a disposable worker. Never materialize the expanded archive or rely on
// the directory's self-reported uncompressed sizes.
export async function checkWorkbook(
  bytes: ArrayBuffer,
  limits = workbookLimits,
): Promise<WorkbookCheck> {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const files = Object.values(zip.files);
    if (files.length > limits.entries) return "limit";
    if (
      !zip.file("xl/workbook.xml") ||
      !zip.file("xl/_rels/workbook.xml.rels") ||
      files.some(
        (f) =>
          f.unsafeOriginalName !== undefined && f.unsafeOriginalName !== f.name,
      )
    )
      return "invalid";
    return await new Promise<WorkbookCheck>((resolve) => {
      let size = 0;
      const chunks = zip.generateInternalStream({
        type: "uint8array",
        compression: "STORE",
        streamFiles: true,
      });
      chunks
        .on("data", (chunk) => {
          size += chunk.byteLength;
          if (size > limits.expanded) {
            chunks.pause();
            resolve("limit");
          }
        })
        .on("end", () => resolve("ok"))
        .on("error", () => resolve("invalid"))
        .resume();
    });
  } catch {
    return "invalid";
  }
}
