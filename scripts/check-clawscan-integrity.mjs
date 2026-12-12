#!/usr/bin/env node
/**
 * The ClawScan gate vendors a copy of ClawHub's moderation engine. Nothing
 * verified that copy, so a PR could edit the scanner and the code it scans
 * together and still pass (#391). This checks the vendored files against the
 * recorded hashes; a deliberate engine update must update integrity.json.
 *
 * It does not detect *upstream* drift (ClawHub upgrading its server-side
 * engine); that still needs a deliberate re-vendor. See AGENTS.md.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const manifestPath = "scripts/clawscan/vendor/integrity.json";
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
let failed = false;

for (const [file, expected] of Object.entries(manifest.files)) {
  const digest = createHash("sha256")
    .update(readFileSync(`scripts/clawscan/vendor/${file}`))
    .digest("hex");
  if (digest !== expected) {
    failed = true;
    console.error(
      `ClawScan vendor integrity mismatch for ${file}: ${digest} != ${expected}`,
    );
  }
}

if (failed) {
  console.error(
    "\nIf this was a deliberate engine re-vendor, update scripts/clawscan/vendor/integrity.json.",
  );
  process.exit(1);
}

console.log(`ClawScan vendor integrity OK (${manifest.engine})`);
