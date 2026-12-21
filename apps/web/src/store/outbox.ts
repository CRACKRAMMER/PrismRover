import {capture} from "@/platform/runtime";
import { create } from "zustand";
import { LocalDrafts } from "./persistent";
import { useWorkbenchStore as store } from "./useWorkbenchStore";
import type { DeskEdit } from "@prism-rover/protocol";
type Delivery = "queue" | "steer";
const preferences = new LocalDrafts<{ delivery: Delivery }>(
  "delivery",
  (p) => p.delivery === "queue" || p.delivery === "steer",
);
export const useOutbox = create(() => ({
  delivery: preferences.get("default")?.delivery ?? "queue",
}));
export function chooseDelivery(delivery: Delivery) {
  preferences.set("default", { delivery });
  useOutbox.setState({ delivery });
}
export async function editDesk(edit: DeskEdit) {
  const s = store.getState();
  if (s.access !== "control") return false;
  try {
    if(edit.prompt) {
     const context=capture(s.activeWorktreeId??undefined,edit.prompt.threadId,edit.prompt.attachments)
     if(context)edit={...edit,action:edit.action==="steer"?"queue":edit.action,prompt:{...edit.prompt,context}}
    }
    await s.transport.call("desk.edit", edit);
    if (store.getState().transport !== s.transport) return false;
    await s.refreshDesk();
    return true;
  } catch (error) {
    s.showToast(String(error), "error");
    return false;
  }
}
