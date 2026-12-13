# Security Policy

## Supported Versions

This project is published as an OpenClaw channel plugin. Security patches are applied to the latest release. Users should always run the most recent version available on [ClawHub](https://clawhub.com/packages/@niyazmft/openclaw-zulip).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Contact the maintainer directly:

- **GitHub**: [@niyazmft](https://github.com/niyazmft)
- **Email**: niyaz@example.com (replace with actual contact)

You should receive a response within 48 hours. If you do not, please follow up.

---

## Security Model

### Credential Handling

The Zulip Bridge plugin requires three credentials to authenticate with the Zulip API:

| Credential | Environment Variable | Config Field | Purpose |
|---|---|---|---|
| API Key | `ZULIP_API_KEY` | `apiKey` | Authenticates all Zulip API requests |
| Bot Email | `ZULIP_EMAIL` | `email` | Identifies the bot account |
| Server URL | `ZULIP_URL` | `url` / `site` / `realm` | Zulip server endpoint |

**How credentials are resolved** (in order of precedence):

1. Environment variables (default account only)
2. Plugin configuration (`openclaw.json`)

**How credentials are used:**

- Credentials are sent to the Zulip server over **HTTPS only** using HTTP Basic Authentication (`Authorization: Basic base64(email:apiKey)`)
- Credentials are never sent to any third-party server
- Credentials are never logged or written to disk by the plugin (beyond the user's own config file)
- The API key is masked in all log output using `maskPII()`
- Error messages reference field names (e.g., "apiKey is required") but never include the actual values

**Security hardening:**

- `normalizeZulipBaseUrl()` requires **HTTPS**: a plain `http://` realm is rejected outright, since Zulip authenticates with HTTP Basic and cleartext would expose the bot's email and API key. An operator can override this for a self-hosted server on a trusted network with `allowInsecureHttp: true` (in `channels.zulip`, per-account, or `ZULIP_ALLOW_INSECURE_HTTP=1` for the default account). Enabling it also permits private/internal addresses and logs a startup warning; the setup wizard only accepts plain HTTP once the option is already set
- `isInternalHost()` blocks localhost, 127.0.0.1, ::1, 0.0.0.0, the AWS metadata endpoint, and RFC 1918 private ranges. This is **hostname/string matching**, not a resolver-level SSRF guard: encoded IP forms (`0x7f000001`, `2130706433`, `[::ffff:127.0.0.1]`) and public DNS names that resolve to private addresses are not caught, and inbound media downloads **refuse** redirects (`redirect: "manual"`, any 3xx is rejected) with a 30s request budget
- The persisted allowlist store is read **only** from `{dataDir}/credentials/`. Any `"*"` entry found in that file is rejected — only static config may authorize everyone
- The upload denylist is evaluated from the **basename in every allowed root** (`$TMPDIR` and the data dir), not only for data-dir paths: `openclaw.json`, `.env*`, `trust.json`, `honcho-memory.json`, `*.audit.log*`, the plugin state files (`zulip_dedupe_*`, `zulip_queue_*`, `zulip_traces_*`), and any name containing `secret`, `token`, `passwd`/`password`, or `api_key`/`apikey`/`api-key`. Inside the data dir, the directories `credentials/`, `audit/`, `agents/` and `sessions/` are refused too.
- **The plugin validates what it uploads, not what the host hydrated.** `upload-file` receives a host-resolved base64 `buffer`, so when the agent also names a `media` path the plugin validates and uploads **that path** (allowlist, denylist, atomic symlink refusal) and ignores the buffer; a refused path is refused even if the buffer is harmless. A remote `media` URL is refused when it resolves to an internal host, accepted without re-upload when it is this realm's own upload, and otherwise falls back to the host-fetched buffer, which the host's media policy governs.
- File reads are **atomically** symlink-refusing (`O_NOFOLLOW` in the same `open` that reads, so there is no `lstat`→read window), and the bot workspace writes with `O_NOFOLLOW` and `0600`. This is local-attacker hardening: a process that can already write into an allowed root but not replace files is stopped, not a defence against a compromised plugin process.
- Editing a bot message is a write path too: the agent `edit` action and the activity trace **redact** known credentials before the edit instead of refusing, because refusing would leave the old content — possibly the credential — in place.
- Plugin state files (`zulip_dedupe_*`, `zulip_queue_*`, `zulip_traces_*`) are written `0600`, and `maskPII` masks IPv4/IPv6 addresses and API-key-shaped tokens so a rejected URL does not log the address it was rejected for.
- Every refused upload is audited as `media_upload_blocked` with the **basename only** and a reason (`sensitive-path`, `unauthorized-path`, `symlink`, …). Without it an attempted exfiltration looked identical to a message that never had an attachment.
- **Every outbound path is scanned for credential values taken from the host config or the declared environment variables.** That covers the reply dispatcher, the `message`-tool/CLI send action, the `upload-file` caption (checked before any bytes are staged) and activity-trace edits (redacted, because blocking would leave the trace stale). A refused send records `secret_leak_blocked` in the audit log with the credential *kind* — a config path or `env:NAME` — never the value. This covers read-and-type exfiltration, which a file-upload allowlist cannot (an agent can read a config file and paste its contents; nothing is uploaded). It does not prevent the read itself — that is the host's tool policy — and it is not DLP: a base64, split or reversed credential still passes. Disable with `blockSecretLeaks: false`.
- Credential resolution is isolated to `getZulipEnvSecret()` which only reads the specific env vars needed

### Data Access

The plugin reads the following data from the local filesystem:

| Data | Path | Purpose | Configurable |
|---|---|---|---|
| Allowlist store | `{dataDir}/credentials/zulip-{accountId}-allowFrom.json` | Cached DM allowlist from pairing store. Only this path is read (no `~/.openclaw` or `/tmp` fallbacks); a `"*"` entry — including a prefixed spelling such as `user:*` — is ignored | N/A (read-only, 30s TTL cache) |
| Deduplication store | `{dataDir}/zulip_dedupe_{accountId}.json` | Prevents duplicate message processing | N/A (internal) |
| Queue state | `{dataDir}/zulip_queue_{accountId}.json` | Persists Zulip event queue ID across restarts | N/A (internal) |
| Activity-trace state | `{dataDir}/zulip_traces_{accountId}.json` | Collapses a trace left mid-run by a previous process | N/A (internal) |

**Writes.** The plugin normally only reads this state. On a host where a one-time probe shows hard links are unavailable (Android/Termux), `sessionArchiveRepair` is active by default and the plugin additionally **writes** to the host's session database `{dataDir}/agents/{agentId}/agent/openclaw-agent.sqlite`: it publishes a `session_transcript_archives` row that the host itself cannot publish, by writing the stored blob to `{dataDir}/agents/{agentId}/sessions/` and setting that row's `published_at`. It only ever touches rows the host already marked deleted, only when the blob's sha256 matches the recorded `archive_sha256`, and never overwrites a file whose content differs. Set `sessionArchiveRepair: false` to disable it.

**Session recovery** (when enabled via `enableSessionRecovery: true`):
- Scans the last 50 DMs for messages with a 👀 reaction from the bot but no ✅/⚠️ reaction and no bot response
- Re-dispatches interrupted messages with a fresh session key
- Only runs once on monitor startup
- Logs all recovery events to the audit log

### Network Communication

All network communication is with the user-configured Zulip server only:

| Endpoint | Protocol | Purpose |
|---|---|---|
| `{baseUrl}/api/v1/...` | HTTPS | All Zulip API operations (messages, reactions, streams, users) |
| `{baseUrl}/user_uploads/...` | HTTPS | Media uploads and downloads |

- **No telemetry**: The plugin does not send any telemetry, usage data, or analytics to any third party
- **No external dependencies**: All API calls go directly to the user's Zulip server
- **HTTPS only**: Non-HTTPS URLs are rejected by `normalizeZulipBaseUrl()`, unless the operator sets `allowInsecureHttp` for a trusted network
- **SSRF limited**: internal/private IP *literals* are rejected by hostname matching; see the hardening notes above for the known gaps

### Audit Logging

When the monitor is running, security-relevant events are written to a persistent audit log:

- **Location**: `{dataDir}/audit/{accountId}.audit.log`
- **Format**: JSON lines (one event per line)
- **Rotation**: Log files are rotated at 1MB; the last 3 rotated files are retained
- **Events logged**: monitor lifecycle (`monitor_start`, `monitor_stop`), every inbound dispatch (`dispatch_turn`, `inbound_dropped` with its reason, `dispatch_failed`, `dispatch_cancelled`, `dispatch_shutdown_pending`), outbound delivery outcomes (`deliver_payload`, `deliver_skipped`, `deliver_fallback`, `deliver_partial`, `deliver_empty`, `outbound_send`), queue transitions (`message_queued`, `message_dequeued`), reaction triggers (`reaction_trigger`, `reaction_trigger_subscription_gap`), trace recovery (`activity_trace_recovered`, `activity_trace_recovery_failed`), rate limiting (`rate_limit_exceeded`), and security refusals (`secret_leak_blocked`, `memory_leak_blocked`, `media_upload_blocked`). The `logAuthFailure`/`logRecoveryAttempt` helpers exist but are not called, so `auth_failure`/`recovery_attempt` are **not** emitted
- **Write failures are surfaced**: if the audit log cannot be written (for example on a host without a persistent data dir), the plugin emits a warning instead of silently dropping the event

### Rate Limiting

The plugin includes a configurable per-sender rate limiter:

- **Config option**: `maxMessagesPerMinute` (default: `60`, `0` disables)
- **Scope**: Per sender (by email or user ID)
- **Behavior**: Messages exceeding the limit are silently dropped with a warning log and audit event
- **Window**: Sliding 60-second window

### Dependency Management

- **Runtime dependencies**: `zod` is the only npm runtime dependency (config-schema validation); `openclaw.build.stageRuntimeDependencies` stages it during install. All `openclaw/plugin-sdk/*` modules are provided by the OpenClaw host at runtime and are not npm packages.
- **Dev dependencies**: Pinned to exact versions to prevent supply-chain attacks via malicious package updates.
- **Lockfile**: `package-lock.json` is authoritative — CI runs `npm ci` against it. A `pnpm-lock.yaml` also exists in the repository and must be kept in sync (or removed) to avoid drift.

### Security Best Practices

1. **Use a dedicated bot account**: Create a Zulip bot specifically for this plugin. Do not use a personal account.
2. **Restrict API key access**: The `ZULIP_API_KEY` environment variable should only be accessible to the OpenClaw gateway process.
3. **Use HTTPS**: Ensure your Zulip server is accessible over HTTPS. Plain `http://` URLs are rejected at configuration time unless you explicitly set `allowInsecureHttp`, which sends the bot's API key unencrypted.
4. **Enable session recovery cautiously**: The session recovery feature (`enableSessionRecovery`) is opt-in and disabled by default. Only enable it if you understand the implications.
5. **Set rate limits**: The default `maxMessagesPerMinute` of 60 is reasonable for most use cases. Adjust based on your expected message volume.
6. **Review audit logs**: Periodically check the audit log at `{dataDir}/audit/` for unexpected events.
