import { expect, test } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import JSZip from "jszip";
import { withChat } from "../fixtures/chat";

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const office =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const pkg = "http://schemas.openxmlformats.org/package/2006/relationships";
const main = "xl/worksheets/sheet1.xml",
  notes = "xl/worksheets/sheet2.xml";
const sheet = (data: string) =>
  '<worksheet xmlns="' +
  ns +
  '"><sheetData><row r="1">' +
  data +
  "</row></sheetData></worksheet>";
const secondary = sheet('<c r="A1" t="inlineStr"><is><t>保留原件</t></is></c>');

async function workbook(value: number) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      [main, notes]
        .map(
          (p) =>
            '<Override PartName="/' +
            p +
            '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
        )
        .join("") +
      "</Types>",
  );
  zip.file(
    "_rels/.rels",
    '<Relationships xmlns="' +
      pkg +
      '"><Relationship Id="rId1" Type="' +
      office +
      '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  );
  zip.file(
    "xl/workbook.xml",
    '<workbook xmlns="' +
      ns +
      '" xmlns:r="' +
      office +
      '"><sheets>' +
      '<sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="说明" sheetId="2" r:id="rId2"/></sheets></workbook>',
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships xmlns="' +
      pkg +
      '">' +
      [1, 2]
        .map(
          (i) =>
            '<Relationship Id="rId' +
            i +
            '" Type="' +
            office +
            '/worksheet" Target="worksheets/sheet' +
            i +
            '.xml"/>',
        )
        .join("") +
      "</Relationships>",
  );
  zip.file(
    main,
    sheet(
      '<c r="A1" t="inlineStr"><is><t>本期收入</t></is></c>' +
        '<c r="B1"><v>' +
        value +
        '</v></c><c r="C1"><f>B1*2</f><v>' +
        2 * value +
        "</v></c>",
    ),
  );
  zip.file(notes, secondary);
  return zip;
}

test("88 · XLSX keeps tabs, locks formulas, exports only the chosen cells and refuses to overwrite a newer workbook", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, api }) => {
    const original = await (
      await workbook(42)
    ).generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const name = "工作簿.xlsx",
      file = join(repoPath, name);
    await writeFile(file, original);
    const btn = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const open = async () => {
      if (!(await page.locator(".file-list").isVisible()))
        await btn("Files").first().click();
      await page.locator(".file-list").getByText(name, { exact: true }).click();
    };
    await open();
    const addr = page.getByLabel("单元格地址");
    await expect(addr).toBeVisible();
    await btn("说明").click();
    await expect(btn("说明")).toHaveAttribute("aria-pressed", "true");
    await btn("Summary").click();
    const select = async (cell: string) => {
      await addr.fill(cell);
      await addr.press("Enter");
      await page.keyboard.press("Enter");
    };
    await select("C1");
    await expect(page.locator("[data-grid-editor]")).toHaveCount(0);
    await select("B1");
    const editor = page.getByLabel("编辑 B1", { exact: true });
    await expect(editor).toHaveValue("42");
    await editor.fill("73");
    await editor.press("Enter");
    await expect(btn("Overwrite")).toBeEnabled();
    await btn("Close " + name).click();
    await btn("Keep draft").click();
    await open();
    await expect(btn("Overwrite")).toBeEnabled();
    await btn("Save copy").click();
    const dialog = page.locator("dialog[open]");
    await dialog.getByLabel("File name").fill("new.xlsx");
    await dialog.getByRole("button", { name: "Create copy" }).click();
    await expect(dialog).toHaveCount(0);
    const copy = await JSZip.loadAsync(
      await readFile(join(repoPath, "new.xlsx")),
      { checkCRC32: true },
    );
    expect(await copy.file(notes)!.async("string")).toBe(secondary);
    const xml = await copy.file(main)!.async("string");
    expect(xml).toContain("<v>73</v>");
    expect(xml).toContain("<f>B1*2</f>");
    expect((await readFile(file)).equals(original)).toBe(true);
    const incoming = await (
      await workbook(93)
    ).generateAsync({ type: "nodebuffer" });
    await writeFile(file, incoming);
    await btn("Overwrite").click();
    await btn("Confirm overwrite").click();
    await expect(page.getByText(/Original changed/)).toBeVisible();
    await expect(btn("Overwrite")).toBeDisabled();
    expect((await readFile(file)).equals(incoming)).toBe(true);
    expect(api.requests).toHaveLength(0);
  });
});

test("88 · oversized or invalid XLSX previews fall back to download and never prevent opening a different tab", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, api }) => {
    const zip = await workbook(12);
    for (let i = 0; i < 2049; i++) zip.file("notes/" + i, "");
    await writeFile(
      join(repoPath, "many.xlsx"),
      await zip.generateAsync({ type: "nodebuffer" }),
    );
    await writeFile(join(repoPath, "bad.xlsx"), Buffer.from([80, 75, 0, 0]));
    await writeFile(
      join(repoPath, "one.xlsx"),
      await (await workbook(33)).generateAsync({ type: "nodebuffer" }),
    );
    const files = page.locator(".file-list");
    const open = async (name: string) => {
      if (!(await files.isVisible()))
        await page
          .getByRole("button", { name: "Files", exact: true })
          .first()
          .click();
      await files.getByText(name, { exact: true }).click();
    };
    await open("many.xlsx");
    await expect(page.getByText(/exceeds the preview limit/)).toBeVisible();
    await expect(page.getByTitle("Download", { exact: true })).toBeEnabled();
    await expect(page.getByLabel("单元格地址")).toHaveCount(0);
    await open("bad.xlsx");
    await expect(page.getByText(/Invalid workbook structure/)).toBeVisible();
    await open("one.xlsx");
    await expect(page.getByLabel("单元格地址")).toBeVisible();
    expect(api.requests).toHaveLength(0);
  });
});
