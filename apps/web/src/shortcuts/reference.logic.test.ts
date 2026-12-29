import { expect, it } from "vitest";
import { chatLocator, reviewReference } from "./reference.logic";

it("copies a local palette locator with no endpoint, message or session grants", () => {
  expect(chatLocator("th_239-f")).toBe("thread:th_239-f");
  expect(chatLocator("https://private:1234/")).toBeUndefined();
  expect(chatLocator("rover_main")).toBeUndefined();
});
it("copies only a validated, matching pull request without tracking data", () => {
  const pr = {
    provider: "github",
    number: "37",
    url: "https://example.invalid/a/b/pull/37?test=1#x",
  };
  expect(reviewReference(pr, false)).toBe(
    "https://example.invalid/a/b/pull/37",
  );
  expect(reviewReference(pr, true)).toBe("37");
  expect(reviewReference({ ...pr, number: "38" }, false)).toBeUndefined();
  expect(
    reviewReference(
      { ...pr, url: "https://user@example.invalid/a/b/pull/37" },
      false,
    ),
  ).toBeUndefined();
  expect(reviewReference({ ...pr, number: "0\nsecret" }, true)).toBeUndefined();
  expect(
    reviewReference({ ...pr, url: "file:///temp/pull/37" }, false),
  ).toBeUndefined();
  expect(
    reviewReference(
      {
        ...pr,
        provider: "gitlab",
        url: "https://example.invalid/a/b/-/merge_requests/37",
      },
      false,
    ),
  ).toBe("https://example.invalid/a/b/-/merge_requests/37");
});
