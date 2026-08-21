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
import type { OpenWorkspace } from "./workspace";
import {
  type AccountsAction,
  type AccountsViewModel,
  AccountsView,
} from "../ui/accounts-view";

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


export type PreparedWorkspaceAccounts =
  | {
      readonly available: true;
      readonly model: AccountsViewModel;
      apply(action: Exclude<AccountsAction, { readonly type: "cancel" }>): void;
    }
  | {
      readonly available: false;
      readonly model: AccountsViewModel;
      readonly reason: string;
    };

function unavailableAccounts(reason: string): PreparedWorkspaceAccounts {
  return {
    available: false,
    reason,
    model: {
      provider: "Unavailable",
      origin: reason,
      selectable: false,
      accounts: [],
      preference: undefined,
    },
  };
}

export function prepareWorkspaceAccounts(
  pi: ExtensionAPI,
  capabilities: CapabilityRegistry,
  ctx: ExtensionCommandContext,
): PreparedWorkspaceAccounts {
  if (!capabilities.require("accounts").available) {
    const capability = capabilities.require("accounts");
    return unavailableAccounts(capability.available ? "Accounts unavailable" : capability.reason);
  }
  if (!inspectAccountCapability(pi, capabilities, ctx)) {
    const capability = capabilities.require("accounts");
    return unavailableAccounts(capability.available ? "Accounts unavailable" : capability.reason);
  }

  const provider = ctx.model?.provider;
  if (provider === undefined || provider.trim().length === 0) {
    return unavailableAccounts("Select a model before choosing an account");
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
  return {
    available: true,
    model: { provider, ...accountList, preference },
    apply(action) {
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
  };
}

export function registerAccountCommand(
  pi: ExtensionAPI,
  openWorkspace: OpenWorkspace,
): void;
export function registerAccountCommand(
  pi: ExtensionAPI,
  capabilities: CapabilityRegistry,
): void;
export function registerAccountCommand(
  pi: ExtensionAPI,
  openWorkspaceOrCapabilities: OpenWorkspace | CapabilityRegistry,
): void {
  pi.registerCommand("account", {
    description: "Open the Accounts tab in the workspace",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (typeof openWorkspaceOrCapabilities === "function") {
        await openWorkspaceOrCapabilities({ ctx, initialTab: "accounts" });
        return;
      }

      const prepared = prepareWorkspaceAccounts(pi, openWorkspaceOrCapabilities, ctx);
      if (!prepared.available) {
        ctx.ui.notify(prepared.reason, "error");
        return;
      }
      const action = await ctx.ui.custom<AccountsAction>(
        (tui, _theme, _keybindings, done) =>
          new AccountsView(prepared.model, done, {
            requestRender: () => tui.requestRender(),
            getTerminalRows: () => tui.terminal.rows,
          }),
      );
      if (action.type !== "cancel") prepared.apply(action);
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
