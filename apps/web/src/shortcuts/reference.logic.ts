// Same-host locator for the command palette. Never serialize a transport,
// deep link, transcript, capability or reference grant onto the clipboard.
export function chatLocator(id: string | undefined) {
  if (!id || id === "rover_main" || !/^[\w-]{1,160}$/.test(id)) return;
  return "thread:" + id;
}
export function reviewReference(
  pr: { number: string; url?: string; provider: string },
  numberOnly: boolean,
) {
  if (!/^[1-9]\d{0,15}$/.test(pr.number)) return;
  if (numberOnly) return pr.number;
  try {
    const url = new URL(pr.url ?? "");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    const expected =
      pr.provider === "github"
        ? "/pull/"
        : pr.provider === "gitlab"
          ? "/-/merge_requests/"
          : null;
    if (
      !expected ||
      !url.pathname.replace(/\/$/, "").endsWith(expected + pr.number)
    )
      return;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return;
  }
}
