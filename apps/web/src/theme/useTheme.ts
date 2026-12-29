import { useEffect, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const STORAGE_KEY = "prismrover.theme";

export function readStoredThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "light" || raw === "dark") return raw;
  } catch {
    // ignore storage errors
  }
  return "system";
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyThemePreference(pref: ThemePreference): ResolvedTheme {
  if (typeof document !== "undefined") {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (pref === "light" || pref === "dark") {
      if (meta) meta.content = pref;
      document.documentElement.dataset.theme = pref;
    } else {
      if (meta) meta.content = "light dark";
      delete document.documentElement.dataset.theme;
    }
  }
  try {
    if (pref === "system") {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, pref);
    }
  } catch {
    // ignore storage errors
  }
  return pref === "system" ? getSystemTheme() : pref;
}

/**
 * Keeps `<meta name="color-scheme">`, `data-theme`, and JS consumers (e.g. xterm.js)
 * synchronized with both manual overrides and live OS system preference changes.
 */
export function useResolvedTheme(
  pref: ThemePreference,
  onExternalChange?: (next: ThemePreference) => void,
): {
  resolved: ResolvedTheme;
  systemTheme: ResolvedTheme;
} {
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme());

  useEffect(() => {
    applyThemePreference(pref);
  }, [pref]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (ev: MediaQueryListEvent) => {
      setSystemTheme(ev.matches ? "dark" : "light");
    };
    setSystemTheme(mq.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!onExternalChange) return;
    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== STORAGE_KEY) return;
      const next: ThemePreference =
        ev.newValue === "light" || ev.newValue === "dark" ? ev.newValue : "system";
      onExternalChange(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [onExternalChange]);

  return {
    resolved: pref === "system" ? systemTheme : pref,
    systemTheme,
  };
}
