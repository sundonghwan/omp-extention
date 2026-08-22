import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@oh-my-pi/pi-coding-agent";
import {
  OMP_HANDOFF_UNAVAILABLE_REASON,
  verifiedOmpSessionPath,
  type WorkspaceSession,
} from "../catalog/types";
import type { CatalogScan } from "../catalog/workspace-catalog";
import type { OrcaClient } from "../orca/client";
import type { CapabilityRegistry } from "../runtime/capabilities";
import {
  WorkspaceOverlay,
  type WorkspaceOverlayAction,
  type WorkspaceTab,
} from "../ui/workspace-overlay";
import { prepareWorkspaceAccounts } from "./account";
import type { SessionsCommandHandlers } from "./sessions";

export interface OpenWorkspaceOptions {
  readonly ctx: ExtensionCommandContext;
  readonly initialTab?: WorkspaceTab;
}

export type OpenWorkspace = (options: OpenWorkspaceOptions) => Promise<void>;

export interface WorkspaceCatalogScanner {
  scan(signal?: AbortSignal): Promise<CatalogScan>;
}

export interface OpenWorkspaceDependencies {
  readonly capabilities: CapabilityRegistry;
  readonly catalog:
    | WorkspaceCatalogScanner
    | ((
        ctx: ExtensionCommandContext,
      ) => WorkspaceCatalogScanner | Promise<WorkspaceCatalogScanner>);
  readonly orca: Pick<OrcaClient, "switchTerminal">;
  readonly sessionHandlers?: SessionsCommandHandlers;
}

function liveTerminalHandle(session: WorkspaceSession): string | undefined {
  const handle = session.orca?.terminalHandle?.trim();
  return session.orca?.live === true && handle ? handle : undefined;
}

function hasVerifiedSessionPath(session: WorkspaceSession): boolean {
  return verifiedOmpSessionPath(session) !== undefined;
}

async function dispatchSessionAction(
  action: Extract<
    WorkspaceOverlayAction,
    { readonly type: "session" }
  >["action"],
  ctx: ExtensionCommandContext,
  dependencies: OpenWorkspaceDependencies,
): Promise<void> {
  const session = action.session;
  if (action.type === "open") {
    const path = verifiedOmpSessionPath(session);
    if (path === undefined) {
      ctx.ui.notify("Selected session cannot be opened directly", "error");
      return;
    }
    await ctx.waitForIdle();
    const result = await ctx.switchSession(path);
    if (!result.cancelled)
      ctx.ui.notify(`Switched to ${session.title}`, "info");
    return;
  }
  if (action.type === "adopt") {
    const handler = dependencies.sessionHandlers?.adopt;
    if (handler === undefined) {
      ctx.ui.notify("Session adoption is unavailable", "error");
      return;
    }
    await handler(session, ctx);
    return;
  }
  if (action.type === "standalone") {
    if (!hasVerifiedSessionPath(session)) {
      ctx.ui.notify(OMP_HANDOFF_UNAVAILABLE_REASON, "warning");
      return;
    }
    const handler = dependencies.sessionHandlers?.standalone;
    if (handler === undefined) {
      ctx.ui.notify("Standalone session action is unavailable", "error");
      return;
    }
    await handler(session, ctx);
    return;
  }

  const handle = liveTerminalHandle(session);
  if (handle !== undefined) {
    try {
      await dependencies.orca.switchTerminal(handle);
    } catch {
      ctx.ui.notify("Orca terminal switch failed", "error");
    }
    return;
  }
  if (
    session.adoption.state === "native" ||
    session.adoption.state === "adopted"
  ) {
    if (!hasVerifiedSessionPath(session)) {
      ctx.ui.notify(OMP_HANDOFF_UNAVAILABLE_REASON, "warning");
      return;
    }
    const handler = dependencies.sessionHandlers?.orca;
    if (handler === undefined) {
      ctx.ui.notify("Orca session action is unavailable", "error");
      return;
    }
    await handler(session, ctx);
    return;
  }
  if (session.adoption.state === "unsupported") {
    ctx.ui.notify(
      `${session.adoption.code}: ${session.adoption.reason}`,
      "error",
    );
    return;
  }
  ctx.ui.notify(
    "orca_terminal_unavailable: No unique live Orca terminal is available",
    "error",
  );
}

export function createOpenWorkspace(
  pi: ExtensionAPI,
  dependencies: OpenWorkspaceDependencies,
): OpenWorkspace {
  let lastTab: WorkspaceTab = "sessions";
  return async (options) => {
    const { ctx } = options;
    dependencies.capabilities.inspectSessionCommand(
      ctx as unknown as Record<string, unknown>,
    );
    const sessionsCapability = dependencies.capabilities.require("sessions");
    let scan: CatalogScan;
    if (sessionsCapability.available) {
      const scanner =
        typeof dependencies.catalog === "function"
          ? await dependencies.catalog(ctx)
          : dependencies.catalog;
      scan = await scanner.scan();
    } else {
      scan = {
        sessions: [],
        warnings: [{ source: "sessions", reason: sessionsCapability.reason }],
      };
    }
    const accounts = prepareWorkspaceAccounts(
      pi,
      dependencies.capabilities,
      ctx,
    );
    const initialTab = options.initialTab ?? lastTab;
    lastTab = initialTab;
    const action = await ctx.ui.custom<WorkspaceOverlayAction>(
      (tui, theme, _keybindings, done) =>
        new WorkspaceOverlay({
          sessions: scan.sessions,
          accounts: accounts.model,
          warnings: scan.warnings,
          initialTab,
          onAction: done,
          onTabChange: (tab) => {
            lastTab = tab;
          },
          requestRender: () => tui.requestRender(),
          getTerminalRows: () => tui.terminal.rows,
          currentSessionId: ctx.sessionManager.getSessionId(),
          theme,
        }),
    );
    if (action.type === "cancel") return;
    if (action.type === "recovery") {
      ctx.ui.setEditorText(action.value);
      return;
    }
    if (action.type === "account") {
      if (!accounts.available) {
        ctx.ui.notify(accounts.reason, "error");
        return;
      }
      accounts.apply(action.action);
      return;
    }
    await dispatchSessionAction(action.action, ctx, dependencies);
  };
}

export function registerWorkspaceCommand(
  pi: ExtensionAPI,
  openWorkspace: OpenWorkspace,
): void {
  pi.registerCommand("workspace", {
    description: "Browse sessions and accounts",
    handler: async (_args, ctx) => {
      await openWorkspace({ ctx });
    },
  });
}
