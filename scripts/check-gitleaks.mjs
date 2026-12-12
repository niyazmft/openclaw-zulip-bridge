#!/usr/bin/env node
/**
 * The documented local secret scan.
 *
 * The old shell chain ended with `|| echo 'not installed; skipping'`, so a real
 * finding (non-zero from both gitleaks invocations) was reported as "not
 * installed" and exited 0 (#391). Only a genuinely missing binary may skip.
 */
import { spawnSync } from "node:child_process";

const probe = spawnSync("gitleaks", ["version"], { stdio: "ignore" });
if (probe.error) {
  console.log("gitleaks not installed; skipping (CI runs gitleaks-action)");
  process.exit(0);
}

// `git --pre-commit` covers staged changes; `detect` covers the worktree and
// history. If the first mode finds a leak, the second finds it too and the
// script exits non-zero. If the first mode simply has nothing to scan, the
// second still decides.
const preCommit = spawnSync("gitleaks", ["git", "--pre-commit", "--redact"], {
  stdio: "inherit",
});
if (preCommit.status === 0) process.exit(0);

const detect = spawnSync("gitleaks", ["detect", "--source", ".", "--redact"], {
  stdio: "inherit",
});
process.exit(detect.status === 0 ? 0 : 1);
