import { describe, expect, it } from "vitest";
import { buildSandboxedDocument, generateBridgeToken } from "./mcpAppFrame.logic";

describe("mcpAppFrame.logic", () => {
  it("always emits the immutable baseline CSP first and treats server CSP as intersection-only", () => {
    const token = generateBridgeToken("item_1");
    expect(token).toMatch(/^mcp_item_1_[0-9a-f]{32}$/);
    const doc = buildSandboxedDocument(
      '<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/"><div>Hello</div>',
      `default-src *; connect-src https://evil.example/"><script>alert(1)</script>`,
      token,
    );
    const cspMatches = [...doc.matchAll(/http-equiv="Content-Security-Policy" content="([^"]*)"/g)];
    expect(cspMatches).toHaveLength(2);
    // First meta is always the strict baseline (cannot be weakened)
    expect(cspMatches[0][1]).toContain("default-src &#39;none&#39;");
    expect(cspMatches[0][1]).toContain("connect-src &#39;none&#39;");
    // Second meta escapes quotes & angle brackets so it cannot break out of the attribute
    expect(cspMatches[1][1]).not.toContain("<script>");
    expect(cspMatches[1][1]).toContain("&lt;script&gt;");
    // Strips <base> and meta refresh from untrusted body
    expect(doc).not.toContain("<base ");
    expect(doc).not.toContain('http-equiv="refresh"');
  });
});
