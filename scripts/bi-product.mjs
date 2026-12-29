// Host-maintained rpc1 allowlist. A service package cannot add routes, roles,
// prompts or permissions. Contract tests use this same projection.
const descriptions = {
  sources: "List available sources",
  inspect: "Inspect the selected project file",
  import: "Import a local table snapshot",
  schema: "Inspect the schema of imported tables",
  report: "Create a new static HTML report, subject to explicit approval",
  open: "Read a dashboard at a project-relative path",
  save: "Save the specified dashboard revision",
  discard: "Discard this dashboard draft",
  studio: "Use an approved dashboard editor action",
  query:
    "Run one read-only SQL query over imported tables. Each page is reviewed. Default 40 rows, up to 100 requested rows total per turn.",
  selected: "Read the explicitly referenced chart with its captured filters",
  patch: "Only rename the referenced chart in a draft. No file is saved.",
};
function tool(method, required, optional, ui, agent, risk = "read") {
  const fields = Object.fromEntries(
    [...required, ...optional].map((k) => [
      k,
      k === "limit"
        ? { type: "integer", minimum: 1, maximum: 100 }
        : k === "offset"
          ? { type: "integer", minimum: 0, maximum: 1000000 }
          : k === "title"
            ? { type: "string", minLength: 1, maxLength: 256 }
            : {
                type: ["request", "filters"].includes(k) ? "object" : "string",
              },
    ]),
  );
  return {
    id: "bi." + method,
    workflow: ["open", "report"].includes(method),
    service: "bi.engine",
    method,
    description: descriptions[method],
    ui,
    agent,
    permission: method === "report" ? "bi.export.sensitive" : "bi.data." + risk,
    risk,
    write: risk !== "read",
    timeoutSec: 55,
    parameters: {
      type: "object",
      properties: fields,
      required,
      additionalProperties: false,
    },
  };
}
const doc = ["path", "documentId", "revision"];
const tools = [
  tool("sources", [], [], true, false),
  tool("inspect", ["path"], [], true, false),
  tool(
    "import",
    ["path", "table"],
    ["sheet_name", "source_table", "source_schema"],
    true,
    false,
    "write",
  ),
  tool("schema", [], [], true, true),
  tool("report", ["path"], [], false, true, "high"),
  tool("open", ["path"], ["filters"], true, false),
  tool("save", doc, ["saveAs"], true, false, "write"),
  tool("discard", doc, [], true, false, "write"),
  tool("studio", ["request"], [], true, false, "write"),
  tool("query", ["sql"], ["limit", "offset"], true, true),
  tool("selected", [], [], false, true),
  tool("patch", ["title"], [], false, true, "write"),
];
const analyst = {
  id: "bi.analyst",
  name: "BI Analyst",
  tools: tools.filter((t) => t.agent).map((t) => t.id),
  contexts: ["bi.selection"],
};

export function withBiService(base, service) {
  if (
    base.productId !== "prism-rover" ||
    base.services?.length ||
    base.tools?.length ||
    base.agents?.length ||
    base.defaultRole ||
    service.id !== "bi.engine" ||
    service.protocol !== "rpc1"
  ) {
    throw Error("Cannot overwrite an existing product profile");
  }
  return {
    ...base,
    services: [service],
    contexts: analyst.contexts,
    tools,
    agents: [analyst],
    extensions: [...new Set([...(base.extensions ?? []), "bi"])],
  };
}
