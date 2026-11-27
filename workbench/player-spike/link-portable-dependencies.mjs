#!/usr/bin/env node
import { lstat, realpath, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const link = fileURLToPath(new URL("./portable-src/node_modules", import.meta.url));
const expectedTarget = fileURLToPath(new URL("./site/node_modules", import.meta.url));

try {
  const existing = await lstat(link);
  if (!existing.isSymbolicLink() || await realpath(link) !== await realpath(expectedTarget)) {
    throw new Error(`${link} exists but is not the managed dependency link`);
  }
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  await symlink(expectedTarget, link, process.platform === "win32" ? "junction" : "dir");
}
