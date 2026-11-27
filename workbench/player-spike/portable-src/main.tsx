import React from "react";
import { createRoot } from "react-dom/client";
import { LibraryApp } from "./LibraryApp";
import { restoreTheme } from "../site/app/ThemeSwitch";

restoreTheme();

const root = document.getElementById("root");

if (!root) throw new Error("找不到播放器掛載位置");

createRoot(root).render(
  <React.StrictMode>
    <LibraryApp />
  </React.StrictMode>,
);
