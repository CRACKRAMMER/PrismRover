import { useEffect, useState } from "react";
import type { GitFileDiff, GitDiffResult } from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action } from "@/components/ui/Controls";
import "./imageReview.css";

type Pair = NonNullable<GitFileDiff["imageDiff"]>;
export function ReviewImage({
  diff,
  file,
  live,
}: {
  diff: GitDiffResult;
  file: GitFileDiff;
  live: boolean;
}) {
  const zh = store((s) => s.locale === "zh");
  const host = store((s) => s.transport);
  const [image, setImage] = useState<Pair | null>();
  const [slider, swipe] = useState(false);
  const [position, move] = useState(50);
  const [retry, again] = useState(0);
  const { path, reviewRevision, imageDiff } = file;
  const { worktreeId, baseRef, staged, ignoreWhitespace } = diff;
  const eligible = /\.(png|jpe?g|webp|gif)$/i.test(path);
  useEffect(() => {
    if (!eligible || !live || imageDiff || !reviewRevision) return;
    let active = true;
    setImage(undefined);
    void host
      .call("git.diff", {
        worktreeId,
        baseRef,
        staged,
        path,
        ignoreWhitespace,
        includeImages: true,
      })
      .then(
        (result) => {
          if (active && store.getState().transport === host) {
            const selected = result.files.find(
              (f) => f.path === path && f.reviewRevision === reviewRevision,
            );
            setImage(selected?.imageDiff ?? null);
          }
        },
        () => {
          if (active) setImage(null);
        },
      );
    return () => {
      active = false;
    };
  }, [
    host,
    live,
    path,
    reviewRevision,
    worktreeId,
    baseRef,
    staged,
    ignoreWhitespace,
    eligible,
    imageDiff,
    retry,
  ]);
  if (!eligible || (!live && !imageDiff) || (!reviewRevision && !imageDiff)) {
    return !file.hunks.length && file.status === "binary" ? (
      <p className="review-image">{zh ? "二进制文件" : "Binary file"}</p>
    ) : null;
  }
  const pair = imageDiff ?? image;
  if (pair === undefined)
    return (
      <p className="review-image" role="status">
        {zh ? "正在载入图片…" : "Loading image…"}
      </p>
    );
  if (!pair || !/^image\/(?:png|jpeg|webp|gif)$/.test(pair.mime)) {
    return (
      <div className="review-image">
        {zh
          ? "图片不可用、已更新或超出预览限制。"
          : "Preview unavailable, outdated or over the size limit."}{" "}
        <Action onClick={() => again((n) => n + 1)}>
          {zh ? "重试" : "Retry"}
        </Action>
      </div>
    );
  }
  const before = zh ? "修改前" : "Before",
    after = zh ? "修改后" : "After";
  const both = !!pair.oldBase64 && !!pair.newBase64;
  const old = (
    <img alt={before} src={"data:" + pair.mime + ";base64," + pair.oldBase64} />
  );
  const next = (
    <img alt={after} src={"data:" + pair.mime + ";base64," + pair.newBase64} />
  );
  return (
    <section className="review-image" data-testid="review-image">
      <header>
        <strong>{zh ? "图片对比" : "Image comparison"}</strong>
        {both && (
          <Action
            type="button"
            aria-pressed={slider}
            onClick={() => swipe(!slider)}
          >
            {slider
              ? zh
                ? "并排"
                : "Side by side"
              : zh
                ? "滑动对比"
                : "Swipe"}
          </Action>
        )}
      </header>
      {both && slider ? (
        <div className="review-swipe">
          <div>{old}</div>
          <div style={{ clipPath: "inset(0 0 0 " + position + "%)" }}>
            {next}
          </div>
          <i style={{ left: position + "%" }} />
          <input
            aria-label={zh ? "对比分界" : "Comparison divider"}
            type="range"
            min={0}
            max={100}
            value={position}
            onChange={(e) => move(Number(e.target.value))}
          />
        </div>
      ) : (
        <div className="review-side">
          {pair.oldBase64 && (
            <figure>
              <figcaption>{before}</figcaption>
              {old}
            </figure>
          )}
          {pair.newBase64 && (
            <figure>
              <figcaption>{after}</figcaption>
              {next}
            </figure>
          )}
        </div>
      )}
    </section>
  );
}
