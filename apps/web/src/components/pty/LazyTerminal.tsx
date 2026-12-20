import { lazy, Suspense, type ComponentProps } from "react";
export type { TerminalHandle } from "./TerminalView";

const Terminal = lazy(() => import("./TerminalView").then((module) => ({ default: module.TerminalView })));
export function TerminalView(props: ComponentProps<typeof Terminal>) {
  return (
    <Suspense fallback={<div className="h-full w-full" aria-busy="true" />}>
      <Terminal {...props} />
    </Suspense>
  );
}
