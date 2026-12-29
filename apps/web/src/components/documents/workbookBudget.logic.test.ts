import { expect, it } from "vitest";
import JSZip from "jszip";
import { checkWorkbook } from "./workbookBudget.logic";

it("counts the actual expanded XLSX plus headers, and enforces the member budget", async () => {
  const zip = new JSZip();
  zip.file("xl/workbook.xml", "<workbook/>");
  zip.file("xl/_rels/workbook.xml.rels", "<Relationships/>");
  zip.file("xl/worksheets/sheet1.xml", "<sheetData/>".repeat(500));
  const bytes = await zip.generateAsync({
    type: "arraybuffer",
    compression: "DEFLATE",
  });
  expect(bytes.byteLength).toBeLessThan(2048);
  expect(await checkWorkbook(bytes)).toBe("ok");
  expect(await checkWorkbook(bytes, { entries: 20, expanded: 2048 })).toBe(
    "limit",
  );
  expect(await checkWorkbook(bytes, { entries: 2, expanded: 8192 })).toBe(
    "limit",
  );
});

it("rejects incomplete archives before mounting the workbook", async () => {
  const zip = new JSZip();
  zip.file("xl/workbook.xml", "<workbook/>");
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  expect(await checkWorkbook(bytes)).toBe("invalid");
  expect(await checkWorkbook(bytes.slice(0, 30))).toBe("invalid");
});
