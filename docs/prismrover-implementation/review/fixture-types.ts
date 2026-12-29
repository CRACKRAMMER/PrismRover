// Reading guide for 10-contract-cases.md only. These types do not extend the
// host protocol. The published request, response and SDK use the actual TS
// contracts. Internal illustrations and unnegotiated drafts have local types.
import type {
  JsonRpcRequest,
  JsonRpcSuccessResponse,
  PluginManifest,
  RpcParams,
  RpcResult,
} from "../../../packages/protocol/schema";

type Send = RpcParams<"thread.prompt">;
type Wait = RpcParams<"workflow.signal">;
type Target = { nodeId: string; worktreeId: string };
type Thread = { nodeId: string; threadId: string };
type Model = { profileId: string; model: string };
type Text = { kind: "text"; text: string };
type Ref = { kind: "reference"; handle: string };
type Edge = { from: string; to: string };
type Branch = Edge & {
  on: "true" | "false" | "missing" | "denied" | "approved" | "succeeded";
};
type Envelope<M, P> = { jsonrpc: "2.0"; id: number; method: M; params: P };
type Widget = {
  path: string;
  documentId: string;
  revision: string;
  widgetId: string;
  filters: Record<string, never>;
};

export type Cases = [
  // C01 — request, response, internal record
  Required<
    JsonRpcRequest<
      "thread.prompt",
      Send &
        Required<
          Pick<
            Send,
            "requestId" | "expectedNodeId" | "expectedWorktreeId" | "mode"
          >
        >
    >
  >,
  JsonRpcSuccessResponse<RpcResult<"thread.prompt">>,
  {
    commandId: string;
    subject: string;
    operation: "thread.prompt";
    target: Target & Thread & { repoId: string };
    inputDigest: string;
    accepted: RpcResult<"thread.prompt">;
    effectId: string;
    completion: "running";
    authorizedAtEpoch: number;
  },
  // C02 — internal queue illustration
  {
    id: string;
    commandId: string;
    revision: number;
    state: "queued";
    queueSeq: number;
    origin: Thread;
    receiver: Model & {
      kind: "delegation";
      delegationId: string;
      attempt: number;
    };
    intent: "queue";
    parts: [
      Text,
      { kind: "file"; handle: string; revision: string },
      Text,
      Ref,
      { kind: "skill"; id: string },
    ];
    policyEpoch: number;
  },
  // C03 — the illustration calls a decision "commandId", wire uses decisionId.
  Required<
    JsonRpcRequest<
      "workflow.signal",
      Required<
        Pick<
          Wait,
          | "runId"
          | "stepId"
          | "attempt"
          | "requestId"
          | "expectedRevision"
          | "approved"
        >
      > & { commandId: NonNullable<Wait["decisionId"]> }
    >
  >,
  // C04, C05 — proposed references and device drafts
  {
    commandId: string;
    source: Thread & { revision: number };
    selection: { mode: "selected"; eventIds: number[]; maxBytes: number };
    destination: Thread & Model & { intentId: string };
    access: "read";
    delivery: "onDemand";
    fallback: "previewSnapshot";
  },
  {
    commandId: string;
    threadId: string;
    draftId: string;
    branch: string;
    baseRevision: number;
    localRevision: number;
    parts: [Text, { kind: "attachmentPending"; id: string }];
  },
  // C06 — actual data-only plugin manifest
  PluginManifest,
  // C07 — rpc1 examples, not exposed host RPCs
  {
    service: { id: "bi.engine"; protocol: "rpc1"; binary: string };
    tools: {
      id: string;
      service: "bi.engine";
      method: string;
      permission: string;
      ui: boolean;
      agent: boolean;
      timeoutSec: number;
    }[];
  },
  Envelope<
    "initialize",
    { version: 1; root: string; dataDir: string; workspace: string }
  >,
  JsonRpcSuccessResponse<{ version: 1 }>,
  // C08, C09 — selections and single tool calls
  { parts: (Text | (Ref & { label: string }))[]; targetHandle: string },
  Envelope<
    "patch",
    {
      thread: string;
      args: { title: string };
      context: {
        workspaceId: string;
        threadId: string;
        values: { "bi.selection": Widget };
      };
    }
  >,
  JsonRpcSuccessResponse<{ resource: string; widget: string; dirty: boolean }>,
  Envelope<
    "query",
    {
      thread: "";
      context: null;
      args: { sql: string; offset: number; limit: number };
    }
  >,
  // C10 — proposed graph, not accepted directly as workflow.upsert
  {
    definitionId: string;
    version: number;
    enabled: false;
    source: "project";
    projectBinding: Target & { repoId: string };
    trigger: {
      kind: "weekly";
      weekday: string;
      localTime: string;
      zone: string;
      missed: "skip";
    };
    capabilities: string[];
    budget: {
      maxRuntimeSec: number;
      maxTurns: number;
      maxConcurrency: 1;
      maxAttempts: 1;
    };
    nodes: ({ stepId: string } & (
      | { kind: "plugin_tool"; tool: string; binding: string }
      | { kind: "local_artifact"; input: string }
      | { kind: "condition"; metric: string; operator: "gt"; threshold: number }
      | { kind: "human_signal"; action: string }
      | ({ kind: "agent_prompt"; mode: "session"; columns: string[] } & Model)
      | { kind: "join"; policy: "selectedBranches" }
    ))[];
    edges: [Edge, Edge, ...Branch[]];
  },
  // C11 — draft preview and apply request, mapped to racing.compose / verify / deliver
  {
    previewId: string;
    revision: number;
    base: string;
    sources: { id: string; revision: number }[];
    selected: string[];
    combination: string;
    target: Target & { revision: string };
    validation: {
      state: "passed";
      combination: string;
      targetRevision: string;
    };
    conflicts: never[];
    recoveryReady: true;
    effects: ["applySelectedDelta"];
  },
  Envelope<
    "delivery.apply",
    {
      commandId: string;
      previewId: string;
      expectedRevision: number;
      expectedTargetRevision: string;
    }
  >,
];
