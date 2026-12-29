import { useEffect, useRef, useState } from "react";
import type { WorkflowAction, WorkflowLinks } from "@prism-rover/protocol";
import { Action, Choice, Field } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { branch, withSource, isSource } from "./graph.logic";
import type { Step } from "./workflow.logic";
import {
  parseBoard,
  version,
  validCopy,
  type Board,
} from "../../../../../extensions/bi/board.logic";

type Read = Extract<WorkflowAction, { type: "biRead" }>;
type Test = Extract<WorkflowAction, { type: "test" }>;
type T = (cn: string, en: string) => string;
function BoardPin({
  t,
  a,
  onChange,
  repoId,
}: {
  a: Read;
  t: T;
  onChange: (next: Read) => void;
  repoId: string;
}) {
  const tree = useStore((s) =>
    s.worktrees.find(
      (w) =>
        w.id === s.activeWorktreeId &&
        w.repoId === repoId &&
        w.status === "ready",
    ),
  );
  const transport = useStore((s) => s.transport);
  const [files, setFiles] = useState<string[]>();
  const [board, setBoard] = useState<Board>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    setFiles(undefined);
    setBoard(undefined);
    wait(false);
    return () => {
      seq.current++;
    };
  }, [tree?.id, transport]);
  async function read(path?: string) {
    if (!tree || busy) return;
    const key = ++seq.current;
    fail("");
    wait(true);
    setBoard(undefined);
    try {
      const info = await transport.call(
        "extension.call",
        {
          worktreeId: tree.id,
          tool: path ? "bi.open" : "bi.sources",
          args: path ? { path } : {},
        },
        { timeoutMs: 60000 },
      );
      if (key !== seq.current) return;
      if (path) {
        const next = parseBoard(info, path);
        if (next.dirty || !next.charts.length) throw Error();
        setBoard(next);
      } else {
        if (!Array.isArray(info)) throw Error();
        const paths = info.filter(
          (p) => typeof p === "string" && validCopy(p, ""),
        );
        setFiles(paths);
        if (!paths.length)
          fail(t("项目根目录中没有看板", "No boards at this project root"));
      }
    } catch {
      if (key === seq.current)
        fail(
          t(
            "无法打开。请确认已安装 BI 服务且看板已保存。",
            "Cannot open. Check the BI service and save the board first.",
          ),
        );
    } finally {
      if (key === seq.current) wait(false);
    }
  }
  const active = board?.charts.find(
    (c) =>
      c.id === a.widgetId &&
      board.revision === a.revision &&
      board.documentId === a.documentId,
  );
  return (
    <>
      <div className="flow-line">
        <Action
          size="small"
          variant="outlined"
          disabled={!tree || busy}
          onClick={() => void read()}
        >
          {t("选择已保存看板", "Choose saved board")}
        </Action>
        <small>
          {a.path
            ? [a.path, a.widgetId, a.revision.slice(0, 9)].join(" · ")
            : tree
              ? t("锁定图表和版本", "Pin a chart and revision")
              : t("请先打开此项目的工作区", "Open this project first")}
        </small>
      </div>
      {files && (
        <div className="flow-line graph-links">
          {files.map((f) => (
            <button
              type="button"
              key={f}
              disabled={busy}
              aria-pressed={board?.path === f}
              onClick={() => void read(f)}
            >
              {f}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p className="flow-error" role="alert">
          {error}
        </p>
      )}
      {board && (
        <div className="flow-line graph-links">
          {board.charts.map((c) => {
            const choices = c.rows
              .map((r) => r[c.label])
              .filter((v) => typeof v === "string");
            const valid =
              c.label >= 0 &&
              c.value >= 0 &&
              c.value !== c.label &&
              choices.length > 1;
            return (
              <button
                type="button"
                key={c.id}
                disabled={!valid}
                aria-pressed={active === c}
                onClick={() =>
                  onChange({
                    ...a,
                    path: board.path,
                    ...version(board),
                    widgetId: c.id,
                    metric: c.columns[c.value],
                    dimension: c.columns[c.label],
                    baselineLabel: String(choices[0]),
                    currentLabel: String(choices[1]),
                  })
                }
              >
                {c.title}
              </button>
            );
          })}
        </div>
      )}
      <small>
        {t(
          "只读两行完整的整数金额，忽略其余字段。",
          "Uses two labelled whole amounts. Other fields stay local.",
        )}
      </small>
      <div className="flow-fields">
        {(["baselineLabel", "currentLabel"] as const).map((k) => (
          <label key={k}>
            {k === "baselineLabel"
              ? t("上期标签", "Baseline label")
              : t("本期标签", "Current label")}
            {active ? (
              <Choice
                value={a[k]}
                onChange={(e) => onChange({ ...a, [k]: e.target.value })}
              >
                {active.rows
                  .map((r) => r[active.label])
                  .filter((v) => typeof v === "string")
                  .map((v, i) => (
                    <option key={i} value={String(v)}>
                      {v}
                    </option>
                  ))}
              </Choice>
            ) : (
              <Field
                value={a[k]}
                disabled={!a.path}
                onChange={(e) => onChange({ ...a, [k]: e.target.value })}
              />
            )}
          </label>
        ))}
      </div>
    </>
  );
}

export function WorkflowFields({
  s,
  earlier,
  update,
  zh,
  repoId,
}: {
  s: Step;
  earlier: Step[];
  update: (next: WorkflowLinks) => void;
  zh: boolean;
  repoId: string;
}) {
  const t: T = (a, b) => (zh ? a : b);
  const f = s.flow!;
  const a = f.action;
  const conditions = earlier.filter((o) => o.kind === "condition");
  const sources = earlier.filter(
    (o) =>
      isSource(o) &&
      (a?.type !== "biExport" || o.flow?.action?.type === "biRead"),
  );
  const edited = (action: WorkflowAction) => update({ ...f, action });
  const number = (v: string) => (v.trim() ? Number(v) : null);
  const comparison =
    a?.type === "test" &&
    ["dropPercent", "baseline", "current"].includes(a.field);
  const ops: Record<Test["op"], string> = {
    gt: ">",
    gte: "≥",
    lt: "<",
    lte: "≤",
    eq: "=",
    ne: "≠",
    isMissing: t("为空", "Is missing"),
  };
  const fields: Record<Test["field"], string> = {
    baseline: t("上期", "Baseline"),
    current: t("本期", "Current"),
    dropPercent: t("降幅 %", "Drop %"),
    comparable: t("可比较", "Comparable"),
    channel: t("渠道", "Channel"),
    unit: t("单位", "Unit"),
  };
  const branchChoices = [
    ["true", t("满足", "Matched")],
    ["false", t("不满足", "Not matched")],
    ["missing", t("缺少数据", "Missing data")],
  ] as const;
  const missing = f.needs.filter((id) => !earlier.some((o) => o.id === id));
  return (
    <>
      {a?.type === "biRead" && (
        <BoardPin t={t} a={a} repoId={repoId} onChange={edited} />
      )}
      {a?.type === "measure" && (
        <div className="flow-fields graph-measure">
          {(["baseline", "current"] as const).map((k) => (
            <label key={k}>
              {k === "baseline"
                ? t("上期金额", "Baseline amount")
                : t("本期金额", "Current amount")}
              <Field
                type="number"
                step="1"
                value={a[k] ?? ""}
                placeholder={t("缺数", "Missing")}
                onChange={(e) => edited({ ...a, [k]: number(e.target.value) })}
              />
            </label>
          ))}
        </div>
      )}
      {(a?.type === "biRead" || a?.type === "measure") && (
        <div className="flow-fields">
          <label>
            {t("渠道", "Channel")}
            <Field
              value={a.channel}
              onChange={(e) => edited({ ...a, channel: e.target.value })}
            />
          </label>
          <label>
            {t("单位", "Unit")}
            <Field
              value={a.unit}
              onChange={(e) =>
                edited(
                  a.type === "measure"
                    ? {
                        ...a,
                        unit: e.target.value,
                        baselineUnit: e.target.value,
                      }
                    : { ...a, unit: e.target.value },
                )
              }
            />
          </label>
        </div>
      )}
      {a && "source" in a && (
        <label className="graph-input">
          {t("数据来源", "Data source")}
          <Choice
            value={a.source}
            onChange={(e) => update(withSource(f, e.target.value))}
          >
            <option value="" disabled>
              {t("选择汇总或图表", "Choose summary or chart")}
            </option>
            {sources.map((v) => (
              <option key={v.id} value={v.id}>
                {v.title}
              </option>
            ))}
          </Choice>
        </label>
      )}
      {a?.type === "biExport" && (
        <>
          <label className="graph-input">
            {t("仅新建 HTML 文件", "New HTML file only")}
            <Field
              value={a.filename}
              onChange={(e) => edited({ ...a, filename: e.target.value })}
            />
          </label>
          <small>
            {t(
              "申请导出整张静态看板，同名文件不会被覆盖。",
              "Requests a full static board export. Existing files are never replaced.",
            )}
          </small>
        </>
      )}
      {a?.type === "test" && (
        <div className="flow-fields graph-test">
          <label>
            {t("字段", "Field")}
            <Choice
              value={a.field}
              onChange={(e) => {
                const k = e.target.value as Test["field"];
                edited({
                  ...a,
                  field: k,
                  op: "eq",
                  value:
                    k === "comparable"
                      ? true
                      : ["baseline", "current", "dropPercent"].includes(k)
                        ? 0
                        : "",
                });
              }}
            >
              {Object.entries(fields).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Choice>
          </label>
          <label>
            {t("比较", "Compare")}
            <Choice
              value={a.op}
              onChange={(e) => {
                const op = e.target.value as Test["op"];
                edited({
                  ...a,
                  op,
                  value:
                    op === "isMissing"
                      ? null
                      : (a.value ??
                        (comparison
                          ? 0
                          : a.field === "comparable"
                            ? true
                            : "")),
                });
              }}
            >
              {Object.entries(ops)
                .filter(
                  ([k]) => comparison || ["eq", "ne", "isMissing"].includes(k),
                )
                .map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
            </Choice>
          </label>
          {a.op !== "isMissing" && (
            <label>
              {t("阈值", "Value")}
              {a.field === "comparable" ? (
                <Choice
                  value={String(a.value)}
                  onChange={(e) =>
                    edited({ ...a, value: e.target.value === "true" })
                  }
                >
                  <option value="true">{t("是", "Yes")}</option>
                  <option value="false">{t("否", "No")}</option>
                </Choice>
              ) : (
                <Field
                  type={comparison ? "number" : "text"}
                  value={a.value === null ? "" : String(a.value)}
                  onChange={(e) =>
                    edited({
                      ...a,
                      value: comparison
                        ? number(e.target.value)
                        : e.target.value,
                    })
                  }
                />
              )}
            </label>
          )}
        </div>
      )}
      {a?.type === "join" && (
        <Choice
          aria-label={t("汇合方式", "Join rule")}
          value={a.mode}
          onChange={(e) =>
            edited({
              ...a,
              mode: e.target.value === "all" ? "all" : "selected",
            })
          }
        >
          <option value="selected">
            {t("仅等待选中的分支", "Wait for selected paths")}
          </option>
          <option value="all">
            {t("所有分支均完成", "Require every input")}
          </option>
        </Choice>
      )}
      {conditions.length > 0 && (
        <label className="graph-input">
          {t("执行条件", "Run when")}
          <Choice
            value={f.when ? f.when.step + "/" + f.when.outcome : ""}
            onChange={(e) => {
              const [id, outcome] = e.target.value.split("/");
              update(
                branch(
                  f,
                  id,
                  (outcome || "true") as NonNullable<
                    WorkflowLinks["when"]
                  >["outcome"],
                ),
              );
            }}
          >
            <option value="">{t("依赖就绪时", "When inputs are ready")}</option>
            {conditions.flatMap((c) =>
              branchChoices.map(([k, v]) => (
                <option key={k + c.id} value={c.id + "/" + k}>
                  {c.title + " · " + v}
                </option>
              )),
            )}
          </Choice>
        </label>
      )}
      {earlier.length > 0 && (
        <div className="flow-line graph-links">
          <small>{t("依赖", "After")}</small>
          {earlier.map((v) => (
            <button
              type="button"
              key={v.id}
              aria-pressed={f.needs.includes(v.id)}
              disabled={
                f.when?.step === v.id ||
                (!!a && "source" in a && a.source === v.id)
              }
              onClick={() =>
                update({
                  ...f,
                  needs: f.needs.includes(v.id)
                    ? f.needs.filter((k) => k !== v.id)
                    : [...f.needs, v.id],
                })
              }
            >
              {v.title}
            </button>
          ))}
        </div>
      )}
      {missing.length > 0 && (
        <div className="flow-line">
          <small className="flow-error">
            {t("不可用", "Unavailable")} · {missing.join(", ")}
          </small>
          <Action
            size="small"
            variant="outlined"
            onClick={() =>
              update({
                ...f,
                needs: f.needs.filter((k) => !missing.includes(k)),
                when:
                  f.when && missing.includes(f.when.step) ? undefined : f.when,
              })
            }
          >
            {t("断开失效连接", "Disconnect missing links")}
          </Action>
        </div>
      )}
      {s.kind !== "human_signal" && (
        <details className="graph-bounds">
          <summary>
            {t("限时", "Timeout")} · {f.timeoutSec ?? 120} s
            {a?.type === "biRead" &&
              " · " + (f.maxAttempts ?? 1) + t(" 次尝试", " attempts")}
          </summary>
          <div className="flow-fields">
            <label>
              {t("限时（秒）", "Time limit (seconds)")}
              <Field
                type="number"
                min={1}
                max={600}
                value={f.timeoutSec ?? 120}
                onChange={(e) =>
                  update({ ...f, timeoutSec: Number(e.target.value) })
                }
              />
            </label>
            {a?.type === "biRead" && (
              <label>
                {t("最多尝试", "Max attempts")}
                <Choice
                  value={f.maxAttempts ?? 1}
                  onChange={(e) =>
                    update({ ...f, maxAttempts: Number(e.target.value) })
                  }
                >
                  {[1, 2, 3].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </Choice>
              </label>
            )}
          </div>
        </details>
      )}
    </>
  );
}
