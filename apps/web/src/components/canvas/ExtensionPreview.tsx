import { Database, FileChartColumn, Send } from "lucide-react";

const fields = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const text = (v: unknown) => (typeof v === "string" ? v : "");
const cell = (v: unknown) =>
  v === null ? "∅" : v === undefined ? "—" : String(v);

export function ExtensionPreview({
  value,
  zh,
}: {
  value: Record<string, unknown>;
  zh: boolean;
}) {
  const rows = fields(value.data).rows;
  const columns = fields(value.data).columns;
  const data = Array.isArray(rows) ? rows : [];
  const labels =
    Array.isArray(columns) && columns.length
      ? columns.map(text)
      : Array.from(new Set(data.flatMap((row) => Object.keys(fields(row)))));
  const release = value.data !== undefined;
  const destination = release ? value : fields(value.destination);
  const model = [text(destination.provider), text(destination.model)]
    .filter(Boolean)
    .join(" / ");
  const sel = fields(fields(fields(value.selection).values)["bi.selection"]);
  const args = fields(value.arguments);
  const request = fields(args.request);
  const body = fields(request.body);
  const filename = text(body.filename);
  const composition = fields(value.composition).items;
  const activeFilters = fields(body.active_global_filters ?? sel.filters);
  const target = request.path ? request : args.path ? args : sel;
  const chart =
    text(target.widgetId) ||
    (text(request.route).startsWith("widgets/")
      ? text(request.route).slice(8)
      : "");
  const title =
    text(fields(fields(request.body).patch).title) || text(args.title);
  const Icon = release
    ? Send
    : value.effect === "write"
      ? FileChartColumn
      : Database;
  return (
    <section
      className="extension-approval"
      aria-label={zh ? "本机审批预览" : "Local approval preview"}
    >
      <div>
        <Icon size={16} />
        <h4>
          {release
            ? zh
              ? "将以下数据发给模型？"
              : "Share this data with the model?"
            : value.effect === "write"
              ? zh
                ? "确认更改本机数据？"
                : "Apply changes on this host?"
              : zh
                ? "允许读取本机数据？"
                : "Allow a local read?"}
        </h4>
      </div>
      <div className="extension-recipient">
        <span>{model || (zh ? "仅本机工作区" : "Local workspace only")}</span>
        <span>{text(destination.role) || text(value.permission)}</span>
      </div>
      {!release && (
        <dl>
          {!!text(target.path) && (
            <>
              <dt>{zh ? "文件" : "File"}</dt>
              <dd>{text(target.path)}</dd>
            </>
          )}
          {Array.isArray(composition) &&
            composition.map((item, i) => {
              const r = fields(item),
                p = fields(r.pick),
                info = fields(r.info);
              return (
                <div key={i} style={{ gridColumn: "1 / -1" }}>
                  <b>
                    {text(info.from)} → {text(info.to)}
                  </b>
                  <p>
                    {text(fields(p.source).path)} ·{" "}
                    {text(fields(p.source).revision).slice(0, 9)} ·{" "}
                    {text(info.dimension)} × {text(info.metric)}
                  </p>
                  <p>
                    {Array.isArray(info.dependencies) &&
                      info.dependencies.map(text).join(" · ")}{" "}
                    · {Array.isArray(r.checks) && r.checks.length}{" "}
                    {zh ? "项结果核对，仅写草稿" : "result checks, draft only"}
                  </p>
                </div>
              );
            })}
          {!!filename && (
            <>
              <dt>{zh ? "导出文件" : "Export file"}</dt>
              <dd>{filename}</dd>
              <dt>{zh ? "范围" : "Scope"}</dt>
              <dd>
                {zh
                  ? "整张看板的静态快照，可能含敏感数据"
                  : "Whole board snapshot, may include sensitive data"}
              </dd>
            </>
          )}
          {Object.keys(activeFilters).length > 0 && (
            <>
              <dt>{zh ? "筛选" : "Filters"}</dt>
              <dd>
                {Object.entries(activeFilters)
                  .map(([k, v]) => k + " = " + String(v))
                  .join(" · ")}
              </dd>
            </>
          )}
          {!!text(args.table) && (
            <>
              <dt>{zh ? "导入表" : "Import table"}</dt>
              <dd>
                {text(args.table)}{" "}
                {text(args.sheet_name) || text(args.source_table)}
              </dd>
            </>
          )}
          {!!chart && (
            <>
              <dt>{zh ? "图表" : "Chart"}</dt>
              <dd>{chart}</dd>
            </>
          )}
          {!!text(target.revision) && (
            <>
              <dt>{zh ? "文档版本" : "Document revision"}</dt>
              <dd>{text(target.revision)}</dd>
            </>
          )}
          {!!title && (
            <>
              <dt>{zh ? "新标题" : "New title"}</dt>
              <dd>{title}</dd>
            </>
          )}
          {!!text(args.saveAs) && (
            <>
              <dt>{zh ? "另存为" : "Save as"}</dt>
              <dd>{text(args.saveAs)}</dd>
            </>
          )}
          {!!text(args.sql) && (
            <>
              <dt>SQL</dt>
              <dd>{text(args.sql)}</dd>
              {value.tool === "bi.query" && (
                <>
                  <dt>{zh ? "查询范围" : "Page range"}</dt>
                  <dd>
                    {zh ? "第 " : "Rows "}
                    {Number(args.offset ?? 0) + 1}–
                    {Number(args.offset ?? 0) + Number(args.limit ?? 40)}
                    {zh ? " 行" : ""}
                  </dd>
                </>
              )}
            </>
          )}
        </dl>
      )}
      {release && (
        <>
          <div
            className="extension-table"
            tabIndex={0}
            role="region"
            aria-label={zh ? "数据预览" : "Data preview"}
          >
            <table>
              <thead>
                <tr>
                  {labels.map((c, i) => (
                    <th key={i}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.map((row, i) => (
                  <tr key={i}>
                    {labels.map((key, j) => (
                      <td key={j}>
                        {cell(Array.isArray(row) ? row[j] : fields(row)[key])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            {data.length}{" "}
            {zh
              ? "行 · 仅发送本次预览范围"
              : "rows · only this preview will be shared"}
          </p>
        </>
      )}
      <details>
        <summary>
          {[text(value.tool), zh ? "完整预览" : "Exact payload"]
            .filter(Boolean)
            .join(" · ")}
        </summary>
        <pre>{JSON.stringify(value, null, 2)}</pre>
      </details>
    </section>
  );
}
