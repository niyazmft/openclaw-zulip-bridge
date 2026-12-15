# OpenClaw Zulip Bridge

[![Version](https://img.shields.io/badge/version-2026.12.2-blue)](https://github.com/niyazmft/openclaw-zulip-bridge/releases)
[![OpenClaw](https://img.shields.io/badge/OpenClaw-%3E%3D2026.7.1-green)](https://openclaw.ai)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-brightgreen)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-10.32.1-orange)](https://pnpm.io)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue)](https://www.typescriptlang.org)
[![License](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)

**OpenClaw is an open-source AI agent that runs on a computer you control. This plugin gives it a
home in Zulip: your team can message it in a stream or a DM, and it answers where the conversation
already is.**

You can run OpenClaw on a laptop, a home server or a cloud machine, and point it at Zulip Cloud or
your own Zulip server. This is not an integration you add from Zulip's settings — you run it, and
you own it.

> 🔗 **Part of a single Zulip adapter family for open-source AI agents.**
> This repo is the **OpenClaw** adapter (TypeScript). Its sibling,
> [`zulip-hermes-integration`](https://github.com/niyazmft/zulip-hermes-integration), does the
> same thing for the **Hermes (Nous Research)** agent (Python). Same thesis, two runtimes:
> bring a self-hosted AI agent into threaded, topic-first Zulip chat as a full teammate —
> sovereign, no chat-vendor lock-in.

## Contents

**Getting started**

- [What this is](#what-this-is)
- [What it can and can't do](#what-it-can-and-cant-do)
- [How it fits together](#how-it-fits-together)
- [Before you start](#before-you-start)
- [Set it up](#set-it-up)
- [If it doesn't answer](#if-it-doesnt-answer)
- [What you can ask it to do](#what-you-can-ask-it-to-do)
- [Words you'll see](#words-youll-see)

**Reference** — you don't need any of this to get started

- [Features](#features) · [Configuration](#configuration) · [Control commands](#control-commands) ·
  [Sending Files](#sending-files) · [Configuration Reference](#configuration-reference)
- [Progressive Activity Trace](#progressive-activity-trace) · [History-aware Context](#history-aware-context) ·
  [Actionable Refs](#actionable-refs) · [In-Channel Action Triggers](#in-channel-action-triggers) ·
  [Two People in One Topic](#two-people-in-one-topic) · [Memory footprint](#memory-footprint)
- [Troubleshooting](#troubleshooting) · [Documentation](#documentation)

## What this is

When setup is finished you have, in any stream the bot can see and in DMs:

- **A helper you can talk to, not a search box.** Mention it in a topic and it answers in the
  same topic, remembering the thread. It can read files, run commands and work on repositories —
  within whatever tool policy you gave OpenClaw.
- **Visible progress.** 👀 while it works, ✅ when done, and optionally a status message in the
  topic that updates as steps finish.
- **Limits you choose.** Who may DM it, who may trigger it in a stream, rate limits, a secret
  guard, a stream-only personal-memory guard, and a log of what it refused and why.

## What it can and can't do

- It runs on the computer where OpenClaw runs. Nothing runs on Zulip's servers.
- It talks only to your Zulip server and to the AI model provider OpenClaw is configured with.
- It sees public streams (the event queue is registered with `all_public_streams`) and any private
  stream the bot is a member of. It acts as a **bot account with its own API key** — never your
  Zulip password.
- It **cannot register Zulip slash commands.** OpenClaw's own control commands are handled by the
  host; the plugin authorises them and lets their status reply through. Zulip operations are
  exposed to the agent as `message`-tool actions instead (see [Control commands](#control-commands)).
- It is a bridge, not a sandbox: the agent's tools, credentials and long-term memory are scoped by
  OpenClaw, not by this plugin.

## How it fits together

![Where the bot runs: your team, your Zulip server, your computer running OpenClaw, and the AI model provider](assets/how-it-runs.svg)

People talk in Zulip; OpenClaw answers from your computer, and asks the AI model you configured
when it needs one. Nothing has to run on Zulip's servers.

## Before you start

- **A computer you control.** macOS, Linux or a container. OpenClaw must run there.
- **OpenClaw `>=2026.7.1`** with Node.js 22+ (Node 22 is the recommended host runtime — see
  [AGENTS.md](AGENTS.md) for the Node 24 / CJS notes).
- **A Zulip account where you can add a bot.** In Zulip: **Settings → Bots → Add a new bot →
  Generic bot**. Copy the bot's **email address** and **API key** — you will paste them in a
  minute. If you don't see "Bots", ask your Zulip administrator.
- **A gateway you can restart.** Configuration is validated at load time; restart after changes.

## Set it up

Five short steps. Each one says what you should see when it worked.

### 1. Install the plugin

```bash
openclaw plugins install clawhub:@niyazmft/openclaw-zulip
```

You should see the plugin installed, and `zulip` listed by the gateway at its next start. From
source instead? See [manual install](#manual-configuration-without-the-prompts).

### 2. Restart the gateway

```bash
openclaw gateway restart
```

The startup line must list the plugin — `http server listening (8 plugins: … telegram, zulip; …)`.
`openclaw status` reports `Zulip | ON | OK | configured` whether or not the plugin actually
loaded, so the plugin count is the real check.

### 3. Connect it to your Zulip

```bash
openclaw channels add
```

Choose **Zulip (plugin)** and paste, in order:

1. your Zulip site URL, like `https://your-org.zulipchat.com`;
2. the bot's email address;
3. the bot's API key (it is not shown as you type).

The wizard writes **only the values it collects** — it does not re-enable a paused account, rewrite
your policy, or turn on a hidden preset. The defaults it leaves in place are `dmPolicy: "pairing"`,
`groupPolicy: "allowlist"` and a mention requirement in streams.

### 4. Approve yourself for DMs

DM the bot once; it replies with a pairing code. Then:

```bash
openclaw pairing list zulip              # pending requests
openclaw pairing approve zulip <code>    # approve
```

Pairing widens the **DM** allowlist only; it never authorises stream triggers. If you would rather
list people directly, set `allowFrom` (and `groupAllowFrom` for streams) — see
[Configuration Reference](#configuration-reference).

### 5. Say hello

- **Private message:** search the bot's name in Zulip and send `hello`.
- **Stream:** for a private stream, add the bot to it first (**Stream settings → Subscribers**).
  Public streams are delivered without an explicit subscription, but **reaction triggers only fire
  in streams the bot is subscribed to**. Type `@`, pick the bot, and write `hello`.

A reply means it works. The 👀 and ✅ you see are its status reactions.

## If it doesn't answer

Three checks cover almost every case:

1. **Is the gateway still running?** The process/terminal should still show OpenClaw; restart
   it with `openclaw gateway restart` if not. The startup line must list `zulip` among the plugins. If it is missing, the plugin failed to load — check
   `docker logs … | grep -i 'failed during load'` or the gateway log.
2. **Is the sender allowed?** In a stream, `groupPolicy` defaults to `"allowlist"`, so the sender
   must be in `groupAllowFrom` (or `allowFrom`, which is the fallback when `groupAllowFrom` is
   empty), and the message must satisfy the mention rule. In a DM, the pairing request must have
   been approved.
3. **What does the audit log say?** Send one message and read
   `{dataDir}/audit/{accountId}.audit.log` (usually `~/.openclaw/audit/default.audit.log`). A
   dispatched turn writes `dispatch_turn`; a deliberate drop writes `inbound_dropped` with a reason
   such as `stream-not-monitored`, `policy-drop`, `onchar-gate` or `empty-body`.

Plugin child-logger output does not reach the gateway log on every host (verified on Termux), so the
audit log — not the absence of errors — is the reliable answer. The full list of causes and fixes is
in [Troubleshooting](#troubleshooting).

## What you can ask it to do

- "Summarise what happened in this topic while I was away."
- "Turn these notes into a checklist for Friday."
- "Find the open issues in my repository and send me a CSV."
- "Draft a reply to this message, but don't post it."
- "Explain this file and tell me what looks wrong."
- "What do you know about me?" — ask this in a **DM**. Stream replies containing distinctive
  personal-memory values are refused by the memory guard ([#401](https://github.com/niyazmft/openclaw-zulip-bridge/issues/401)).

In a private message you can just keep typing. In a stream, mention the bot again for each new
request unless [sticky engagement](#configuration) is enabled for that topic.

## Words you'll see

| Word | What it means |
|------|---------------|
| **bot** | The Zulip account the assistant speaks through. You create it once and give it a name. |
| **stream** / **topic** | Zulip's room and thread. The bot answers in the topic where you asked. |
| **DM** | A direct, private message between you and the bot. |
| **gateway** | The OpenClaw background program that keeps the agent connected to chat apps, including Zulip. |
| **plugin** | This bridge, loaded by the gateway. It is listed in the gateway startup line. |
| **action** | An operation the agent invokes through OpenClaw's `message` tool (`send`, `read`, `edit`, `upload-file`, …). |
| **API key** | A long password that lets the gateway act as the bot. It is not your account password. |
| **config file** | `~/.openclaw/openclaw.json`, where OpenClaw stores channel settings. |
| **audit log** | `{dataDir}/audit/{accountId}.audit.log` — the durable record of dispatches, drops and refusals. |

## For operators and developers

Everything below is the detailed reference. You do not need any of it to get started, and none of
it changes what the bot does by default.

### Manual Configuration (without the prompts)

If you would rather edit files than answer questions, put the plugin in OpenClaw's extensions
directory and add the channel config yourself:

```bash
openclaw plugins install clawhub:@niyazmft/openclaw-zulip
```

Then add a `channels.zulip` section to `~/.openclaw/openclaw.json` (the wizard above writes the same
shape):

```json
{
  "channels": {
    "zulip": {
      "accounts": {
        "default": {
          "url": "https://your-org.zulipchat.com",
          "apiKey": "your-api-key",
          "email": "your-bot@your-org.zulipchat.com"
        }
      },
      "streams": ["*"],
      "chatmode": "oncall",
      "dmPolicy": "pairing",
      "groupPolicy": "allowlist",
      "groupAllowFrom": ["you@your-org.zulipchat.com"]
    }
  }
}
```

`accounts` is an object keyed by account id (not an array), and the server URL field is `url`
(aliases: `site`, `realm`) — `siteUrl` is not a key. Set `channels.zulip.defaultAccount` to a key if
the alphabetically first account should not be the default.

Restart the gateway afterwards. To build from source instead, see
[CONTRIBUTING.md](CONTRIBUTING.md#development-setup).

### Container / system-wide install

Inside an OpenClaw container, run the same ClawHub install as the gateway user:

```bash
docker exec -u <gateway-user> <container> openclaw plugins install clawhub:@niyazmft/openclaw-zulip
```

To deploy a local build, copy **both** `dist/` and `dist-cjs/` (the host loads
`runtimeExtensions` → `dist-cjs/index.cjs`; copying only `dist/` leaves the old code running) plus
`openclaw.plugin.json` and `package.json` into `~/.openclaw/extensions/zulip/` inside the container,
then restart it. Keep backups outside `extensions/`: the host scans every child directory there and
a `zulip.bak-*` folder registers as a second plugin.

### Updating

```bash
openclaw plugins update zulip
openclaw gateway restart
```

After a manual `rsync` or copy, expect `Trust: reason=provenance-invalid` on the next start: the
out-of-band replacement invalidates the ClawHub provenance recorded on that host. Reinstalling from
ClawHub clears it. The plugin still loads while it is in `plugins.allow`.

### What the setup wizard turns on

The wizard writes only the fields you supply. On a fresh install the defaults are:

- `dmPolicy: "pairing"` — a new DM sender needs a code approved by you;
- `groupPolicy: "allowlist"` — stream senders must be listed in `groupAllowFrom` (or the `allowFrom`
  fallback);
- mention required in streams (`chatmode` unset, `requireMention: true`);
- `streams: ["*"]` — all public streams the bot can see.

There is **no profile or prompt preset** in this plugin: every feature is its own key, listed in the
[Configuration Reference](#configuration-reference). Opt-in features (activity trace, history,
refs, reaction triggers, engagement, queueing) stay off until you set them.

### Inspecting and changing settings

Edit `~/.openclaw/openclaw.json`, or re-run `openclaw channels add` to update the credentials. The
manifest validates the config at load time and both JSON schemas are closed, so a misspelled key is
a startup error, not a silent no-op.

### Verification from the logs

Send one message and confirm the bot answers:

```
# In a DM
hello

# In a stream (mention the bot)
@**zulip-bot** hello
```

A reply means the plugin loaded, authenticated and connected. For the durable record, check the
audit log for the turn:

```bash
tail -20 ~/.openclaw/audit/default.audit.log
```

You should see `dispatch_turn` and then one of `outbound_send` (the agent's `message` tool / CLI),
`deliver_payload` (the reply dispatcher), or — for a run that produced nothing — `deliver_empty`. A
message that was filtered instead writes `inbound_dropped` with its reason.

## Features

**Core** — work as soon as credentials are set:

| Feature | What it does | Use it when |
|---------|--------------|-------------|
| **Streams & Topics** | talk to the bot in public streams; replies stay threaded to the topic they came from | the work should be visible to the team |
| **DMs** | private messages with per-user session isolation and policy controls | it's between you and the bot |
| **Status Reactions** | 👀 while working → ✅ when done (⚠️ on error) | you want to know the turn is alive without reading it |
| **Typing Indicator** | Zulip shows the bot as typing while it works | you want to see it is alive without reading a reply |
| **File Attachments** | inbound uploads are downloaded and attached to the turn; outbound files are uploaded via `upload-file` or a sandboxed workspace path | you're handing the bot a file, or want one back |
| **Persistent Event Queue** | resumes from where it left off across restarts | you restart the gateway |
| **Durable Deduplication** | an on-disk store stops a replayed event being processed twice | a restart or reconnect might replay a message |
| **Bot Workspace** | sandboxed file storage under `{dataDir}/workspace/`, path traversal and symlinks refused | the bot generates a report you want back |
| **SSRF Protection** | rejects internal IPs, localhost and cloud-metadata endpoints | a user can hand the bot a URL |
| **Secret Guard** | blocks an outbound message containing a host credential value | you don't want a token pasted into a room |
| **Memory Guard** | refuses a **stream** reply containing distinctive values from `USER.md`/`MEMORY.md`; DMs are exempt | the agent knows things about you |
| **Multiple Accounts** | several Zulip accounts/realms in one gateway | you run more than one bot |

**Opt-in** — each is one flag away, documented in its own section:

| Feature | What it does | Turn it on when |
|---------|--------------|-----------------|
| [**Progressive Activity Trace**](#progressive-activity-trace) | one status message per run, edited in place as work proceeds | long runs look like silence |
| [**History-aware Context**](#history-aware-context) | quotes real earlier messages from this topic into the prompt | people ask "didn't we hit this before?" |
| [**Actionable Refs**](#actionable-refs) | GitHub links the agent writes are validated before rendering | you want to trust the links in a reply |
| [**In-Channel Action Triggers**](#in-channel-action-triggers) | a 👍 on the bot's own message dispatches an instruction as a turn | you'd rather react than type "go ahead" |
| [**Sticky Engagement**](#sticky-engagement) | follow-ups continue without re-mentioning the bot | a conversation takes more than one message |
| [**Soft Gate**](#soft-gate-and-per-stream-overrides) (`softGate`) | dispatch every monitored stream message, marking unaddressed ones as observed so the agent can stay silent | the bot should know the room without answering it |
| **Per-stream chatmode** (`streamOverrides`) | change the trigger for one stream only | one stream is chattier than another |
| [**Per-Session Queue**](#two-people-in-one-topic) | a message arriving mid-run waits instead of steering the running turn | several people share one topic |
| **Cross-process topic lock** (`topicLockDir`) | serialize turns in one topic across bot processes on one host | two gateways share one bot account |
| **Session Recovery** (`enableSessionRecovery`) | re-dispatch messages interrupted by a gateway restart | a restart swallowed a mention |
| **Admin Actions** (`enableAdminActions`) | stream create/edit/delete, member info, pin/unpin via the agent | you want the bot to manage streams |

**Admin & security**:

| Feature | What it does | Use it when |
|---------|--------------|-------------|
| **DM Policies** | `open`, `allowlist`, `pairing` or `disabled` | you need to control who can reach the bot privately |
| **Group Policy** | who may trigger the bot in streams (`open`, `allowlist`, `disabled`) | a stream is busier than the bot should answer |
| **Rate Limiting** | per-sender sliding window (default 60 msg/min) | one noisy sender could otherwise flood it |
| **Audit Logging** | JSON-line log of dispatches, drops with reasons, delivery outcomes, refusals and queue transitions | you need to prove what happened, after the fact |
| **Command Gate** | OpenClaw control commands are authorised against the same allowlists | commands should not be a bypass |
| **Allowlist Store Protection** | a `"*"` entry from the pairing store is ignored — only static config may authorise everyone | you rely on pairing |
| **Session Archive Repair** | repairs the host's transcript-archive backlog on hosts where hard links fail | Termux/Android reports a stuck session store |

## Configuration

Credentials are set in [Set it up](#set-it-up). This section covers how the bot decides **when** to
answer; the full surface is in the [Configuration Reference](#configuration-reference).

### The six decisions that matter

| Decision | Key | Values |
|----------|-----|--------|
| Who may DM the bot | `dmPolicy` (+ `allowFrom`) | `pairing` *(default)* / `open` / `allowlist` / `disabled` |
| Who may trigger it in streams | `groupPolicy` (+ `groupAllowFrom`) | `allowlist` *(default)* / `open` / `disabled` |
| When it answers in a stream | `chatmode` | `oncall` *(mention)* / `onmessage` / `onchar`, or leave unset for `requireMention` |
| Follow-ups without a mention | `engagementMode` | `off` *(default)* / `on` |
| What happens to a mid-run message | `queueMode` | `off` *(default)* / `followup` |
| What the room sees while it works | `reactions`, `activityTrace` | on by default / opt-in |

Everything else has a defensible default and is listed below.

### Stream trigger modes

`chatmode` decides **when** the bot answers in a stream:

| Mode | The bot answers when… | Example |
|------|----------------------|---------|
| unset *(default)* | `requireMention` decides; `true` unless set | `@**zulip-bot** what changed today?` |
| `oncall` | it is @-mentioned | `@**zulip-bot** what changed today?` |
| `onmessage` | every message in a monitored stream (`requireMention` becomes false) | everyone in `#general` is talking to the bot |
| `onchar` | a prefix is typed (`oncharPrefixes`, default `>`, `!`) | `> summarise this thread` |

`streamOverrides` maps a stream name to `{ "chatmode": … }` to change the trigger for that stream
only; matching is case-insensitive and every allowlist still applies. A mention is accepted in
Zulip's full form (`@**bot**`, `@_**bot**`, `@**bot|12**`) and as a hand-typed `@bot-name`.

### Sticky engagement

With `engagementMode: "on"`, after a mention the bot keeps answering follow-ups in that topic (or
from the same person across topics, with `engagementScope: "user"`) until
`engagementTtlMinutes` (default 30) of inactivity. It clears **only the mention gate** — the
allowlists, group policy, command gate and per-sender rate limit still apply, and a bot message
never engages a topic nor refreshes its window. A stop phrase (`/unlisten`, "stop listening") ends
it early, and the expiry notice posts "Stopped following this topic after inactivity." Off by
default; state is in-memory and ends with the process.

### Soft gate and per-stream overrides

`softGate: true` dispatches every monitored stream message, marking the ones that do not address
the bot as *observed* traffic so the agent can read the room and stay silent instead of the bridge
deciding for it. The marker is appended to the agent-facing body only; commands keep their body.
`streamOverrides` changes `chatmode` for one stream without touching the rest, and both leave the
allowlists, command gate and rate limit in force.

## Control commands

OpenClaw's own control commands — for example `/new`, `/reset`, `/status`, and the model commands
your host provides — are detected and executed by the **host**, not registered by this plugin. The
bot recognises them through the host's command detector, authorises them against the DM/stream
allowlists, and lets the host's status reply through on a command turn. The trigger gate (mention,
prefix) does not apply to a control command, but the rate limit and allowlists do.

This plugin **cannot add new Zulip slash commands**. For Zulip operations, the agent uses
OpenClaw's `message`-tool actions:

| Action | What it does |
|--------|--------------|
| `send` | post text (and optional `media`) to a stream/topic or DM |
| `read` | read recent messages from a stream/topic or DM |
| `search` | search messages |
| `edit` / `delete` | edit or delete a message (`delete` needs `confirm: true`) |
| `react` | add or remove an emoji reaction |
| `pin` / `unpin` | pin or unpin a message |
| `upload-file` | upload a local file and post it with a caption |
| `member-info` | look up a Zulip user |
| `channel-list` / `channel-create` / `channel-edit` / `channel-delete` | stream management, gated by `enableAdminActions` and `confirm` |

## Sending Files

The agent can attach files to replies in one step using the core `message` tool's **`upload-file`**
action. The host resolves `media` (a local path or an http(s) URL) into the file bytes:

```json
{
  "type": "action",
  "name": "upload-file",
  "params": {
    "to": "stream:general:deploys",
    "media": "/path/to/report.pdf",
    "caption": "Here is the report"
  }
}
```

Or reference sandboxed local paths from a `send` action's `media` field:

```json
{
  "type": "action",
  "name": "send",
  "params": {
    "to": "stream:general:deploys",
    "message": "Here is the image",
    "media": ["workspace/image.png"]
  }
}
```

`upload-file` validates the path the agent named and uploads it directly; only a buffer-only call
(no local path) is staged in the bot workspace (`{dataDir}/workspace/`, path-traversal rejected,
pruned after an hour). Attachments are read only from the system temp directory, the data dir or
the bot workspace, symlinks are refused, and config, credential and session files are refused
explicitly even though they sit under the data dir. A relative path (e.g. `workspace/image.png`) is
tried against the agent workspace, then the data dir, then the process working directory. Inbound
attachments are capped at 10 per message with 4 downloads in flight.

## Configuration Reference

Credentials and policy are set in `channels.zulip` (shared by the default account and inherited by
named accounts) or under `channels.zulip.accounts.<id>` for one account. Both are validated against
the manifest's closed JSON schema.

### Connection and trigger

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `defaultAccount` | string | alphabetically first account | Which account id is the default (root `channels.zulip` only) |
| `url` | string | required | Zulip realm URL (`site` and `realm` are accepted aliases) |
| `apiKey` | string | required | Bot API key |
| `email` | string | required | Bot email address |
| `streams` | string[] | `["*"]` | Streams to monitor (`"*"` = all public streams); an explicit `[]` rejects all stream messages |
| `chatmode` | `"oncall"` \| `"onmessage"` \| `"onchar"` | unset (`requireMention`) | When the bot responds in streams |
| `streamOverrides` | object | — | Per-stream `{ "chatmode": … }` overrides, matched case-insensitively |
| `requireMention` | boolean | `true` | Require an @mention in streams when `chatmode` is unset; `chatmode` overrides it |
| `oncharPrefixes` | string[] | `[">", "!"]` | Prefixes that trigger `chatmode: "onchar"` |
| `dmPolicy` | `"open"` \| `"pairing"` \| `"allowlist"` \| `"disabled"` | `"pairing"` | Who can DM the bot (`"open"` requires `allowFrom` to include `"*"`) |
| `allowFrom` | string[] | `[]` | Allowed DM senders (email or numeric user id; only static config may contain `"*"`) |
| `groupPolicy` | `"allowlist"` \| `"open"` \| `"disabled"` | `"allowlist"` | Who can trigger the bot in streams |
| `groupAllowFrom` | string[] | `[]` | Allowed stream senders (falls back to `allowFrom` when empty) |
| `allowInsecureHttp` | boolean | `false` | Allow a plain `http://` site URL and private/internal addresses |

### Replies, reactions and media

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `responsePrefix` | string | — | Prefix prepended to every reply |
| `maxMessageLength` | number | `20000` | Max outbound message length (`0` disables) |
| `maxMessagesPerMinute` | number | `60` | Per-sender sliding-window rate limit (`0` disables) |
| `textChunkLimit` | number | `4000` | Outbound chunk size in characters |
| `chunkMode` | `"length"` \| `"newline"` | `"length"` | Split long replies by size, or on every newline |
| `autoSendOnMissingTool` | boolean | `true` | Send the run's answer even if the agent never called the messaging tool |
| `showThinkingPlaceholder` | boolean | `false` | Post a "Thinking…" placeholder (adds one Zulip round-trip) |
| `mediaMaxMb` | number | `5` | Max inbound attachment/local upload size in MB |
| `reactions.enabled` | boolean | `true` | Use status reactions at all |
| `reactions.onStart` | string | `"eyes"` | Reaction while a run is in progress |
| `reactions.onSuccess` | string | `"check_mark"` | Reaction when a run succeeds |
| `reactions.onError` | string | `"warning"` | Reaction when a run fails |
| `reactions.onQueued` | string | `"hourglass"` | Emoji added to a message waiting in the queue |
| `reactions.clearOnFinish` | boolean | `true` | Remove the status reaction when the run ends |
| `enableAdminActions` | boolean | `false` | Allow stream/user admin actions (requires a Zulip admin bot) |

### Sessions, queues and coordination

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `dmSessionTurnLimit` | number | `20` | Inbound turns in one DM conversation before a fresh session starts (`0` disables) |
| `enableSessionRecovery` | boolean | `false` | Re-dispatch DMs and stream mentions interrupted by a restart |
| `sessionArchiveRepair` | boolean | unset (automatic) | Publish stuck transcript archives; `true` always, `false` never |
| `queueMode` | `"off"` \| `"followup"` | `"off"` | Hold a message arriving mid-run until that session's active run finishes |
| `queueCap` | number | `20` | Max messages waiting behind a run, clamped 1–500 (past it, dispatch immediately) |
| `queueMaxActiveSeconds` | number | `1800` | Release a session whose run has been active this long, clamped 30–86400 |
| `topicLockDir` | string | unset (off) | Serialize turns in one topic across processes via an `O_EXCL` lockfile |
| `engagementMode` | `"off"` \| `"on"` | `"off"` | Keep answering follow-ups in a topic without a fresh mention |
| `engagementScope` | `"topic"` \| `"user"` | `"topic"` | What stays engaged: the topic, or the person across topics |
| `engagementTtlMinutes` | number | `30` | Idle timeout before a re-mention is required, clamped 1–1440 |
| `engagementExpiryNotice` | boolean | `true` | Post "Stopped following this topic after inactivity." when a window expires |
| `softGate` | boolean | `false` | Dispatch unaddressed stream traffic as observed, so the agent can stay silent |
| `blockSecretLeaks` | boolean | `true` | Block messages containing host credential values |
| `blockMemoryLeaks` | boolean | `true` | Refuse a stream reply containing `USER.md`/`MEMORY.md` values (DMs exempt) |

### Activity trace, history and refs

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `activityTrace` | boolean | `false` | Post one live, in-place-edited status message per work item |
| `traceCoalesceMs` | number | `400` | Coalescing window for trace edits (ms), clamped 0–60000 |
| `traceMaxRate` | number | `2` | Hard ceiling on trace edits per second, clamped 0.1–50 |
| `traceToolMatcher` | string | `"exec"` | Tool names the trace watches, comma/space separated; `!name` excludes |
| `traceMaxContent` | number | `3500` | Max characters in the rendered status board, clamped 500–20000 |
| `historyContext` | `"off"` \| `"on-demand"` \| `"always"` | `"off"` | Harvest bounded past stream/topic history into context |
| `historyMaxMessages` | number | `8` | Max earlier messages injected as history, clamped 1–50 |
| `historyWindowHours` | number | `72` | How far back history is considered, clamped 1–8760 |
| `historyMaxChars` | number | `4000` | Hard cap on the rendered history block, clamped 200–20000 |
| `renderRefs` | boolean | `false` | Validate `[[zulip_ref: …]]` markers and render them as links |
| `reactionTriggers` | object | — | Emoji → instruction map; a reaction then dispatches that instruction in-thread |
| `reactionTriggerAnyMessage` | boolean | `false` | Allow triggers on messages the bot did not author |

### Account and host keys

Accepted for account plumbing, or owned by the host. Valid in both `channels.zulip` and
`channels.zulip.accounts.<id>`.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Start this account (`false` skips it) |
| `name` | string | — | Display name in CLI/UI account lists |
| `capabilities` | string[] | — | Provider capability tags for agent/runtime guidance |
| `configWrites` | boolean | `true` | Allow channel-initiated config writes |
| `streaming` | boolean | host default | Host reply-streaming mode (written by `openclaw channels add`) |
| `markdown` | object | host default | Host markdown formatting options |
| `blockStreaming` | boolean | host default | `false` disables block streaming for this account |
| `blockStreamingCoalesce` | object | host default | Merge streamed block replies before sending |

### Environment variables

Credentials and the site URL can be set through environment variables instead of config. They take
precedence over config for the **default** account only — non-default accounts are config-only.

| Variable | Purpose |
|----------|---------|
| `ZULIP_API_KEY` | Bot API key |
| `ZULIP_EMAIL` | Bot email |
| `ZULIP_URL` | Zulip realm URL |
| `ZULIP_SITE` | Alternative URL variable |
| `ZULIP_REALM` | Realm name |
| `ZULIP_ALLOW_INSECURE_HTTP` | Allow plain HTTP and private/internal addresses (default account only) |

### Pairing

With `dmPolicy: "pairing"` (the default), a new sender DMs the bot and receives a one-time code.
Approve it with the host CLI:

```bash
openclaw pairing list zulip
openclaw pairing approve zulip <code>    # or: <email>
```

Pending requests live next to the allowlist. A pairing approval widens the **DM** allowlist only;
it never authorises stream triggers. For a simpler policy, use `allowlist` and list people in
`allowFrom` directly.

## Progressive Activity Trace

By default the room only sees the agent's **final reply**, so a run that takes a while (or ends
without a reply at all) is invisible. With `activityTrace: true`, the plugin keeps **one
dedicated bot-owned status message per work item** and edits it in place as the run progresses:

```
zulip-bot · **Working** — fix the failing auth test
          - ✅ $ git status --short (0.2s)
          - ✅ $ npm test (12s)
          - 💬 switching to a rebase instead of a merge
          - ⏳ $ git push
```

When the run ends, the block collapses to one compact line (`✅ **Done** — run finished in 18s`).
The message is never deleted, so the topic keeps an audit trail (Zulip also keeps its own edit
history). If the gateway restarts mid-run (deploy, crash, OOM), the next start closes that trace out
as `⚪ **Cancelled** — run interrupted by a gateway restart`, so a topic never keeps a stale
"Working" line.

### The rule

**Status detail edits the trace. Actionable results are posted as new messages.** That keeps the
topic readable while still producing a durable record, instead of one message per tool call.

### Trigger mode

The trace is plugin-driven: the host's `after_tool_call` hook, filtered to `exec` by default
(`traceToolMatcher`). It is automatic — no agent cooperation is needed — and best-effort per
runtime/harness. The plugin never registers `before_tool_call`, a fail-closed gate that could block
the agent's own tool call; when the host's tool profile strips plugin tools, the run-boundary trace
still appears.

### Coalescing and rate limits

Zulip edits are ~600ms round-trips, so the trace is a status board, not a metronome:

- `traceCoalesceMs` (default `400`) collapses bursty updates into a single edit.
- `traceMaxRate` (default `2`) is a hard ceiling on edits per second, in addition to coalescing.
- An unchanged render never spends an edit at all.

### Failure policy

Tracing is **best-effort and never blocking**. A failed post drops that trace; a failed edit is
logged and dropped — there is no retry loop (unbounded retries against Zulip are how you flood the
gateway log) and no user-visible error. A dead trace can never turn a successful reply into a failed
dispatch. Trace writes are also credential-redacted, because trace edits do not pass through the
normal outbound secret guard.

`activityTrace` defaults to **off**: the feature adds outbound writes, so it ships opt-in. With it
off, behaviour is identical to a build without it.

## History-aware Context

The plugin's only durable record of a topic is Zulip itself, but by default the agent sees just the
current message plus whatever survived in its own runtime memory — so "have we seen this error
before?" gets answered from vibes rather than the team's actual history.

With `historyContext` enabled, the bridge harvests a **bounded** slice of the current stream/topic
and adds it to the agent's prompt as evidence:

```
[Zulip history — 3 earlier message(s) in #main / deploys]
- Dana (3d ago): same 502 on the auth service, it was the connection pool limit
- Bot (3d ago): raised max_connections to 50 in commit 4f2c1ab
- Niyaz (1h ago): it is back after the config revert
[end history]
```

- **`off` (default)** — never harvest.
- **`on-demand`** — only when the message looks like a "do we know this?" question (the intent
  patterns are deliberately narrow). Recommended: a harvest is one extra Zulip round-trip (~600ms)
  on the reply path and costs context budget.
- **`always`** — every inbound stream message carries the block.

**Bounded on every axis.** `historyMaxMessages` (8), `historyWindowHours` (72) and
`historyMaxChars` (4000) cap the block, and the selection keeps the *newest* lines, so a topic with
months of history can never blow up the context window.

**Best-effort.** A slow or failing harvest is logged and dropped — it can never fail a dispatch —
and it is wrapped in a 2s timeout so a retrying API call cannot stall a reply.

**Streams/topics only.** This applies to stream messages: DMs keep their per-user session continuity
and strict isolation, so harvesting them would add privacy surface for little gain. The block is
appended to the agent-facing prompt only; commands are unaffected.

**Authorised senders only.** History is other people's text, so the block includes a message only
when its sender could interact with the agent — the stream allowlist (or the DM-list fallback), or
the bot itself; with `groupPolicy: "open"` everyone qualifies. Unauthorised chatter stays visible in
Zulip but never becomes part of the agent's prompt.

## Actionable Refs

"I opened a PR" is readable but not *actionable*. With `renderRefs: true`, the agent can emit a
structured marker and the plugin turns it into a validated, clickable link:

```
Shipped it in [[zulip_ref: https://github.com/owner/repo/pull/128 | PR #128]] — CI is
[[zulip_ref: https://github.com/owner/repo/actions/runs/12345 | green]].
```

becomes

```
Shipped it in [PR #128](https://github.com/owner/repo/pull/128) — CI is [green](https://github.com/owner/repo/actions/runs/12345).
```

**Validation is real, not cosmetic.** Each ref is checked against the GitHub API before it is
rendered as a link, so the reply is evidence rather than a claim:

| Ref | Validated as |
|---|---|
| `github.com/<owner>/<repo>/pull/<n>` | a pull request |
| `github.com/<owner>/<repo>/issues/<n>` | an issue |
| `github.com/<owner>/<repo>/commit/<sha>` | a commit |
| `github.com/<owner>/<repo>/actions/runs/<id>` | an Actions run |

Anything that cannot be confirmed — a malformed URL, a 404, a rate limit, a timeout, a network
error — renders as plain text (in backticks, so it is not auto-linked) and **the reply still
sends**. A label is optional; without one, the plugin derives one (`owner/repo#128`).

Safety properties worth knowing:

- **Only `https://github.com/...` refs are handled.** Anything else (including internal/private
  hosts and lookalike domains like `github.com.evil.com`) is rejected *before any network request*,
  and the API origin is a hardcoded `https://api.github.com` — there is no configurable host that
  could be widened into an SSRF primitive.
- **No credentials are sent.** Validation is unauthenticated, so private refs simply 404 and degrade
  to plain text. GitHub allows 60 such requests/hour/IP; outcomes are cached for 10 minutes and at
  most 3 refs per message are validated, so a busy topic cannot exhaust that budget.
- **Best effort.** Rendering never throws and is bounded by a 1.5s timeout per message, so it cannot
  break or stall a send.

`renderRefs` defaults to **off**, because it changes how agent prose is interpreted.

## In-Channel Action Triggers

The bridge is otherwise read/send only: a human can reply, but cannot say "go" from inside the topic
and have the agent act there. With `reactionTriggers`, a **reaction becomes an action**:

```json
{
  "channels": {
    "zulip": {
      "reactionTriggers": {
        "+1": "Proceed with the proposed step.",
        "check": "Ship it and open the PR."
      }
    }
  }
}
```

When an authorised user reacts 👍 on the bot's own message in a monitored stream, the mapped
instruction is dispatched as a normal turn for **that same stream/topic session** — so the agent
acts where the discussion already is, and its reply (and activity trace) land in the same topic.

**A reaction is a trigger, not an authorisation bypass.** The synthetic turn carries the reacting
human as its sender, so every existing decision is made about *them*: `dmPolicy`/`groupPolicy`, the
static and persisted allowlists, the control-command gate and the per-sender rate limit all still
apply. A stranger's reaction does nothing.

Safety rules:

- **Only the bot's own messages are actionable by default.** A reaction is an approval of the agent's
  proposal; reacting to someone else's message should not make the agent act on it. Set
  `reactionTriggerAnyMessage: true` deliberately if you want that.
- **The bot must be subscribed to the stream.** Zulip delivers `reaction` events only to
  *subscribers* of the stream, while `message` events arrive anyway (the queue uses
  `all_public_streams`) — so an unsubscribed stream fails **silently**: the trigger simply never fires.
  The plugin checks at startup and warns with the streams you are missing (or, with `streams: ["*"]`,
  prints the subscribed list so you can compare). To fix it, subscribe the bot in Zulip's
  stream settings, or `POST /api/v1/users/me/subscriptions`.
- **Streams only**, and only streams this account monitors.
- **Fired once per (message, emoji, user)** — repeated taps, reaction toggles and replayed events use
  the existing on-disk dedupe store, so a restart cannot re-trigger work.
- **Audited**: each dispatch writes a `reaction_trigger` audit event.
- **Off by default.** With no `reactionTriggers` map, no trigger emoji is recognised and the
  `reaction` event type is not even requested from Zulip.

What this deliberately is **not**: it does not launch arbitrary named workflows or scripts. The
trigger is an instruction to the agent that is already in this conversation, so its blast radius is
the same as someone typing that sentence.

**Emoji names** are the Zulip API names, not glyphs: 👍 is `+1`, 👀 is `eyes`. A name that does not
match a Zulip emoji name never fires.

### Reaction trigger does nothing

Work through these in order — the plugin logs (or audit-logs) each stage:

1. **Is the bot subscribed to that stream?** This is the most common cause, and it is silent by
   nature. Check the startup warning ("will not fire in monitored streams the bot is not subscribed
   to") or `GET /api/v1/users/me/subscriptions`.
2. **Is the emoji in `reactionTriggers`?** The map is keyed by the Zulip emoji name (`+1`, `check`, …).
3. **Did the trigger fire?** A fired trigger writes a `reaction_trigger` event to
   `{dataDir}/audit/{accountId}.audit.log`, so the audit log tells you whether the plugin saw it.
4. **Was the reaction on the bot's own message?** A reaction on someone else's message is ignored
   unless `reactionTriggerAnyMessage: true`.
5. **Could the reacting user's email be resolved?** The plugin resolves it from `user_id` (the event
   carries no user object) and drops the trigger with a warning if that fails, so a broken sender
   never reaches the allowlist as an un-authorizable numeric id.

**If you cannot see any of that**: plugin child-logger output does not necessarily reach the host
log — on Termux the gateway log contained **zero** plugin lines while the host's own lines were all
present. Use the audit log (`{dataDir}/audit/{accountId}.audit.log`, which records
`reaction_trigger` and `reaction_trigger_subscription_gap`) and the Zulip API for verification
instead of assuming the plugin is silent.

## Two People in One Topic

A Zulip topic is **one conversation**: everyone in it shares one session, so the bot works one request
at a time there. What happens to a second request that arrives mid-run is the host's decision, and
the default is not friendly to a shared room — `steer` pushes the new message *into* the running
turn, so teammate B can redirect teammate A's work.

The host can be configured to wait instead (`messages.queue.mode: "followup"`), but:

- the per-channel form (`messages.queue.byChannel.zulip`) is rejected — `byChannel` accepts only
  *known/bundled* channel ids, and Zulip is a third-party plugin channel (`Unrecognized key:
  "zulip"`);
- there is no global mode that affects only Zulip, and changing `messages.queue.mode` would also
  change your other channels (e.g. Telegram).

So the plugin queues for itself, Zulip-only (`queueMode: "followup"`):

```json
{ "channels": { "zulip": { "queueMode": "followup" } } }
```

- A message arriving while a run is active for that topic (or DM) **waits its turn** instead of
  being steered into it. Separate topics are unaffected — they are separate sessions, so they still
  run in parallel.
- The waiting message gets a reaction — **⏳**, because `reactions.onQueued` defaults to the
  Zulip emoji name `hourglass` — since Zulip has no "queued input" surface. 👀 still means received
  and ✅ still means finished.
- Past `queueCap` a message is dispatched **immediately rather than dropped**.
- A run that outlives `queueMaxActiveSeconds` (default 30 minutes) releases its followers, so one
  hung turn cannot wedge the topic; the hung task itself is not cancelled.
- Each transition is **audit-logged** as `message_queued` / `message_dequeued` (with the message id and
  how many were waiting): the reaction is transient — it disappears the moment the turn starts — and
  plugin logs do not surface on every host, so the audit file is the durable proof that the queue
  engaged.

For genuinely parallel work use separate topics; for private work use DMs (per-user sessions).

## Memory footprint

The monitor adds roughly **2.3 MiB** live heap at idle, with flat RSS and no per-message leak
(measured on the constrained device in #287). Startup work that is not needed until the first
message is deferred:

- the **dedupe store** is constructed and loaded on the first inbound message, not at gateway startup;
- the **session-archive repair** probe starts on the first inbound message;
- the **typing indicator** is created per reply, and the activity trace, history context and session queue allocate only when enabled.

The monitor emits a `zulip monitor footprint` log line at startup with `process.memoryUsage()` (RSS
and `heapUsed`), because the host SDK exposes no memory API; whether it reaches the gateway log
depends on the host surfacing plugin logger output (it does not on every host — check the audit log
or the host's plugin log). On a low-RAM host, keep `activityTrace`, `historyContext`,
`queueMode: "followup"` and `enableSessionRecovery` off unless needed, and restrict `streams` to the
set you actually use.

## Troubleshooting

| Problem | Cause | Fix |
|---------|-------|-----|
| `plugin not found: zulip` | the plugin is not in `plugins.allow`, or the gateway was not restarted | add `"zulip"` to `plugins.allow`, restart the gateway |
| Bot silent in a stream | sender not in `groupAllowFrom` (default `groupPolicy: "allowlist"`), no mention, or the stream is not monitored | add the sender, mention the bot, check `streams` |
| Bot silent in a DM | pairing not approved, or the sender is not in `allowFrom` | `openclaw pairing list zulip` / approve |
| Reaction trigger does nothing | bot not subscribed to that stream | subscribe the bot and retry |
| Channel is dead but `openclaw status` says OK | plugin rejected at load time (SDK subpath removed by a host upgrade) | check the startup plugin list and `failed during load`; upgrade the plugin |
| `Trust: reason=provenance-invalid` | out-of-band file copy, or a published source triple that does not resolve | reinstall from ClawHub; republish fixes the record |
| `Zulip site URL uses plain http://` | HTTPS is required | use `https://`, or set `allowInsecureHttp: true` on a trusted network |
| `allowlist store contained '*'` | the persisted store had a wildcard | rewrite it with explicit emails/ids; only static config may use `"*"` |
| "Invalid config: must not have additional properties: streaming" | the wizard wrote `streaming` and the manifest schema does not declare it | upgrade the plugin (fixed in current versions) |
| Queue shows an hourglass forever | a run outlived `queueMaxActiveSeconds`, or the queue is off | check the audit log for `message_queued`; adjust the bound |
| Agent refuses to share personal details | the memory guard is protecting a stream reply | ask in a DM, or set `blockMemoryLeaks: false` |
| No activity trace | `activityTrace` is unset | tracing is opt-in; set it to `true` |

### "plugin not found: zulip"

**Cause:** The plugin was installed but `zulip` is not in `plugins.allow`, or the gateway has not
been restarted since the install.

**Fix:**
```bash
openclaw config set plugins.allow '["zulip","telegram","memory-core","exa","ollama"]'
openclaw gateway restart
```

### openclaw plugins install ./ --link fails

Install from ClawHub:
```bash
openclaw plugins install clawhub:@niyazmft/openclaw-zulip
```

Or from source without `--link` (this deletes the repo's own build and check scripts, so work in a
copy or restore them afterwards):
```bash
rm -rf scripts/
openclaw plugins install ./ --force
```

### No Response in Streams

Check three things: the bot can see the stream (`streams` includes it, or is `["*"]`); the sender is
named in `groupAllowFrom` (or `allowFrom`), because the default `groupPolicy` is `"allowlist"` and
an empty allowlist drops every stream message; and the message satisfies the mention rule for your
`chatmode`. If all three hold, read the audit log for `inbound_dropped` and its reason.

### Logs show "mention required"

Streams require an @mention unless `chatmode: "onmessage"` (or `requireMention: false`) is set, or a
topic is engaged via sticky engagement.

For everything else — health-monitor restarts, duplicate `registerFull` calls, typing indicators,
fallback reader, humanDelay, status message leaks, session conflation, the Node 24 / ESM race, and
the rest — see [AGENTS.md#troubleshooting](AGENTS.md#troubleshooting).

## Documentation

- **[AGENTS.md](AGENTS.md)** — Architecture, build/test details, CI, SDK migration notes, full troubleshooting, security & permissions, known issues
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — Development setup, project structure, testing, PR process
- **[SECURITY.md](SECURITY.md)** — Security policy, credential handling, data access, audit logging
- **[CHANGELOG.md](CHANGELOG.md)** — Release history

## Related

**Part of a single Zulip adapter family for open-source AI agents.** This repo is the
**OpenClaw** adapter (TypeScript); its sibling,
[`zulip-hermes-integration`](https://github.com/niyazmft/zulip-hermes-integration), does the same
thing for the **Hermes (Nous Research)** agent (Python). Same thesis, two runtimes: bring a
self-hosted AI agent into threaded, topic-first Zulip chat as a full teammate — sovereign, no
chat-vendor lock-in. The pattern Slack and Block's Buzz are racing to productize, delivered
**open source** and **self-hosted**.

- [OpenClaw documentation](https://openclaw.ai)
- [Zulip API documentation](https://zulip.com/api/)

## License

MIT License - see [LICENSE](LICENSE) file for details.
