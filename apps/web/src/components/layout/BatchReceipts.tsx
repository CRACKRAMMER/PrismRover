import { batchTotals, type BatchResult } from "@/store/sessionBatch.logic";

export function BatchReceipts({
  results,
  zh,
}: {
  results: BatchResult[];
  zh: boolean;
}) {
  if (!results.length) return null;
  const counts = batchTotals(results);
  const labels = zh
    ? {
        accepted: "已受理",
        blocked: "受阻",
        offline: "离线未提交",
        unconfirmed: "待核实",
      }
    : {
        accepted: "accepted",
        blocked: "blocked",
        offline: "offline",
        unconfirmed: "unconfirmed",
      };
  const summary = (Object.keys(counts) as (keyof typeof counts)[])
    .filter((k) => counts[k])
    .map((k) => counts[k] + (zh ? " 项" : " ") + labels[k])
    .join(" · ");
  return (
    <section data-testid="batch-receipts" className="batch-receipts">
      <div role="status">{summary}</div>
      <ul>
        {results.map((r) => (
          <li key={r.threadId} data-outcome={r.outcome}>
            <span title={r.title}>
              {r.title || (zh ? "会话不可用" : "Unavailable session")}
            </span>
            <small>{labels[r.outcome]}</small>
          </li>
        ))}
      </ul>
      {counts.unconfirmed > 0 && (
        <p>
          {zh
            ? "重试时先核对主机回执。"
            : "Receipts are checked before retrying."}
        </p>
      )}
    </section>
  );
}
