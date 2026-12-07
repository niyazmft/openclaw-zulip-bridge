/**
 * Interface representing the context needed to make a policy decision.
 */
export interface PolicyContext {
  kind: "dm" | "channel";
  senderId: string;
  senderName: string;
  dmPolicy: string;
  groupPolicy: string;
  senderAllowedForCommands: boolean;
  groupAllowedForCommands: boolean;
  effectiveGroupAllowFromLength: number;
  shouldRequireMention: boolean;
  wasMentioned: boolean;
  isControlCommand: boolean;
  commandAuthorized: boolean;
  oncharTriggered: boolean;
  canDetectMention: boolean;
  /** A follow-up in an engaged topic: clears the *mention* gate only (#349). */
  engagedFollowUp?: boolean;
}

/**
 * Result of the policy decision.
 */
export interface PolicyResult {
  shouldDrop: boolean;
  reason?: string;
  shouldPair?: boolean;
}

/**
 * Decides whether a message should be processed based on the current policy configuration.
 */
export function decidePolicy(ctx: PolicyContext): PolicyResult {
  if (ctx.kind === "dm") {
    if (ctx.dmPolicy === "disabled") {
      return { shouldDrop: true, reason: "dmPolicy=disabled" };
    }
    if (ctx.dmPolicy !== "open" && !ctx.senderAllowedForCommands) {
      if (ctx.dmPolicy === "pairing") {
        return { shouldDrop: true, shouldPair: true, reason: "pairing" };
      }
      return { shouldDrop: true, reason: `dmPolicy=${ctx.dmPolicy}` };
    }
  } else {
    if (ctx.groupPolicy === "disabled") {
      return { shouldDrop: true, reason: "groupPolicy=disabled" };
    }
    if (ctx.groupPolicy === "allowlist") {
      if (ctx.effectiveGroupAllowFromLength === 0) {
        return { shouldDrop: true, reason: "no group allowlist" };
      }
      if (!ctx.groupAllowedForCommands) {
        return { shouldDrop: true, reason: "not in groupAllowFrom" };
      }
    }

    // Inbound drop for unauthorized control commands in channels
    if (ctx.isControlCommand && !ctx.commandAuthorized) {
      return { shouldDrop: true, reason: "control command (unauthorized)" };
    }

    // Mention gating for channels
    if (ctx.shouldRequireMention && ctx.canDetectMention) {
      const effectiveWasMentioned =
        ctx.wasMentioned ||
        ctx.engagedFollowUp === true ||
        (ctx.isControlCommand && ctx.commandAuthorized) ||
        ctx.oncharTriggered;
      if (!effectiveWasMentioned) {
        return { shouldDrop: true, reason: "mention required" };
      }
    }
  }

  return { shouldDrop: false };
}

/**
 * Resolves the effective DM and stream allowlists (#335).
 *
 * A DM pairing approval is stored in the pairing store, and that store used to
 * be unioned into **both** lists — so approving a stranger's DM silently granted
 * them stream access too. Hermes keeps `ZULIP_ALLOWED_USERS` and
 * `ZULIP_GROUP_ALLOW_FROM` strictly separate, and so does this.
 *
 * Rules:
 * - the store widens **DM** authorisation only;
 * - an explicitly configured stream list is used as-is;
 * - the caller's fallback (`no groupAllowFrom` → reuse the DM list) is preserved,
 *   because an operator who wrote no stream list plausibly meant "the same
 *   people" — that is a config decision, not a pairing grant.
 */
export function resolveEffectiveAllowlists(params: {
  configAllowFrom: string[];
  /** Already fallback-resolved by the caller (DM list when unset). */
  configGroupAllowFrom: string[];
  storeAllowFrom: string[];
}): { allowFrom: string[]; groupAllowFrom: string[] } {
  return {
    allowFrom: Array.from(new Set([...params.configAllowFrom, ...params.storeAllowFrom])),
    groupAllowFrom: params.configGroupAllowFrom,
  };
}
