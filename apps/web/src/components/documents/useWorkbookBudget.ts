import { useEffect, useState } from "react";
import type { WorkbookCheck } from "./workbookBudget.logic";

const checked = new WeakMap<Blob, WorkbookCheck>();

export function useWorkbookBudget(source?: Blob): WorkbookCheck | "checking" {
  const [result, set] = useState<{ source: Blob; status: WorkbookCheck }>();
  useEffect(() => {
    if (!source || checked.has(source)) return;
    let live = true;
    let worker: Worker | undefined;
    function finish(status: WorkbookCheck) {
      if (!live || !source) return;
      live = false;
      clearTimeout(timer);
      worker?.terminate();
      if (status !== "unavailable") checked.set(source, status);
      set({ source, status });
    }
    const timer = setTimeout(() => finish("unavailable"), 12000);
    void import("./workbookBudget.worker?worker&inline")
      .then(({ default: Checker }) => {
        if (!live) return;
        worker = new Checker();
        worker.onerror = (event) => {
          event.preventDefault();
          finish("unavailable");
        };
        worker.onmessage = ({ data }: MessageEvent<WorkbookCheck>) =>
          finish(data);
        worker.postMessage(source);
      })
      .catch(() => finish("unavailable"));
    return () => {
      live = false;
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [source]);
  if (!source) return "ok";
  return (
    checked.get(source) ??
    (result?.source === source ? result.status : "checking")
  );
}
