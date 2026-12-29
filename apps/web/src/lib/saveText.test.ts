import { it, expect, vi } from "vitest";
import { saveText } from "./saveText";
import { platform } from "@/platform";
import { b64ToUtf8 } from "./b64";
vi.mock("@/platform", () => ({ platform: { kind: "tauri", native: { saveDownload: vi.fn() } } }));
it("uses the system picker, keeps Unicode and propagates Save, Cancel and failed writes", async () => {
  const save = vi.mocked(platform.native.saveDownload!);
  save
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(Error("disk"));
  const text = "字段,费用\n自定义,3.14";
  expect(await saveText("usage.csv", text)).toBe(false);
  expect(b64ToUtf8(save.mock.calls[0][1])).toBe(text);
  expect(await saveText("report.json", "{}")).toBe(true);
  await expect(saveText("empty.json", "")).rejects.toThrow("disk");
});
