import {
  Component,
  lazy,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export const Markdown = lazy(async () => {
  await import("@crackrammer/prism-design-markdown/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-markdown")).Markdown,
  };
});
export const RichTextEditor = lazy(async () => {
  await import("@crackrammer/prism-design-rich-text/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-rich-text"))
      .RichTextEditor,
  };
});
export const ImageEditor = lazy(async () => {
  await import("@crackrammer/prism-design-image-editor/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-image-editor"))
      .ImageEditor,
  };
});
export const Spreadsheet = lazy(async () => {
  await import("@crackrammer/prism-design-spreadsheet/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-spreadsheet"))
      .Spreadsheet,
  };
});
export const PDFViewer = lazy(async () => {
  await import("@crackrammer/prism-design-pdf-viewer/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-pdf-viewer")).PDFViewer,
  };
});
export const CodeEditor = lazy(async () => {
  await import("@crackrammer/prism-design-code-editor/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-code-editor")).CodeEditor,
  };
});

export function enabled(id: string) {
  try {
    return localStorage.getItem("prism.rover.disable." + id) !== "1";
  } catch {
    return true;
  }
}

export const AudioPlayer = lazy(async () => {
  await import("@crackrammer/prism-design-media/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-media/audio"))
      .AudioPlayer,
  };
});
export const VideoPlayer = lazy(async () => {
  await import("@crackrammer/prism-design-media/styles.css");
  return {
    default: (await import("@crackrammer/prism-design-media/video"))
      .VideoPlayer,
  };
});

// A malformed document or failed chunk must never take down the workbench.
export class EditorBoundary extends Component<{
  children: ReactNode;
  zh: boolean;
}> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed)
      return (
        <p role="alert" className="doc-warning">
          {this.props.zh
            ? "视图加载失败。请重试或下载文件，已有草稿会保留。"
            : "Could not display this document. Retry or download the file. Your draft is retained."}
        </p>
      );
    return (
      <Suspense
        fallback={
          <div className="doc-empty" role="status">
            {this.props.zh ? "正在打开…" : "Opening…"}
          </div>
        }
      >
        {this.props.children}
      </Suspense>
    );
  }
}

// Size the editor to its pane, including when the inspector or keyboard opens.
export function DocumentPane({
  children,
  zh,
}: {
  children: (height: number) => ReactNode;
  zh: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(360);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      setHeight(Math.max(180, Math.floor(entry.contentRect.height))),
    );
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="doc-pane" ref={box} data-pd-no-swipe="">
      <EditorBoundary zh={zh}>{children(height)}</EditorBoundary>
    </div>
  );
}
