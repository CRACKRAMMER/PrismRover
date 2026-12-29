import { Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Blocks,
  Bot,
  ChartNoAxesColumn,
  Keyboard,
  Laptop,
  Layers,
  MessageSquare,
  MonitorSmartphone,
  Palette,
  Puzzle,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Stethoscope,
  X,
} from "lucide-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import {
  labels,
  settingsPage,
  settingsSections,
  type SettingsPage,
} from "@/store/navigation.logic";
import { installSettingsGuard, leaveSettings } from "@/store/settingsTransitions";
import { features } from "@/platform/workspaces";
import { platform } from "@/platform";
import { Action, Field } from "../ui/Controls";
import { Modal } from "../ui/Modal";
import { SettingsEditors, type SettingsEditor } from "./useSettingsEditor";
import { legacyAnchors, searchSettings, type SearchItem } from "./settingsDirectory.logic";
import "./settings.css";

const icons = {
  general: SlidersHorizontal,
  appearance: Palette,
  shortcuts: Keyboard,
  sessions: MessageSquare,
  agents: Bot,
  models: Layers,
  skills: Blocks,
  plugins: Puzzle,
  usage: ChartNoAxesColumn,
  policy: ShieldCheck,
  host: MonitorSmartphone,
  doctor: Stethoscope,
};
const positions = new Map<SettingsPage, number>();
const overlay =
  "dialog[open],[aria-modal=true],[role=listbox]:not([hidden]),[role=menu]:not([hidden])";
const narrow = "(max-width: 710px)";

function SettingsContent({
  page,
  anchor,
  children,
}: {
  page: SettingsPage;
  anchor?: string;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const content = body.current;
    const pane = content?.closest<HTMLElement>(".settings-scroll");
    if (!content || !pane) return;
    pane.scrollTop = positions.get(page) ?? 0;
    const target = anchor && content.querySelector<HTMLElement>("#settings-" + anchor);
    if (target) {
      const parent = target.closest("details");
      if (parent) parent.open = true;
      target.scrollIntoView({ block: "nearest" });
      const control = [
        ...target.querySelectorAll<HTMLElement>(
          "input:not(:disabled),button:not(:disabled),textarea:not(:disabled),summary",
        ),
      ].find((element) => element.getClientRects().length && !element.hidden);
      if (!control) target.tabIndex = -1;
      (control ?? target).focus({ preventScroll: true });
    }
    const remember = () => positions.set(page, pane.scrollTop);
    pane.addEventListener("scroll", remember, { passive: true });
    return () => pane.removeEventListener("scroll", remember);
  }, [page, anchor]);
  return (
    <div className="settings-body" ref={body}>
      {children}
    </div>
  );
}

export function SettingsFrame({ children }: { children: ReactNode }) {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const raw = store((s) => s.settingsTab);
  const page = settingsPage(raw);
  const index = store((s) => s.settingsIndex);
  const owner = store((s) => s.canManageAgents && s.access === "control");
  const power = store((s) => !!s.desk);
  const local = ["general", "appearance", "shortcuts", "sessions"].includes(page);
  const i = zh ? 0 : 1;
  const root = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, type] = useState("");
  const [jump, locate] = useState<SearchItem>();
  const results = searchSettings(query, {
    owner,
    desktop: platform.kind === "tauri" && !platform.isMobileOS,
    hostPower: owner && power,
  }).filter((item) => item.page !== "host" || features.remoteAccess);
  const [pending, confirm] = useState<(() => void) | null>(null);
  const [saving, savingNow] = useState(false);
  const [editors] = useState(() => new Set<() => SettingsEditor>());
  const leave = () => store.getState().setModal("settingsOpen", false);

  useLayoutEffect(
    () =>
      installSettingsGuard(
        (proceed) => {
          if ([...editors].some((get) => get().busy)) {
            const state = store.getState();
            state.showToast(
              state.locale === "zh"
                ? "正在处理更改，请稍后重试"
                : "Changes are in progress. Try again shortly.",
              "info",
            );
            return;
          }
          if (editors.size) confirm(() => proceed);
          else proceed();
        },
        () => editors.size > 0,
      ),
    [editors],
  );

  const navigate = (item: SearchItem) => {
    if (page === item.page && !index) {
      type("");
      locate({ ...item });
      return;
    }
    // A discarded change must not consume the user's search before confirmation.
    leaveSettings(() => {
      type("");
      locate(item);
      store.setState({ settingsTab: item.page, settingsIndex: false, archiveReturn: undefined });
    });
  };
  const back = () => {
    if (!index && window.matchMedia(narrow).matches) {
      leaveSettings(() => store.setState({ settingsIndex: true }));
    } else leave();
  };
  useLayoutEffect(() => {
    if (index)
      root.current?.querySelector<HTMLElement>(".settings-return")?.focus({ preventScroll: true });
    else if (!legacyAnchors.has(raw) && (jump?.page !== page || !jump.row)) {
      root.current?.querySelector<HTMLElement>("#settings-page")?.focus({ preventScroll: true });
    }
  }, [index, page, jump, raw]);
  useEffect(() => {
    const mq = window.matchMedia(narrow);
    const adapt = () => {
      if (!mq.matches) store.setState({ settingsIndex: false });
    };
    adapt();
    mq.addEventListener("change", adapt);
    return () => mq.removeEventListener("change", adapt);
  }, []);
  useEffect(() => {
    function act(e: Event) {
      if (e.defaultPrevented || pending || document.querySelector(overlay)) return;
      if (e instanceof KeyboardEvent && (e.key !== "Escape" || e.isComposing)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (query.length) {
        type("");
        search.current?.focus();
      } else back();
    }
    window.addEventListener("keydown", act);
    window.addEventListener("prismrover-back", act, true);
    return () => {
      window.removeEventListener("keydown", act);
      window.removeEventListener("prismrover-back", act, true);
    };
  });

  const editor = editors.values().next().value?.();
  const decide = async (save: boolean) => {
    const sources = [...editors];
    const proceed = pending;
    if (!proceed || saving || sources.some((get) => get().busy)) return;
    if (!save) {
      sources.forEach((get) => get().discard?.());
    } else {
      const first = sources[0]?.();
      if (!first?.save) return;
      savingNow(true);
      try {
        if ((await first.save()) === false || sources.length > 1) {
          confirm(null);
          return;
        }
      } catch {
        store
          .getState()
          .showToast(
            t("保存失败，请检查设置后重试", "Unable to save. Check the form and retry."),
            "error",
          );
        confirm(null);
        return;
      } finally {
        savingNow(false);
      }
    }
    if (!root.current?.isConnected) return;
    confirm(null);
    proceed();
  };
  const title = t("设置", "Settings");
  const Scope = local ? Laptop : Server;
  return (
    <SettingsEditors.Provider value={editors}>
      <section
        className="settings-center"
        role="main"
        aria-label={title}
        ref={root}
        data-page={page}
        data-index={index}
        data-native-mobile={platform.isMobileOS || undefined}
      >
        <nav className="settings-nav" aria-label={title} data-testid="settings-nav-groups">
          <Action className="settings-return" onClick={leave}>
            <ArrowLeft size={16} />
            {t("返回工作台", "Back to workspace")}
          </Action>
          <div className="settings-search">
            <Search size={15} aria-hidden />
            <Field
              ref={search}
              aria-label={t("搜索设置", "Search settings")}
              placeholder={t("搜索设置", "Search settings")}
              value={query}
              maxLength={100}
              autoComplete="off"
              onChange={(e) => type(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && results[0]) {
                  e.preventDefault();
                  navigate(results[0]);
                }
              }}
            />
            {!!query && (
              <Action
                aria-label={t("清空搜索", "Clear search")}
                onClick={() => {
                  type("");
                  search.current?.focus();
                }}
              >
                <X size={15} />
              </Action>
            )}
          </div>
          <div className="settings-directory">
            {query.trim() ? (
              <>
                {!results.length && (
                  <p role="status">{t("没有找到相关设置", "No settings found")}</p>
                )}
                {results.map((item) => (
                  <Action key={item.page + item.row} onClick={() => navigate(item)}>
                    <span>
                      {item.label[i]}
                      {item.row && <small>{labels[item.page][i]}</small>}
                    </span>
                  </Action>
                ))}
              </>
            ) : (
              settingsSections.map((group) => (
                <section key={group.pages[0]}>
                  <h2>{group.label[i]}</h2>
                  {group.pages.map((id) => {
                    if (id === "host" && !features.remoteAccess) return null;
                    const Icon = icons[id];
                    return (
                      <Action
                        key={id}
                        aria-current={!index && id === page ? "page" : undefined}
                        data-testid={"settings-group-" + id}
                        onClick={() => navigate({ page: id, label: labels[id] })}
                      >
                        <Icon size={17} />
                        {labels[id][i]}
                      </Action>
                    );
                  })}
                </section>
              ))
            )}
          </div>
        </nav>
        {!index && (
          <div className="settings-content">
            <header className="settings-phone">
              <Action onClick={back}>
                <ArrowLeft size={16} />
                {title}
              </Action>
              <Action onClick={leave}>{t("完成", "Done")}</Action>
            </header>
            <section className="settings-scroll" aria-labelledby="settings-page" tabIndex={-1}>
              <div className="settings-column">
                <header>
                  <h1 tabIndex={-1} id="settings-page">
                    {labels[page][i]}
                  </h1>
                  <span>
                    <Scope size={14} />
                    {local
                      ? t("此设备", "This device")
                      : owner
                        ? t("主机", "Host")
                        : t("已连接主机", "Connected host")}
                  </span>
                </header>
                <Suspense
                  key={page}
                  fallback={<p role="status">{t("正在载入设置…", "Loading settings…")}</p>}
                >
                  <SettingsContent
                    page={page}
                    anchor={legacyAnchors.get(raw) ?? (page === jump?.page ? jump.row : undefined)}
                  >
                    {children}
                  </SettingsContent>
                </Suspense>
              </div>
            </section>
          </div>
        )}
      </section>
      {pending && (
        <Modal
          open
          title={
            editor?.save
              ? t("保存更改吗？", "Save changes?")
              : t("放弃更改吗？", "Discard changes?")
          }
          subtitle={
            (editor?.label ?? title) +
            (editors.size > 1
              ? t(" 等多项更改待保存。每次保存一项。", " and other changes. Save one at a time.")
              : "")
          }
          onClose={() => {
            if (!saving) confirm(null);
          }}
        >
          <div className="flex flex-wrap justify-end gap-2">
            <Action className="wb-secondary" onClick={() => confirm(null)} disabled={saving}>
              {t("继续编辑", "Keep editing")}
            </Action>
            <Action
              className="wb-secondary"
              disabled={saving || editor?.busy}
              onClick={() => void decide(false)}
            >
              {t("放弃更改", "Discard changes")}
            </Action>
            {editor?.save && (
              <Action
                className="wb-primary"
                disabled={saving || editor.busy}
                onClick={() => void decide(true)}
              >
                {t("保存", "Save")}
              </Action>
            )}
          </div>
        </Modal>
      )}
    </SettingsEditors.Provider>
  );
}
