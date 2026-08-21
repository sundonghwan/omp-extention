import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import {
  ACCOUNT_PREFERENCE_ENTRY_TYPE,
  AccountPreferenceState,
  type AccountPreference,
} from "../accounts/preference-state";
import { SafeAccountService } from "../accounts/safe-account-service";
import type { CapabilityRegistry } from "../runtime/capabilities";
import { type AccountsAction, AccountsView } from "../ui/accounts-view";

function inspectAccountCapability(
  pi: ExtensionAPI,
  capabilities: CapabilityRegistry,
  ctx: ExtensionContext,
): boolean {
  if (!capabilities.require("accounts").available) {
    return false;
  }
  capabilities.inspectRuntime(
    pi as unknown as Record<string, unknown>,
    ctx as unknown as Record<string, unknown>,
  );
  return capabilities.require("accounts").available;
}

function notifyCapabilityError(
  capabilities: CapabilityRegistry,
  ctx: ExtensionContext,
): void {
  const capability = capabilities.require("accounts");
  if (!capability.available) {
    ctx.ui.notify(capability.reason, "error");
  }
}

export function registerAccountCommand(
  pi: ExtensionAPI,
  capabilities: CapabilityRegistry,
): void {
  pi.registerCommand("account", {
    description: "Select the OAuth account for this session",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (!capabilities.require("accounts").available) {
        notifyCapabilityError(capabilities, ctx);
        return;
      }
      if (!inspectAccountCapability(pi, capabilities, ctx)) {
        notifyCapabilityError(capabilities, ctx);
        return;
      }

      const provider = ctx.model?.provider;
      if (provider === undefined || provider.trim().length === 0) {
        ctx.ui.notify("Select a model before choosing an account", "error");
        return;
      }

      const sessionId = ctx.sessionManager.getSessionId();
      const service = new SafeAccountService(ctx.modelRegistry.authStorage);
      const accountList = service.list(provider, sessionId);
      const state = new AccountPreferenceState(service);
      state.load(ctx.sessionManager.getBranch());
      const preference: AccountPreference = state.get(provider) ?? {
        provider,
        mode: "auto",
      };
      const action = await ctx.ui.custom<AccountsAction>(
        (tui, _theme, _keybindings, done) =>
          new AccountsView(
            { provider, ...accountList, preference },
            done,
            {
              requestRender: () => tui.requestRender(),
              getTerminalRows: () => tui.terminal.rows,
            },
          ),
      );
      if (action.type === "cancel") {
        return;
      }

      const appendPreference = (next: AccountPreference): void => {
        pi.appendEntry(ACCOUNT_PREFERENCE_ENTRY_TYPE, next);
      };
      const result =
        action.type === "auto"
          ? state.selectAuto(provider, sessionId, appendPreference)
          : state.selectPreferred(provider, sessionId, action.accountRef, appendPreference);
      if (!result.ok) {
        ctx.ui.notify(`Could not change the ${provider} account preference`, "error");
        return;
      }

      ctx.ui.notify(
        action.type === "auto"
          ? `${provider} account preference set to Auto`
          : `${provider} preferred account selected`,
        "info",
      );
    },
  });
}

export function registerAccountLifecycle(
  pi: ExtensionAPI,
  capabilities: CapabilityRegistry,
): void {
  const restore = (_event: unknown, ctx: ExtensionContext): void => {
    if (!inspectAccountCapability(pi, capabilities, ctx)) {
      return;
    }

    const service = new SafeAccountService(ctx.modelRegistry.authStorage);
    const state = new AccountPreferenceState(service);
    const results = state.restore(ctx.sessionManager.getBranch(), ctx.sessionManager.getSessionId(), {
      appendPreference(preference) {
        pi.appendEntry(ACCOUNT_PREFERENCE_ENTRY_TYPE, preference);
      },
      onMissingPreferred(preference) {
        ctx.ui.notify(
          `Preferred ${preference.provider} account is unavailable; using Auto`,
          "warning",
        );
      },
    });
    for (const result of results) {
      if (result.status === "routing-failed" || result.status === "persist-failed") {
        ctx.ui.notify(
          `Could not restore the ${result.provider} account preference`,
          "error",
        );
      }
    }
  };

  pi.on("session_start", restore);
  pi.on("session_switch", restore);
  pi.on("session_branch", restore);
  pi.on("session_tree", restore);
}
