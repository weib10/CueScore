"use client";

import { useSyncExternalStore } from "react";

const preferenceKey = "cuescore-theme";
const systemDarkQuery = "(prefers-color-scheme: dark)";
const themeChange = "cuescore-theme-change";

let initialized = false;
let preference: "light" | "dark" | undefined;

function applyTheme() {
  document.documentElement.dataset.theme = preference ??
    (window.matchMedia(systemDarkQuery).matches ? "dark" : "light");
}

export function restoreTheme() {
  initialized = true;
  try {
    const saved = window.localStorage.getItem(preferenceKey);
    preference = saved === "light" || saved === "dark" ? saved : undefined;
  } catch {
    // The switch still works for this page if storage is unavailable.
  }
  applyTheme();
}

function subscribe(onChange: () => void) {
  if (!initialized) restoreTheme();
  else applyTheme();
  const media = window.matchMedia(systemDarkQuery);
  const syncSystem = () => {
    applyTheme();
    onChange();
  };
  const syncStorage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    restoreTheme();
    onChange();
  };
  media.addEventListener("change", syncSystem);
  window.addEventListener(themeChange, onChange);
  window.addEventListener("storage", syncStorage);
  return () => {
    media.removeEventListener("change", syncSystem);
    window.removeEventListener(themeChange, onChange);
    window.removeEventListener("storage", syncStorage);
  };
}

function isDark() {
  return document.documentElement.dataset.theme === "dark";
}

export function ThemeSwitch() {
  const dark = useSyncExternalStore(subscribe, isDark, () => false);
  function toggleTheme() {
    preference = isDark() ? "light" : "dark";
    applyTheme();
    try {
      window.localStorage.setItem(preferenceKey, preference);
    } catch {
      // Keep the change active for the current page.
    }
    window.dispatchEvent(new Event(themeChange));
  }

  return (
    <button className="theme-switch" type="button" role="switch" aria-checked={dark} onClick={toggleTheme}>
      深色模式 <span className="theme-switch-track" aria-hidden="true" />
    </button>
  );
}
