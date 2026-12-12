#!/usr/bin/env node
/**
 * Audit the dependency tree that is actually shipped.
 *
 * CI installs with `pnpm install --frozen-lockfile`, but `npm audit` reads
 * package-lock.json. `check:package` now rejects a stale npm lock, and this
 * script also audits the pnpm tree when pnpm is available (#391).
 */
import { spawnSync } from "node:child_process";

const npm = spawnSync("npm", ["audit", "--omit=dev", "--include=prod"], {
  stdio: "inherit",
});
if (npm.status !== 0) {
  process.exit(npm.status ?? 1);
}

const pnpmProbe = spawnSync("pnpm", ["--version"], { stdio: "ignore" });
if (pnpmProbe.error || pnpmProbe.status !== 0) {
  console.log("pnpm not installed; skipping the pnpm-lock audit (CI runs it)");
  process.exit(0);
}

const pnpm = spawnSync("pnpm", ["audit", "--prod"], { stdio: "inherit" });
process.exit(pnpm.status ?? 1);
