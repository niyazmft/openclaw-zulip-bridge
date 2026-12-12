# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Calendar Versioning](https://calver.org/) in the format `YYYY.M.PATCH`.

## [Unreleased]

### Fixed
- **One target grammar, and topics keep their punctuation (#375)**: `send.ts` split the topic on `[:#/]` and `sendMessageZulip` preferred that parsed value over the caller's explicit `opts.topic`, so a reply to `PR #371 review` landed in topic `PR`. The action path required `stream:name:topic`, rejected the advertised `#stream[/topic]` and `@email` forms, and `splitStreamTarget` could not parse the canonical `stream:NAME:TOPIC` form at all. All three now share `src/zulip/targets.ts`: the first `:` (or the legacy `/` or `topic:` form) separates the stream, and everything after it stays in the topic. An explicit `opts.topic` is authoritative on every send.
- **The message tool advertises its real action surface (#376)**: `describeMessageTool` returned `ChannelMeta`, but the host reads `described.actions` and never calls `listActions`. A Zulip-only host therefore exposed only `send`, and on a multi-channel host the shared enum could dispatch another channel's action at Zulip. It now returns `{ actions }` from the same list the plugin dispatches.
- **A failed send is no longer reported as delivered (#374)**: the deliver callback marked `deliveredAny = true` before attempting any send, so a rejected `sendMessageZulip` left the run looking successful — the monitor added ✅, the #345 "No reply was produced" notice never fired, and the audit log carried `deliver_payload` with no failure. `deliveredAny` now becomes true only after a chunk lands; an all-failed send records `deliver_empty` with a masked `deliveryError`, a partial send records `deliver_partial`, and a failed send no longer triggers the auto-send rescue (which could post the same reply twice). The thinking-placeholder path also sends media as a real message instead of editing the caption, so an attachment is never counted as delivered without being transmitted.
- **The auto-send fallback is keyed on the resolved per-topic session key (#379)**: the reader was given the channel-base session key and matched any artifact whose key started with it plus `:`, so every sibling topic in the same stream matched and the first result in `readdir` order could be posted into the wrong topic. The fallback now uses `ctxPayload.SessionKey`, requires an exact key, and returns the newest matching artifact (by event timestamp) across all trajectory files.
- **Unbounded work is now bounded (#348)**: (1) the fallback reader stats each `*.trajectory.jsonl` and skips anything over **10 MB** instead of reading and splitting it on the main thread; (2) inbound attachments are capped at **10 per message** with **4** concurrent downloads, extras logged and dropped, so N links no longer means N buffers of up to `mediaMaxBytes`; (3) per-sender bookkeeping (`messageCounts`, `lastMessageTimes`, `lastTopicCache`, `dmBaseMessageCounts` and the rate limiter's window map) is capped at **10 000** keys by insertion order; (4) state files are written **atomically** — unique temp file in the same directory, `rename`, `chmod 0600` — so a torn JSON on power loss cannot fail `loadMetadata` and force a fresh `/register` (an event gap). The queue's `lastEventId` write is debounced 5 s and flushed on shutdown.
- **Recovery covers addressed stream mentions and is capped** (#347): the startup pass scanned `is:private` only, so a mention that arrived during a restart was never answered, and it re-dispatched without a limit — a crash window with many stale 👀 reactions started that many concurrent runs on a host that had just come back. Recovery now scans DMs **and** `is:mentioned`, preserving `stream_id`/`subject`; `RECOVERY_MAX_DISPATCH = 5` caps one pass with a logged `dispatch cap reached` reason; and each re-dispatch sets `_recoveryBypassDedupe`, so the monitor claims the dedupe key (the poll loop cannot deliver it twice) without dropping the recovery as a duplicate.
- **A status board no longer outlives Zulip's edit window** (#344): a long run used to leave `**Working** — …` frozen in the topic forever, because edits past `message_content_edit_limit_seconds` (default 600 s) are refused and every failure was log-and-drop. A running board now rotates at the constant `TRACE_BOARD_TTL_MS = 420 s` — the render is posted to a fresh message, the old board says "Continued in the next status message.", and the persisted record follows. A **refused terminal edit** posts the final render once to a fresh message instead of dropping it (never retried); other failures keep the log-and-drop path, so a transient error cannot post a duplicate beside a still-editable board. Rotation and repost reuse `createZulipTraceIo`, inheriting `redactSecrets`.
- **A run that produced nothing now says so in the room** (#345): the message kept its green ✅ and the topic stayed silent, so a silent agent and being ignored looked identical. `dispatchZulipReply` now returns `{ dispatchError, deliveredAny, cancelled }`; the monitor takes the ✅ back (⚠️ instead) and posts "No reply was produced for this request." when nothing was delivered — editing the "Thinking…" placeholder when one exists so the notice is not a second message. Cancelled runs are excluded, the durable `deliver_empty` audit line is unchanged, and it is still emitted outside `activityTrace`.
- **Failed and cancelled runs are now audited as `dispatch_failed`** (#326 follow-up): a run that ended in an error was the last way to get `dispatch_turn` and then silence — nothing was delivered, so `deliver_payload`/`deliver_fallback` never fired; `deliver_empty` deliberately skips errors; and the error itself went to a host logger that does not reach the log file on every host. Seen on `lab-openclaw` as `SessionWorkStartInvalidatedError`, which looked exactly like a channel that received a message and ignored it. The event carries `error` (masked, truncated — host errors embed the session key, which contains the sender's email), `cancelled`, `elapsedMs` and `isCommandTurn`.
- **Ordinary replies are audited too, and `message`-tool sends are audited on the path they actually take** (#326, causes 2/1 follow-up): two more silent paths found while verifying the fix in the field on `lab-openclaw`. (1) `onDeliverPayload` was still wrapped in `if (isCommandTurn)`, a leftover from when the whole audit was command-scoped — so the *most common* outcome in the channel, a normal reply delivered through the reply dispatcher, produced no outbound record, while a dropped one produced `deliver_skipped`. (2) Auditing only the channel *outbound adapter* missed every real send: the host routes the agent's `message` tool and `openclaw message send` through the channel's `send`/`upload-file` **actions** (`handleSendAction`, `handleUploadFileAction`), which call the Zulip client directly. `outbound_send` now records `source: "channel-action"` for those and `source: "channel-outbound"` for adapter sends. Both were invisible before because a *delivered* message and a *silently failed* one produced the same audit file.
- **Inbound messages that are deliberately not dispatched are now audited** (#326 follow-up): every early return between receipt and dispatch was silent — policy drops went to a host logger that does not reach the log file on every host, and the `onchar`/empty-body gates wrote nothing — so a channel that authorised nobody (or was dropping every duplicate) looked identical to an idle one. Each exit now records `inbound_dropped` with a reason: `stream-not-monitored`, `duplicate`, `policy-drop`, `policy-drop-pairing`, `onchar-gate`, `empty-body`. This is the inbound counterpart of `deliver_skipped`, and it was added because diagnosing a real "message arrived, no reply, nothing in the audit log" case on `lab-openclaw` required guessing between five possible exits.
- **Every inbound dispatch and every outbound send now produces an audit line** (#326, causes 1, 2 and 4): three paths were silent, so `{dataDir}/audit/*.audit.log` could not distinguish a working channel from a silently broken one for ordinary traffic. `dispatch_turn` was limited to command-looking messages, so nearly all inbound traffic left no record (it is now emitted unconditionally, with the host detector's verdict as `hasControlCommand`/`isControlCommand`/`commandAuthorized` fields); the agent's `message` tool — the normal reply path on a `tools.profile: "full"` host — reached Zulip through the channel's outbound adapter, which called `sendMessageZulip` directly and wrote nothing (now audited as `outbound_send` with a masked target and only the text length — `source: "channel-action"` from the `send`/`upload-file` actions, which is the path the `message` tool and the CLI actually take, and `source: "channel-outbound"` from the outbound adapter); and the auto-send rescue set "delivered" without recording anything, which also suppressed `deliver_empty` (now audited as `deliver_fallback`). Audit loggers are shared per account (`src/zulip/audit-log.ts`) so the new writer cannot interleave with, or race the rotation of, the monitor's writer. Guarded by `test/audit-wiring.test.ts` (source-level wiring, including both ways of re-gating `dispatch_turn`) and `test/reply-handler-audit-hooks.test.ts` (the fallback hook, with the trajectory reader and the channel sender injectable so no test touches the network).
- **A run that delivers nothing is now audited even with `activityTrace` off** (#326, cause 3): `onDeliverEmpty` was called inside the `if (trace) { … }` block in `reply-handler.ts`, and `activityTrace` defaults to `false`, so on a default config a silent run left **no** record — no `deliver_payload` (nothing was delivered) and no `deliver_empty` (unreachable). Combined with `dispatch_turn` being limited to command-looking messages and `message`-tool sends bypassing the deliver callback, that meant `{dataDir}/audit/*.audit.log` could not distinguish a working channel from a silently broken one for ordinary traffic. The hook now fires outside the trace guard; the trace finalisation stays inside it. `test/reply-handler-audit-hooks.test.ts` pins the behaviour (fires with tracing off; does not fire when a payload was delivered, when the dispatch threw, or when the run was aborted; no double reporting with tracing on). Causes 1, 2 and 4 of #326 are untouched.

### Added
- **Sticky topic engagement (#349)**: after a mention, follow-ups in that topic dispatch without a fresh `@mention` until an idle TTL (default 30 minutes) expires, so a stream conversation is conversable. `engagementScope` picks topic (default) or sender. It is **not** an authorisation bypass: only the mention gate is cleared; allowlists, the command gate and the per-sender rate limit still apply, and a bot message never engages a topic nor refreshes its window. Engagement is in-memory (a restart ends the conversation rather than silently widening the gate), expiry is lazy, and the room gets "Stopped following this topic after inactivity." (`engagementExpiryNotice`, default on). Natural-language stop phrases (`/unlisten`, "stop listening", …) end it. Off by default.

### Added
- **Session-queue stall bound (#353)**: `queueMaxActiveSeconds` (default 1800) releases a session whose run has been active that long, so a hung turn cannot wedge its topic forever — queued followers proceed. The hung task is not cancelled and its own result/error still propagates; the release only opens the FIFO tail gate.

### Added
- **Cross-process topic lock (#354)**: `topicLockDir` (unset = off) wraps each turn in an `O_EXCL` lockfile keyed by realm + session, so two bots or gateway instances on one host serialize turns in the same topic. Best-effort coordination, never a security boundary: the wait is bounded (10s, then the turn runs without the lock and logs it) and a lock older than 60s is reclaimed.

### Security
- **The action surface is scoped and confirmed (#381)**: `read` and `search` accepted any stream (and the declared floor host has no conversation-read gate), so an agent could read outside the configured `streams` allowlist; they now refuse an out-of-scope stream, and a targetless search when the allowlist is restricted. `channel-edit` now requires `confirm: true` for a rename or a privacy/default change (description-only edits do not), `channel-create` for web-public/default flags, and `channel-create` adds the bot to `principals` so it is actually subscribed. `react.remove` and the channel-list flags accept string/number booleans, and pin/unpin reject `123abc`/`1e3`/negative/out-of-safe-range ids instead of mutating a different message.
- **The channel-action secret guard covers the whole outbound unit, not just the body (#373)**: `handleSendAction` guarded `content` and then appended `mediaUrl`/`media` values and transmitted the `to` topic, so a credential placed in either reached Zulip with `blockSecretLeaks` on. The pre-upload guard now scans the body, the target and every attachment source (before any bytes leave), and the assembled message is checked again; the thinking-placeholder reply path redacts before editing instead of bypassing `sendMessageZulip` entirely. SECURITY.md's "every outbound path is scanned" claim is now true for these paths.
- **Hardening leftovers (#343)**: (1) the agent `edit` action now redacts known credentials before writing, instead of passing raw text to `editZulipMessage` — blocking would leave the old content (and the credential) in place, so it redacts and proceeds, matching the activity trace; (2) every audit write goes through the shared per-account logger (the private `new AuditLogger` in the send path was already removed by #334, and a test now forbids a second writer); (3) plugin state files (`zulip_dedupe_*`, `zulip_queue_*`, `zulip_traces_*`) are written `0600` — mode at creation plus an explicit `chmod`, so a file left by an older version is tightened too; (4) `maskPII` masks IPv4/IPv6 addresses and API-key-shaped tokens (`sk-`, `ghp_`, `xox*`, `AKIA`, `AIza`, long opaque strings), so a rejected `mediaUrl`/`baseUrl` no longer logs the private address the SSRF filter just refused.
- **A DM pairing approval no longer authorises streams** (#335, behaviour change): the persisted pairing store was unioned into *both* the DM and the stream allowlists, so approving a stranger's DM silently granted them stream access. The store now widens DM authorisation only; an explicitly configured `groupAllowFrom` is used as-is, and the deliberate "no `groupAllowFrom` configured means reuse the DM list" fallback is unchanged. **Affected:** installs that rely on pairing approvals to let people trigger the bot in streams without listing them in `groupAllowFrom`. Add those users to `groupAllowFrom` (or leave `groupAllowFrom` unset and use the DM-list fallback) to keep their stream access.
- **Reaction triggers now consume the per-sender rate limit** (#337): the limiter lived inside `processMessage`, while the reaction path called `handleMessage` directly — a comment, a UI hint and `AGENTS.md` all claimed the budget applied, and it did not. Both paths now go through the one limiter (`src/zulip/rate-limit.ts`), so over-limit reactions are dropped and audited as `rate_limit_exceeded` under the reacting human, and the limiter stays upstream of the session queue so a queued message is not counted twice.
- **The outbound secret guard now covers every send path, not just the reply dispatcher** (#334): `blockSecretLeaks` was enforced only in `sendMessageZulip`, while the channel **action** path — what the agent's `message` tool and `openclaw message send` actually use — called the Zulip client directly. On a host with the `message` tool available, the same text the reply path refused went out unguarded. `src/zulip/outbound-guard.ts` now owns enforcement and is called by the reply dispatcher, `handleSendAction` and the `upload-file` caption path (the caption is checked before the bytes are staged, so a refused send leaves no orphan upload). A refusal records `secret_leak_blocked` with `source` (`reply`/`channel-action`/`upload-caption`) and the credential *kind* — never the value — through the shared per-account audit logger.
- **The known-secret set now includes the account key and declared credential environment variables, and redaction is longest-first** (#336): an env-only install (no credential in `openclaw.json`) previously guarded nothing, because `collectKnownSecrets` walked the config tree only; the resolved account API key is now passed as `extra`, and credential variables the plugin reads for leak detection (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, …) are matched too, declared in `package.json` → `openclaw.envVars`. Reads are explicit `process.env.NAME` accesses, never a loop over `process.env`: ClawHub's scanner treats broad access as credential harvesting, and the publish gate fails. `redactSecrets` now replaces the longest value first, so a shorter known value that is a substring of a longer one cannot leave a fragment behind in an edit.
- **`zod` bumped 3.25.76 → 4.6.7 (both lockfiles: `package-lock.json` for npm and `pnpm-lock.yaml` for CI's `pnpm install --frozen-lockfile`)** for GHSA-mrhx-c7xc-m3w5 ("Zod can exhaust memory while validating oversized constrained collections", high severity, affects `zod < 4.6.6`). `npm audit --omit=dev` — part of `npm run check` and therefore the push hook and CI — started failing on this advisory mid-work, with no patched 3.x available (`3.25.76` is the last of that line). Verified as a real bump rather than a lockfile edit: typecheck, all 449 unit tests (including the schema/manifest parity and setup-wizard validation suites, which are the only real consumers of zod), `check:package`, ClawScan, and `check:compat` against OpenClaw `2026.7.1` and `2026.10.6` — the latter now stages `zod@4.6.7` and still loads and registers the plugin. Still the plugin's only npm runtime dependency.

### Fixed
- **`check:audit` audits production dependencies only, as documented** (`.npmrc` sets `include=dev`, which silently defeated `npm audit --omit=dev`, so a dev-tool advisory failed the release gate while the shipped runtime had none). The script now passes `--include=prod`.

### Planned
- Performance improvements for response dispatch times
- Additional stream filtering options
- Enhanced error recovery

## [2026.9.3] - 2026-10-23

### Fixed
- **The plugin no longer fails to load on OpenClaw 2026.10.6** (#324): host 2026.10.6 removed `openclaw/plugin-sdk/command-auth` and `openclaw/plugin-sdk/channel-reply-pipeline` from its `exports` map. Because the host resolves a plugin's SDK imports at link time, a missing subpath does not degrade a helper — the **entire plugin is rejected**, so the Zulip channel goes dead. It did so silently: `openclaw status` reported `Zulip | ON | OK | configured` (that check only validates config), and the only honest signal was the gateway's startup line listing `7 plugins: … telegram` with no `zulip`. Three imports are repointed at subpaths that exist across the whole supported range (verified present in the published `exports` map of 2026.7.1, 2026.9.1 **and** 2026.10.6): `resolveControlCommandGate` → `plugin-sdk/command-auth-native`, and `createTypingCallbacks` / `createReplyPrefixOptions` → `plugin-sdk/channel-outbound`. `openclaw plugins update zulip` could not fix this: the published `2026.9.1` and `2026.9.2` both carry the old imports, so the host's own suggested remedy was a no-op.
- **Multiple named streams no longer create an impossible Zulip event narrow** (#322) — Zulip combines narrow terms with AND, so registering `["stream", ...]` once per configured stream prevented every stream message from matching. The queue now receives public-stream events with `all_public_streams` and applies the configured stream list as an explicit post-receipt allowlist; DMs remain unaffected and unconfigured streams are dropped before policy or dispatch.

### Added
- **`test/sdk-subpath-compat.test.ts` — an import-surface guard** (#324): scans every `openclaw/plugin-sdk/*` specifier the plugin imports and asserts it is exported by **every** recorded host version, using snapshots in `test/fixtures/plugin-sdk-exports.json` (regenerate with `node scripts/refresh-sdk-exports.mjs <version>`, or `--from-host <container>` for an installed host). A second assertion fails when `package.json#openclaw` declares a floor or build-target host that has no snapshot, so a host bump cannot skip the import audit. This exists because nothing else in `npm run check` can see the failure: `test-loader.js` maps every `openclaw/plugin-sdk/*` specifier onto a catch-all shim, so a subpath that exists on no real host still resolves in tests.
- **Local Plugin Inspector gate (`npm run check:inspector`)** — runs ClawHub's Plugin Inspector (the engine behind `clawhub package validate`) against the host versions `package.json#openclaw` declares (floor + build target, derived at run time, never hardcoded), so manifest-schema findings (`manifest-unknown-contracts`) and SDK-compat findings (`sdk-export-missing`) surface before a publish. `check:clawscan` is a different tool — the vendored moderation/security engine — and cannot see either. Wired as its own CI job (network + host download) with a non-blocking `beta`/`latest` leading-edge step, plus a weekly `.github/workflows/inspector-latest.yml` that runs the *latest* inspector so engine/host drift is caught between releases. Core-owned findings are reported but non-blocking, matching ClawHub's PASS verdict.

### Changed
- **Declared build target raised to OpenClaw `2026.10.6`** (`openclaw.build.openclawVersion` and `pluginSdkVersion`), so `check:compat` and `check:inspector` actually test against the host release that broke the plugin. They derive their matrix from these fields, so leaving them at `2026.9.1` meant both gates were green while the plugin was dead on 2026.10.6.

### Removed
- **Mode B agent-driven trace narration (`zulip_progress`)** (#303): the plugin-owned tool and its
  `typebox` runtime dependency are gone. A native plugin tool must declare `contracts.tools` in
  `openclaw.plugin.json` — the host's `registerTool` gate *and* tool discovery both read it — but
  ClawHub's Plugin Inspector cannot resolve the target host's `PluginManifestContracts` type (a
  `Partial<Record<(typeof PLUGIN_MANIFEST_CONTRACT_KEYS)[number], string[]>>` alias) and reports every
  declared contract key as `manifest-unknown-contracts`. Keeping the contract fails `clawhub package
  validate`; dropping it makes the host reject the tool. Rather than ship a tool that silently no-ops
  on hosts that enforce the contract, the feature is removed. Mode A (`after_tool_call` checkpoints)
  and the run-boundary trace are unaffected, and `openclaw.plugin.json` declares no `contracts`.

## [2026.9.2] - 2026-09-27

### Added
- **`repository`, `homepage` and `bugs` in `package.json`**: the package declared no source repository at all, so the only record of where a release came from was the `--source-repo` flag given at publish time — and for `2026.9.1` that flag named `niyazmft/openclaw-zulip`, a repository that does not exist. ClawHub recorded it verbatim, so an installed host cannot resolve the release back to a commit and reports `Trust: reason=provenance-invalid`.

### Changed
- **`check:package` now rejects provenance drift**: it asserts that `package.json` `repository.url` names the canonical source repo (`niyazmft/openclaw-zulip-bridge`). A missing or wrong source repo now fails `npm run check` instead of only surfacing as `provenance-invalid` on a user's host after a publish. Documented alongside the publish recipe in `AGENTS.md`.

### Fixed
- **`2026.9.1` provenance resolved to nothing** — republished as `2026.9.2` with a correct source triple. The published `2026.9.1` is recorded on ClawHub as `niyazmft/openclaw-zulip@237608b18615e6efadfe5171486f1b968666232a` on ref `main`, and no part of that can be verified against GitHub:
  - the recorded repo `niyazmft/openclaw-zulip` returns `404` from the GitHub API and `Repository not found` from `git ls-remote`, with **no** rename redirect — it is not a former name of this repo, it simply is not a repository;
  - the recorded commit `237608b` is real, but it is **not on `main`**: it was the `docs/changelog-2026.9.1` PR-branch commit, whose squash-merge on `main` is `922c9e5`. That branch has since been deleted, so the commit is reachable from no branch or tag at all, while the record claims ref `main`.

  The artifact itself was never in question: the published tarball's `dist/` is byte-identical to a clean build of `237608b` (`dist-cjs/` differs only in esbuild's absolute-path comments), and the ClawHub scan is clean. Only the provenance metadata was wrong, and it is recorded per-version and immutable — hence the version bump rather than a metadata edit.

## [2026.9.1] - 2026-09-20

### Added
- **`allowInsecureHttp` opt-in** for self-hosted servers on a trusted network: allows a plain `http://` Zulip URL **and** private/internal host addresses (a LAN Zulip is itself a private address), settable in `channels.zulip`, per account, or via `ZULIP_ALLOW_INSECURE_HTTP=1` for the default account. Because Zulip sends the bot API key as HTTP Basic on every request, this puts credentials on the wire unencrypted: it logs a startup warning, the setup wizard only accepts HTTP once the option is already set, and base-URL errors now name the option instead of failing generically.
- **Session archive repair for hosts without hard links** (Android/Termux): OpenClaw publishes a deleted session's transcript archive with an atomic `fs.link()`. Where hard links are unavailable — Android/Termux rejects `link()` with `EACCES` even inside app-private storage — that publish can never succeed, the row keeps `published_at` NULL, and the host then fails **every** session operation with `Session deletion committed, but N transcript archive file export(s) remain pending in SQLite`, so the bot cannot reply on any channel (observed on Zulip *and* Telegram, with no supported repair path: `sessions cleanup` retries the same blocked `link()`, and `doctor --fix` cannot verify service ownership on Android). The plugin now publishes those archives itself: it writes the stored blob to `{dataDir}/agents/{agentId}/sessions/{archiveName}`, verifies the checksum, and marks the row published. New `sessionArchiveRepair` config — unset (default) is automatic and activates only when a one-time probe shows hard links are actually unavailable, so healthy hosts never have their session database opened; `true` always runs; `false` never runs. Rows are skipped unless the archive name is safe, the blob checksum matches, and no file with different content already exists. This is a workaround for a host limitation and becomes unnecessary once the host falls back to a copy-based publish.
- **`check:compat` — Tier 1 host-compatibility gate**: loads the built plugin against a real, pinned OpenClaw host in a throwaway workspace and asserts that every `openclaw/plugin-sdk/*` subpath it imports actually resolves and exports what the plugin uses, that both the ESM (`dist/index.js`) and CJS (`dist-cjs/index.cjs`) entries load, and that full registration produces exactly one channel whose `gateway.startAccount` is callable and whose config callbacks run. The existing smoke test collapses every SDK specifier into a single permissive stub, so it is *structurally* incapable of catching subpath or named-export drift — this closes that gap. Requires network access and a ~390 MB host install, so it is deliberately **not** part of `npm run check` and runs as its own CI job.
- **`check:tier2` — outbound behaviour tests**: drives the real client against a local fake Zulip server (no external network) and verifies the payloads for stream send, private-message send, file upload, reaction, message edit, and typing indicator. Also its own CI job.
- **Progressive activity trace — make agent work visible in the topic** (epic #293, opt-in via `activityTrace`): the room used to see only the final reply, and a run that produced no reply left nothing at all, while the actual work (`exec`, edits, tests, pushes) happened off-screen. Now the plugin keeps **one dedicated bot-owned status message per work item** and edits it in place as the run progresses, collapsing to a single compact line when the run ends. The message is never deleted, so the topic keeps an audit trail.
  - **The rule**: *status detail edits the trace; actionable results are posted as new messages* — a readable status board instead of one message per tool call.
  - **Run boundary (#301)**: a trace starts when a run is dispatched (targeted with the same stream/topic the reply uses, so it can never land in the wrong topic) and is finalized on **success, error and abort** — the guaranteed floor, requiring no new host surface. No-reply runs are now visible ("run finished in 12s — no reply sent").
  - **Mode A — plugin-driven (#302)**: the host's `after_tool_call` hook is registered with `matcher: ["exec"]`, an explicit `timeoutMs`, and a stable `registrationId` (idempotent; openclaw#86241 documents N-fold delivery from handler stacking). `before_tool_call` is deliberately never registered — it is a fail-closed gate that could block the agent's own tool call. The handler is synchronous, does no I/O, and drops unattributable hooks rather than guessing a topic. Hook payloads identify the *agent run*, not the room, so correlation is maintained by the plugin.
  - **Mode B — agent-driven (#303)**: a `zulip_progress` tool lets the agent narrate intent hooks cannot infer ("about to ask a clarifying question", "switching approach"). The `message` tool's action vocabulary is a closed, core-owned list ("plugins add names through a core PR"), so the channel action adapter cannot carry a new verb; the tool is registered through `api.registerTool` with `contracts.tools` declared in the manifest, and correlates via the per-run tool context. No active trace is a no-op, not an error.
  - **Coalescing and failure policy**: `traceCoalesceMs` (default 400) plus a hard `traceMaxRate` ceiling (default 2 edits/sec), since Zulip edits are ~600ms round-trips; an unchanged render spends no PATCH. A failed post drops the trace and a failed edit is logged and dropped — no retry loop, no user-visible error, and never on the agent's critical path. Trace **edits** bypass `sendMessageZulip`'s outbound secret guard, so both trace writes redact known host credentials (`redactSecrets`).
  - **Default off**: with `activityTrace` unset, behaviour is identical to a build without the feature.
- **`typebox` runtime dependency** (pinned to the host's `1.3.30`): needed for the `zulip_progress` tool parameter schema. Staged during install by `openclaw.build.stageRuntimeDependencies`, so a ClawHub install still needs no manual steps.
- **History-aware context — answer with receipts, not vibes** (#294, opt-in via `historyContext`): the only durable record of a topic is Zulip itself, but by default the agent saw just the current message plus whatever survived in its own runtime memory, so "have we seen this error before?" was answered from fresh vibes. The bridge now harvests a **bounded** slice of the current stream/topic into the agent's prompt as evidence.
  - **Triggers**: `"off"` (default) never harvests; `"on-demand"` only when the message looks like a "do we know this?" question (narrow intent patterns — a harvest is one extra Zulip round-trip and costs context budget); `"always"` adds the block to every inbound stream message.
  - **Bounded on every axis**: `historyMaxMessages` (8), `historyWindowHours` (72), `historyMaxChars` (4000), with selection keeping the *newest* lines so a topic with months of history cannot blow up the context window.
  - **Best-effort**: a slow or failing harvest is logged and dropped inside a 2s timeout, so it can never stall or fail a dispatch, and it appends to the agent-facing `Body` only — commands are unaffected.
  - **Streams/topics only**: DMs keep their per-user session continuity and strict isolation. Reuses the existing `fetchZulipMessages` path, so it adds no new file reads or network surface (ClawScan-clean).
- **Actionable refs in replies — refs as data, not prose** (#295, opt-in via `renderRefs`): "I opened a PR" was readable but not *actionable*. The agent can now emit `[[zulip_ref: <github url> | <label>]]` and the plugin turns it into a validated, clickable link.
  - **Validation is real, not cosmetic.** Each ref is checked against the GitHub API before it becomes a link (pull/issue, commit, Actions run), so the reply is evidence rather than a claim. A label is optional; one is derived (`owner/repo#128`) when omitted.
  - **Degradation, never failure**: a malformed URL, 404, rate limit, timeout or network error renders the ref as backticked plain text (so Zulip will not auto-link it) and the reply still sends.
  - **No user-controlled fetch target**: only `https://github.com/...` refs are handled, matched by an anchored regex (lookalike hosts, ports, credentials and queries do not match), and the API origin is a hardcoded `https://api.github.com` — there is no configurable host that could be widened into an SSRF primitive. Malformed refs are rejected *before* any request.
  - **No credentials are sent**: validation is unauthenticated, so private refs simply 404 and degrade. Outcomes are cached for 10 minutes, and at most 3 refs per message are validated, to stay inside GitHub's 60-requests/hour/IP unauthenticated budget.
  - Applied before chunking in `reply-handler.ts` so a marker can never be split across two messages, and in `sendMessageZulip` as the safety net for the CLI, fallback and activity-trace paths.
- **In-channel action triggers — a reaction can mean "go"** (#297, opt-in via `reactionTriggers`): the bridge was read/send only, so a human could reply but not act from inside the topic. A `reactionTriggers` map (emoji name → instruction, e.g. `{"+1": "Proceed with the proposed step."}`) turns a reaction on the **bot's own message** in a monitored stream into a normal turn for that same stream/topic session, so the agent acts where the discussion already is and its reply (and activity trace) land in the same topic.
  - **A reaction is a trigger, never an authorisation bypass.** The synthetic turn is dispatched through the normal message path carrying the *reacting human* as its sender, so `dmPolicy`/`groupPolicy`, the static and persisted allowlists, the control-command gate and the per-sender rate limit all apply to them. A stranger's reaction does nothing.
  - **Only the bot's own stream messages are actionable by default** (`reactionTriggerAnyMessage` relaxes it deliberately): a reaction is an approval of the agent's proposal, so it must not be a way to make the agent act on someone else's message.
  - **Fired once per (message, emoji, user)** through the existing on-disk dedupe store, so repeated taps, toggles and replayed events — including across a restart — cannot re-trigger work. Each dispatch is audit-logged as `reaction_trigger`.
  - **Off by default**: with no `reactionTriggers` map, no emoji is recognised and the `reaction` event type is not even requested from Zulip, so an account without triggers pays nothing.
  - Deliberately **not** a workflow/script launcher: the trigger is an instruction to the agent already in that conversation, so its blast radius is the same as someone typing it.
- **Per-session queue — `queueMode: "followup"` for shared topics** (#297 follow-up, default `"off"`): a Zulip topic is **one session**, so everyone in it shares one conversation and the bot works one request at a time there. The host's default for a message that arrives mid-run is `steer` — it is injected *into* the running turn, so in a shared room teammate B's message can redirect teammate A's work. The host can be told to wait (`messages.queue.mode: "followup"`), but the per-channel form is unusable here: `messages.queue.byChannel.zulip` is rejected as `Unrecognized key: "zulip"` (only known/bundled channel ids are accepted), a global mode would also change other channels, and a per-message override is not exposed to channel plugins (`queueModeOverride` exists only on the host's internal/gateway chat-send path). So the plugin queues **before** handing the message over, which keeps the change Zulip-only and means the host never sees two concurrent turns for one session.
  - A message arriving while a run is active for that topic (or DM) waits its turn; **separate topics are unaffected** and still run in parallel (different sessions).
  - The waiting message is marked with a **⏳ reaction** (`reactions.onQueued`, default `hourglass`) — Zulip has no "queued input" surface, so this is what makes the wait legible. 👀 still means received, ✅ still means finished.
  - `queueCap` (default 20) bounds the wait; past the cap a message is dispatched **immediately rather than dropped**, and the overflow is logged.
  - Each transition is audit-logged (`message_queued` with the message id and the number waiting, `message_dequeued` with the message id): the ⏳ is transient by design and plugin logs do not surface on every host, so the audit file is what proves the queue engaged.
  - Default `"off"`, so existing installs and other channels are completely unaffected.

### Changed
- **CI: four checks instead of eight, and no host downloads for documentation changes**: the workflow declared a bare `on: push` alongside `on: pull_request`, so a push to a branch with an open PR fired both events and ran every job twice — each commit produced two workflow runs, and the PR listed 8 checks for 4 jobs. `push` is now scoped to `main`, and a `concurrency` group with `cancel-in-progress` cancels superseded runs. The main job also ran `check:bootstrap`, `check:clawscan` and `check:audit` as separate steps on top of `pnpm run check`, which already runs all three, so each executed twice per run for no extra signal — those duplicated steps are gone and `check` is now the single source of truth. `compat` and `tier2` now `needs` the main job, so an obvious typecheck or unit-test failure no longer spends ~780 MB of host downloads before reporting, and they are skipped entirely when a change touches only documentation (`*.md`, `docs/`, `LICENSE`), detected with a plain `git diff` rather than a third-party path-filter action. The main job is deliberately never skipped: ClawScan scans `docs/` and `check:package` asserts that files referenced by `package.json` exist, so a README edit can legitimately fail CI. Also added pnpm-store and `~/.npm` caching, per-job `timeout-minutes`, and `fail-fast: false` on the compat matrix so one host version failing no longer cancels the other.

### Fixed
- **Idle poll spin loop / log flood** (#287): The monitor polls `/events` without an explicit `timeout`, so on hosts where the server answers immediately with a heartbeat event the loop re-polled every ~1.3s — measured on real hosts at 33,963 polls/day (`y6`, 43 MB of log) and 51,194–67,089 polls/day (`lab-openclaw`, ~99.5% of the entire gateway log, for an idle channel). Three changes:
  - `/register` now requests `fetch_event_types: ["realm"]` so the server actually returns `event_queue_longpoll_timeout_seconds` (it omits the field otherwise), and that value is enforced as the **client-side** `/events` abort budget (clamped to Zulip's 1–90s window, +15s grace). Note: `timeout` is **not** a valid `/events` query parameter — an earlier revision of this fix sent one and it was silently ignored.
  - The event queue is no longer deleted on clean shutdown. Deleting it while the persisted queue id survived made every restart begin with a guaranteed `BAD_EVENT_QUEUE_ID` round-trip, a 1s stall, and a window in which inbound messages could be lost.
  - The idle path now logs on transition and then at most once per 5 minutes (was: every poll).
  - When the server answers immediately with no message events, the loop backs off 1s → 2s → 4s → 5s (capped) and resets on the first real message. The backoff is **latency-gated**: a server that holds the long-poll (responses ≥ 2.5s) gets no added delay, so reply latency on healthy hosts is unchanged.
- **Audit logging silently disabled on Termux/Android**: `AuditLogger` defaulted to a hard-coded `/tmp/openclaw-zulip`, which does not exist on Android, and its write failures are swallowed by design — so every audit event was dropped without a warning. Dedupe, queue and audit now share one resolver (`src/zulip/data-dir.ts`): host `paths.dataDir` → `~/.openclaw` → `os.tmpdir()`. This also moves the queue file and audit log out of container `/tmp` (wiped on recreate) into the persistent data dir.
- **Incomplete data-dir unification**: `media-utils.ts`, `actions-upload.ts` and `send.ts` still used their own divergent `os.tmpdir()`/`~/.openclaw` fallbacks, so on Termux/Android (no `/tmp`) inbound attachments still failed to save and upload staging still landed in a wiped temp dir. All three now use `resolveZulipDataDir()`.
- **Test pollution**: dedupe/queue tests wrote `zulip_dedupe_test_*.json` into the live data dir (13 stray files were found on `lab-openclaw`). Tests now persist into a temp dir.
- **CLI `message send --channel zulip` failed with "Zulip runtime not initialized"** (#285): the CLI loads the plugin entry and dispatches channel actions *without* running gateway registration (`registerFull`), so the runtime singleton was never set and `getZulipRuntime()` threw before any network call. `getZulipRuntime()` now falls back to a minimal, cached CLI runtime when no host runtime is registered: config read from `{dataDir}/openclaw.json` (empty object on failure, so `ZULIP_*` env credentials still resolve), console logging, the resolved data dir, and the `channel.text` helpers needed to format and chunk outbound text. The gateway runtime stays authoritative. Gateway-only subsystems (mentions, reply dispatch, session routing, pairing, remote-media fetch) are deliberately absent, and a remote `mediaUrl` sent from the CLI now fails with an actionable message instead of a `TypeError`.
- **Every slash command was silently unanswered** (found in the field): `/new`, `/status` and the rest were accepted and handled by the host, but a command's answer arrives marked as a status notice and the deliver path suppressed status notices outright (#273/#247). The reply was discarded — and the trace reported "no reply sent", which was the opposite of the truth: the host had answered, so the user saw nothing. Status notices now reach Zulip on command turns, keyed off the host's own command detection rather than a list of command names, so any command keeps its answer, including ones a future host version or another plugin adds. Compaction and fallback notices stay suppressed, and agent runs are unchanged. Both outcomes are now audit-logged (`deliver_skipped` with the reason, `deliver_empty` for a run that delivered nothing) because plugin logs do not surface on every host.
- **Manifest config schemas were missing four runtime keys** (#298): `dmSessionTurnLimit`, `enableSessionRecovery`, `maxMessagesPerMinute` and `maxMessageLength` existed in the runtime schema and the UI hints but in **neither** JSON schema in `openclaw.plugin.json`. Both schemas are `additionalProperties: false`, and the host validates the root one at load time on older hosts, so a config using any of those keys could be rejected. All four are now declared in both, and a new `test/schema-manifest-parity.test.ts` asserts the runtime account schema, both manifest schemas and the UI hints describe the same key set — so this drift cannot recur silently.
- **A trace stayed "Working" forever when a run was killed by a restart** (#293, found in the field): a trace can only be finalized by the process that created it, so a deploy, crash or OOM landing mid-run left `**Working** — …` frozen in the topic permanently — the one case where the epic's "no trace is left permanently in progress" did not hold (observed live on y6 when a deploy restarted the gateway during a run). In-flight traces are now persisted to `{dataDir}/zulip_traces_{accountId}.json` and `recoverInterruptedTraces()` collapses them to `⚪ **Cancelled** — run interrupted by a gateway restart` at the next start, recorded as an `activity_trace_recovered` audit event (`activity_trace_recovery_failed` with the reason if the edit itself is refused — Zulip stops accepting edits to a message once the realm's edit limit passes, so a restart long after the run cannot be recovered). `stop()` persists rather than clears so a graceful shutdown is covered too; a failed recovery edit is logged while the file is still cleared, so it cannot repeat on every start.
- **Reaction triggers could not fire at all on a host with a persisted event queue** (#297, found in the field): `/register` fixes `event_types` for a queue's whole lifetime, and the queue is deliberately reused across restarts, but the persisted metadata never recorded which event types it had been registered for — so a queue registered days earlier for `["message"]` kept being reused after `reaction` was added to the request, and the events were simply never delivered. No error, no log, just silence. The metadata now records `eventTypes` and a persisted queue is only reused while the needed set matches (legacy metadata counts as `["message"]`, what it actually requested, so upgrades do not churn queues).
- **Reaction triggers were silently skipped in streams the bot was not subscribed to** (#297, found in the field): Zulip delivers `reaction` events only to *subscribers* of a stream, while `message` events arrive anyway because the queue uses `all_public_streams` — so an unsubscribed stream looks healthy and the trigger just never fires. The monitor now checks the bot's subscriptions at startup and warns with the missing streams (or, with `streams: ["*"]`, prints the subscribed list since `"*"` cannot be verified), and the README documents the requirement.
- **Reaction triggers built an un-authorizable sender** (#297, found in the field): a live `reaction` event carries `user_id` only — there is no `user` object — so the synthetic turn had `sender_email: null` and `handleMessage` derived its sender from the numeric id, which every email-based allowlist rejected (`groupPolicy: allowlist`) as an invisible policy drop. The plugin now resolves the reacting user's email via `fetchZulipUser` before building the turn, and drops the trigger **with a warning** if it cannot, instead of failing closed in silence. The triggered run's trace line also renders as `reaction :+1: — <instruction>` instead of echoing the internal `[Zulip reaction] …` envelope into the room.
- **SDK imports that no OpenClaw host exports** (found by `check:compat`): `deleteAccountFromConfigSection` and `setAccountEnabledInConfigSection` were imported from `openclaw/plugin-sdk/channel-core`, and `applyAccountNameToChannelSection` from `openclaw/plugin-sdk/account-core` — none of those subpaths export them. All three now import from `openclaw/plugin-sdk/core`.
- **Duplicate channel registration**: `registerFull` called `api.registerChannel({ plugin: zulipPlugin })` even though the `defineChannelPluginEntry` wrapper already registers the channel, so the host observed two registrations.
- **`allowInsecureHttp` was discarded on every API call** (`src/zulip/client.ts`): `buildZulipApiUrl()` re-normalized the already-normalized base URL *without* passing the option, so a plain-`http://` self-hosted realm (or a private/LAN address) that `createZulipClient()` had just accepted failed on the next request with `Zulip baseUrl is required`. The redundant re-normalization was removed.
- **Supported host floor declared as `2026.7.1`**: `openclaw.install.minHostVersion` was `>=2026.7.0` and `openclaw.compat.minGatewayVersion` was `>=2026.6.0` — neither `2026.6.0` nor `2026.7.0` was ever published to npm (both 404), so they named phantom versions and disagreed with each other. Both are now `>=2026.7.1`, matching the versions exercised by the `check:compat` CI matrix (`2026.7.1`, `2026.9.1`), and the README/AGENTS.md prerequisites were raised to match.

### Security
- **Allowlist authorization matched a user-settable display name** (`src/zulip/auth.ts`): `isSenderAllowed()` accepted an entry equal to Zulip's `sender_full_name`, so any user could rename their profile to an allowlisted address and bypass pairing and command authorization. Authorization now matches the stable sender id only.
- **Allowlist store could be injected from `/tmp`** (`src/zulip/monitor.ts`): the monitor probed `dataDir`, `~/.openclaw`, `/home/node/.openclaw` and the world-writable `/tmp/openclaw-zulip`, using the first readable file — and a `"*"` entry in it authorized everyone. The store is now read only from the resolved data dir via `src/zulip/allowlist-store.ts`, and a wildcard on disk is ignored.
- **Upload path allowlist exposed credentials and session transcripts** (`src/zulip/client.ts`): any file under `dataDir` (or tmpdir) could be uploaded to Zulip, so a prompt-injected agent could exfiltrate `openclaw.json`, `credentials/**`, session transcripts or the audit log as attachments. Sensitive files and directories are now refused explicitly.
- **Plain HTTP was accepted for the Zulip realm** (`src/zulip/client.ts`): `normalizeZulipBaseUrl()` allowed `http://` while `SECURITY.md` claimed HTTPS-only, putting the bot's API key on the wire in cleartext on every request. HTTPS is now required (see the `allowInsecureHttp` opt-in under Added).
- **Audit logging could fail silently and could prune its own live file** (`src/zulip/audit-logger.ts`): write failures were swallowed (this is how the Android `/tmp` bug stayed hidden) and the rotation filter matched the active log, so it could delete it. Failures are now reported through an `onError` hook wired to the logger, and rotation only considers rotated siblings.
- **Docs corrected**: `SECURITY.md` overstated the SSRF protection and audit-event coverage, and claimed "no runtime npm dependencies" (the plugin depends on `zod`) and a `pnpm-lock.yaml`-only lockfile (CI uses `package-lock.json`).
- **Outbound secret guard**: the plugin now refuses to send a Zulip message whose text contains a credential value from the host config. Reported after a live leak — an agent read `openclaw.json` and pasted six credential values into a Zulip DM. A path allowlist on file *uploads* cannot stop that, because nothing was uploaded: the agent read the file and typed its contents. The guard inspects the outbound text at the send choke point, blocks the message, and logs an audit event that names only *where* the credential came from (e.g. `channels.zulip.apiKey`) — never the value, since the message describing a leak must not become one. It cannot stop the file from being read (that is host tool policy); it stops the plugin from transmitting the value. New `blockSecretLeaks` config (default: enabled) opts out.

## [2026.9.0] - 2026-09-07

### Added
- **First-class local file attach flow** (#268): Implemented the core-owned `upload-file` message action — the host hydrates file sources into a buffer, the plugin stages bytes in the sandboxed bot workspace (`dataDir/workspace/`, traversal-rejected, TTL-pruned), uploads via `/user_uploads`, and delivers the Zulip-hosted URL to the target with caption. Wires the previously test-only `createBotWorkspace` into the real flow. `sendMessageZulip` and `send`-action attachments now also accept sandboxed local paths (and `file://` URLs) instead of silently dropping them; relative filenames resolve against the agent workspace. Paths outside the sandbox (e.g. `/etc/passwd`) remain refused and logged.
- **Message length truncation** (#272): New `maxMessageLength` config (default 20,000 chars, `0` disables). Outbound messages exceeding the limit are truncated with a `[...message truncated]` marker before delivery, preventing downstream plugins (e.g. Honcho memory) from failing on >25,000-char content.

### Fixed
- **Internal status messages no longer leak into chat** (#273, #247): The deliver callback drops host-generated transient notices before they reach Zulip — non-terminal tool-error warnings (SDK `isReplyPayloadNonTerminalToolErrorWarning`, 2026.9.2+) and compaction/fallback/status notices. Agent-run failure messages (`isError`) are still delivered deliberately. Hosts older than 2026.9.2 still lack the markers.
- **Zulip topic in session display name** (#274): Stream conversation labels and `GroupChannel` now include the topic (`#general / topic`), so the OpenClaw WebUI shows distinct names per topic instead of duplicate `zulip:#stream` entries. DM sessions set `MessageThreadId` to the sender (#269) for explicit thread context after restarts.
- **Upload allowlist on 2026.9.2 hosts** (#268 follow-up): `getZulipRuntime().paths?.dataDir` is undefined on 2026.9.2, which degraded the upload path allowlist to tmpdir-only. Now defaults to `~/.openclaw` (same fallback as the session fallback reader), and relative attachment filenames resolve against the agent workspace (`~/.openclaw/workspace`) before the CWD fallback.
- **Typing lifecycle on 2026.9.1+** (#279): `typingCallbacks` is passed whole to `createReplyDispatcherWithTyping` so the SDK's typing controller gets `onCleanup` and the indicator stops with the reply.

### Security
- **Multi-user isolation documentation** (#270): New "Multi-User Data Isolation" section documenting per-user DM sessions, shared-by-design stream sessions, and host-global memory/tool scope with operator recommendations.

## [2026.8.9] - 2026-08-13

### Added
- **ClawScan replica** (#267): Vendored the exact ClawHub moderation engine (`scripts/clawscan/`, engine v2.4.26) as a pre-publish security gate. `npm run check:clawscan` scans source + built output + docs with the same rules ClawHub runs on publish; strict gate (exits non-zero on any finding). Wired into `npm run check` and CI.
- **gitleaks + npm audit**: `check:gitleaks` (secret detection; CI-only via `gitleaks/gitleaks-action`, skips locally if not installed) and `check:audit` (`npm audit --omit=dev`) added to the check pipeline.

### Fixed
- **ClawHub `suspicious.env_credential_access` false positive** (#267): `getZulipEnvSecret` refactored from dynamic `process.env[name]` to explicit `process.env.ZULIP_*` access, and `envVars` declared in `package.json` `openclaw.envVars`. The scanner's `hasBroadEnvAccess` heuristic no longer matches, and the declared-env exemption now applies. Verified clean with the vendored replica (was: `suspicious.env_credential_access` at `dist-cjs/index.cjs:857` / `setup-entry.cjs:852`).

## [2026.8.8] - 2026-08-10

### Fixed
- **`openclaw doctor --fix` crash** (#265): `formatPairingApproveHint` was imported from `openclaw/plugin-sdk/channel-core`, which does not export it on host 2026.7.x — the import resolved to `undefined` and calling it threw `TypeError: (0, import_channel_core.formatPairingApproveHint) is not a function`. Moved the import to `openclaw/plugin-sdk/core` (where the host SDK actually exports it), matching the existing `normalizeAccountId` import path.

### Changed
- **Regression guard**: Added `test/sdk-import-paths.test.ts` to statically assert `formatPairingApproveHint` stays on the `core` subpath and that all `channel-core` value imports are host-exported symbols, so a future SDK migration cannot silently reintroduce the wrong import path.

## [2026.8.4] - 2026-07-27

### Added
- **Context metadata** (#211): Inbound messages now carry `conversationTurn`, `sessionGapSeconds`, and `topicChanged` metadata to help the AI agent understand conversation continuity
- **Error placeholder cleanup** (#212): When message dispatch fails, the orphaned "🤔 Thinking..." placeholder is edited to "❌ Error — could not generate response"

### Fixed
- None

### Changed
- **Test suite**: Grew from 115 to 125 tests (9 new monitor-metadata tests)

## [2026.8.1] - 2026-07-21

### Added
- **Placeholder editing** (#199): Bot shows "🤔 Thinking..." placeholder immediately, replaces it with actual response when ready
- **Mark messages as read** (#202): Automatically marks user messages as read after processing
- **Subscription logging** (#203): Logs subscribed streams on monitor startup for debugging visibility
- **Bot workspace** (#201): Sandboxed file storage for generated/downloaded files under `data/zulip-workspace/`
- **Typing indicators** (#191): Best-effort typing indicators during AI generation (60s TTL)
- **Robot fallback reaction** (#191): Shows 🤖 when message processing starts (reactions feature)
- **Error explanation reactions** (#191): Shows ❌ with human-readable tooltip when errors occur
- **Network timeouts** (#190): All Zulip API requests now have explicit timeout handling (30s connect, 60s read, 90s send)
- **Cached allowlist store** (#188): `allowFrom`/`groupAllowFrom` fetched once at monitor init with 30s TTL
- **Deferred attachment downloads** (#188): Media downloads happen asynchronously after policy passes, not blocking inbound dispatch
- **SSRF protection** (#189): `normalizeZulipBaseUrl` rejects internal IPs, localhost, and AWS metadata endpoints
- **Path traversal protection** (#189): `downloadZulipUpload` sanitizes filenames from Content-Disposition
- **Symlink protection** (#189): `readSafeLocalFile` rejects symlinks before reading
- **registerFull duplicate guard** (#198): Prevents duplicate monitor starts from host calling `registerFull` twice
- **Security URL encoding** (#189): All Zulip API endpoints with path parameters now properly URL-encode IDs

### Fixed
- **Health-monitor restarts** (#187): Fixed by placing `gateway.startAccount` inside `createChatChannelPlugin` params.base
- **Swallowed poll errors** (#190): Poll loop errors are now logged instead of silently dropped
- **Temp directory leak** (#192): Uniquely-named temp dirs are cleaned up after processing
- **Dead code removal** (#193): Removed unused exports identified by knip audit (~15 functions)
- **Knip config**: Added `knip.json` for dead-code auditing

### Changed
- **Monitor lifecycle** (#187): Monitor now starts via `gateway.startAccount` (host-managed) instead of `registerFull`
- **Project structure**: Added `src/zulip/workspace.ts` for bot file storage
- **Test suite**: Grew from ~20 to 115 tests (including SSRF, symlink, workspace tests)
- **Build**: Now requires `npm run build` before smoke/package checks (enforced by CI)

### Known Limitations
- **Bot presence** (#200): Zulip API rejects `POST /users/me/presence` for bot accounts. Bots cannot show as "online" in Zulip. This is a platform limitation.

## [2026.8.2] - 2026-07-21

### Added
- **Placeholder editing** (#199): Bot shows "🤔 Thinking..." placeholder immediately, replaces it with actual response when ready
- **Mark messages as read** (#202): Automatically marks user messages as read after processing
- **Subscription logging** (#203): Logs subscribed streams on monitor startup for debugging visibility
- **Bot workspace** (#201): Sandboxed file storage for generated/downloaded files under `data/zulip-workspace/`
- **Typing indicators** (#191): Best-effort typing indicators during AI generation (60s TTL)
- **Robot fallback reaction** (#191): Shows 🤖 when message processing starts (reactions feature)
- **Error explanation reactions** (#191): Shows ❌ with human-readable tooltip when errors occur
- **Network timeouts** (#190): All Zulip API requests now have explicit timeout handling (30s connect, 60s read, 90s send)
- **Cached allowlist store** (#188): `allowFrom`/`groupAllowFrom` fetched once at monitor init with 30s TTL
- **Deferred attachment downloads** (#188): Media downloads happen asynchronously after policy passes, not blocking inbound dispatch
- **SSRF protection** (#189): `normalizeZulipBaseUrl` rejects internal IPs, localhost, and AWS metadata endpoints
- **Path traversal protection** (#189): `downloadZulipUpload` sanitizes filenames from Content-Disposition
- **Symlink protection** (#189): `readSafeLocalFile` rejects symlinks before reading
- **Security URL encoding** (#189): All Zulip API endpoints with path parameters now properly URL-encode IDs

### Fixed
- **Health-monitor restarts** (#187): Fixed by placing `gateway.startAccount` inside `createChatChannelPlugin` params.base
- **Swallowed poll errors** (#190): Poll loop errors are now logged instead of silently dropped
- **Temp directory leak** (#192): Uniquely-named temp dirs are cleaned up after processing
- **Dead code removal** (#193): Removed unused exports identified by knip audit (~15 functions)
- **registerFull duplicate guard** (#198): Prevents duplicate monitor starts from host calling `registerFull` twice

### Changed
- **Monitor lifecycle** (#187): Monitor now starts via `gateway.startAccount` (host-managed) instead of `registerFull`
- **Project structure**: Added `src/zulip/workspace.ts` for bot file storage
- **Test suite**: Grew from ~20 to 115 tests (including SSRF, symlink, workspace tests)
- **Build**: Now requires `npm run build` before smoke/package checks (enforced by CI)

### Known Limitations
- **Bot presence** (#200): Zulip API rejects `POST /users/me/presence` for bot accounts. Bots cannot show as "online" in Zulip. This is a platform limitation.

## [2026.5.1] - 2026-05-01

### Added
- SDK migration to OpenClaw 2026.5.x APIs
- `channel-inbound` and `command-auth` subpath imports
- `channel-reply-options-runtime` migration from `channel-runtime`
- Manifest updated to use `channelConfigs` (cold-path config schema) + `channelEnvVars` (env var mapping)
- Type shims for channel-core, account-core, config-types
- Comprehensive audit trail in `docs/audit/`

### Fixed
- Health-monitor restart issue - `statusSink({ running: true, connected: true })` now called at start of monitor function
- Inbound response behavior matrix for `dmPolicy` (see audit `2026-05-07-inbound-response-audit.md`)
- README alignment with codebase (see audit `2026-05-11-readme-alignment-audit.md`)

### Changed
- Deprecated `providerAuthEnvVars` migrated to `channelEnvVars` in manifest and package.json
- Build process updated for new SDK requirements
- Test loader updated for new import paths

## [2026.4.13] - 2026-04-13

### Added
- Initial ClawHub release
- Basic Zulip channel plugin with stream and DM support
- Traffic policies (dmPolicy, groupPolicy)
- Persistent event polling with queue metadata
- Media upload support
- Reaction-based status indicators
- Multi-account configuration

### Fixed
- Various queue registration stability issues
- Message deduplication edge cases

---

## Version Format

This project uses Calendar Versioning (CalVer):
- `YYYY`: Full year (e.g., 2026)
- `M`: Month number (e.g., 5 for May)
- `PATCH`: Patch number within that month

Example: `2026.5.1` = May 2026, first patch
