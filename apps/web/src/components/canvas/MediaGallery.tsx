import { useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  Images,
  Music,
} from "lucide-react";
import type { MediaAttachment } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { mediaDownloadName } from "./toolVisibility.logic";

/** Only normalized, inline attachments from extractMediaFromEvent enter here. */
export function MediaGallery({ items }: { items: MediaAttachment[] }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [expanded, setExpanded] = useState(true);
  const [index, setIndex] = useState<number | null>(null);
  if (!items.length) return null;
  const images = items.filter((m) => m.kind === "image");
  const current = index == null ? null : images[index];
  const title =
    items.length === images.length
      ? zh
        ? "已查看 " + items.length + " 张图片"
        : items.length + (items.length === 1 ? " image" : " images")
      : zh
        ? items.length + " 个媒体文件"
        : items.length + " media files";
  const save = (m: MediaAttachment, i: number) => (
    <a
      href={m.url}
      download={mediaDownloadName(m, i)}
      className="prism-focus media-download"
      title={zh ? "保存原件" : "Save original"}
      aria-label={(zh ? "下载 " : "Download ") + mediaDownloadName(m, i)}
    >
      <Download size={15} />
    </a>
  );
  const step = (n: number) =>
    setIndex((i) =>
      i === null ? null : (i + images.length + n) % images.length,
    );
  return (
    <section className="activity-media" data-testid="inline-media-gallery">
      <Action
        type="button"
        className="media-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <Images size={15} />
        {title}
        <ChevronDown className={expanded ? "" : "-rotate-90"} size={14} />
      </Action>
      {expanded && (
        <div className="activity-media-body">
          {images.length > 0 && (
            <div className="media-strip">
              {images.map((img, i) => (
                <div key={i} className="media-thumb">
                  <button
                    type="button"
                    onClick={() => setIndex(i)}
                    className="prism-focus"
                    aria-label={
                      (zh ? "放大查看图片 " : "Inspect image ") +
                      (i + 1) +
                      (img.alt ? " · " + img.alt : "")
                    }
                  >
                    <img
                      src={img.url}
                      alt={img.alt || (zh ? "图片" : "Image")}
                      loading="lazy"
                      decoding="async"
                    />
                  </button>
                  {save(img, i)}
                </div>
              ))}
            </div>
          )}
          {items.map((m, i) =>
            m.kind === "image" ? null : (
              <div className="media-playback" key={i}>
                {m.kind === "video" ? (
                  <video src={m.url} controls playsInline preload="metadata" />
                ) : (
                  <audio src={m.url} controls preload="metadata" />
                )}
                <div>
                  {m.kind === "video" ? (
                    <Film size={14} />
                  ) : (
                    <Music size={14} />
                  )}
                  <span>{m.alt || mediaDownloadName(m, i)}</span>
                  {save(m, i)}
                </div>
              </div>
            ),
          )}
        </div>
      )}
      <Modal
        open={!!current}
        onClose={() => setIndex(null)}
        title={current?.alt || (zh ? "图片预览" : "Image preview")}
        maxWidthClass="max-w-4xl"
      >
        {current && index != null && (
          <div
            className="media-viewer"
            onKeyDown={(e) => {
              if (
                images.length < 2 ||
                !["ArrowLeft", "ArrowRight"].includes(e.key)
              )
                return;
              e.stopPropagation();
              e.preventDefault();
              step(e.key === "ArrowLeft" ? -1 : 1);
            }}
          >
            <img src={current.url} alt={current.alt || title} />
            <div>
              {images.length > 1 && (
                <>
                  <Action
                    type="button"
                    autoFocus
                    aria-label={zh ? "上一张" : "Previous image"}
                    onClick={() => step(-1)}
                  >
                    <ChevronLeft size={17} />
                  </Action>
                  <span aria-live="polite">
                    {index + 1} / {images.length}
                  </span>
                  <Action
                    type="button"
                    aria-label={zh ? "下一张" : "Next image"}
                    onClick={() => step(1)}
                  >
                    <ChevronRight size={17} />
                  </Action>
                </>
              )}
              {save(current, index)}
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
