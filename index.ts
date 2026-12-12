import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { zulipPlugin } from "./src/channel.js";
import { setZulipRuntime } from "./src/runtime.js";
import { resolveZulipAccount } from "./src/zulip/accounts.js";
import {
  registerToolCallTraceHooks,
  resolveToolTraceMatcher,
} from "./src/zulip/tool-trace.js";
export { zulipPlugin } from "./src/channel.js";
export { setZulipRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: "zulip",
  name: "Zulip",
  description: "Zulip channel plugin",
  plugin: zulipPlugin,
  registerCliMetadata(api) {
    api.registerCli(
      ({ program }) => {
        program.command("zulip").description("Zulip channel management");
      },
      {
        descriptors: [
          {
            name: "zulip",
            description: "Zulip channel management",
            hasSubcommands: false,
          },
        ],
      },
    );
  },
  registerFull(api) {
    const { logger, runtime } = api;
    // NOTE: `api.registerChannel({ plugin })` is already called by the
    // `defineChannelPluginEntry` SDK wrapper before dispatching to registerFull.
    // Calling it here would double-register the channel (see #293 Tier 1 check).
    setZulipRuntime(runtime);

    // Mode A (#302): `after_tool_call` checkpoints for the activity trace.
    // Idempotent and feature-detected — the host calls registerFull twice and
    // also in tool-discovery mode, and older/other runtimes may not expose the
    // hook surface at all. Failure degrades to the #301 run-boundary trace.
    // The hook is global (one registration for every account), so a per-account
    // `traceToolMatcher` can only be honoured for the default account when the
    // root key is unset. Without this it was silently ignored (#382).
    const pluginCfg = (
      api as { config?: { channels?: { zulip?: { traceToolMatcher?: string } } } }
    ).config;
    const rootMatcher = pluginCfg?.channels?.zulip?.traceToolMatcher;
    const defaultAccountMatcher = (() => {
      try {
        return resolveZulipAccount({ cfg: (pluginCfg ?? {}) as never }).config
          .traceToolMatcher;
      } catch {
        return undefined;
      }
    })();
    registerToolCallTraceHooks(api, {
      matcher: resolveToolTraceMatcher(rootMatcher ?? defaultAccountMatcher),
      log: {
        info: (message, meta) => logger.info?.(message, meta),
        warn: (message, meta) => logger.warn?.(message, meta),
      },
    });

    logger.info("[zulip] Plugin registration complete.");
  },
});
