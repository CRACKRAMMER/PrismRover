import type { PolicyRules } from "@prism-rover/protocol";

export function policyDraft(rules: PolicyRules) {
  return {
    allow: rules.allowCommands.join("\n"),
    deny: rules.denyCommands.join("\n"),
    protected: rules.protectedPaths.join("\n"),
    scan: rules.secretScanEnabled,
    desktop: !!rules.computerUseEnabled,
    fixes: String(rules.maxAutoFixRetries),
    budget: String(rules.dailyBudgetUsd),
    pause: !!rules.pauseOnBudgetExceeded,
    compaction: rules.compactionProfileId ?? "",
    judge: rules.judgeProfileId ?? "",
  };
}
export type PolicyDraft = ReturnType<typeof policyDraft>;
const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

export function policyPatch(base: PolicyRules, form: PolicyDraft) {
  const value = Number(form.budget);
  const valid =
    form.budget.trim() !== "" && Number.isFinite(value) && value >= 0 && /^[0-3]$/.test(form.fixes);
  // Keep other settings (utility model, future extensions) out of this patch.
  const rules: PolicyRules = {
    revision: base.revision,
    allowCommands: lines(form.allow),
    denyCommands: lines(form.deny),
    protectedPaths: lines(form.protected),
    secretScanEnabled: form.scan,
    computerUseEnabled: form.desktop,
    maxAutoFixRetries: Number(form.fixes),
    dailyBudgetUsd: value,
    pauseOnBudgetExceeded: form.pause,
    compactionProfileId: form.compaction,
    judgeProfileId: form.judge,
  };
  // Adding an allow rule or dropping a restriction may widen access. Keep
  // the warning tied to the exact edit even if an expansion looks harmless.
  const weaker =
    rules.allowCommands.some((c) => !base.allowCommands.includes(c)) ||
    base.denyCommands.some((c) => !rules.denyCommands.includes(c)) ||
    base.protectedPaths.some((c) => !rules.protectedPaths.includes(c)) ||
    (base.secretScanEnabled && !form.scan) ||
    (form.desktop && !base.computerUseEnabled);
  const changesLimit =
    !!base.pauseOnBudgetExceeded &&
    base.dailyBudgetUsd > 0 &&
    (!form.pause || value === 0 || value > base.dailyBudgetUsd);
  const changedDestinations = [
    form.compaction && form.compaction !== base.compactionProfileId ? form.compaction : "",
    form.judge && form.judge !== base.judgeProfileId ? form.judge : "",
  ].filter(Boolean);
  return {
    valid,
    rules,
    weaker,
    changesLimit,
    changedDestinations: [...new Set(changedDestinations)],
  };
}
