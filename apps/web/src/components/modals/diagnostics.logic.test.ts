import { it, expect } from "vitest";
import type {
  DiagnosticsSnapshot,
  DoctorReport,
  NodeInfo,
  PluginCatalog,
} from "@prism-rover/protocol";
import { diagnosticSummary, diagnosticLogin } from "./diagnostics.logic";

it("builds the preview and export from metrics only, even with untrusted host fields", () => {
  const raw = "PRIVATE";
  const result = diagnosticSummary(
    { version: "1.0.0", os: raw, arch: "aarch64", hostname: raw } as NodeInfo,
    { items: [{ id: raw, summary: raw, status: "warn", resolvedPath: raw }] } as DoctorReport,
    {
      watchdog: { running: true, stallCount: 2 },
      attributions: [{ component: raw, operation: raw, errors: 4 }],
      pressureAlerts: [{ detail: raw }],
    } as DiagnosticsSnapshot,
    { items: [], quarantined: [raw] } as unknown as PluginCatalog,
  );
  expect(result).not.toContain(raw);
  expect(JSON.parse(result)).toMatchObject({
    version: "1.0.0",
    checks: { warn: 1 },
    runtime: { stalls: 2, errors: 4 },
    plugins: { quarantined: 1 },
  });
});
it("only opens an explicitly supported local login command", () => {
  expect(diagnosticLogin("codex", "codex login")).toBe("codex login");
  expect(diagnosticLogin("claude_code", "claude login")).toBe("claude login");
  expect(diagnosticLogin("other", "codex login")).toBeUndefined();
  expect(diagnosticLogin("codex", "codex login\n")).toBeUndefined();
});
