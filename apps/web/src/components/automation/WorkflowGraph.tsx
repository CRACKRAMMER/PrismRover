import { useEffect, useRef, useState } from "react";
import type { WorkflowPreviewEntry } from "@prism-rover/protocol";
import { CircleCheck, Eye, LayoutPanelTop, List, Route, X } from "lucide-react";
import { Action, Field } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { chartLayout, intent, previewLabels, validAmount } from "./graph.logic";
import { stepNames, type Step } from "./workflow.logic";

type Sample = { baseline: number | null; current: number | null };
export function WorkflowGraph({
  steps,
  zh,
  active,
  select,
  canvas,
  change,
  issue,
  busy,
}: {
  steps: Step[];
  zh: boolean;
  active: string;
  select: (id: string) => void;
  canvas: boolean;
  change: (show: boolean) => void;
  issue?: string;
  busy: boolean;
}) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [preview, setPreview] = useState<{
    stamp: string;
    plan?: WorkflowPreviewEntry[];
    error?: string;
  }>();
  const transport = useStore((s) => s.transport);
  const host = useStore((s) => s.activeNodeId);
  const profiles = useStore((s) => s.apiProfiles);
  const [samples, setSamples] = useState<Record<string, Sample>>({});
  const [running, wait] = useState(false);
  const seq = useRef(0);
  const stamp = JSON.stringify([
    steps,
    host,
    samples,
    profiles.map((p) => [p.id, p.updatedAt]),
  ]);
  const target = useRef<HTMLDivElement>(null);
  const { width, height, positions, edges } = chartLayout(steps);
  const view = preview?.stamp === stamp ? preview : undefined;
  const data = steps.filter((s) => s.flow?.action?.type === "biRead");
  const sample = (id: string): Sample =>
    Object.hasOwn(samples, id) ? samples[id] : { baseline: 100, current: 88 };
  const invalidSample = data.some((s) => {
    const pair = sample(s.id);
    return !validAmount(pair.baseline) || !validAmount(pair.current);
  });
  useEffect(() => {
    wait(false);
    return () => {
      seq.current++;
    };
  }, [stamp, transport]);
  useEffect(() => {
    const b = target.current;
    const node = b?.querySelector<HTMLElement>('button[aria-pressed="true"]');
    if (!b || !node) return;
    const r = node.offsetTop;
    if (r < b.scrollTop || r + node.offsetHeight > b.scrollTop + b.clientHeight)
      b.scrollTop = Math.max(0, r - b.clientHeight / 3);
    b.scrollLeft = Math.max(
      0,
      node.offsetLeft + node.offsetWidth / 2 - b.clientWidth / 2,
    );
  }, [canvas, active, width]);
  async function previewNow() {
    if (issue || running || invalidSample) return;
    const id = ++seq.current;
    wait(true);
    try {
      const chosen = Object.fromEntries(data.map((s) => [s.id, sample(s.id)]));
      const { plan } = await transport.call(
        "workflow.preview",
        { steps, samples: chosen },
        { nodeId: host ?? undefined },
      );
      if (id === seq.current) setPreview({ stamp, plan });
    } catch (e) {
      if (id === seq.current)
        setPreview({
          stamp,
          error:
            e instanceof Error
              ? e.message
              : t("无法预览", "Preview unavailable"),
        });
    } finally {
      if (id === seq.current) wait(false);
    }
  }
  return (
    <>
      <div className="flow-line graph-toggle">
        <div className="graph-switch">
          <button
            type="button"
            aria-pressed={!canvas}
            onClick={() => change(false)}
          >
            <List />
            {t("列表", "List")}
          </button>
          <button
            type="button"
            aria-pressed={canvas}
            onClick={() => change(true)}
          >
            <LayoutPanelTop />
            {t("画布", "Canvas")}
          </button>
        </div>
        <span className="flow-spacer" />
        <Action
          size="small"
          variant="outlined"
          disabled={busy || running || !!issue || invalidSample}
          onClick={() => void previewNow()}
        >
          <Eye size={15} />
          {running
            ? t("正在检查…", "Checking…")
            : t("预览路径", "Preview path")}
        </Action>
      </div>
      {data.length > 0 && (
        <details className="graph-samples">
          <summary>
            {t(
              "预览样例 · 不读取真实看板",
              "Preview samples · no board access",
            )}
          </summary>
          {data.map((s) => (
            <div key={s.id}>
              <strong>{s.title}</strong>
              <div className="flow-fields">
                {(["baseline", "current"] as const).map((k) => (
                  <label key={k}>
                    {k === "baseline"
                      ? t("样例上期", "Sample baseline")
                      : t("样例本期", "Sample current")}
                    <Field
                      type="number"
                      step="1"
                      value={sample(s.id)[k] ?? ""}
                      aria-invalid={!validAmount(sample(s.id)[k])}
                      onChange={(e) =>
                        setSamples({
                          ...samples,
                          [s.id]: {
                            ...sample(s.id),
                            [k]: e.target.value ? Number(e.target.value) : null,
                          },
                        })
                      }
                    />
                  </label>
                ))}
              </div>
            </div>
          ))}
        </details>
      )}
      {invalidSample && (
        <p className="flow-error" role="status">
          {t(
            "预览样例须为绝对值不超过 10¹² 的整数，可留空",
            "Use whole sample amounts within ±10¹² or leave blank",
          )}
        </p>
      )}
      <div className="graph-duo" data-split={canvas && !!view?.plan}>
        {canvas && (
          <div
            ref={target}
            className="graph-scroll"
            aria-label={t("步骤关系", "Step connections")}
          >
            <div className="graph-map" style={{ width, height }}>
              <svg width={width} height={height} fill="none" aria-hidden="true">
                {edges.map(({ start, end, path }, i) => (
                  <path
                    key={i}
                    d={path}
                    data-active={end === active || start === active}
                    data-skip={view?.plan?.some(
                      (item) =>
                        item.status === "skipped" &&
                        (item.id === end || item.id === start),
                    )}
                  />
                ))}
              </svg>
              {steps.map((s, i) => {
                const pos = positions[i],
                  item = view?.plan?.[i],
                  when = s.flow?.when;
                return (
                  <button
                    type="button"
                    key={s.id}
                    style={{ left: pos.x, top: pos.y }}
                    aria-pressed={active === s.id}
                    data-state={item?.status}
                    aria-label={
                      t("编辑步骤", "Edit step") +
                      " " +
                      (i + 1) +
                      " · " +
                      s.title
                    }
                    onClick={() => select(s.id)}
                  >
                    <span>
                      <strong>{i + 1}</strong>
                      {stepNames[s.kind]?.[Number(zh)] ?? s.kind}
                    </span>
                    <b title={s.title}>{s.title}</b>
                    {item ? (
                      item.status === "review" ? (
                        <small>{t("等待", "Wait")}</small>
                      ) : item.status === "local" ? (
                        <small>
                          {s.kind === "condition" ? intent(s, item, zh) : ""}
                        </small>
                      ) : (
                        <small>{previewLabels[item.status][Number(zh)]}</small>
                      )
                    ) : (
                      when && (
                        <small>
                          {when.outcome === "true"
                            ? t("满足", "Yes")
                            : when.outcome === "false"
                              ? t("不满足", "No")
                              : t("缺数", "Missing")}
                        </small>
                      )
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {view?.error && (
          <p className="flow-error" role="alert">
            {view.error}
          </p>
        )}
        {view?.plan && (
          <div
            className="graph-results"
            aria-label={t("预览结果", "Preview results")}
          >
            <div className="flow-line">
              <Route size={15} />
              <strong>{t("仅预览路径", "Path preview")}</strong>
              <span className="flow-spacer" />
              <button
                type="button"
                onClick={() => setPreview(undefined)}
                aria-label={t("关闭预览", "Close preview")}
              >
                <X size={14} />
              </button>
            </div>
            <small>
              {t(
                "假设通过审批。未调用模型、执行命令或修改文件。",
                "Assumes approval. No model calls, commands or file changes.",
              )}
            </small>
            <ol>
              {view.plan.map((item, i) => (
                <li key={item.id} data-state={item.status}>
                  <span>
                    {item.status === "skipped" ? (
                      "–"
                    ) : (
                      <CircleCheck size={14} />
                    )}
                  </span>
                  <div>
                    <strong>{steps[i]?.title}</strong>
                    <small>{intent(steps[i], item, zh)}</small>
                    {item.status === "model" && steps[i] && (
                      <div className="graph-disclosure">
                        <small>
                          {t("接收方", "Recipient")} ·{" "}
                          {[
                            steps[i].provider,
                            profiles.find((p) => p.id === steps[i].profileId)
                              ?.name ?? steps[i].profileId,
                            steps[i].instanceId,
                          ]
                            .filter(Boolean)
                            .join(" / ")}
                        </small>
                        <details>
                          <summary>
                            {t("查看发送的指令", "Review instructions")}
                          </summary>
                          <p>{steps[i].prompt}</p>
                        </details>
                      </div>
                    )}
                    {item.status === "write" &&
                      item.result.scope === "whole_board" && (
                        <small>
                          {t(
                            "整张看板，可能包含敏感数据，执行前需单独审批。",
                            "Whole board including potentially sensitive data. Requires separate approval.",
                          )}
                        </small>
                      )}
                  </div>
                  <b>{previewLabels[item.status][Number(zh)]}</b>
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </>
  );
}
