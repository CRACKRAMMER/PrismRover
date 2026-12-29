import { useRef, useState, type FormEvent } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  ExternalLink,
  Globe,
  LockKeyhole,
  Network,
  Plus,
  Radar,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import type { DiscoveredPort, PortForward } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { platform } from "@/platform";
import {
  ownsActiveHost,
  useWorkbenchStore as store,
} from "@/store/useWorkbenchStore";
import { inWorkspace, parsePort, portAddress } from "./ports.logic";
import "./ports.css";

function useHost() {
  const owner = store(ownsActiveHost);
  const control = store((s) => s.access === "control");
  const tree = store((s) => s.activeWorktreeId);
  const zh = store((s) => s.locale === "zh");
  const forwards = store((s) => s.portForwards);
  return {
    tree,
    owner,
    canOpen: owner || control,
    rows: forwards.filter((row) => inWorkspace(row, tree, owner)),
    t: (cn: string, en: string) => (zh ? cn : en),
  };
}

export function PortPreviewPanel() {
  const key = store((s) =>
    JSON.stringify([s.activeNodeId, s.activeWorktreeId]),
  );
  return <PortList key={key} />;
}

function PortList() {
  const { owner, tree, canOpen, rows, t } = useHost();
  const transport = store((s) => s.transport);
  const root = useRef<HTMLElement>(null);
  const [editing, edit] = useState(false);
  const [source, setSource] = useState("");
  const [destination, setDestination] = useState("");
  const [host, setHost] = useState("127.0.0.1");
  const [label, name] = useState("");
  const [shared, share] = useState(false);
  const [busy, pending] = useState(false);
  const [error, fail] = useState("");
  const [stopping, stop] = useState<string>();
  const [detected, found] = useState<DiscoveredPort[]>();
  const canShare = !!tree && !destination;
  const invalid =
    !parsePort(source) || (!!destination && !parsePort(destination));
  const run = async (action: () => Promise<void>) => {
    if (busy || store.getState().transport !== transport) return;
    pending(true);
    fail("");
    try {
      await action();
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    } finally {
      pending(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const remotePort = parsePort(source);
    if (invalid || !owner || !remotePort) return;
    void run(async () => {
      await store
        .getState()
        .forwardPort({
          targetId: "local",
          worktreeId: tree || undefined,
          remoteHost: host,
          remotePort,
          localPort: parsePort(destination),
          label: label.trim() || "Port " + remotePort,
          shareWithDevices: shared && canShare,
        });
      edit(false);
      setSource("");
      name("");
      setDestination("");
      share(false);
    });
  };
  function open(row: PortForward) {
    if (owner) store.getState().openPortPreview(row.id);
    else if (canOpen) store.getState().openBrowser(portAddress(row));
  }
  return (
    <section
      ref={root}
      className="port-list"
      aria-label={t("开发服务", "Development services")}
    >
      <header>
        <Network size={16} />
        <strong>{t("端口", "Ports")}</strong>
        <span>{rows.length}</span>
        <div className="port-tools">
          {owner && (
            <Action
              type="button"
              className="port-action"
              aria-expanded={editing}
              onClick={() => {
                if (!editing) {
                  setHost("127.0.0.1");
                  share(false);
                }
                fail("");
                edit(!editing);
                stop(undefined);
              }}
            >
              {editing ? <X size={14} /> : <Plus size={14} />}
              {editing ? t("取消", "Cancel") : t("转发端口", "Forward Port")}
            </Action>
          )}
          <Action
            type="button"
            title={t("刷新列表", "Refresh services")}
            aria-label={t("刷新列表", "Refresh services")}
            onClick={() => void store.getState().refreshPorts()}
          >
            <RefreshCw size={15} />
          </Action>
        </div>
      </header>
      {editing && owner && (
        <form className="port-new" onSubmit={submit}>
          <div className="port-pair">
            <label>
              {t("服务端口", "Service port")}
              <Field
                autoFocus
                inputMode="numeric"
                aria-label={t("服务端口", "Service port")}
                placeholder="3000"
                value={source}
                onChange={(e) => {
                  setSource(e.target.value);
                  setHost("127.0.0.1");
                }}
              />
            </label>
            <label>
              {t("映射到本机端口", "Bind local port")}
              <Field
                inputMode="numeric"
                aria-label={t("映射到本机端口", "Bind local port")}
                placeholder={t("可选", "Optional")}
                value={destination}
                onChange={(e) => {
                  setDestination(e.target.value);
                  share(false);
                }}
              />
            </label>
          </div>
          <label>
            {t("服务名称", "Service name")}
            <Field
              maxLength={72}
              aria-label={t("服务名称", "Service name")}
              placeholder={t("例如 前端预览", "e.g. Frontend preview")}
              value={label}
              onChange={(e) => name(e.target.value)}
            />
          </label>
          {host !== "127.0.0.1" && <code>{host}</code>}
          {canShare && (
            <>
              <Action
                type="button"
                className="port-check"
                role="checkbox"
                aria-checked={shared}
                onClick={() => share(!shared)}
              >
                <i>{shared && <Check size={12} />}</i>
                {t("与配对设备共享", "Share with paired devices")}
              </Action>
              {shared && (
                <p>
                  {t(
                    "查看设备可以看见名称和端口。控制设备还可以直接连接服务。停止转发会关闭共享。",
                    "Viewers can see the name and port. Controllers can also connect to this service. Stop forwarding to end sharing.",
                  )}
                </p>
              )}
            </>
          )}
          {(source || destination) && invalid && (
            <p role="alert">
              {t(
                "端口请输入 1 到 65535 之间的整数。",
                "Enter a port number between 1 and 65535.",
              )}
            </p>
          )}
          <Action
            className="port-create"
            type="submit"
            disabled={busy || invalid}
          >
            {t("打开预览", "Open preview")}
            <ArrowUpRight size={14} />
          </Action>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {!rows.length && !editing && (
        <div className="port-empty">
          <Globe size={22} />
          <strong>{t("暂无开发服务", "No services yet")}</strong>
          <p>
            {owner
              ? t(
                  "启动开发服务器后，添加它的端口，就能在新标签中预览。",
                  "Start a development server, then add its port to preview it in a tab.",
                )
              : t(
                  "主机尚未共享此工作区的端口。",
                  "No ports have been shared by this host in this workspace.",
                )}
          </p>
        </div>
      )}
      {rows.map((row) => (
        <article key={row.id}>
          <Action
            type="button"
            className="port-row"
            disabled={!canOpen}
            onClick={() => open(row)}
          >
            <span className="port-dot" />
            <span className="port-details">
              <strong>{row.label}</strong>
              <code>{portAddress(row)}</code>
            </span>
            {row.shareWithDevices ? (
              <Network size={14} aria-label={t("已共享", "Shared")} />
            ) : (
              <LockKeyhole size={14} aria-label={t("仅主机", "Host only")} />
            )}
            <ChevronRight size={15} />
          </Action>
          {owner && (
            <Action
              type="button"
              className="port-stop"
              title={t("停止转发", "Stop forwarding")}
              aria-label={t("停止转发 ", "Stop forwarding ") + row.label}
              onClick={() => stop(stopping === row.id ? undefined : row.id)}
            >
              <Square size={12} />
            </Action>
          )}
          {owner && stopping === row.id && (
            <div className="port-confirm">
              <p>
                {t(
                  "此预览和转发连接将关闭，开发服务仍会运行。",
                  "The preview and forwarded connections will close. Your development server will keep running.",
                )}
              </p>
              <Action type="button" onClick={() => stop(undefined)}>
                {t("取消", "Cancel")}
              </Action>
              <Action
                type="button"
                disabled={busy}
                className="port-stop"
                onClick={() =>
                  void run(async () => {
                    await store.getState().closePort(row.id);
                    stop(undefined);
                  })
                }
              >
                {t("停止转发", "Stop forwarding")}
              </Action>
            </div>
          )}
        </article>
      ))}
      {owner && (
        <section className="port-find">
          <Action
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const result = await transport.call("port.discover", undefined);
                found(
                  result.ports.filter(
                    (item) => !rows.some((row) => row.remotePort === item.port),
                  ),
                );
              })
            }
          >
            <Radar size={15} />
            {t("查找本机服务", "Find local services")}
          </Action>
          {detected?.length === 0 && (
            <p>
              {t("未找到其他回环服务。", "No other loopback services found.")}
            </p>
          )}
          {detected?.map((item) => (
            <Action
              key={item.host + ":" + item.port}
              type="button"
              className="port-discovered"
              onClick={() => {
                setHost(item.host);
                setDestination("");
                setSource(String(item.port));
                name("");
                share(false);
                edit(true);
                root.current?.scrollTo({ top: 0 });
              }}
            >
              <code>
                {item.host} · {item.port}
              </code>
              <span>{item.processName}</span>
              <Plus size={13} />
            </Action>
          ))}
        </section>
      )}
    </section>
  );
}

export function PortPreview({ id }: { id: string }) {
  const { owner, rows, t, canOpen } = useHost();
  const port = rows.find((row) => row.id === id);
  const [revision, bump] = useState(0);
  const url = port && portAddress(port);
  const embedded = owner && url?.startsWith("http://127.0.0.1:");
  if (!url || !port)
    return (
      <div className="port-empty">
        <Network size={20} />
        {t(
          "此预览已关闭或不再共享。",
          "This preview was stopped or is no longer shared.",
        )}
      </div>
    );
  return (
    <section className="port-preview">
      <header>
        {embedded && (
          <Action
            type="button"
            aria-label={t("刷新预览", "Reload preview")}
            title={t("刷新预览", "Reload preview")}
            onClick={() => bump((v) => v + 1)}
          >
            <RefreshCw size={14} />
          </Action>
        )}
        <code title={url}>{url}</code>
        <div className="port-tools">
          {canOpen && (
            <Action
              type="button"
              title={t("在主机浏览器打开", "Open in host browser")}
              aria-label={t("在主机浏览器打开", "Open in host browser")}
              onClick={() => store.getState().openBrowser(url)}
            >
              <Globe size={15} />
            </Action>
          )}
          {owner && (
            <Action
              type="button"
              title={t("在系统浏览器打开", "Open externally")}
              aria-label={t("在系统浏览器打开", "Open externally")}
              onClick={() =>
                void platform
                  .openExternal(url)
                  .catch((e) => store.getState().showToast(String(e), "error"))
              }
            >
              <ExternalLink size={15} />
            </Action>
          )}
        </div>
      </header>
      {embedded ? (
        <iframe
          key={revision}
          title={t("端口预览", "Port preview")}
          sandbox="allow-forms allow-scripts"
          referrerPolicy="no-referrer"
          src={url}
        />
      ) : (
        <div className="port-empty">
          {canOpen
            ? t(
                "请使用主机浏览器查看此服务。",
                "Use the host browser for this service.",
              )
            : t(
                "需要控制权限才能打开服务。",
                "Control access is required to open this service.",
              )}
        </div>
      )}
    </section>
  );
}
