import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@oh-my-pi/pi-coding-agent";
import type { WorkspaceSession } from "../catalog/types";
import type { CapabilityRegistry } from "../runtime/capabilities";
import { OmpSessionSource } from "../sources/omp-session-source";
import { type SessionsAction, SessionsView } from "../ui/sessions-view";

export interface SessionListSource {
  list(): Promise<WorkspaceSession[]>;
}

export interface SessionsCommandHandlers {
  readonly adopt?: (
    session: WorkspaceSession,
    ctx: ExtensionCommandContext,
  ) => Promise<void> | void;
  readonly orca?: (
    session: WorkspaceSession,
    ctx: ExtensionCommandContext,
  ) => Promise<void> | void;
}

export function registerSessionsCommand(
  pi: ExtensionAPI,
  capabilities: CapabilityRegistry,
  source: SessionListSource = new OmpSessionSource(),
  handlers: SessionsCommandHandlers = {},
): void {
  pi.registerCommand("sessions", {
    description: "Browse and switch global OMP sessions",
    handler: async (_args, ctx) => {
      capabilities.inspectRuntime(
        pi as unknown as Record<string, unknown>,
        ctx as unknown as Record<string, unknown>,
      );
      const capability = capabilities.require("sessions");
      if (!capability.available) {
        ctx.ui.notify(capability.reason, "error");
        return;
      }

      const sessions = await source.list();
      const action = await ctx.ui.custom<SessionsAction>((tui, _theme, _keybindings, done) =>
        new SessionsView(sessions, done, {
          requestRender: () => tui.requestRender(),
          getTerminalRows: () => tui.terminal.rows,
        }),
      );
      if (action.type === "cancel") {
        return;
      }
      if (action.type === "adopt") {
        if (handlers.adopt === undefined) {
          ctx.ui.notify("Session adoption is unavailable", "error");
          return;
        }
        await handlers.adopt(action.session, ctx);
        return;
      }
      if (action.type === "orca") {
        if (handlers.orca === undefined) {
          ctx.ui.notify("Orca session action is unavailable", "error");
          return;
        }
        await handlers.orca(action.session, ctx);
        return;
      }

      const path = action.session.sessionPath;
      if (path === undefined || path.trim().length === 0) {
        ctx.ui.notify("Selected session has no path", "error");
        return;
      }

      await ctx.waitForIdle();
      const result = await ctx.switchSession(path);
      if (!result.cancelled) {
        ctx.ui.notify(`Switched to ${action.session.title}`, "info");
      }
    },
  });
}
