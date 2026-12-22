import { fromMarkdown } from "mdast-util-from-markdown";
import { Editor, Node, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { ContextAttachment } from "@prism-rover/protocol";
export type Message = {
  text: string;
  doc?: JSONContent;
  attachments: ContextAttachment[];
  grillMe?: boolean;
};
export const emptyMessage: Message = { text: "", attachments: [] };
export const Reference = Node.create({
  name: "roverRef",
  inline: true,
  group: "inline",
  atom: true,
  draggable: true,
  selectable: true,
  addAttributes() {
    return {
      label: { default: "" },
      kind: { default: "" },
      raw: { default: "" },
      refId: { default: "" },
      grill: { default: false },
    };
  },
  renderHTML({ node }) {
    const a = node.attrs;
    const prefixMap: Record<string, string> = {
      terminal: "⌘ ",
      diff_comment: "✎ ",
      thread_ref: "↗ ",
      file: "@ ",
      skill: "$ ",
      workbench: "! ",
    };
    const prefix = prefixMap[String(a.kind)] ?? "";
    const children: unknown[] = [["span", {}, `${prefix}${a.label}`]];
    if (a.refId) {
      children.push([
        "span",
        {
          "data-rover-ref-remove": a.refId,
          role: "button",
          "aria-label": `Remove ${a.label}`,
          style: "margin-left:4px;opacity:0.65;cursor:pointer;",
        },
        "×",
      ]);
    }
    return [
      "span",
      {
        "data-rover-ref": a.kind,
        "data-id": a.refId,
        contenteditable: "false",
        title: a.raw || a.label,
      },
      ...children,
    ];
  },
});
export function safeLink(url: string): boolean {
  if (!/^https?:\/\//i.test(url) || /[\s<>\\]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !!parsed.hostname && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function buildEditor(
  element: HTMLElement,
  doc: JSONContent,
  disabled: boolean,
) {
  return new Editor({
    element,
    content: doc,
    extensions: [
      StarterKit.configure({
        link: {
          openOnClick: false,
          autolink: false,
          linkOnPaste: false,
          isAllowedUri: safeLink,
        },
        underline: false,
        horizontalRule: false,
      }),
      Reference,
    ],
    editable: !disabled,
    injectCSS: false,
    enableInputRules: true,
    enablePasteRules: false,
  });
}
export function documentOf(value: Message): JSONContent {
  if (value.doc) return value.doc;
  const lines = value.text.split("\n").map((l) => ({
    type: "paragraph",
    content: l ? [{ type: "text", text: l } as JSONContent] : [],
  }));
  for (const a of value.attachments) {
    if (a.refId)
      lines.at(-1)!.content.push({
        type: "roverRef",
        attrs: { refId: a.refId, kind: a.type, label: a.label },
      });
  }
  return { type: "doc", content: lines };
}
export function serialize(
  doc: JSONContent,
  files: Map<string, ContextAttachment>,
): Message {
  const attachments: ContextAttachment[] = [];
  let grillMe = false;
  function render(node: JSONContent): string {
    const a = node.attrs;
    if (node.type === "roverRef" && a) {
      if (a.grill) grillMe = true;
      if (a.refId) {
        const file = files.get(a.refId);
        if (file) attachments.push(file);
        return "[[ref:" + a.refId + "]]";
      }
      return a.raw;
    }
    if (node.type === "text")
      return (node.marks ?? []).reduce((s, m) => {
        if (m.type === "link" && safeLink(m.attrs?.href ?? "")) {
          const href = m
            .attrs!.href.replaceAll("(", "%28")
            .replaceAll(")", "%29");
          return "[" + s + "](" + href + ")";
        }
        const wrap =
          (
            { bold: "**", italic: "*", code: "`", strike: "~~" } as Record<
              string,
              string
            >
          )[m.type] ?? "";
        if (!wrap || !s.trim()) return s;
        return s.replace(
          /^(\s*)([\s\S]*?)(\s*)$/,
          (_, left, body, right) => left + wrap + body + wrap + right,
        );
      }, node.text ?? "");
    const parts = (node.content ?? []).map(render);
    const text = parts.join("\n");
    switch (node.type) {
      case "heading":
        return "#".repeat(a?.level || 1) + " " + parts.join("");
      case "codeBlock":
        return "```" + (a?.language || "") + "\n" + text + "\n```";
      case "blockquote":
        return "> " + text.replaceAll("\n", "\n> ");
      case "hardBreak":
        return "\n";
      case "orderedList":
      case "bulletList":
        return parts
          .map(
            (s, i) =>
              (node.type === "bulletList"
                ? "- "
                : String(i + (a?.start ?? 1)) + ". ") +
              s.replaceAll("\n", "\n  "),
          )
          .join("\n");
      case "paragraph":
        return parts.join("");
      default:
        return text;
    }
  }
  const text = render(doc);
  return { text, doc, attachments, grillMe };
}
export const token = (
  label: string,
  kind: string,
  raw: string,
  refId = "",
  grill = false,
) => ({ type: "roverRef", attrs: { label, kind, raw, refId, grill } });
export const newRef = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) =>
    n.toString(36),
  ).join("");

// Rebuild references in place from the persisted wire text. Never append a
// second copy of a file or turn a literal path into an agent command.
export function restoreMessage(value: Message): Message {
  const refs = new Map(value.attachments.map((a) => [a.refId, a]));
  const content = value.text.split("\n").map((line) => {
    const heading = line.match(/^(#{1,6}) /);
    const body = heading ? line.slice(heading[0].length) : line;
    const parts: JSONContent[] = [];
    function append(text: string, marks: JSONContent["marks"] = []) {
      let end = 0;
      const pattern =
        /\[\[ref:([a-z0-9]+)\]\]|[^\s\w]grill-me(?=\s|$)|\$[a-zA-Z_][\w.:-]*(?=\s|$)/gu;
      for (const match of text.matchAll(pattern)) {
        const raw = match[0];
        const file = refs.get(match[1]);
        const grill = value.grillMe && raw.endsWith("grill-me");
        if (!file && !grill && !raw.startsWith("$")) continue;
        if (match.index > end)
          parts.push({
            type: "text",
            text: text.slice(end, match.index),
            marks,
          });
        parts.push(
          file
            ? token(file.label, file.type, raw, file.refId)
            : token(
                grill ? "Grill-Me" : raw.slice(1),
                grill ? "workbench" : "skill",
                raw,
                "",
                !!grill,
              ),
        );
        end = match.index + raw.length;
      }
      if (end < text.length)
        parts.push({ type: "text", text: text.slice(end), marks });
    }
    // Only convert the formatting the composer can reproduce. Preserve raw
    // paths, HTML, unrecognised syntax and attachment positions verbatim.
    const parsed = /[*]|\]\(/.test(body) ? fromMarkdown(body) : null;
    const paragraph = parsed?.children[0];
    if (paragraph?.type === "paragraph" && parsed?.children.length === 1) {
      type InlineNodes = typeof paragraph.children;
      function walk(
        nodes: InlineNodes,
        marks: NonNullable<JSONContent["marks"]> = [],
      ) {
        for (const node of nodes) {
          if (node.type === "strong" || node.type === "emphasis") {
            walk(node.children, [
              ...marks,
              { type: node.type === "strong" ? "bold" : "italic" },
            ]);
          } else if (node.type === "link" && safeLink(node.url)) {
            walk(node.children, [
              ...marks,
              { type: "link", attrs: { href: node.url } },
            ]);
          } else {
            append(
              body.slice(
                node.position!.start.offset,
                node.position!.end.offset,
              ),
              marks,
            );
          }
        }
      }
      const start = paragraph.position!.start.offset!;
      if (start) append(body.slice(0, start));
      walk(paragraph.children);
      append(body.slice(paragraph.position!.end.offset!));
    } else append(body);
    return heading
      ? { type: "heading", attrs: { level: heading[1].length }, content: parts }
      : { type: "paragraph", content: parts };
  });
  return { ...value, doc: { type: "doc", content } };
}
