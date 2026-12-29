import type {
  ApiProfile,
  CreateSwarmParams,
  RacingSnapshot,
  Worktree,
} from "@prism-rover/protocol";
import { validateCreateSwarmDraft, type CreateSwarmMemberDraft } from "./swarmView.logic";

export type Person = CreateSwarmMemberDraft & {
  policy: "auto" | "request_review";
  workspaceMode: "inherit" | "worktree";
  profileRevision?: string;
};
export type TeamDraft = {
  title: string;
  goal: string;
  baseWorktreeId: string;
  coordinator: Person;
  members: Person[];
  turns: string;
  tokens: string;
};
export function isTeamDraft(value: object): value is TeamDraft {
  const v = value as Partial<TeamDraft>;
  return (
    [v.title, v.goal, v.baseWorktreeId, v.turns, v.tokens].every((x) => typeof x === "string") &&
    Array.isArray(v.members) &&
    v.coordinator?.workspaceMode === "inherit" &&
    [v.coordinator, ...v.members].every(
      (p) =>
        !!p &&
        [p.name, p.role, p.provider].every((x) => typeof x === "string") &&
        [p.model, p.instanceId, p.profileId, p.profileRevision, p.brief].every(
          (x) => x === undefined || typeof x === "string",
        ) &&
        (p.workspaceMode === "inherit" || p.workspaceMode === "worktree") &&
        (p.policy === "request_review" || p.policy === "auto"),
    )
  );
}

export function worker(person: Person, members: Person[], isolated: boolean, zh: boolean): Person {
  let n = members.length + 1;
  const names = [person, ...members].map((p) => p.name.trim());
  while (names.includes("worker-" + n)) n++;
  return {
    ...person,
    name: "worker-" + n,
    role: zh ? "执行成员" : "Implementer",
    brief: "",
    workspaceMode: isolated ? "worktree" : "inherit",
  };
}

export function teamIssue(
  draft: TeamDraft,
  tree: Worktree | undefined,
  providers: readonly string[],
  profiles: readonly Pick<ApiProfile, "id" | "updatedAt">[],
  zh: boolean,
) {
  const checked = validateCreateSwarmDraft(
    { ...draft, maxTurns: Number(draft.turns), maxTokens: Number(draft.tokens) },
    zh,
  );
  if (checked.errors.length) return checked.errors[0];
  if (!tree || tree.id !== draft.baseWorktreeId || tree.status !== "ready")
    return zh ? "请选择可用的工作区" : "Choose a ready checkout.";
  for (const p of [draft.coordinator, ...draft.members]) {
    const at = "@" + p.name + " · ";
    if (!providers.includes(p.provider))
      return at + (zh ? "助手不可用，请重新选择" : "Choose an available assistant.");
    if (
      p.provider === "api" &&
      (!p.profileRevision ||
        !profiles.some((a) => a.id === p.profileId && a.updatedAt === p.profileRevision))
    )
      return (
        at +
        (zh
          ? "模型配置已变更，请重新选择"
          : "Profile unavailable or changed. Choose the model again.")
      );
    if (p.workspaceMode === "worktree" && tree.kind === "folder")
      return (
        at +
        (zh
          ? "此目录无法建立 Git 工作树，请选择共享工作区"
          : "This folder requires shared access or a different checkout.")
      );
  }
  if (1 + draft.members.filter((m) => m.brief?.trim()).length > Number(draft.turns))
    return zh ? "轮次不足以完成首次分派" : "Increase the turn budget for the first dispatch.";
}

// Serialize only supported fields. The caller cannot promote local draft data
// to a permission or change the checkout represented by the approved preview.
export function prepareSwarm(
  d: TeamDraft,
  tree: Worktree,
  origin: RacingSnapshot,
  paths: readonly string[],
): CreateSwarmParams | undefined {
  const isolated = d.members.some((m) => m.workspaceMode === "worktree");
  if (
    !origin.stamp ||
    d.baseWorktreeId !== tree.id ||
    tree.status !== "ready" ||
    origin.sourceId !== tree.id ||
    (isolated &&
      (!origin.head ||
        new Set(paths).size !== paths.length ||
        paths.some((p) => !origin.paths.some((x) => x.path === p))))
  )
    return;
  const info = (p: Person) => ({
    name: p.name.trim(),
    role: p.role.trim(),
    provider: p.provider,
    model: p.model || undefined,
    profileId: p.provider === "api" ? p.profileId : undefined,
    profileRevision: p.provider === "api" ? p.profileRevision : undefined,
    instanceId: p.instanceId || undefined,
    policy: p.policy === "auto" ? "auto" : "request_review",
  });
  return {
    repoId: tree.repoId,
    baseWorktreeId: tree.id,
    title: d.title.trim(),
    goal: d.goal.trim(),
    startCoordinator: true,
    maxTurns: Number(d.turns),
    maxTokens: Number(d.tokens),
    snapshotStamp: origin.stamp,
    includePaths: isolated ? [...paths] : [],
    coordinator: info(d.coordinator),
    members: d.members.map((m) => ({
      ...info(m),
      workspaceMode: m.workspaceMode,
      brief: m.brief?.trim() || undefined,
    })),
  };
}
