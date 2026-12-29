import { fromMarkdown } from "mdast-util-from-markdown";
import { indexCommands } from "@/store/commandCatalog.logic";
import type { AgentCommandItem } from "@prism-rover/protocol";
import { Editor, Mark, Node, type JSONContent } from "@tiptap/core";
import { Blockquote } from "@tiptap/extension-blockquote";
import { Bold } from "@tiptap/extension-bold";
import { Code } from "@tiptap/extension-code";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Document } from "@tiptap/extension-document";
import { HardBreak } from "@tiptap/extension-hard-break";
import { Heading } from "@tiptap/extension-heading";
import { Italic } from "@tiptap/extension-italic";
import {
  BulletList,
  ListItem,
  ListKeymap,
  OrderedList,
} from "@tiptap/extension-list";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Strike } from "@tiptap/extension-strike";
import { Text } from "@tiptap/extension-text";
import { UndoRedo } from "@tiptap/extensions";
import type { ContextAttachment } from "@prism-rover/protocol";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    link: {
      setLink: (attributes: {
        href: string;
        target?: string | null;
        rel?: string | null;
      }) => ReturnType;
      unsetLink: () => ReturnType;
    };
  }
}
export type Message = {
  draftTarget?:import("@/store/draftTarget.logic").DraftTarget;
  submission?:import("@/store/submission.logic").Submission;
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
      relay: { default: null },
      grill: { default: false },
    };
  },
  renderHTML({ node }) {
    const a = node.attrs;
    const prefixMap: Record<string, string> = {
      terminal: "⌘ ",
      delegate: "@ ",
      diff_comment: "✎ ",
      thread_ref: "↗ ",
      file: "@ ",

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
        title: a.refId ? a.label : a.raw || a.label,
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

// Lightweight link mark without @tiptap/extension-link (avoids bundling linkifyjs).
export const SafeLink = Mark.create({
  name: "link",
  priority: 1000,
  keepOnSplit: false,
  inclusive: false,
  addAttributes() {
    return {
      href: {
        default: null,
        parseHTML: (el) => {
          const href = el.getAttribute("href");
          return href && safeLink(href) ? href : null;
        },
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'a[href]:not([href *= "javascript:" i])',
        getAttrs: (dom) => {
          const href = (dom as HTMLElement).getAttribute("href");
          return href && safeLink(href) ? { href } : false;
        },
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    const href = typeof HTMLAttributes.href === "string" ? HTMLAttributes.href : "";
    if (!safeLink(href)) {
      return ["a", { rel: "noopener noreferrer nofollow" }, 0];
    }
    return [
      "a",
      {
        ...HTMLAttributes,
        href,
        rel: "noopener noreferrer nofollow",
        target: "_blank",
      },
      0,
    ];
  },
  addCommands() {
    return {
      setLink:
        (attributes) =>
        ({ chain }) => {
          if (!attributes.href || !safeLink(attributes.href)) return false;
          return chain()
            .setMark(this.name, { href: attributes.href })
            .setMeta("preventAutolink", true)
            .run();
        },
      unsetLink:
        () =>
        ({ chain }) =>
          chain()
            .unsetMark(this.name, { extendEmptyMarkRange: true })
            .setMeta("preventAutolink", true)
            .run(),
    };
  },
});

const COMPOSER_EXTENSIONS = [
  Document,
  Paragraph,
  Text,
  HardBreak,
  UndoRedo,
  Bold,
  Italic,
  Strike,
  Code,
  CodeBlock,
  Heading,
  Blockquote,
  BulletList,
  OrderedList,
  ListItem,
  ListKeymap,
  SafeLink,
  Reference,
];

export function buildEditor(
  element: HTMLElement,
  doc: JSONContent,
  disabled: boolean,
) {
  return new Editor({
    element,
    content: doc,
    extensions: COMPOSER_EXTENSIONS,
    editable: !disabled,
    injectCSS: false,
    enableInputRules: true,
    enablePasteRules: false,
  });
}
export function documentOf(value: Message): JSONContent {
  if (value.doc) return value.doc;
  const restored = restoreMessage(value).doc!;
  // Legacy draft records have attachments without a corresponding token.
  // Rebuild tokens that already exist in their original document positions.
  const missing = value.attachments.filter(a => a.refId && !value.text.includes("[[ref:" + a.refId + "]]"));
  if (!missing.length) return restored;
  const lines = restored.content ?? [];
  const last = lines.at(-1);
  const paragraph:JSONContent = last?.type === "paragraph" ? last : {type:"paragraph"};
  if (paragraph !== last) lines.push(paragraph);
  paragraph.content ??= [];
  for (const a of missing) paragraph.content.push(token(a.label,a.type,"",a.refId));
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
        if (a.kind === "delegate") return "[[to:" + a.refId + "]]";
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
  relay?: import("@prism-rover/protocol").DelegationRoute,
) => ({ type: "roverRef", attrs: { label, kind, raw, refId, grill, ...(relay ? {relay} : {}) } });
export const newRef = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) =>
    n.toString(36),
  ).join("");

// Rebuild references & rich blocks in place from the persisted wire text. Never append a
// second copy of a file or turn a literal path into an agent command.
export function restoreMessage(value: Message, commands?: readonly AgentCommandItem[]): Message {
  const catalogue = commands && indexCommands(commands);
  const refs = new Map(value.attachments.map((a) => [a.refId, a]));

  function parseInline(body: string): JSONContent[] {
    const parts: JSONContent[] = [];
    function append(text: string, marks: JSONContent["marks"] = []) {
      let end = 0;
      const pattern =
        /\[\[ref:([a-z0-9]+)\]\]|[^\s\w]grill-me(?=\s|$)|[$/][a-zA-Z_][\w.:-]*(?=\s|$)/gu;
      for (const match of text.matchAll(pattern)) {
        const raw = match[0];
        const file = refs.get(match[1]);
        const grill = value.grillMe && raw.endsWith("grill-me");
        const boundary = match.index === 0 || /[\s\p{Script=Han}，。；：、（(]/u.test(text[match.index - 1]);
        const plain = !marks.some(m => m.type === "code" || m.type === "link");
        const skill = plain && boundary && raw.startsWith("$") && !/^\$[A-Z_][A-Z_\d]*$/.test(raw);
        const command = plain && boundary && raw.startsWith("/") ? catalogue?.get(raw) : undefined;
        if (!file && !grill && !skill && !command) continue;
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
                grill ? "Grill-Me" : command?.serverName || raw.slice(1),
                grill ? "workbench" : command?.category ?? "skill",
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
    // Only convert inline formatting the composer can reproduce. Preserve raw
    // paths, HTML, unrecognised syntax and attachment positions verbatim.
    const parsed = /[*`~]|\]\(/.test(body) ? fromMarkdown(body) : null;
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
          } else if (node.type === "inlineCode") {
            parts.push({
              type: "text",
              text: node.value,
              marks: [...marks, { type: "code" }],
            });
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
    return parts;
  }

  const rawLines = value.text.split("\n");
  const content: JSONContent[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];

    // Fenced code block: ```lang ... ```
    const fenceOpen = line.match(/^```([\w+-]*)\s*$/);
    if (fenceOpen) {
      let endIdx = -1;
      for (let j = i + 1; j < rawLines.length; j++) {
        if (/^```\s*$/.test(rawLines[j])) {
          endIdx = j;
          break;
        }
      }
      if (endIdx !== -1) {
        const codeBody = rawLines.slice(i + 1, endIdx).join("\n");
        content.push({
          type: "codeBlock",
          attrs: { language: fenceOpen[1] || null },
          content: codeBody ? [{ type: "text", text: codeBody }] : [],
        });
        i = endIdx + 1;
        continue;
      }
    }

    // Consecutive bullet list items: `- item` or `* item`
    if (/^[-*] /.test(line)) {
      const items: JSONContent[] = [];
      while (i < rawLines.length && /^[-*] /.test(rawLines[i])) {
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInline(rawLines[i].slice(2)) }],
        });
        i++;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    // Consecutive ordered list items: `1. item`
    const ordMatch = line.match(/^(\d+)\. /);
    if (ordMatch) {
      const start = Number(ordMatch[1]) || 1;
      const items: JSONContent[] = [];
      while (i < rawLines.length) {
        const m = rawLines[i].match(/^\d+\. /);
        if (!m) break;
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInline(rawLines[i].slice(m[0].length)) }],
        });
        i++;
      }
      content.push({ type: "orderedList", attrs: { start }, content: items });
      continue;
    }

    // Consecutive blockquote lines: `> quote`
    if (/^> ?/.test(line)) {
      const quoteParas: JSONContent[] = [];
      while (i < rawLines.length && /^> ?/.test(rawLines[i])) {
        const qLine = rawLines[i].replace(/^> ?/, "");
        quoteParas.push({ type: "paragraph", content: parseInline(qLine) });
        i++;
      }
      content.push({ type: "blockquote", content: quoteParas });
      continue;
    }

    const heading = line.match(/^(#{1,6}) /);
    if (heading) {
      content.push({
        type: "heading",
        attrs: { level: heading[1].length },
        content: parseInline(line.slice(heading[0].length)),
      });
    } else {
      content.push({ type: "paragraph", content: parseInline(line) });
    }
    i++;
  }

  return { ...value, doc: { type: "doc", content } };
}
