import type {
  AutomationTrigger as Trigger,
  BotConfig,
  Thread,
  Worktree,
} from "@prism-rover/protocol";

export type SourceKind = Trigger["kind"];
export type Execution = NonNullable<Trigger["mode"]> | "bot";
export type Receiver = Pick<
  Trigger,
  "provider" | "instanceId" | "profileId" | "model" | "reasoningEffort"
>;
export const sourceLabels: Record<SourceKind, [string, string]> = {
  cron: ["定时 · UTC", "Schedule · UTC"],
  file_watch: ["文件内容变化", "File changes"],
  git_hook: ["Git 提交变化", "Git commit changes"],
  webhook: ["本机 Webhook", "Local webhook"],
  ci_failure: ["GitHub 检查失败", "Failed GitHub check"],
  pr_review: ["GitHub 审查评论", "GitHub review comment"],
  linear_issue: ["Linear 新问题", "New Linear issue"],
};

export function isBotRule(t: Trigger, id: string) {
  return (
    t.ownerId === id ||
    t.ownerId === "bot:" + id ||
    t.roleId === id ||
    t.roleId === "bot:" + id
  );
}

export function choicesFor(
  scope: { repoId?: string; worktreeId?: string },
  sessions: Thread[],
) {
  return sessions.filter(
    (s) =>
      s.repoId === scope.repoId &&
      s.worktreeId === scope.worktreeId &&
      !!s.repoId &&
      s.lifecycle !== "archived" &&
      s.lifecycle !== "trashed" &&
      !s.sideChatParentId &&
      !["delegate:", "consult:", "bot:"].some((k) => s.roleId?.startsWith(k)) &&
      s.provider !== "agy" &&
      (s.provider !== "api" || !!s.profileId),
  );
}

export function defaultSpec(kind: SourceKind) {
  switch (kind) {
    case "cron":
      return "0 9 * * 1-5";
    case "git_hook":
      return "HEAD";
    case "webhook":
      return "local";
    default:
      return "";
  }
}
export const modes: Record<Execution, [string, string]> = {
  session: ["独立会话", "New session"],
  reuse: ["已有会话", "Existing session"],
  tree: ["独立工作树", "New worktree"],
  bot: ["Bot 会话", "Bot conversation"],
};

function receiver(t: Receiver): Receiver {
  return {
    provider: t.provider,
    instanceId: t.instanceId || undefined,
    model: t.model || undefined,
    profileId: t.profileId || undefined,
    reasoningEffort: t.reasoningEffort || undefined,
  };
}

export function targetFields(
  mode: Execution,
  model: Receiver,
  tree?: Worktree,
  session?: Thread,
  bot?: BotConfig,
): Partial<Trigger> | undefined {
  if (mode === "bot") {
    // A bot owns its runtime. Its profile must never be replaced by a
    // project or composer default still selected in another pane.
    if (!bot?.enabled || bot.provider === "agy") return;
    return {
      ownerId: "bot:" + bot.id,
      repoId: bot.repoId,
      mode: "reuse",
      provider: "",
    };
  }
  if (
    !tree ||
    tree.status !== "ready" ||
    (tree.targetId && tree.targetId !== "local")
  )
    return;
  const scope = {
    repoId: tree.repoId,
    ownerId: tree.repoId,
    worktreeId: tree.id,
    mode,
  };
  if (mode === "reuse") {
    if (!session || !choicesFor(scope, [session]).length) return;
    return { ...scope, threadId: session.id, ...receiver(session) };
  }
  if (mode === "tree" && (tree.kind === "folder" || !tree.branch)) return;
  if (
    !model.provider ||
    model.provider === "agy" ||
    (model.provider === "api" && !model.profileId)
  )
    return;
  return { ...scope, ...receiver(model) };
}

export function displayTriggerTime(utc: number, locale: string) {
  return new Date(utc * 1000).toLocaleString(
    locale === "zh" ? "zh-CN" : "en-US",
    {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    },
  );
}

/** A code sample may live in shell history. Ask for the key at run time
 * instead of ever including it in a sample, clipboard or child argv. */
export function webhookExample(url: string, header: string) {
  if (
    !/^http:\/\/127\.0\.0\.1:\d{1,5}\/api\/v1\/webhooks\/[\w-]+$/.test(url) ||
    !/^[a-zA-Z0-9-]+$/.test(header)
  )
    return;
  return [
    'BODY=\'{"event":"ping","id":"\'"$(python3 -c \'import uuid;print(uuid.uuid4())\')"\'"}\'',
    'SIG=$(python3 -c \'import getpass,hmac,sys; print(hmac.digest(getpass.getpass("Webhook secret: ").encode(), sys.argv[1].encode(), "sha256").hex())\' "$BODY") &&',
    "curl --noproxy '*' -fsS -X POST '" +
      url +
      "' -H 'Content-Type: application/json' -H \"" +
      header +
      ': sha256=$SIG" --data-binary "$BODY"',
  ].join("\n");
}

export interface TriggerDraft {
  initial?:Pick<Trigger,"id"|"revision"|"createdAt"|"maxBudgetUsd">;
  mode: Execution;
  botId:string;
  treeId:string;
  repoId:string;
  threadId:string;
  runtime:Receiver;
  kind:SourceKind;
  spec:string;
  missed:NonNullable<Trigger["missedPolicy"]>;
  name:string;
  prompt:string;
}

export function acceptsTrigger(value:object):value is TriggerDraft {
  const v=value as Partial<TriggerDraft>;
  return typeof v.kind==="string" && Object.hasOwn(sourceLabels, v.kind) &&
    ["session","bot","tree","reuse"].includes(v.mode??"") &&
    [v.botId,v.treeId,v.repoId,v.threadId,v.spec,v.name,v.prompt,v.runtime?.provider].every(x=>typeof x==="string") &&
    (v.missed==="skip"||v.missed==="catchup_latest") &&
    [v.runtime?.instanceId,v.runtime?.model,v.runtime?.profileId,v.runtime?.reasoningEffort].every(x=>x===undefined||typeof x==="string") &&
    (!v.initial || (typeof v.initial.id==="string" && !!v.initial.id && typeof v.initial.revision==="string" &&
      !!v.initial.revision && typeof v.initial.createdAt==="string" &&
      (v.initial.maxBudgetUsd==null||typeof v.initial.maxBudgetUsd==="string")));
}
export const triggerDraftName=(v:TriggerDraft)=>v.name.trim();
