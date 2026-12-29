import { createContext, useContext, useLayoutEffect, useRef } from "react";

export interface SettingsEditor {
  label: string;
  save?: () => boolean | void | Promise<boolean | void>;
  discard?: () => void;
  busy?: boolean;
}
type Source = () => SettingsEditor;
export const SettingsEditors = createContext<Set<Source> | null>(null);
export function useSettingsEditor(dirty: boolean, editor: SettingsEditor) {
  const registry = useContext(SettingsEditors);
  const latest = useRef(editor);
  useLayoutEffect(() => {
    latest.current = editor;
  });
  useLayoutEffect(() => {
    if (!registry || !dirty) return;
    const source = () => latest.current;
    registry.add(source);
    return () => {
      registry.delete(source);
    };
  }, [registry, dirty]);
}
