import type { ChannelMessageActionAdapter } from "openclaw/plugin-sdk/channel-contract";
import {
  type ChannelMessageActionName,
} from "openclaw/plugin-sdk/channel-core";
import { listZulipAccountIds, resolveZulipAccount } from "./zulip/accounts.js";
import { resolveZulipClient, providerId } from "./actions-utils.js";
import { handleSendAction } from "./actions-send.js";
import {
  handleReadAction,
  handleEditAction,
  handleDeleteAction,
  handleReactAction,
  handlePinAction,
  handleSearchAction,
} from "./actions-messages.js";
import {
  handleChannelListAction,
  handleChannelCreateAction,
  handleChannelEditAction,
  handleChannelDeleteAction,
  handleMemberInfoAction,
} from "./actions-admin.js";
import { handleUploadFileAction } from "./actions-upload.js";

/**
 * The plugin's message-tool surface. `describeMessageTool` must return this
 * shape — the host reads `described.actions` and never calls `listActions`
 * (#376). Returning `ChannelMeta` here made the action enum empty on a
 * Zulip-only host and let other channels' actions be dispatched at Zulip on a
 * multi-channel host.
 */
function listZulipActions(cfg: unknown): ChannelMessageActionName[] {
  // A config that defines only `channels.zulip.accounts.<id>` has no
  // default-account credentials. Resolve every account id, or those installs
  // would advertise no actions while `handleAction` still dispatches them
  // (#376).
  let configured = false;
  try {
    const ids = listZulipAccountIds((cfg ?? {}) as never);
    configured = ids.some((accountId) => {
      try {
        const account = resolveZulipAccount({
          cfg: (cfg ?? {}) as never,
          accountId,
        });
        return Boolean(account.apiKey && account.email && account.baseUrl);
      } catch {
        return false;
      }
    });
  } catch {
    configured = false;
  }
  if (!configured) {
    return [];
  }
  const actions = new Set<ChannelMessageActionName>([
    "send",
    "read",
    "channel-list",
    "channel-create",
    "channel-edit",
    "channel-delete",
    "react",
    "edit",
    "delete",
    "search",
    "member-info",
    "pin",
    "unpin",
    "upload-file",
  ]);
  return Array.from(actions);
}

export const zulipMessageActions: ChannelMessageActionAdapter = {
  describeMessageTool: (params) => ({
    actions: listZulipActions(params?.cfg),
  }),
  listActions: ({ cfg }) => listZulipActions(cfg),
  extractToolSend: ({ args }) => {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    if (action !== "send") {
      return null;
    }
    const to = typeof args.to === "string" ? args.to : undefined;
    if (!to) {
      return null;
    }
    const accountId = typeof args.accountId === "string" ? args.accountId.trim() : undefined;
    return { to, accountId };
  },
  handleAction: async ({ action, params, cfg, accountId }) => {
    const { client, account } = resolveZulipClient(cfg, accountId ?? undefined);

    if (action === "send") {
      return handleSendAction(client, params, accountId ?? account.accountId, cfg);
    }

    if (action === "channel-list") {
      return handleChannelListAction(client, params);
    }

    if (action === "channel-create") {
      return handleChannelCreateAction(client, params, account);
    }

    if (action === "channel-edit") {
      return handleChannelEditAction(client, params, account);
    }

    if (action === "channel-delete") {
      return handleChannelDeleteAction(client, params, account);
    }

    if (action === "member-info") {
      return handleMemberInfoAction(client, params);
    }

    if (action === "upload-file") {
      return handleUploadFileAction(client, params, accountId ?? account.accountId, cfg);
    }

    if (action === "read") {
      return handleReadAction(client, params, accountId ?? account.accountId, cfg);
    }

    if (action === "react") {
      return handleReactAction(client, params);
    }

    if (action === "edit") {
      return handleEditAction(client, params, accountId ?? account.accountId, cfg);
    }

    if (action === "delete") {
      return handleDeleteAction(client, params);
    }

    if (action === "pin" || action === "unpin") {
      return handlePinAction(client, params, action);
    }

    if (action === "search") {
      return handleSearchAction(client, params, accountId ?? account.accountId, cfg);
    }

    throw new Error(`Action ${action} is not supported for provider ${providerId}.`);
  },
};
