import { useInterface } from "@/store/interfacePreferences";
import { isMac } from "@/shortcuts/bindings";
import {draftSelections} from "./chatPosition";
import {relayTargets} from "./delegationRoute.logic";
import {isDelegatedThread} from "./needsYou.logic";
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
  Fragment,
} from "react";
import type { Editor } from "@tiptap/core";
import { Selection } from "@tiptap/pm/state";
import { closeHistory } from "@tiptap/pm/history";

// A click on × is a separate operation even if the file was just attached.
// The editor's undo stack keeps the refId, so retain its source for the same
// editor lifetime. serialize() visits only chips still present in the document.
function removeReference(ed: Editor, refId: string) {
  if (!ed.isEditable) return;
  let pos: number | undefined;
  ed.state.doc.descendants((node, offset) => {
    if (node.type.name === "roverRef" && node.attrs.refId === refId) pos = offset;
  });
  if (pos === undefined) return;
  ed.view.dispatch(closeHistory(ed.state.tr).delete(pos, pos + 1));
  ed.view.dispatch(closeHistory(ed.state.tr));
}
import {
  Bot,
  Folder,
  FileText,
  Lightbulb,
  Terminal,
  Plug,
  MessageCircleQuestion,
  MessageSquareDashed,
  MessagesSquare,
  Server,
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
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import { Action } from "../ui/Controls";
import { useKeys, keyCombo } from "../modals/Shortcuts";
import { promptDraft, useCommands } from "@/store/extensions";
import { ComposerActions, type DraftTools, type Tool } from "./ComposerActions";
import { WORKBENCH_COMMANDS } from "./workbenchCommands";
import {
  detectInlineCommandTrigger,
  shouldSubmitOnEnter,
  modifierSend,
  shouldTriggerHistoryNav,
  chatMention,
  type PromptMenuKind,
} from "./promptInput.logic";
import { SelectionToolbar } from "./SelectionToolbar";
import { ProjectReference } from "./ProjectReference";
import { RemoteConversations } from "./RemoteConversations";
import { initialTransport } from "@/store/useWorkbenchStore";
import { trustedSource } from "@/store/referenceRelay";
import { distinctHost } from "@/store/groups.logic";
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
// Session navigation and edit shortcuts run in the same frame as the
// user's next action. Tiptap commands.focus() defers focus to the next
// paint, which can dismiss a newly opened menu or collapse a new selection.
function focusEndNow(ed: Editor) {
  if (ed.isDestroyed || !ed.isEditable) return;
  const end = Selection.atEnd(ed.state.doc);
  const tr = ed.state.tr;
  if (!end.eq(tr.selection)) tr.setSelection(end);
  ed.view.dispatch(tr.scrollIntoView());
  ed.view.focus();
}

type Props = {
  autoFocus?: boolean;
  value: Message;
  onChange: (m: Message) => void;
  plan: boolean;
  toggle: () => void;
  submit: () => void;
  openUsage: (selected: string) => void;
  onHistoryNav?: (dir: "up" | "down") => boolean;
  continueHere?: (anchor:HTMLElement)=>void;
  drafts?: DraftTools;
  disabled: boolean;
  sending?: boolean;
  provider: string;
  roleId?: string;
  draftSelection?: {model?:string; profileId?:string; instanceId?:string};
  worktree: string;
  threadId?: string;
  startSideChat?: () => void;
  prediction?: string;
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
  remote?: {id:string;label:string;destination:string};
  chatId?: string;
  menu: PromptMenuKind;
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
  openUsage,
  onHistoryNav,
  continueHere,
  drafts,
  disabled,
  sending,
  provider,
  roleId,
  draftSelection,
  worktree,
  threadId,
  startSideChat,
  prediction = "",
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
  const draftScope = JSON.stringify([host, worktree, threadId]);
  const currentDoc=useRef(value.doc);
  useLayoutEffect(()=>{currentDoc.current=value.doc;},[value.doc]);
  const nodes = store(s=>s.nodes);
  const hostName = nodes.find(n => n.id === host)?.name;
  const others = host && trustedSource(initialTransport,nodes.find(n=>n.id===host))
    ? nodes.filter(n=>n.id!==host && trustedSource(initialTransport,n)).map(n=>({
      id:n.id,label:distinctHost(n.id,nodes.map(node=>({nodeId:node.id,name:node.name}))),
      destination:distinctHost(host,nodes.map(node=>({nodeId:node.id,name:node.name}))),
    })) : [];
  const agents = store((s) => s.agents);
  const profiles = store((s) => s.apiProfiles);
  const repo = repos.find(r => r.id === target?.repoId);
  const forge = /(?:^|[/:@])github\.com[/:]/i.test(repo?.remoteUrl ?? "") ? "github"
    : /(?:^|[/:@])gitlab\.com[/:]/i.test(repo?.remoteUrl ?? "") ? "gitlab" : undefined;
  const draftTarget = threadId ? undefined : {
    worktreeId: worktree, provider, roleId, profileId:draftSelection?.profileId,
    instanceId:draftSelection?.instanceId, model:draftSelection?.model,
  };
  const chats = useMemo(() => {
    if (!target) return [];
    const projects = new Map(repos.map((r) => [r.id, r.name]));
    const ready = new Map(
      trees
        .filter((w) => w.status === "ready")
        .map((w) => [w.id, w]),
    );
    return threads
      .flatMap((chat) => {
        const tree = ready.get(chat.worktreeId);
        const project = tree && projects.get(tree.repoId);
        if (!tree || !project || chat.id === threadId || isDelegatedThread(chat) ||
          (chat.lifecycle && !["active", "archived"].includes(chat.lifecycle))) return [];
        return [chatMention(chat, project, tree.branch, hostName)];
      });
  }, [repos, trees, threads, target, threadId, hostName]);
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
      (threadId || (c.id === "btw" && startSideChat) ||
        [
          "grill-me",
          "cost",
          "usage",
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
    if (search?.menu !== "at" || search.chatId || search.remote) return;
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
        Math.max(0, Math.min(search.chatId || search.remote ? 400 : 320, up ? above : below)) +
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
    if (keys.agent === "/" && (c.name === "/usage" || c.name === "/cost")) {
      action(c.name.slice(1));
      return;
    }
    if (c.name === "/grill-me") {
      action("grill-me");
      return;
    }
    if (c.name === "/btw" && (threadId || startSideChat)) {
      action("btw");
      return;
    }
    if (c.name === "/plan") {
      const ed = editor.current;
      if (ed && range.current && range.current.from !== range.current.to) {
        ed.commands.deleteRange(range.current);
      }
      range.current = undefined;
      show(undefined);
      if (!plan) toggle();
      ed?.commands.focus();
      return;
    }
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
    if (id === "cost" || id === "usage") {
      const selected = range.current;
      range.current = undefined;
      openUsage(selected ? ed.state.doc.textBetween(selected.from, selected.to) : "");
      return;
    }
    if (id === "grill-me") {
      const raw = prefix + id;
      if (!range.current) range.current = { from: 1, to: 1 };
      replace([token("Grill-Me", "workbench", raw, "", true)]);
      return;
    }
    if (id === "btw") {
      if (range.current && range.current.from !== range.current.to) {
        ed.commands.deleteRange(range.current);
      }
      range.current = undefined;
      if (threadId) {
        useBtwQuickAsk.getState().openDraft(threadId);
      } else startSideChat?.();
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
  // Keep pending insertions bound to this editor, revision and trigger. Never
  // insert a late response at the new caret or into a different conversation.
  const resolving = useRef<{from:number;to:number} | undefined>(undefined);
  async function insertResolved(load: () => Promise<string>) {
    const ed = editor.current;
    const at = range.current;
    if (!at || !ed?.isEditable || resolving.current === at) return;
    const { transport } = store.getState();
    resolving.current = at;
    try {
      const text = await load();
      if (ed !== editor.current || ed.isDestroyed || !ed.isEditable || at !== range.current ||
        transport !== store.getState().transport) return;
      if (!text.trim() || text.length > 64_000) throw Error("size");
      show(undefined);
      range.current = undefined;
      // Parsed as text nodes, never as arbitrary HTML from a plug-in or PR.
      const lines = text.replace(/\r\n?/g, "\n").split("\n");
      const content = lines.flatMap((line,i) => [
        ...(i ? [{ type:"hardBreak" }] : []),
        ...(line ? [{type:"text", text:line}] : []),
      ]);
      ed.chain().focus().insertContentAt(at, content).run();
    } catch {
      if (at === range.current && transport === store.getState().transport) {
        store.getState().showToast(zh ? "内容不可用或过长，已保留原稿" : "Unavailable or too large. Your draft was kept.", "error");
      }
    } finally {
      if (resolving.current === at) resolving.current = undefined;
    }
  }
  const relayRows = search?.menu==="at" && threadId && !value.text.includes("[[to:")
    ? relayTargets(threads,threadId).filter(({name})=>name.toLowerCase().includes(query))
      .slice(0,12).map(({thread,name,route})=>({
        label:name, hint:[thread.provider,thread.model,zh?"通过当前会话转达":"Forward via this chat"].filter(Boolean).join(" · "),
        Icon:Bot, section:zh?"转给子 Agent":"Forward to subagent",
        run:()=>replace([token(name,"delegate","@"+name,newRef(),false,route)])
      })) : [];
  const chatRows = search && (search.menu === "project" || search.menu === "at" && keys.project === keys.at)
    ? chats.filter(c => c.keywords.includes(query)).sort((a,b) => b.recency.localeCompare(a.recency)).slice(0, 24).map(({chat,project,hint}) => ({
      label: chat.title || project, hint: [project, hostName, hint.slice(chat.title.length).replace(/^ · /,"")].filter(Boolean).join(" · "),
      Icon: MessagesSquare, section: zh ? "会话" : "Conversations",
      run: () => show({...search, chatId:chat.id}),
    })) : [];
  const remoteRows = search && (search.menu === "project" || search.menu === "at" && keys.project === keys.at)
    ? others.filter(n=>n.label.toLowerCase().includes(query)).map(remote=>({
      label:remote.label,hint:zh?"选择来源会话":"Choose a conversation",Icon:Server,
      section:zh?"其他主机":"Other hosts", run:()=>show({...search,remote})
    })):[];
  const modelRows = search?.menu !== "at" || !query ? [] :
    [...new Set([
      ...profiles.map(p => p.model),
      ...agents.flatMap(a => [a.defaultModel, ...a.config?.models ?? []]),
      ...threads.map(t => t.model),
    ])].filter((m):m is string => !!m && m.toLowerCase().includes(query)).slice(0, 8)
      .map(model => ({label:model, hint:zh?"仅引用名称":"Name only", Icon:Layers,
        section:zh?"模型":"Models", run:() => replace([token(model,"model",model)])}));
  // Only promote an unambiguous prefix, so /c and /co still offer /compact.
  const aliases = search?.menu === "agent" && keys.agent === "/" && query.length >= 2
    ? work.filter(c =>
        (c.id === "usage" || c.id === "cost") && c.name.startsWith(query) &&
        (query === c.name || !cmds.some(native => native.name.startsWith("/" + query))),
      )
    : [];
  const rows: {label:string;hint:string;Icon:typeof Folder;section?:string;run:()=>void}[] =
    search?.menu === "expand" || search?.menu === "skill"
      ? cmds.filter(c => c.category === "skill" &&
          (search.menu === "skill" || c.provider === "prismrover" || promptDraft(c)))
        .map(c => {
          const id = c.name.replace(/^[/$]/, "");
          const expand = search.menu === "expand";
          return {
            label: (expand ? keys.expand : keys.skill) + id,
            hint: expand ? (promptDraft(c) ? (zh?"插件模板":"Plugin template") :
              (zh?"本机技能 · 插入为可编辑正文":"Local skill · insert editable content")) : c.description,
            Icon: expand ? ScanText : Lightbulb,
            run: () => {
              if (!expand) return command(c);
              void insertResolved(async () => {
                const text = promptDraft(c);
                if (text) return text;
                const {content, skill} = await store.getState().transport.call("skill.read", {id, repoId: target?.repoId});
                if (skill.id !== id || !skill.enabled) throw Error("disabled");
                return content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
              });
            },
          };
        })
      : search?.menu === "pr" && forge
        ? [{label:keys.pr + query, Icon:FileDiff, hint:zh?"查找并引用合并请求":"Look up pull request",run:()=>void insertResolved(async () => {
          const {pr} = await store.getState().transport.call("connectors.getPrStatus", {worktreeId:worktree, provider:forge, prNumber:query});
          if (!pr || String(pr.number)!==query || !/^https:\/\//i.test(pr.url)) throw Error("missing pr");
          return "#" + query + " " + pr.title + " " + pr.url;
        })}]
      : search?.menu === "workbench"
      ? work.map((c) => ({
          label: keys.workbench + c.name,
          hint: zh ? c.descZh : c.descEn,
          Icon: Command,
          run: () => action(c.id),
        }))
      : search?.menu === "agent"
        ? [
            // /status mentions "usage" in its help. A literal /usage or /cost
            // must win before any description matches or provider completions.
            ...aliases.map(c => ({
              label: "/" + c.name,
              hint: zh ? c.descZh : c.descEn,
              Icon: Command,
              run: () => action(c.id),
            })),
            ...((threadId || startSideChat) &&
            !visible.some((c) => c.name === "/btw") &&
            "btw".includes(query)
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
            ...(!visible.some((c) => c.name === "/plan") &&
            "plan".includes(query)
              ? [
                  {
                    label: keys.agent + "plan",
                    hint: zh
                      ? "先制定实施计划并自动打开右侧计划页"
                      : "Enter Plan mode and open a dedicated Plan document tab",
                    Icon: Lightbulb,
                    run: () =>
                      command({
                        name: "/plan",
                        provider,
                        category: "builtin",
                        description: "Plan mode",
                      }),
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
            ...cmds.filter(c => !aliases.some(local => c.name === "/" + local.name)).map((c) => ({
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
          ? [...chatRows,...remoteRows]
          : [
              ...relayRows, ...chatRows, ...remoteRows,
              ...modelRows,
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
                section: zh ? "工作区" : "Workspace",
                run: () => attach({ type: "file", path, label: path }),
              })),
              ...validPaths.map((f) => ({
                label: f.label ?? f.path,
                hint: "",
                Icon: FileText,
                section: zh ? "工作区" : "Workspace",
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
      if(event.defaultPrevented || !ed || ed.isDestroyed || !ed.isEditable || disabled || !root.current?.getClientRects().length) return;
      const {text,file,attachment,threadId:recipient}=(event as CustomEvent<{
        text?: string; file?: File; attachment?: ContextAttachment; threadId?:string;
      }>).detail;
      if (recipient && recipient !== threadId) return;
      event.preventDefault();
      if (attachment) {
        range.current = undefined;
        attach(attachment);
        return;
      }
      if(text)ed.chain().focus("end").insertContent({type:"text",text:(ed.isEmpty?"":" ") +text}).run();
      if(file)refs.current([file]);
    }
    window.addEventListener("rover-compose", compose);
    if (!disabled && threadId && editor.current?.isEditable) {
      window.dispatchEvent(new CustomEvent("rover-composer-ready", {
        detail: { threadId, nodeId: host, worktreeId: worktree },
      }));
    }
    return () => window.removeEventListener("rover-compose", compose);
  },[disabled, threadId, host, worktree]);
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
    // ProseMirror treats a DOM jump to position 1 within 200 ms of focus
    // as a browser reset. Make an explicit Home on the first visual line a
    // transaction. Wrapped lines, modifiers, selections and IME stay native.
    if (e.key === "Home" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const {empty, $from} = ed.state.selection;
      if (empty && $from.depth === 1 && $from.start() === 1) {
        const start = ed.view.coordsAtPos(1);
        const caret = ed.view.coordsAtPos($from.pos);
        if (start.bottom > caret.top && caret.bottom > start.top)
          return ed.chain().setTextSelection(1).scrollIntoView().run();
      }
    }
    // Guard against macOS/Linux CJK IME emitting Enter right after compositionend.
    if (
      e.key === "Enter" &&
      performance.now() - lastCompositionEndRef.current < 40
    ) {
      return false;
    }
    // Modifier sends are dispatched by the active composer only. Never fall
    // through to the plain Enter path after an unavailable or repeated action.
    const sendKey=useInterface.getState().sendKey;
    const modified=modifierSend(e,isMac,sendKey);
    if (e.key === "Enter" && (e.repeat || ((e.ctrlKey || e.metaKey || e.altKey) && (!modified || search)))) return true;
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
    // Accept gray ghost-text prompt prediction on Tab or ArrowRight when composer is empty.
    if (
      !search &&
      prediction.trim() &&
      ed.isEmpty &&
      !e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (e.key === "Tab" || e.key === "ArrowRight")
    ) {
      e.preventDefault();
      ed.chain().focus("end").insertContent({ type: "text", text: prediction.trim() }).run();
      return true;
    }
    if (search) {
      if (e.key === "Escape") {
        show(undefined);
        range.current = undefined;
        return true;
      }
      if (source || search.remote) {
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
          (search.menu === "project" || search.menu === "skill" || search.menu === "expand") &&
          search.from !== search.to &&
          !search.query &&
          e.key === "Enter" &&
          !navigated.current
        ) {
          show(undefined);
          range.current = undefined;
          if (keys[search.menu] === "#" || sendKey!=="enter" || platform.isMobileOS || isSoftwareKeyboardOpen())
            return ed.commands.splitBlock();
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
      onHistoryNav &&
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      shouldTriggerHistoryNav({
        key: e.key,
        hasSearchMenu: Boolean(search),
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
        inCodeBlock: ed.isActive("codeBlock"),
        selectionEmpty: ed.state.selection.empty,
        textContent: ed.getText(),
        blockIndex: ed.state.selection.$from.index(0),
        blockCount: ed.state.doc.childCount,
      }) &&
      onHistoryNav(e.key === "ArrowUp" ? "up" : "down")
    ) {
      return true;
    }
    if (
      shouldSubmitOnEnter({
        sendKey,modified,
        key: e.key,
        shiftKey: e.shiftKey,
        isComposing: false,
        keyCode: e.keyCode,
        msSinceCompositionEnd: performance.now() - lastCompositionEndRef.current,
        isMobileOS: platform.isMobileOS,
        softwareKeyboardOpen: isSoftwareKeyboardOpen(),
        inCodeBlock: ed.isActive("codeBlock"),
        inListItem: ed.isActive("listItem"),
      })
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
    const hit = detectInlineCommandTrigger({
      textBeforeCaret: str,
      selectionEmpty: empty,
      inCodeBlock: ed.isActive("codeBlock"),
      inInlineCode: ed.isActive("code"),
      keys,
      canLookUpPr: !!forge && git,
      hasMatchingProjectChat: (qLower) =>
        chats.some((c) => c.keywords.includes(qLower)) || others.some(n=>n.label.toLowerCase().includes(qLower)),
    });
    if (!hit) {
      range.current = undefined;
      show(undefined);
      return;
    }
    range.current = { from: $from.pos - hit.tokenLength, to: $from.pos };
    show({ menu: hit.menu, query: hit.query, ...range.current });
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
    // Files from a picker, clipboard or another panel are inserted at the
    // selection. Only choosing a suggestion may consume its trigger text.
    range.current = pos === undefined ? undefined : { from: pos, to: pos };
    const items = inputs.map((file) => ({
      id: newRef(),
      file,
      image: provider === "api" &&
        ["image/png", "image/jpeg", "image/webp"].includes(file.type) &&
        file.size <= 400000,
    }));
    for (const { id, file } of items)
      files.current.set(id, { type: "external", label: file.name, refId: id });
    replace(items.map(({ id, file, image }) => token(file.name, image ? "image" : "external", "", id)));
    const ed = editor.current;
    for (const { id, file, image } of items)
      void (async () => {
        try {
          if (image) {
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
    const saved = threadId && value.doc ? draftSelections.get(value.doc) : undefined;
    if (autoFocus && !disabled) {
      focusEndNow(ed);
    }
    else if (saved && saved.scope === draftScope && saved.to <= ed.state.doc.content.size) {
      ed.commands.setTextSelection({from:saved.from, to:saved.to});
      if (!disabled && saved.focus && matchMedia("(pointer:fine)").matches &&
          !document.querySelector('[role="dialog"]') &&
          !document.activeElement?.matches("input,textarea,[contenteditable=true]")) {
        ed.view.focus();
      }
    }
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
        handleClick: (_view, _, e) => {
          const targetEl = e.target as HTMLElement;
          const removeId = targetEl.closest<HTMLElement>(
            "[data-rover-ref-remove]",
          )?.dataset.roverRefRemove;
          if (removeId && !disabled) {
            e.preventDefault();
            removeReference(ed, removeId);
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
      const doc=currentDoc.current;
      if (threadId && doc && !ed.isDestroyed) {
        const {from,to}=ed.state.selection;
        draftSelections.set(doc,{scope:draftScope,from,to,focus:ed.isFocused||from!==to});
      }
      ed.destroy();
      editor.current = null;
    };
  }, [zh, threadId, worktree, draftScope]);
  useLayoutEffect(() => {
    const onRefocus = () => {
      if (!disabled && editor.current) focusEndNow(editor.current);
    };
    window.addEventListener("rover-focus-composer", onRefocus);
    return () => window.removeEventListener("rover-focus-composer", onRefocus);
  }, [disabled]);
  const wasFocusedBeforeDisableRef = useRef(false);
  useLayoutEffect(() => {
    const ed = editor.current;
    if (!ed || ed.isDestroyed) return;
    if (disabled) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      wasFocusedBeforeDisableRef.current = Boolean(active && root.current?.contains(active));
      ed.setEditable(false, false);
    } else {
      ed.setEditable(true, false);
      if (wasFocusedBeforeDisableRef.current) {
        wasFocusedBeforeDisableRef.current = false;
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (!active || active === document.body) {
          focusEndNow(ed);
        }
      }
    }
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
            role={source || search.remote ? "group" : "listbox"}
            className={source || search.remote ? "project-reference" : "composer-options"}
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
            {search.remote ? (
              <RemoteConversations
                key={JSON.stringify([host,worktree,threadId,draftTarget,search.remote.id])}
                origin={search.remote} threadId={threadId} draft={draftTarget}
                provider={provider} add={attach} close={dismiss}
                back={() => {
                  show({...search, remote:undefined});
                  editor.current?.commands.focus();
                }}
              />
            ) : source ? (
              <ProjectReference
                key={JSON.stringify([host, worktree, threadId, draftTarget, source.chat.id])}
                threadId={threadId}
                draft={draftTarget}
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
                        ? "暂无可引用的其他会话"
                        : "No other chats available"
                      : zh
                        ? "未找到匹配项"
                        : "No matches"}
                  </p>
                )}
                {rows.map(({ label, hint, Icon, run, section }, i) => (
                  <Fragment key={i}>
                  {section && rows[i-1]?.section !== section && <div role="presentation" className="choice-section">{section}</div>}
                  <Action
                    type="button"
                    id={"rover-option-" + i}
                    role="option"
                    aria-selected={i === idx}
                    aria-label={
                      Icon === MessagesSquare ? label + " · " + hint : label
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
                  </Fragment>
                ))}
              </>
            )}
          </div>,
          root.current?.closest(".rover-root") ?? document.body,
        )}
      <div className="rich-message-wrap relative">
        <div
          ref={root}
          className="rich-message"
          data-empty={!value.text || undefined}
          data-prediction={
            !disabled && !value.text && !search && prediction.trim()
              ? "true"
              : undefined
          }
          data-placeholder={
            disabled && sending
              ? zh ? "正在发送…" : "Sending…"
              : disabled
              ? zh
                ? "此设备只有查看权限"
                : "Read-only"
              : !value.text && !search && prediction.trim()
                ? prediction.trim()
                : zh
                  ? "描述任务，" + keys.at + " 引用文件与会话，" + keys.skill + " 使用技能…"
                  : "Describe a task, " + keys.at + " files and chats, " + keys.skill + " skills…"
          }
        />
        {!disabled && !value.text && !search && prediction.trim() && (
          <>
          <span aria-hidden className="prediction-text">{prediction.trim()}</span>
          <button
            type="button"
            tabIndex={-1}
            data-testid="prompt-prediction-ghost"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              editor.current
                ?.chain()
                .focus("end")
                .insertContent({ type: "text", text: prediction.trim() })
                .run();
            }}
            aria-label={(zh ? "采纳建议 " : "Use suggestion ") + prediction.trim()}
            title={prediction.trim()}
            className="ghost-tab-hint"
          >
            {platform.isMobileOS ? (zh ? "采纳" : "Use") : "Tab"}
          </button>
          </>
        )}
      </div>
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
          continueHere={continueHere}
          drafts={drafts}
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
              <pre>{preview.type==="device_excerpt"
                ? (zh ? "发送前会重新验证两台主机，仅转交确认的消息快照。" : "Both hosts are checked before sending the confirmed snapshot.")
                : preview.onDemand
                ? (zh ? "仅允许本轮按需读取已选消息。更换模型、来源变更或授权过期后需要重新选择。" : "Only selected messages can be read this turn. Reselect after a model or source change or grant expiry.")
                : preview.snippet || preview.path || preview.label}</pre>
            )}
            <Action
              onClick={() => {
                const ed = editor.current;
                if (ed && preview.refId) removeReference(ed, preview.refId);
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
