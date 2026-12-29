import { useLocalPlugins } from "../plugins/catalog";
import { useId, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChartNoAxesCombined,
  ShieldCheck,
} from "lucide-react";
import { product } from "@/platform/workspaces";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action } from "./Controls";
import { useAnchoredMenu } from "./useAnchoredMenu";

type Role = {
  id: string;
  name: string;
  readOnly: boolean;
  localActions: boolean;
};
const productRoles: Role[] = product.roles;
const analyst = {
  id: "bi.analyst",
  name: "BI Analyst",
  readOnly: false,
  localActions: false,
};
export function roleFor(id?: string) {
  return (
    productRoles.find((r) => r.id === (id || product.defaultRole)) ??
    (id === analyst.id ? analyst : undefined)
  );
}

export function ChartRoleNotice() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  return (
    <p className="wb-note px-3" role="status">
      {zh
        ? "草稿引用了 BI 图表。请选择 BI 分析师，或移除图表后发送。"
        : "This draft references a BI chart. Choose BI Analyst or remove the chart to send."}
    </p>
  );
}

export function RolePicker({
  value,
  disabled,
  onChange,
}: {
  value?: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const { catalog, allowed } = useLocalPlugins();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [menu, show] = useState<{ anchor: HTMLElement; page: string } | null>(
    null,
  );
  const popup = useAnchoredMenu(menu, () => show(null));
  const id = useId();
  const bundledBI =
    allowed && catalog?.native?.some((n) => n.id === "bi" && n.analyst);
  const roles = productRoles.length
    ? productRoles
    : bundledBI
      ? [
          {
            id: "",
            name: zh ? "常规" : "Standard",
            readOnly: false,
            localActions: false,
          },
          { ...analyst, name: zh ? "BI 分析师" : analyst.name },
        ]
      : [];
  const role = roles.find((r) => r.id === (value || product.defaultRole));
  if (!role) return null;
  const Icon = role.readOnly ? ShieldCheck : ChartNoAxesCombined;
  const title = zh ? "切换角色" : "Switch role";
  return (
    <>
      <Action
        type="button"
        className="role-trigger"
        aria-label={title + " · " + role.name}
        disabled={disabled}
        aria-expanded={!!menu}
        aria-controls={menu ? id : undefined}
        title={role.name}
        onClick={(e) =>
          show(menu ? null : { anchor: e.currentTarget, page: "role" })
        }
      >
        <Icon size={16} />
        <span className="truncate">{role.name}</span>
        <ChevronDown size={13} />
      </Action>
      {menu &&
        createPortal(
          <div
            className="runtime-menu policy-menu"
            id={id}
            ref={popup}
            role="group"
            aria-label={title}
            tabIndex={-1}
          >
            <header role="presentation">{title}</header>
            {roles.map((r) => (
              <Action
                key={r.id}
                type="button"
                className="model-row"
                aria-pressed={r.id === role.id}
                onClick={() => {
                  show(null);
                  menu.anchor.focus({ preventScroll: true });
                  if (r.id !== role.id) onChange(r.id);
                }}
              >
                {r.readOnly ? (
                  <ShieldCheck size={17} />
                ) : (
                  <ChartNoAxesCombined size={17} />
                )}
                <span className="model-name">
                  <span>{r.name}</span>
                  <small>
                    {!r.id
                      ? zh
                        ? "不提供 BI 工具"
                        : "Without BI tools"
                      : r.id === analyst.id
                        ? zh
                          ? "读取选中的图表，数据发给模型前须确认"
                          : "Reference charts and confirm each data release"
                        : r.readOnly
                          ? zh
                            ? "只读核查，禁止写入与本机命令"
                            : "Read only · No writes or local commands"
                          : zh
                            ? "可使用写入工具，按权限审批"
                            : "Write tools subject to approval"}
                  </small>
                </span>
                {r.id === role.id && <Check size={15} />}
              </Action>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
