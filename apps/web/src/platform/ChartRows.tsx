import type { ChartProjection } from "@prism-rover/protocol";
import "./chartSharing.css";
export function ChartRows({
  chart,
  zh,
}: {
  chart: ChartProjection;
  zh: boolean;
}) {
  const peak = Math.max(1, ...chart.rows.map((p) => Math.abs(p.value)));
  return (
    <div className="chart-rows">
      <table aria-label={zh ? "快照数据" : "Snapshot values"}>
        <thead>
          <tr>
            <th scope="col">{chart.category}</th>
            <th scope="col">{chart.measure}</th>
          </tr>
        </thead>
        <tbody>
          {chart.rows.map(({ label, value }, i) => (
            <tr key={i}>
              <th scope="row">{label}</th>
              <td>
                <i
                  aria-hidden="true"
                  data-negative={value < 0}
                  style={{ width: (100 * Math.abs(value)) / peak + "%" }}
                />
                <span>{String(value)}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
