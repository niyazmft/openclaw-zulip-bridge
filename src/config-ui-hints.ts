type ZulipChannelConfigUiHint = { label?: string; help?: string };

export const zulipChannelConfigUiHints = {
  name: {
    label: "Account name",
    help: "Optional display name for this Zulip account in the host UI.",
  },
  enabled: {
    label: "Enabled",
    help: "Whether this Zulip account is enabled. Disabling it stops the monitor without deleting its config.",
  },
  capabilities: {
    label: "Channel capabilities",
    help: "Optional capability overrides for this account (advanced; usually left unset).",
  },
  markdown: {
    label: "Markdown settings",
    help: "Optional markdown rendering overrides for outbound Zulip messages.",
  },
  streaming: {
    label: "Streaming replies",
    help: "Stream partial replies when the host supports it. Zulip edits are ~600ms round-trips, so leave this off unless the extra round-trips are acceptable.",
  },
  mediaMaxMb: {
    label: "Max media size (MB)",
    help: "Maximum size of a local file or downloaded attachment. Default: 5.",
  },
  reactions: {
    label: "Reaction settings",
    help: "Emoji used for status reactions: onStart (eyes), onSuccess (check), onError (warning), onQueued (hourglass), onClear.",
  },
  textChunkLimit: {
    label: "Text chunk limit",
    help: "Maximum characters per outbound message chunk. Default: 4000.",
  },
  chunkMode: {
    label: "Chunk mode",
    help: "How long replies are split across messages.",
  },
  blockStreamingCoalesce: {
    label: "Block streaming coalescing",
    help: "Merge streamed reply blocks into fewer message edits.",
  },
  enableAdminActions: {
    label: "Enable admin actions",
    help: "Allow stream create/edit/delete and other admin actions. Requires a Zulip admin bot; keep off unless needed. Default: off.",
  },
  "": {
    label: "Zulip",
    help: "Zulip channel provider configuration for bot auth, DM/group access policy, stream monitoring, and reply behavior.",
  },
  defaultAccount: {
    label: "Default account",
    help: "Account id used when no account is selected. Without it, the alphabetically first account is the default.",
  },
  apiKey: {
    label: "Zulip API Key",
    help: "Bot API key used to authenticate Zulip API requests for this account. Keep it secret and rotate it if exposed.",
  },
  email: {
    label: "Zulip Bot Email",
    help: "Bot email address shown under Active bots in Zulip.",
  },
  url: {
    label: "Zulip Base URL",
    help: "Base URL for the Zulip server, for example https://chat.example.com.",
  },
  site: {
    label: "Zulip Site URL",
    help: "Alias for the Zulip base URL.",
  },
  realm: {
    label: "Zulip Realm URL",
    help: "Alias for the Zulip base URL / realm.",
  },
  allowInsecureHttp: {
    label: "Allow Insecure HTTP (trusted network only)",
    help: "Allow a plain http:// Zulip server and private/internal addresses. Credentials are sent unencrypted — leave off unless you control the network.",
  },
  sessionArchiveRepair: {
    label: "Session Archive Repair (hard-link workaround)",
    help: "Hosts where hard links are unavailable (Android/Termux) cannot publish deleted-session transcript archives, which wedges every session operation. Unset = automatic (only when the hard-link probe fails); true = always; false = never.",
  },
  blockSecretLeaks: {
    label: "Block Credential Leaks (recommended)",
    help: "Refuse to send a Zulip message containing a credential value from the host config, so an agent cannot paste secrets into chat. Names only where the credential came from, never its value. Default: enabled.",
  },
  blockMemoryLeaks: {
    label: "Block personal memory in streams (recommended)",
    help: "Refuse a stream reply that contains distinctive values from USER.md/MEMORY.md (emails, handles, URLs, names and similar notes). DMs are exempt. Default: enabled.",
  },
  activityTrace: {
    label: "Activity trace (progressive status message)",
    help: "Post one dedicated bot-owned status message per work item and edit it in place as the agent works, so the topic shows progress instead of only the final reply. Status detail edits the trace; actionable results stay separate messages. Adds outbound writes (~600ms per Zulip edit). Default: disabled.",
  },
  traceCoalesceMs: {
    label: "Trace coalescing window (ms)",
    help: "Bursty trace updates inside this window collapse into a single message edit. Zulip edits are ~600ms round-trips. Clamped to 0-60000. Default: 400.",
  },
  traceMaxRate: {
    label: "Trace max edits per second",
    help: "Hard ceiling on trace edits per second, in addition to the coalescing window, so no configuration can flood the Zulip API. Clamped to 0.1-50. Default: 2.",
  },
  traceToolMatcher: {
    label: "Trace tool matcher",
    help: "Tool names the activity-trace hook watches, comma- or space-separated (e.g. exec,read). A leading ! excludes a tool. Empty keeps the default exec. This is a relevance filter, never a mirror of the whole tool log.",
  },
  traceMaxContent: {
    label: "Trace board max characters",
    help: "Hard cap on the rendered status board so it stays a compact summary rather than an archive. Clamped to 500-20000. Default: 3500.",
  },
  historyContext: {
    label: "History-aware context",
    help: 'Harvest bounded past stream/topic history into the agent\'s context so it can answer "have we seen this before?" with real evidence. "off" (default), "on-demand" (only when the message looks like such a question), or "always" (every stream message). Each harvest costs one Zulip round-trip and context budget.',
  },
  historyMaxMessages: {
    label: "History max messages",
    help: "Maximum number of earlier messages injected as history context. Clamped to 1-50. Default: 8.",
  },
  historyWindowHours: {
    label: "History window (hours)",
    help: "Only messages newer than this are considered for history context. Clamped to 1-8760. Default: 72.",
  },
  historyMaxChars: {
    label: "History max characters",
    help: "Hard cap on the rendered history block, in characters, so a busy topic cannot blow up the context window. Clamped to 200-20000. Default: 4000.",
  },
  streamOverrides: {
    label: "Per-stream chatmode overrides",
    help: 'Map a stream name to {"chatmode": "oncall" | "onmessage" | "onchar"} to change the trigger for that stream only. Matching is case-insensitive; the allowlists, group policy, command gate and rate limit still apply. Malformed entries are ignored and logged.',
  },
  engagementMode: {
    label: "Sticky topic engagement",
    help: 'After a mention, keep answering follow-ups in that topic without a fresh @mention until an idle timeout expires. Clears the mention gate only: allowlists, the command gate and the per-sender rate limit still apply, and a bot message never engages a topic. "off" (default) or "on".',
  },
  engagementScope: {
    label: "Engagement scope",
    help: 'What stays engaged after a mention: "topic" (default) — the whole conversation; "user" — the same person across topics.',
  },
  engagementTtlMinutes: {
    label: "Engagement idle timeout (minutes)",
    help: "How long a topic stays engaged without traffic before a re-mention is required again. Clamped to 1-1440. Default: 30.",
  },
  softGate: {
    label: "Soft gate",
    help: "Dispatch every monitored stream message, marking the ones that do not address the bot as observed traffic so it can stay silent. The marker rides the agent body only (never a command body); allowlists, the command gate and the rate limit still apply. Off by default.",
  },
  engagementExpiryNotice: {
    label: "Engagement expiry notice",
    help: "Post a short line when a sticky engagement window expires, so the room knows the bot stopped following the topic. Default: on.",
  },
  renderRefs: {
    label: "Actionable refs (validated links)",
    help: "Let the agent emit [[zulip_ref: <github url> | <label>]] markers; the plugin validates each ref against the GitHub API and renders it as a clickable link. Unconfirmed refs render as plain text and the reply still sends. Validation is unauthenticated (public refs only, GitHub's 60 req/hour/IP limit) and sends no credentials. Default: disabled.",
  },
  reactionTriggers: {
    label: "Reaction triggers (emoji → instruction)",
    help: 'Map a reaction emoji to an instruction, e.g. {"+1": "Proceed with the proposed step."}. When an authorised user reacts with that emoji on the bot\'s own message in a monitored stream, the instruction is dispatched as a turn for the same stream/topic session, so someone can say "go" from inside the room. A reaction is only a trigger — the reacting user is still subject to the allowlists, policies and rate limit. Absent: disabled.',
  },
  reactionTriggerAnyMessage: {
    label: "Reaction triggers on any message",
    help: "Allow reaction triggers on messages the bot did not author. Default: disabled, because a reaction is an approval of the agent's proposal — reacting to someone else's message should not make the agent act on it.",
  },
  queueMode: {
    label: "Queue mode (per-session)",
    help: '"off" (default): a message arriving mid-run is handed to the host, which steers it into the running turn. "followup": the plugin holds it until the active run for that stream/topic (or DM) finishes, so a second person cannot redirect the first person\'s work. The waiting message is marked with reactions.onQueued (default hourglass). Zulip-only; other channels are unaffected.',
  },
  topicLockDir: {
    label: "Topic lock directory",
    help: "Serialize turns in one topic across bot processes or gateway instances sharing a host, using an O_EXCL lockfile in this directory. Best-effort coordination, never a security boundary; a lock older than 60s is reclaimed and the wait is bounded (10s), after which the turn runs without the lock. Unset disables it.",
  },
  queueMaxActiveSeconds: {
    label: "Queue max active seconds",
    help: "Release a session whose run has been active longer than this, so one hung turn cannot wedge its topic: the queued followers proceed instead of waiting forever. Clamped to 30-86400. Default: 1800.",
  },
  queueCap: {
    label: "Queue capacity (messages)",
    help: "Max messages waiting behind an active run for one session. Past it a message is dispatched immediately rather than dropped. Clamped 1-500. Default: 20.",
  },
  streams: {
    label: "Zulip Streams",
    help: "Optional list of stream names the bot should monitor. Use [\"*\"] or omit depending on your routing design.",
  },
  chatmode: {
    label: "Zulip Chat Mode",
    help: 'Controls when the bot responds in streams: "oncall", "onmessage", or "onchar".',
  },
  oncharPrefixes: {
    label: "Zulip On-Char Prefixes",
    help: "Prefix characters that trigger replies when chatmode is onchar.",
  },
  requireMention: {
    label: "Zulip Require Mention",
    help: "Require an explicit mention before responding in streams/groups.",
  },
  dmPolicy: {
    label: "Zulip DM Policy",
    help: 'Direct message access control ("pairing" or "allowlist" recommended). "open" requires allowFrom to include "*".',
  },
  allowFrom: {
    label: "Zulip DM Allowlist",
    help: "Allowed Zulip users for direct messages when using allowlist/open DM policies.",
  },
  groupAllowFrom: {
    label: "Zulip Group Allowlist",
    help: "Allowed Zulip users for group/stream-triggered interactions when using allowlist-based group policy.",
  },
  groupPolicy: {
    label: "Zulip Group Policy",
    help: 'Controls who can trigger the bot in streams/groups ("allowlist", "open", or "disabled").',
  },
  configWrites: {
    label: "Zulip Config Writes",
    help: "Allow Zulip-originated config changes from supported commands/events.",
  },
  responsePrefix: {
    label: "Zulip Response Prefix",
    help: "Optional prefix added before outbound Zulip responses.",
  },
  showThinkingPlaceholder: {
    label: "Show thinking placeholder",
    help: "Post a \"Thinking...\" placeholder message while generating a response. Disabled by default because it adds one Zulip API round-trip; typing indicators are shown either way.",
  },
  dmSessionTurnLimit: {
    label: "DM session turn limit",
    help: "Maximum inbound conversation turns in a single Zulip DM session before starting a fresh session. Prevents one long/broken conversation from bloating context for all future replies. 0 disables rotation.",
  },
  enableSessionRecovery: {
    label: "Enable session recovery",
    help: "When enabled, the bot scans recent DMs on startup for messages interrupted by a gateway restart and re-dispatches them. Default: disabled (opt-in).",
  },
  maxMessageLength: {
    label: "Max message length",
    help: "Maximum total length of a single outbound message in characters. Messages exceeding this limit are truncated before delivery. Prevents downstream plugins from failing on excessively long content. Default: 20000. Use 0 to disable.",
  },
} satisfies Record<string, ZulipChannelConfigUiHint>;
