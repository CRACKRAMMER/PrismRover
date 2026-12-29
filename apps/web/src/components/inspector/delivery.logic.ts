import type {
  RacingComparison,
  RacingCandidate,
  RacingHunk,
  RacingSelection,
  RacingComposition,
  RacingSnapshot,
  RacingRecovery,
} from "@prism-rover/protocol";
type Candidate = RacingComparison["results"][number];

/** Replayed scores are historical until a live comparison confirms the exact check. */
export function currentScore(
  candidate: Pick<RacingCandidate, "judgeScore" | "judgeReportId">,
  compared: Candidate | undefined,
): number | null {
  const score = candidate.judgeScore;
  if (
    typeof score !== "number" ||
    !Number.isFinite(score) ||
    score < 0 ||
    score > 100
  )
    return null;
  return compared?.verification === true &&
    !compared.verificationStale &&
    !compared.skipped &&
    compared.hunks.length > 0 &&
    candidate.judgeReportId &&
    candidate.judgeReportId === compared.verificationReportId
    ? score
    : null;
}

/** The leader compares the entire verified set. A previously losing candidate
 * can invalidate the ranking even when the winner has not changed. */
export function rankingCurrent(
  candidates: ReadonlyArray<
    Pick<RacingCandidate, "worktreeId" | "judgeScore" | "judgeReportId">
  >,
  comparison: RacingComparison | undefined,
): boolean {
  if (!comparison || !candidates.length || comparison.unavailable.length)
    return false;
  return candidates.every((candidate) => {
    const result = comparison.results.find(
      (r) => r.worktreeId === candidate.worktreeId,
    );
    if (!result || result.verificationStale) return false;
    if (candidate.judgeScore != null)
      return currentScore(candidate, result) != null;
    return (
      result.verification !== true || result.skipped > 0 || !result.hunks.length
    );
  });
}

export function recommendedFiles(snapshot: RacingSnapshot): string[] {
  return snapshot.paths.filter((p) => p.tracked).map((p) => p.path);
}

export function toggleIds(
  selected: readonly string[],
  ids: readonly string[],
): string[] {
  const next = new Set(selected);
  const remove = ids.every((id) => next.has(id));
  for (const id of ids)
    if (remove) next.delete(id);
    else next.add(id);
  return Array.from(next);
}

export function groupsByFile(hunks: RacingHunk[]) {
  const groups = new Map<string, RacingHunk[]>();
  for (const h of hunks) {
    const current = groups.get(h.path);
    if (current) current.push(h);
    else groups.set(h.path, [h]);
  }
  return Array.from(groups);
}

export function fullSelection(candidate: Candidate) {
  return candidate.verification === false ||
    candidate.verificationStale ||
    candidate.skipped > 0
    ? []
    : candidate.hunks.map((h) => h.id);
}

export function chooseHunks(
  id: string,
  targetId: string,
  comparison: RacingComparison,
  selection: string[],
): RacingSelection | null {
  if (
    !id ||
    !targetId ||
    !selection.length ||
    comparison.results.some((r) => r.worktreeId === targetId) ||
    comparison.unavailable.includes(targetId)
  )
    return null;
  const set = new Set(selection);
  const choices = comparison.results
    .filter((c) => c.verification !== false && !c.verificationStale)
    .map((c) => ({
      worktreeId: c.worktreeId,
      hunks: c.hunks.filter((h) => set.has(h.id)).map((h) => h.id),
    }))
    .filter((c) => c.hunks.length);
  if (
    choices.reduce((total, x) => total + x.hunks.length, 0) !==
      selection.length ||
    set.size !== selection.length
  )
    return null;
  return { sessionId: id, targetId, choices };
}

export function canApply(plan: RacingComposition, request: RacingSelection) {
  return (
    !!plan.revision &&
    !!plan.previewId &&
    ["passed", "structural"].includes(plan.validation.status) &&
    !!plan.hunks.length &&
    !plan.conflicts.length &&
    request.targetId === plan.targetId
  );
}

export function recoveryReason(
  blocked: NonNullable<RacingRecovery["blocked"]>,
  zh: boolean,
) {
  const messages: Record<typeof blocked, [string, string]> = {
    legacy: [
      "旧回执缺少工作区信息，请手动核对文件。",
      "This older receipt cannot identify the checkout. Review files manually.",
    ],
    checkout: [
      "工作区或分支已切换。请切回原工作区和分支后刷新。",
      "Checkout or branch changed. Return to the original checkout and branch, then refresh.",
    ],
    index: [
      "暂存区已变化，请先核对暂存内容。",
      "The index changed. Review staged changes first.",
    ],
    head: [
      "当前提交已变化，请先核对提交历史。",
      "The commit changed. Review commit history first.",
    ],
    protected: [
      "文件已受保护，请手动核对。",
      "These files are now protected. Review them manually.",
    ],
    unavailable: [
      "无法核对目标工作区，请检查目录后刷新。",
      "Cannot verify the target checkout. Check the directory and refresh.",
    ],
  };
  return (messages[blocked] ?? messages.unavailable)[zh ? 0 : 1];
}
