import type {
  NeedsYouItem,
  PermissionRequest,
  QuestionItem,
  QuestionRequest,
  Thread,
} from "@prism-rover/protocol";

export type UnifiedNeedsYouItem =
  | {
      id: string;
      kind: "permission";
      threadId: string;
      title: string;
      detail: string;
      createdAt: string;
      permission: PermissionRequest;
    }
  | {
      id: string;
      kind: "question";
      threadId: string;
      title: string;
      detail: string;
      createdAt: string;
      question: QuestionRequest;
    }
  | {
      id: string;
      kind: "alert";
      alertKind: "quota_429" | "verification_failed" | "blocked";
      threadId: string;
      title: string;
      detail: string;
      createdAt: string;
      item?: NeedsYouItem;
    };

export function collectUnifiedNeedsYou(params: {
  permissions: readonly PermissionRequest[];
  questions: readonly QuestionRequest[];
  needsYou: readonly NeedsYouItem[];
  threads: readonly Thread[];
}): UnifiedNeedsYouItem[] {
  const out: UnifiedNeedsYouItem[] = [];
  const coveredThreadIds = new Set<string>();
  const seenIds = new Set<string>();

  for (const p of params.permissions) {
    if (p.status !== "pending" || !p.id || !p.threadId || seenIds.has("permission/" + p.id)) continue;
    seenIds.add("permission/" + p.id);
    coveredThreadIds.add(p.threadId);
    out.push({
      id: p.id,
      kind: "permission",
      threadId: p.threadId,
      title: p.title || p.command || p.filePath || "Approval required",
      detail: p.command || p.filePath || p.description || "",
      createdAt: p.createdAt ?? "",
      permission: p,
    });
  }

  for (const q of params.questions) {
    if (q.status !== "pending" || !q.id || !q.threadId || seenIds.has("question/" + q.id)) continue;
    seenIds.add("question/" + q.id);
    coveredThreadIds.add(q.threadId);
    out.push({
      id: q.id,
      kind: "question",
      threadId: q.threadId,
      title: q.title || q.questions[0]?.prompt || "Agent has a question",
      detail: q.questions[0]?.prompt || "",
      createdAt: q.createdAt ?? "",
      question: q,
    });
  }

  for (const item of params.needsYou) {
    if (item.kind !== "quota_429" && item.kind !== "verification_failed") {
      continue;
    }
    if (seenIds.has(item.id)) continue;
    if (item.kind === "quota_429" && coveredThreadIds.has(item.threadId)) {
      continue;
    }
    seenIds.add(item.id);
    coveredThreadIds.add(item.threadId);
    out.push({
      id: item.id,
      kind: "alert",
      alertKind: item.kind,
      threadId: item.threadId,
      title: item.title,
      detail: item.detail,
      createdAt: item.createdAt ?? "",
      item,
    });
  }

  // Fallback: catch any thread marked `blocked` even before `needsYou.list` resolves.
  for (const th of params.threads) {
    if (th.status !== "blocked" || coveredThreadIds.has(th.id)) continue;
    const id = `blk_${th.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({
      id,
      kind: "alert",
      alertKind: "blocked",
      threadId: th.id,
      title: th.title,
      detail: th.provider,
      createdAt: th.updatedAt ?? "",
    });
  }

  out.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  return out;
}

/** A copied conversation can have a parent without being a delegated worker. */
export function isDelegatedThread(thread: Pick<Thread, "roleId" | "parentThreadId">) {
  const [kind, owner] = (thread.roleId ?? "").split(":", 2);
  return !!owner && owner === thread.parentThreadId && (kind === "delegate" || kind === "consult");
}

// Build the lookup once for the entire inbox, including nested agents.
export function ownerLookup(threads: readonly Thread[], includeSideChats=true) {
  const byId = new Map(threads.map(t => [t.id, t]));
  return (threadId: string): string => {
    const seen = new Set<string>();
    let current = byId.get(threadId);
    while (current && (isDelegatedThread(current) ||
        (includeSideChats && current.sideChatParentId && current.parentThreadId===current.sideChatParentId))) {
      if (seen.has(current.id)) return threadId;
      seen.add(current.id);
      const parent = byId.get(current.parentThreadId!);
      if (!parent || (parent.repoId !== current.repoId && parent.id !== "rover_main")) return threadId;
      if(current.sideChatParentId && current.worktreeId!==parent.worktreeId)return threadId;
      current = parent;
    }
    return current?.id ?? threadId;
  };
}

export function decisionOwner(threadId: string, threads: readonly Thread[]): string {
  return ownerLookup(threads)(threadId);
}

export function requestIdentity(host: string | null, item: UnifiedNeedsYouItem) {
  return JSON.stringify([host, item.kind, item.threadId, item.id, item.createdAt]);
}

export function chooseDecision<T extends { key: string }>(items: readonly T[], key?: string) {
  return items.find(x => x.key === key) ?? items[0];
}

export type AnswerDraft = {
  picks: Record<string, string[]>;
  custom: Record<string, string>;
  selections?: Record<string, [number, number, "forward" | "backward" | "none"]>;
  denying: boolean;
  reason: string;
};

export function pickAnswer(draft: AnswerDraft, q: QuestionItem, value: string): AnswerDraft {
  const selected = Object.hasOwn(draft.picks, q.id) ? draft.picks[q.id] : [];
  const picks = q.multiSelect
    ? selected.includes(value) ? selected.filter(v => v !== value) : [...selected, value]
    : [value];
  return {
    ...draft,
    picks: { ...draft.picks, [q.id]: picks },
    custom: q.multiSelect ? draft.custom : { ...draft.custom, [q.id]: "" },
  };
}

export function writeAnswer(draft: AnswerDraft, q: QuestionItem, text: string): AnswerDraft {
  return {
    ...draft,
    custom: { ...draft.custom, [q.id]: text },
    picks: q.multiSelect || !text.trim() ? draft.picks : { ...draft.picks, [q.id]: [] },
  };
}

export function answerPayload(request: QuestionRequest, draft: AnswerDraft) {
  const answers: Record<string, string[]> = Object.create(null);
  if (request.questions.length === 0) return null;
  for (const q of request.questions) {
    if (!q.id || Object.hasOwn(answers, q.id)) return null;
    const selected = Object.hasOwn(draft.picks, q.id)
      ? draft.picks[q.id].filter(v => q.options.some(o => o.label === v)) : [];
    const text = (q.allowCustom !== false || !q.options.length) && Object.hasOwn(draft.custom, q.id)
      ? draft.custom[q.id].trim() : "";
    const values = text ? (q.multiSelect ? [...new Set([...selected, text])] : [text]) : selected;
    if (!values.length) return null;
    answers[q.id] = values;
  }
  return answers;
}
