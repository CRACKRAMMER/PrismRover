import { Plus, X } from "lucide-react";
import { Action, Field } from "../ui/Controls";
import type { McpField, McpServerDraft } from "./skillsMcpHub.logic";

export function McpFields({
  zh,
  draft,
  change,
  disabled,
}: {
  zh: boolean;
  draft: McpServerDraft;
  change: (patch: Partial<McpServerDraft>) => void;
  disabled: boolean;
}) {
  const t = (a: string, b: string) => (zh ? a : b);
  const stdio = draft.transport === "stdio";
  return (
    <div className="hub-fields">
      {(["fields", "secrets"] as const).map((type) => {
        const secret = type === "secrets";
        const rows = draft[type] ?? [];
        const testId = secret ? "secret" : stdio ? "env" : "header";
        const add = secret
          ? t("添加密钥", "Add secret")
          : stdio
            ? t("添加变量", "Add variable")
            : t("添加请求头", "Add header");
        const label = secret
          ? t("只写密钥", "Write-only secrets")
          : stdio
            ? t("环境变量", "Environment variables")
            : t("请求头", "Headers");
        const set = (items: McpField[]) => change({ [type]: items });
        const update = (i: number, patch: Partial<McpField>) =>
          set(rows.map((row, j) => (j === i ? { ...row, ...patch } : row)));
        return (
          <fieldset key={type} disabled={disabled}>
            <legend>{label}</legend>
            {secret && (
              <p className="wb-note">
                {stdio
                  ? t(
                      "仅存放在主机，启动此服务时传入。",
                      "Stored only on this host and passed to this service when started.",
                    )
                  : t(
                      "直接填写 Authorization 等机密请求头，或在上方使用 ${KEY} 引用。",
                      "Set Authorization directly or reference a secret as ${KEY} in a header above.",
                    )}
              </p>
            )}
            {rows.map(({ key, value }, i) => (
              <div className="hub-key-row" key={i}>
                <Field
                  aria-label={label + t("名称 ", " name ") + (i + 1)}
                  data-testid={"mcp-" + testId + "-name-" + i}
                  value={key}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    stdio
                      ? secret
                        ? "API_TOKEN"
                        : "LOG_LEVEL"
                      : secret
                        ? "Authorization"
                        : "X-Org"
                  }
                  onChange={(e) => update(i, { key: e.target.value })}
                />
                <Field
                  aria-label={label + t("值 ", " value ") + (i + 1)}
                  data-testid={"mcp-" + testId + "-value-" + i}
                  value={value}
                  autoCapitalize="none"
                  spellCheck={false}
                  autoComplete={secret ? "new-password" : "off"}
                  type={secret ? "password" : "text"}
                  placeholder={secret ? "••••••••" : t("值", "Value")}
                  onChange={(e) => update(i, { value: e.target.value })}
                />
                <Action
                  type="button"
                  aria-label={t("删除", "Remove ") + label + " " + (i + 1)}
                  onClick={() => set(rows.filter((_, j) => j !== i))}
                >
                  <X size={14} />
                </Action>
              </div>
            ))}
            <Action
              type="button"
              className="wb-secondary"
              data-testid={"mcp-add-" + testId}
              onClick={() => set([...rows, { key: "", value: "" }])}
            >
              <Plus size={14} />
              {add}
            </Action>
          </fieldset>
        );
      })}
    </div>
  );
}
