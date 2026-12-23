import {Outlet} from "@/platform/Outlet";
import { allowed,activeGit } from "@/platform/workspaces";
import { createPortal } from "react-dom";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Editor } from "@tiptap/core";
import {
  Folder,
  FileText,
  Lightbulb,
  Terminal,
  Plug,
  MessageCircleQuestion,
  MessageSquareDashed,
  MessagesSquare,
  Layers,
  FileDiff,
  ShieldCheck,
  ScanText,
  SquaresUnite,
  PanelLeft,
  Plus,
  Command,
} from "lucide-react";
import type {
  ContextAttachment,
  AgentCommandItem,
} from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import { useKeys, keyCombo } from "../modals/Shortcuts";
import { promptDraft, useCommands } from "@/store/extensions";
import { ComposerActions, type Tool } from "./ComposerActions";
import { WORKBENCH_COMMANDS } from "./workbenchCommands";
import { SelectionToolbar } from "./SelectionToolbar";
import { ProjectReference } from "./ProjectReference";
import {
  buildEditor,
  documentOf,
  newRef,
  serialize,
  token,
  type Message,
} from "./PromptExtras";
import { isSoftwareKeyboardOpen } from "@/lib/softwareKeyboard";
import { platform } from "@/platform";
import { Modal } from "../ui/Modal";
type Props = {
  autoFocus?: boolean;
  value: Message;
  onChange: (m: Message) => void;
  plan: boolean;
  toggle: () => void;
  submit: () => void;
  onHistoryNav?: (dir: "up" | "down") => boolean;
  onStash?: () => void;
  disabled: boolean;
  provider: string;
  roleId?: string;
  worktree: string;
  threadId?: string;
  children: ReactNode;
};
const commandHints: Record<string, string> = {
  "/model": "选择模型与思考强度",
  "/diff": "查看当前 Git 差异",
  "/review": "审查当前更改",
  "/approvals": "查看或调整审批策略",
  "/compact": "压缩对话上下文",
  "/new": "开始新对话",
  "/plan": "先讨论实施计划",
  "/clear": "清空当前对话",
  "/cost": "查看用量与费用",
  "/doctor": "检查安装与配置",
  "/mcp": "查看 MCP 服务与工具",
};
const icons: Record<string, typeof Lightbulb> = {
  "/model": Layers,
  "/mcp": Plug,
  "/diff": FileDiff,
  "/review": ScanText,
  "/approvals": ShieldCheck,
  "/compact": SquaresUnite,
  "/new": Plus,
  "/status": PanelLeft,
};
function liftAtStart(ed: Editor) {
  const { empty, $from } = ed.state.selection;
  return (
    ed.isEditable &&
    empty &&
    $from.parentOffset === 0 &&
    ed.isActive("listItem") &&
    ed.commands.liftListItem("listItem")
  );
}
type Search = {
  chatId?: string;
  menu: "at" | "workbench" | "agent" | "project";
  query: string;
  from: number;
  to: number;
};
export function PromptInput({
  value,
  autoFocus,
  onChange,
  plan,
  toggle,
  submit,
  onHistoryNav,
  onStash,
  disabled,
  provider,
  roleId,
  worktree,
  threadId,
  children,
}: Props) {
  const zh = store((s) => s.locale === "zh"),
    keys = useKeys(),
    grill = store((s) => s.grillDraft);
  const { visible } = useCommands(provider, worktree, threadId, !threadId,roleId);
  const [search, show] = useState<Search>(),
    [idx, pick] = useState(0),
    [paths, list] = useState<{ path: string;folderId?:string;label?:string }[]>([]);
  const [preview, inspect] = useState<ContextAttachment>();
  const [mounted, setMounted] = useState<Editor>();
  const editor = useRef<Editor | null>(null),
    root = useRef<HTMLDivElement>(null),
    upload = useRef<HTMLInputElement>(null);
  const files = useRef(new Map(value.attachments.map((a) => [a.refId!, a])));
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);
  const navigated = useRef(false);
  const popup = useRef<HTMLDivElement>(null);
  const range = useRef<{ from: number; to: number } | undefined>(undefined);
  const handler = useRef<(e: KeyboardEvent) => boolean>(() => false);
  const update = useRef(onChange);
  update.current = onChange;
  const changes = useRef<(ed: Editor) => void>(() => {});
  const refs = useRef<(f: File[], pos?: number) => void>(() => {});
  const query = search?.query.toLowerCase() ?? "";
  const repos = store((s) => s.repos),
    trees = store((s) => s.worktrees);
  const target = trees.find((t) => t.id === worktree);
  const threads = store((s) => s.threads);
  const host = store((s) => s.activeNodeId);
  const chats = useMemo(() => {
    if (!target) return [];
    const projects = new Map(repos.map((r) => [r.id, r.name]));
    const ready = new Map(
      trees
        .filter((w) => w.repoId !== target.repoId && w.status === "ready")
        .map((w) => [w.id, w]),
    );
    return threads
      .flatMap((chat) => {
        const tree = ready.get(chat.worktreeId);
        const project = tree && projects.get(tree.repoId);
        if (!tree || !project) return [];
        const hint = chat.title.endsWith(" · " + tree.branch)
          ? chat.title
          : [chat.title, tree.branch].filter(Boolean).join(" · ");
        return [
          {
            chat,
            project,
            hint,
            keywords: (project + " " + hint).toLowerCase(),
          },
        ];
      })
      .sort((a, b) => b.chat.updatedAt.localeCompare(a.chat.updatedAt));
  }, [repos, trees, threads, target]);
  const source = search?.chatId
    ? chats.find((c) => c.chat.id === search.chatId)
    : undefined;
  function dismiss() {
    show(undefined);
    range.current = undefined;
    editor.current?.commands.focus();
  }
  const git = store(activeGit);
  const work = WORKBENCH_COMMANDS.filter(c=>allowed(c.id,git)).filter(
    (c) =>
      (threadId ||
        [
          "grill-me",
          "settings",
          "doctor",
          "theme",
          "diff",
          "files",
          "terminal",
          "ports",
          "worktree",
        ].includes(c.id)) &&
      (c.name + " " + c.descZh + " " + c.descEn).toLowerCase().includes(query),
  );
  const cmds = visible.filter(c=>allowed(c.name,git)).filter((c) =>
    (
      c.name +
      " " +
      c.category +
      " " +
      (zh && c.category === "builtin" ? (commandHints[c.name] ?? "") : "") +
      " " +
      (c.category === "mcp" ? "" : c.description)
    )
      .toLowerCase()
      .includes(query),
  );
  useEffect(() => {
    list([]);
    if (search?.menu !== "at") return;
    let active = true;
    const timer = setTimeout(() => {
      void store
        .getState()
        .searchWorktreeFiles(search.query)
        .then((f) => {
          if (active) list(f);
        });
    }, 90);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [search, worktree]);
  useEffect(() => {
    pick(0);
    navigated.current = false;
  }, [search]);
  useLayoutEffect(() => {
    const anchor = root.current?.closest<HTMLElement>(".prompt-box");
    const panel = popup.current;
    if (!search || !anchor || !panel) return;
    const viewport = window.visualViewport;
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const gap = (viewport?.height ?? innerHeight) <= 250 ? 3 : 8;
      const above = box.top - top - gap * 2,
        below = top + (viewport?.height ?? innerHeight) - box.bottom - gap * 2;
      const up = above >= 120 || above >= below;
      panel.style.width = box.width + "px";
      panel.style.left = box.left + "px";
      panel.style.maxHeight =
        Math.max(0, Math.min(search.chatId ? 400 : 320, up ? above : below)) +
        "px";
      panel.style.top = up ? "auto" : box.bottom + gap + "px";
      panel.style.bottom = up ? innerHeight - box.top + gap + "px" : "auto";
    };
    const close = (e: Event) => {
      const el = e.target as Node;
      if (!panel.contains(el) && !root.current?.contains(el)) {
        range.current = undefined;
        show(undefined);
      }
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    observer.observe(panel);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    document.addEventListener("pointerdown", close, true);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
      document.removeEventListener("pointerdown", close, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [search]);
  useLayoutEffect(() => {
    const panel = popup.current;
    const item = panel?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!panel || !item) return;
    if (item.offsetTop < panel.scrollTop) panel.scrollTop = item.offsetTop;
    else if (
      item.offsetTop + item.offsetHeight >
      panel.scrollTop + panel.clientHeight
    )
      panel.scrollTop = item.offsetTop + item.offsetHeight - panel.clientHeight;
  }, [search, idx]);
  function replace(nodes: ReturnType<typeof token>[], space = true) {
    const ed = editor.current;
    if (!ed || !ed.isEditable) return;
    const pos = range.current ?? ed.state.selection;
    range.current = undefined;
    show(undefined);
    ed.chain()
      .focus()
      .insertContentAt(
        { from: pos.from, to: pos.to },
        nodes.flatMap((n) => (space ? [n, { type: "text", text: " " }] : [n])),
      )
      .run();
  }
  function attach(a: ContextAttachment) {
    const id = newRef();
    files.current.set(id, { ...a, refId: id });
    replace([token(a.label, a.type, "", id)]);
  }
  function command(c: AgentCommandItem) {
    const draft = promptDraft(c);
    if (draft) {
      const ed = editor.current;
      if (!ed) return;
      const { from, to } = range.current ?? ed.state.selection;
      range.current = undefined;
      show(undefined);
      ed.chain().focus().insertContentAt({ from, to }, { type: "text", text: draft + " " }).run();
      return;
    }
    replace([
      token(
        c.serverName || c.name.replace(/^\//, ""),
        c.category,
        provider === "codex" && c.category === "skill"
          ? "$" + c.name.replace(/^\//, "")
          : c.name,
      ),
    ]);
  }
  function action(id: string) {
    const ed = editor.current;
    if (!ed) return;
    const prefix = keys.workbench;
    show(undefined);
    if (id === "grill-me") {
      const raw = prefix + id;
      if (!range.current) range.current = { from: 1, to: 1 };
      replace([token("Grill-Me", "workbench", raw, "", true)]);
      return;
    }
    if (id === "btw") {
      const pos = range.current ?? ed.state.selection;
      range.current = undefined;
      ed.chain()
        .focus()
        .insertContentAt({ from: pos.from, to: pos.to }, { type: "text", text: "/btw " })
        .run();
      return;
    }
    if (range.current && range.current.from !== range.current.to)
      ed.commands.deleteRange(range.current);
    range.current = undefined;
    const s = store.getState();
    switch (id) {
      case "settings":
        s.openSettings("general");
        break;
      case "doctor":
        s.openSettings("doctor");
        break;
      case "theme":
        s.setThemePreference(
          s.themePreference === "dark"
            ? "light"
            : s.themePreference === "light"
              ? "system"
              : "dark",
        );
        break;
      case "worktree":
        s.setModal("newWorktreeOpen", true);
        break;
      case "remote":
        void s.toggleRemoteControl(!s.remoteControlEnabled);
        break;
      case "handoff":
        s.setModal("handoffOpen", true);
        break;
      case "diff":
      case "files":
      case "ports":
        s.toggleInspectorTab(id);
        break;
      case "terminal":
        if (window.innerWidth < 768) s.setMobileTab("pty");
        else s.toggleInspectorTab("pty");
        break;
    }
  }
  const validPaths = paths.filter(
    (f) => f && typeof f.path === "string" && f.path.length > 0,
  );
  const folders = Array.from(
    new Set(
      validPaths
        .filter((f) => !f.folderId)
        .flatMap(({ path }) =>
          path
            .split("/")
            .slice(0, -1)
            .map((_, i, parts) => parts.slice(0, i + 1).join("/") + "/"),
        ),
    ),
  )
    .filter((f) => f.toLowerCase().includes(query))
    .slice(0, 8);
  const rows =
    search?.menu === "workbench"
      ? work.map((c) => ({
          label: keys.workbench + c.name,
          hint: zh ? c.descZh : c.descEn,
          Icon: Command,
          run: () => action(c.id),
        }))
      : search?.menu === "agent"
        ? [
            ...(threadId && "btw".includes(query)
              ? [
                  {
                    label: keys.agent + "btw",
                    hint: zh
                      ? "发起不污染主上下文的浮层快问（Esc 即关）"
                      : "Ask an ephemeral side question without polluting main context",
                    Icon: MessageSquareDashed,
                    run: () => action("btw"),
                  },
                ]
              : []),
            ...(!visible.some((c) => c.name === "/grill-me") &&
            "grill-me".includes(query)
              ? [
                  {
                    label: keys.agent + "grill-me",
                    hint: zh
                      ? "逐步澄清任务需求"
                      : "Clarify the task step by step",
                    Icon: MessageCircleQuestion,
                    run: () => action("grill-me"),
                  },
                ]
              : []),
            ...cmds.map((c) => ({
              label: c.name,
              hint:
                c.category === "mcp"
                  ? "MCP"
                  : zh && c.category === "builtin"
                    ? (commandHints[c.name] ?? c.description)
                    : c.description,
              Icon: c.category === "mcp" ? Plug : (icons[c.name] ?? Lightbulb),
              run: () => command(c),
            })),
          ]
        : search?.menu === "project"
          ? chats
              .filter((c) => c.keywords.includes(query))
              .map(({ chat, project, hint }) => ({
                label: project,
                hint,
                Icon: MessagesSquare,
                run: () => show({ ...search, chatId: chat.id }),
              }))
          : [
              ...(!query && threadId
                ? [
                    {
                      label: zh ? "活动终端" : "Active terminal",
                      hint: "",
                      Icon: Terminal,
                      run: () =>
                        attach({ type: "terminal", label: "Terminal" }),
                    },
                    {
                      label: zh ? "工作区更改" : "Changes",
                      hint: "",
                      Icon: FileText,
                      run: () =>
                        attach({ type: "diff_comment", label: "Diff" }),
                    },
                  ]
                : []),
              ...folders.map((path) => ({
                label: path,
                hint: zh ? "目录" : "Folder",
                Icon: Folder,
                run: () => attach({ type: "file", path, label: path }),
              })),
              ...validPaths.map((f) => ({
                label: f.label ?? f.path,
                hint: "",
                Icon: FileText,
                run: () =>
                  attach({
                    type: "file",
                    path: f.path,
                    sourceId: f.folderId,
                    label: f.label ?? f.path,
                  }),
              })),
            ];
  function tool(item: Tool | AgentCommandItem) {
    const ed = editor.current;
    if (!ed || disabled) return;
    range.current = {
      from: ed.state.selection.from,
      to: ed.state.selection.to,
    };
    show(undefined);
    if (typeof item !== "string") return command(item);
    switch (item) {
      case "plan":
        toggle();
        return;
      case "upload":
        upload.current?.click();
        return;
      case "schedules":
      case "extensions":
        store.getState().openSettings(item);
        return;
      default:
        ed.commands.focus();
        show({ menu: item, query: "", ...range.current });
    }
  }
  useEffect(() => {
    if (threadId && grill?.threadId === threadId && !disabled) {
      store.setState({ grillDraft: null });
      action("grill-me");
    }
  }, [threadId, grill, disabled]);
  useEffect(() => {
    function compose(event:Event) {
      const ed=editor.current;
      if(event.defaultPrevented || !ed || disabled || !root.current?.getClientRects().length) return;
      const {text,file,attachment}=(event as CustomEvent<{
        text?: string; file?: File; attachment?: ContextAttachment;
      }>).detail;
      event.preventDefault();
      if (attachment) {
        range.current = undefined;
        attach(attachment);
        return;
      }
      if(text)ed.chain().focus("end").insertContent({type:"text",text:(ed.isEmpty?"":" ") +text}).run();
      if(file)refs.current([file]);
    }
    window.addEventListener("rover-compose",compose);
    return ()=>window.removeEventListener("rover-compose",compose);
  },[disabled]);
  handler.current = (e) => {
    const ed = editor.current;
    if (
      !ed ||
      disabled ||
      composingRef.current ||
      e.isComposing ||
      e.keyCode === 229 ||
      ed.view.composing
    )
      return false;
    // Guard against macOS/Linux CJK IME emitting Enter right after compositionend.
    if (
      e.key === "Enter" &&
      performance.now() - lastCompositionEndRef.current < 40
    ) {
      return false;
    }
    if (
      onStash &&
      (e.metaKey || e.ctrlKey) &&
      e.shiftKey &&
      e.key.toLowerCase() === "s"
    ) {
      e.preventDefault();
      onStash();
      return true;
    }
    if (e.key === "Backspace" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // Protect atomic inline chips: if cursor sits right after a roverRef, select it first before deleting.
      const { selection } = ed.state;
      if (selection.empty) {
        const before = selection.$from.nodeBefore;
        if (before && before.type.name === "roverRef") {
          ed.commands.setNodeSelection(selection.$from.pos - before.nodeSize);
          return true;
        }
      }
      return liftAtStart(ed);
    }
    if (keyCombo(e) === keys.upload) {
      tool("upload");
      return true;
    }
    if (e.shiftKey && e.key === "Tab") {
      toggle();
      return true;
    }
    if (search) {
      if (e.key === "Escape") {
        show(undefined);
        range.current = undefined;
        return true;
      }
      if (source) {
        if (e.key === "Enter" && !e.shiftKey) {
          if (!e.repeat)
            popup.current
              ?.querySelector<HTMLButtonElement>("[data-attach-chat]")
              ?.click();
          return true;
        }
        if (e.key === "Tab" && !e.shiftKey) {
          popup.current?.querySelector<HTMLElement>("button")?.focus();
          return true;
        }
        return false;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        navigated.current = true;
        if (rows.length)
          pick(
            (idx + (e.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length,
          );
        return true;
      }
      if (!e.shiftKey && (e.key === "Enter" || e.key === "Tab")) {
        // Typing a lone currency or heading marker is not an explicit choice.
        if (
          search.menu === "project" &&
          search.from !== search.to &&
          !search.query &&
          e.key === "Enter" &&
          !navigated.current
        ) {
          show(undefined);
          range.current = undefined;
          if (keys.project === "#") return ed.commands.splitBlock();
          submit();
          return true;
        }
        if (rows[idx]) {
          rows[idx].run();
          return true;
        }
        show(undefined);
        range.current = undefined;
      }
    }
    if (
      !search &&
      onHistoryNav &&
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !ed.isActive("codeBlock")
    ) {
      const textContent = ed.getText().trim();
      const { empty, $from } = ed.state.selection;
      const isFirstBlock = $from.index(0) === 0;
      const isLastBlock = $from.index(0) >= ed.state.doc.childCount - 1;
      const atBoundary =
        empty &&
        (!textContent || (e.key === "ArrowUp" ? isFirstBlock : isLastBlock));
      if (atBoundary && onHistoryNav(e.key === "ArrowUp" ? "up" : "down")) {
        return true;
      }
    }
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !platform.isMobileOS &&
      !isSoftwareKeyboardOpen() &&
      !ed.isActive("codeBlock") &&
      !ed.isActive("listItem")
    ) {
      submit();
      return true;
    }
    return false;
  };
  changes.current = (ed) => {
    const v = serialize(ed.getJSON(), files.current);
    update.current(v);
    const { $from, empty } = ed.state.selection;
    const str = $from.parent.textBetween(0, $from.parentOffset, "\n", " ");
    const word = str.match(/\S+$/)?.[0] ?? "";
    const slash = word.lastIndexOf(keys.agent);
    // Allow commands after prose, including CJK without a separating space.
    // Do not steal URLs, directory completions or a second slash.
    const inline =
      slash > 0 &&
      !word.startsWith(keys.at) &&
      !word.startsWith(keys.project) &&
      !word.slice(0, slash).includes(keys.agent) &&
      !/[.:\\]$/.test(word.slice(0, slash));
    const projectAt = word.lastIndexOf(keys.project);
    const inlineProject =
      projectAt > 0 &&
      /[\p{Script=Han}，。；：、（]$/u.test(word.slice(0, projectAt)) &&
      !word.startsWith(keys.at) &&
      !word.includes(keys.agent);
    const part = inline
      ? word.slice(slash)
      : inlineProject
        ? word.slice(projectAt)
        : word;
    const menu = (["at", "workbench", "project", "agent"] as const).find(
      (k) => part && part[0] === keys[k],
    );
    const q = part.slice(1);
    if (
      !empty ||
      ed.isActive("codeBlock") ||
      ed.isActive("code") ||
      !menu ||
      (menu === "agent" && (q.includes(keys.agent) || q.includes("\\"))) ||
      (menu === "project" &&
        (/^\d/.test(q) ||
          q.includes(keys.project) ||
          !chats.some((c) => c.keywords.includes(q.toLowerCase()))))
    ) {
      range.current = undefined;
      show(undefined);
      return;
    }
    range.current = { from: $from.pos - part.length, to: $from.pos };
    show({ menu, query: q, ...range.current });
  };
  refs.current = (inputs, pos) => {
    if (!inputs.length || disabled) return;
    if (inputs.length > 20) {
      store
        .getState()
        .showToast(
          zh ? "每次最多 20 个文件" : "Up to 20 files at once",
          "error",
        );
      return;
    }
    if (pos !== undefined) range.current = { from: pos, to: pos };
    const items = inputs.map((file) => ({ id: newRef(), file }));
    for (const { id, file } of items)
      files.current.set(id, { type: "external", label: file.name, refId: id });
    replace(items.map(({ id, file }) => token(file.name, "external", "", id)));
    const ed = editor.current;
    for (const { id, file } of items)
      void (async () => {
        try {
          if (
            file.type.startsWith("image/") &&
            provider === "api" &&
            ["image/png", "image/jpeg", "image/webp"].includes(file.type) &&
            file.size <= 400000
          ) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            let binary = "";
            for (let i = 0; i < bytes.length; i += 8192)
              binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
            files.current.set(id, {
              type: "image",
              label: file.name,
              refId: id,
              mime: file.type,
              content: btoa(binary),
            });
          } else {
            if (
              file.size > 256 * 1024 ||
              /^(?:\.env(?:\..*)?|id_rsa|id_ed25519|.*\.(pem|key|p12))$/i.test(
                file.name,
              )
            )
              throw Error();
            const text = new TextDecoder("utf-8", { fatal: true }).decode(
              await file.arrayBuffer(),
            );
            if (!text || text.includes("\0")) throw Error();
            files.current.set(id, {
              type: "external",
              label: file.name,
              refId: id,
              snippet: text,
            });
          }
        } catch {
          files.current.set(id, {
            type: "external",
            label: file.name,
            refId: id,
            content: "unavailable",
          });
          store
            .getState()
            .showToast(
              zh
                ? "无法读取文件，请选择 256 KB 以内的非敏感文本文件。"
                : "Choose a non-sensitive UTF-8 text file up to 256 KB.",
              "error",
            );
        }
        if (ed && !ed.isDestroyed)
          update.current(serialize(ed.getJSON(), files.current));
      })();
  };
  useLayoutEffect(() => {
    const ed = buildEditor(root.current!, documentOf(value), disabled);
    editor.current = ed;
    setMounted(ed);
    if (autoFocus) ed.commands.focus("end");
    ed.setOptions({
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": threadId
            ? zh
              ? "会话消息"
              : "Message"
            : zh
              ? "新任务"
              : "New task",
        },
        handleKeyDown: (_, e) => handler.current(e),
        handleDOMEvents: {
          compositionstart: () => {
            composingRef.current = true;
            return false;
          },
          compositionend: () => {
            composingRef.current = false;
            lastCompositionEndRef.current = performance.now();
            return false;
          },
          beforeinput: (_, e) => {
            if (
              e.inputType === "deleteContentBackward" &&
              e.cancelable &&
              !e.isComposing &&
              !composingRef.current &&
              liftAtStart(ed)
            ) {
              e.preventDefault();
              return true;
            }
            return false;
          },
        },
        handlePaste: (view, e) => {
          if (e.clipboardData?.files.length) {
            refs.current(Array.from(e.clipboardData.files));
            return true;
          }
          // Strip rich HTML formatting on paste so copied web/IDE snippets never
          // get double-styled or drop lines inside lists (t3code #25180/#55105).
          const plain = e.clipboardData?.getData("text/plain");
          const html = e.clipboardData?.getData("text/html");
          if (plain && html) {
            e.preventDefault();
            const normalized = plain.replace(/\r\n/g, "\n");
            view.dispatch(view.state.tr.insertText(normalized));
            return true;
          }
          return false;
        },
        handleDrop: (view, e) => {
          if (!e.dataTransfer?.files.length) return false;
          refs.current(
            Array.from(e.dataTransfer.files),
            view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos,
          );
          return true;
        },
        handleClick: (view, _, e) => {
          const targetEl = e.target as HTMLElement;
          const removeId = targetEl.closest<HTMLElement>(
            "[data-rover-ref-remove]",
          )?.dataset.roverRefRemove;
          if (removeId && !disabled) {
            e.preventDefault();
            let foundPos: number | null = null;
            let foundSize = 0;
            view.state.doc.descendants((node, pos) => {
              if (node.type.name === "roverRef" && node.attrs?.refId === removeId) {
                foundPos = pos;
                foundSize = node.nodeSize;
                return false;
              }
              return true;
            });
            if (foundPos !== null) {
              view.dispatch(
                view.state.tr.delete(foundPos, foundPos + foundSize),
              );
              files.current.delete(removeId);
              changes.current(ed);
            }
            return true;
          }
          const id = targetEl.closest<HTMLElement>("[data-id]")?.dataset.id;
          if (id && files.current.has(id)) {
            inspect(files.current.get(id));
            return true;
          }
          return false;
        },
      },
    });
    ed.on("update", () => changes.current(ed));
    ed.on("selectionUpdate", ({ transaction }) => {
      if (!transaction.docChanged) {
        range.current = undefined;
        show(undefined);
      }
    });
    return () => {
      ed.destroy();
      editor.current = null;
    };
  }, [zh, threadId, worktree]);
  useEffect(() => {
    const onRefocus = () => {
      if (!disabled) editor.current?.commands.focus("end");
    };
    window.addEventListener("rover-focus-composer", onRefocus);
    return () => window.removeEventListener("rover-focus-composer", onRefocus);
  }, [disabled]);
  useLayoutEffect(() => {
    editor.current?.setEditable(!disabled, false);
  }, [disabled]);
  useLayoutEffect(() => {
    const ed = editor.current;
    if (ed && !value.text && !value.attachments.length && !ed.isEmpty) {
      ed.commands.clearContent(false);
      show(undefined);
      range.current = undefined;
    }
  }, [value]);
  return (
    <>
      {mounted && !mounted.isDestroyed && !disabled && !search && (
        <SelectionToolbar editor={mounted} zh={zh} />
      )}
      {search &&
        !disabled &&
        createPortal(
          <div
            ref={popup}
            role={source ? "group" : "listbox"}
            className={source ? "project-reference" : "composer-options"}
            aria-label={
              search.menu === "project"
                ? zh
                  ? "引用其他项目的对话"
                  : "Reference project chat"
                : undefined
            }
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                dismiss();
              }
            }}
          >
            {source ? (
              <ProjectReference
                key={JSON.stringify([host, worktree, source.chat.id])}
                chat={source.chat}
                project={source.project}
                provider={provider}
                add={attach}
                back={() => {
                  show({ ...search, chatId: undefined });
                  editor.current?.commands.focus();
                }}
                close={dismiss}
              />
            ) : (
              <>
                {rows.length === 0 && (
                  <p>
                    {search.menu === "project"
                      ? zh
                        ? "其他项目暂无可引用的会话"
                        : "No available chats in other projects"
                      : zh
                        ? "未找到匹配项"
                        : "No matches"}
                  </p>
                )}
                {rows.map(({ label, hint, Icon, run }, i) => (
                  <Action
                    type="button"
                    key={i}
                    id={"rover-option-" + i}
                    role="option"
                    aria-selected={i === idx}
                    aria-label={
                      search.menu === "project" ? label + " · " + hint : label
                    }
                    onPointerMove={(e) => {
                      if (e.pointerType === "mouse") pick(i);
                    }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={run}
                  >
                    <Icon size={15} />
                    <span>
                      {search.menu === "agent"
                        ? label.replace(/^\//, "")
                        : label}
                    </span>
                    {hint && <small>{hint}</small>}
                  </Action>
                ))}
              </>
            )}
          </div>,
          root.current?.closest(".rover-root") ?? document.body,
        )}
      <div
        ref={root}
        className="rich-message"
        data-empty={!value.text || undefined}
        data-placeholder={
          disabled
            ? zh
              ? "此设备只有查看权限"
              : "Read-only"
            : zh
              ? `描述任务，${keys.at} 引用文件，${keys.project} 引用其他项目的对话…`
              : `Describe a task, ${keys.at} files or ${keys.project} project chats…`
        }
      />
      <input
        type="file"
        hidden
        multiple
        ref={upload}
        onChange={(e) => {
          refs.current(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      {value.attachments
        .filter((a) => a.type === "external" && !a.snippet)
        .map((a) => (
          <small className="danger px-4" key={a.refId}>
            {a.label} ·{" "}
            {a.content
              ? zh
                ? "不可用，点击文件移除"
                : "Unavailable, click file to remove"
              : "…"}
          </small>
        ))}
      <Outlet at="composer"/>
      <div className="compose-bar">
        <ComposerActions
          disabled={disabled}
          plan={plan}
          select={tool}
          commands={visible}
        />
        {children}
      </div>
      {preview && (
        <Modal open onClose={() => inspect(undefined)} title={preview.label}>
          <div className="desk-pane">
            {preview.type === "image" ? (
              <img
                alt={preview.label}
                src={"data:" + preview.mime + ";base64," + preview.content}
              />
            ) : (
              <pre>{preview.snippet || preview.path || preview.label}</pre>
            )}
            <Action
              onClick={() => {
                const ed = editor.current;
                let pos = -1;
                ed?.state.doc.descendants((n, i) => {
                  if (n.attrs.refId === preview.refId) pos = i;
                });
                if (pos >= 0)
                  ed?.commands.deleteRange({ from: pos, to: pos + 1 });
                inspect(undefined);
              }}
            >
              {zh ? "移除引用" : "Remove reference"}
            </Action>
          </div>
        </Modal>
      )}
    </>
  );
}
