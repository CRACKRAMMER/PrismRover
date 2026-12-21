import {product} from "@/platform/workspaces";
import { useState } from "react";
import { Pin, Eye, EyeOff, RefreshCw, FilePenLine } from "lucide-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { commandId, useCommands } from "@/store/extensions";
import { Action, Field, Choice } from "../ui/Controls";
export function Extensions({ close }: { close: () => void }) {
  const zh = store((s) => s.locale === "zh");
  const tree = store((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const repo = store((s) => s.repos.find((r) => r.id === tree?.repoId));
  const thread = store((s) => s.threads.find((t) => t.id === s.activeThreadId));
  const agents = store((s) => s.agents);
  const [override, choose] = useState("");
  const provider =
    override || thread?.provider || agents.find((a) => a.available)?.id || "";
  const [query, filter] = useState("");
  const [newSkill, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const readOnly = store((s) => s.access === "view");
  const { commands, hidden, pinned, toggle, loading, failed, reload } =
    useCommands(
      provider,
      tree?.id ?? "",
      provider === thread?.provider ? thread?.id : undefined,
      !readOnly,
    );
  if (!tree || !repo || !provider || readOnly)
    return (
      <p>
        {zh
          ? "请先打开有控制权限的项目并配置助手。"
          : "Open a project with control access and configure an agent."}
      </p>
    );
  const open = (path: string) => {
    if (store.getState().activeWorktreeId !== tree.id) return;
    close();
    store.getState().openFileInEditor(path);
  };
  const create = async (path: string, content: string) => {
    const { transport } = store.getState();
    fail("");
    setBusy(true);
    try {
      await transport.call("fs.createFile", {
        path,
        content,
        worktreeId: tree.id,
      });
      if (store.getState().transport !== transport) return;
      reload();
      void store.getState().refreshAgentCommands();
      open(path);
    } catch {
      fail(
        zh
          ? "创建失败，请检查文件是否存在或是否有写权限。"
          : "Could not create file. Check permissions or an existing file.",
      );
    } finally {
      setBusy(false);
    }
  };
  const refresh = () => {
    reload();
    void store.getState().refreshAgentCommands();
  };
  return (
    <div className="extension-settings">
      <div>
        <strong>
          {repo.name} / {tree.name}
        </strong>
        <Choice
          aria-label="Agent"
          value={provider}
          onChange={(e) => choose(e.target.value)}
        >
          {agents
            .filter((a) => (a.available && a.roleAccess!=="unsupported") || a.id === provider)
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
        </Choice>
        <Action title={zh ? "重新扫描" : "Rescan"} onClick={refresh}>
          <RefreshCw size={16} />
        </Action>
      </div>
      <p>
        {product.defaultRole ? (zh?"技能与工具由当前工作台提供。置顶和隐藏只影响快捷菜单，不改变工具授权。":"This workspace supplies its tools and skills. Pinning or hiding a shortcut does not change grants.") : zh
          ? "列表包含项目配置和助手发现的用户级配置。在这里新建的技能和 MCP 服务保存在当前项目。置顶和隐藏仅影响本设备上当前工作树与助手的快捷菜单。"
          : "This list can include user and project settings. New skills and MCP servers are saved in this project. Pinning and hiding only affect this device, worktree and agent."}
      </p>
      <Field
        type="search"
        placeholder={zh ? "搜索技能与 MCP" : "Search skills and MCP"}
        value={query}
        onChange={(e) => filter(e.target.value)}
      />
      {error && <p role="alert">{error}</p>}
      {failed && (
        <p role="alert">{zh ? "扫描失败，请重试。" : "Scan failed. Retry."}</p>
      )}
      {(["skill", "mcp"] as const).filter(k=>!product.defaultRole||k==="skill").map((kind) => {
        const rows = commands.filter(
          (c) =>
            c.category === kind &&
            (c.name + " " + (kind === "skill" ? c.description : ""))
              .toLowerCase()
              .includes(query.toLowerCase()),
        );
        return (
          <section key={kind}>
            <h3>
              {kind === "skill" ? "Skills" : "MCP"} · {rows.length}
            </h3>
            {rows.map((c) => {
              const id = commandId(c),
                hide = hidden.includes(id),
                pin = pinned.includes(id);
              const path = c.sourcePath?.replaceAll("\\", "/"),
                root = tree.path.replaceAll("\\", "/") + "/";
              const relative = path?.startsWith(root)
                ? path.slice(root.length)
                : "";
              return (
                <div key={id}>
                  <span>
                    {c.serverName || c.name}
                    <small>
                      {kind === "skill"
                        ? c.description
                        : relative ||
                          (!c.sourcePath
                            ? "prover.yaml"
                            : zh
                              ? "助手配置"
                              : "Agent configuration")}
                    </small>
                  </span>
                  {relative && !relative.split("/").includes("..") && (
                    <Action
                      title={zh ? "编辑项目文件" : "Edit project file"}
                      onClick={() => open(relative)}
                    >
                      <FilePenLine size={16} />
                    </Action>
                  )}
                  <Action
                    aria-pressed={pin}
                    title={zh ? "置顶" : "Pin"}
                    onClick={() => toggle(c, "pinned")}
                  >
                    <Pin size={16} />
                  </Action>
                  <Action
                    aria-pressed={hide}
                    title={hide ? (zh ? "显示" : "Show") : zh ? "隐藏" : "Hide"}
                    onClick={() => toggle(c, "hidden")}
                  >
                    {hide ? <EyeOff size={16} /> : <Eye size={16} />}
                  </Action>
                </div>
              );
            })}
            {!rows.length && (
              <p>{loading ? "…" : zh ? "没有匹配项" : "No matches"}</p>
            )}
            {product.defaultRole ? null : kind === "skill" ? (
              <div>
                <Field
                  value={newSkill}
                  placeholder={
                    zh
                      ? "新技能名称，如 review-code"
                      : "New skill, e.g. review-code"
                  }
                  onChange={(e) => setName(e.target.value)}
                />
                <Action
                  disabled={busy || !/^[a-z][a-z0-9-]{0,62}$/.test(newSkill)}
                  onClick={() =>
                    void create(
                      ".agents/skills/" + newSkill + "/SKILL.md",
                      "---\nname: " +
                        newSkill +
                        "\ndescription: " +
                        newSkill +
                        "\n---\n\n# " +
                        newSkill +
                        "\n",
                    )
                  }
                >
                  {zh ? "创建技能" : "Create skill"}
                </Action>
              </div>
            ) : (
              <>
                <p>
                  {zh
                    ? "在 prover.yaml 的 mcpServers 中配置项目服务。仅添加受信任的服务，保存后在新会话中验证。"
                    : "Configure trusted project services under mcpServers in prover.yaml. Verify in a new session."}
                </p>
                <div>
                  <Action onClick={() => open("prover.yaml")}>
                    {zh ? "编辑配置" : "Edit config"}
                  </Action>
                  <Action
                    disabled={busy}
                    onClick={() =>
                      void create("prover.yaml", "mcpServers: {}\n")
                    }
                  >
                    {zh ? "新建配置" : "Create config"}
                  </Action>
                </div>
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
