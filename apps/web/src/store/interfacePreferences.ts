import { create } from "zustand";
import { interfacePreferences, type InterfacePreferences } from "./interfacePreferences.logic";
import { useWorkbenchStore } from "./useWorkbenchStore";

const key = "prismrover.interface.v1";
function read() {
  try {
    return interfacePreferences(
      JSON.parse(localStorage.getItem(key) ?? "{}"),
      localStorage.getItem("prismrover.usage.preferredDimension.v1") ?? "",
    );
  } catch {
    return interfacePreferences(null);
  }
}
export const useInterface = create<InterfacePreferences>(() => read());

export function saveInterface(change: Partial<InterfacePreferences>) {
  const next = interfacePreferences({ ...useInterface.getState(), ...change });
  try {
    localStorage.setItem(key, JSON.stringify(next));
    useInterface.setState(next);
    return true;
  } catch {
    const { showToast, locale } = useWorkbenchStore.getState();
    showToast(
      locale === "zh"
        ? "无法保存此设备的偏好，请检查本地存储后重试"
        : "Check local storage and retry saving these preferences.",
      "error",
    );
    return false;
  }
}
if (typeof window !== "undefined") {
  const update = (e: StorageEvent) => {
    if (!e.key || e.key === key) useInterface.setState(read());
  };
  window.addEventListener("storage", update);
  import.meta.hot?.dispose(() => window.removeEventListener("storage", update));
}
