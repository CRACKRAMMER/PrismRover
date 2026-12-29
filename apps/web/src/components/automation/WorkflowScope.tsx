import type { scopeRecipient } from "./workflowInbox.logic";
import type { WorkflowReview } from "@prism-rover/protocol";

export function WorkflowScope({
  detail,
  recipient,
  zh,
  prompt,
}: {
  recipient: ReturnType<typeof scopeRecipient>;
  detail: WorkflowReview | undefined | "invalid";
  zh: boolean;
  prompt: string;
}) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  if (detail === "invalid")
    return (
      <p role="alert" className="flow-error">
        {t(
          "无法核对这次请求的发送范围，请刷新后重试。",
          "Could not verify the scope of this request. Refresh to check again.",
        )}
      </p>
    );
  if (!detail) return <strong className="flow-question">{prompt}</strong>;
  const d = detail;
  return (
    <div className="flow-question flow-scope" data-review-scope={d.kind}>
      <strong>{d.label}</strong>
      {d.kind === "model" ? (
        <>
          <dl>
            <dt>{t("接收方", "Recipient")}</dt>
            <dd>
              <bdi title={d.profileId}>
                {recipient?.name ?? d.profileId} / {d.model}
              </bdi>
              {recipient?.blocked && (
                <p role="alert" className="flow-error">
                  {t(
                    "接收方配置已变更或无法核对，请在主机重新确认。",
                    "Recipient changed or unavailable. Review the profile on the host.",
                  )}
                </p>
              )}
            </dd>
            <dt>{t("渠道", "Channel")}</dt>
            <dd>
              <bdi>{d.fields.channel}</bdi>
            </dd>
            <dt>{t("本期合计", "Current total")}</dt>
            <dd>{d.fields.sales}</dd>
            <dt>{t("指令", "Instructions")}</dt>
            <dd>
              <bdi>{d.prompt}</bdi>
            </dd>
          </dl>
          <small>
            {t(
              "仅本次发送上述指令和两项汇总值。原始数据行和审批备注不会发送。",
              "One request with these instructions and two values. No source rows or review notes.",
            )}
          </small>
        </>
      ) : (
        <>
          <p>
            {t(
              "导出整张看板，可能包含敏感数据。",
              "Whole board export may include sensitive data.",
            )}
          </p>
          <dl>
            <dt>{t("看板", "Board")}</dt>
            <dd>
              <bdi>{d.path}</bdi>
            </dd>
            <dt>{t("版本", "Revision")}</dt>
            <dd>
              <bdi>{d.revision}</bdi>
            </dd>
            <dt>{t("新建文件", "New file")}</dt>
            <dd>
              <bdi>{d.filename}</bdi>
            </dd>
          </dl>
        </>
      )}
    </div>
  );
}
