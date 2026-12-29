import { useMemo, useState } from "react";
import type { GitStatusResult } from "@prism-rover/protocol";
import {
  ReviewFileList,
  PatchNotice,
  useSelectedPatch,
} from "../inspector/ReviewFileList";
import { ReviewImage } from "../inspector/ReviewImage";
import { type WorkspaceDiff } from "../inspector/gitReview.logic";
import "../inspector/gitReview.css";
import "./workflowPatch.css";

/** Isolated review surface. Opening a workflow must not change the active
 * chat, editor, selected Git file, or the user's normal review scope. */
export function WorkflowPatch({
  snapshot,
  diff,
}: {
  snapshot: GitStatusResult;
  diff: WorkspaceDiff;
}) {
  const [selected, select] = useState<string | null>(null);
  const files = useMemo(
    () => new Map(snapshot.files.map((f) => [f.path, f])),
    [snapshot],
  );
  const { active, display, retry } = useSelectedPatch(diff, selected);
  if (!display || !active) return null;
  return (
    <section className="workflow-patch" data-testid="workflow-patch">
      <ReviewFileList
        diff={display}
        files={files}
        allowWrites={false}
        onSelect={select}
        activePath={active.path}
      />
      <div className="workflow-patch-body" key={active.path}>
        <PatchNotice historical file={active} retry={retry} />
        {!active.preview && (
          <ReviewImage
            key={active.path + active.reviewRevision}
            diff={diff}
            file={active}
            live
          />
        )}
        {active.hunks.map((h, i) => (
          <div key={i}>
            <header>{h.header}</header>
            {h.lines.map((line, j) =>
              line.type === "hunk" ? null : (
                <div key={j} data-kind={line.type}>
                  <span aria-hidden>
                    {line.type === "add"
                      ? "+"
                      : line.type === "del"
                        ? "−"
                        : " "}
                  </span>
                  <span>{line.content}</span>
                </div>
              ),
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
