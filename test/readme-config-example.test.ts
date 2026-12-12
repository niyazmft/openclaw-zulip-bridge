import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { resolveZulipAccount } from "../src/zulip/accounts.ts";

/**
 * The README's manual-config block used an array `accounts` and a `siteUrl`
 * key, neither of which the plugin accepts; copying it produced a startup
 * failure (#393). Parse the documented example and resolve it.
 */
test("the README manual-config example is a usable config (#393)", async () => {
  const readme = await fs.readFile(path.resolve(process.cwd(), "README.md"), "utf8");
  const match = /### Manual Configuration[\s\S]*?```json\n([\s\S]*?)```/.exec(readme);
  assert.ok(match, "README must contain the manual configuration JSON block");

  const example = JSON.parse(match[1]);
  const zulip = example.channels.zulip;

  assert.ok(zulip.accounts, "the example must configure an account");
  assert.equal(Array.isArray(zulip.accounts), false, "accounts is an object keyed by id");
  const defaultAccount = zulip.accounts.default;
  assert.ok(defaultAccount, "the example must configure the default account");
  assert.equal(typeof defaultAccount.url, "string", "the URL key is `url`");
  assert.equal("siteUrl" in defaultAccount, false, "siteUrl is not a key");

  const resolved = resolveZulipAccount({ cfg: example, accountId: "default" });
  assert.equal(resolved.baseUrl, defaultAccount.url);
  assert.equal(resolved.email, defaultAccount.email);
  assert.equal(resolved.apiKey, defaultAccount.apiKey);
});
