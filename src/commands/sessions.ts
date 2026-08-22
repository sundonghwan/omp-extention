import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@oh-my-pi/pi-coding-agent";
import {
  resolveStateDir,
  type StateDirResolution,
} from "../adoption/state-dir";
import type { AdoptionOutcome } from "../adoption/transaction";
import {
  verifiedOmpSessionPath,
  type WorkspaceSession,
} from "../catalog/types";
import type { OrcaClient } from "../orca/client";
import type { CapabilityRegistry } from "../runtime/capabilities";
import { OmpSessionSource } from "../sources/omp-session-source";
import { type SessionsAction, SessionsView } from "../ui/sessions-view";
import type { OpenWorkspace } from "./workspace";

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
  readonly standalone?: (
    session: WorkspaceSession,
    ctx: ExtensionCommandContext,
  ) => Promise<void> | void;
}
export interface SessionsAdoptionService {
  adopt(session: WorkspaceSession, stateDir: string): Promise<AdoptionOutcome>;
}

export interface SessionsAdoptHandlerDependencies {
  readonly service: SessionsAdoptionService;
  readonly orca?: Pick<OrcaClient, "closeTerminal" | "listTerminals">;
  readonly resolveStateDirectory?: (
    ctx: ExtensionCommandContext,
  ) => Promise<StateDirResolution>;
}

export interface SessionsOrcaHandoffService {
  prepare(
    session: WorkspaceSession,
    ctx: ExtensionCommandContext,
  ): Promise<{
    readonly requestPath: string;
    readonly resultPath: string;
    readonly recoveryCommand: string;
  }>;
}

export interface SessionsStandaloneHandoffService {
  prepare(
    session: WorkspaceSession,
    ctx: ExtensionCommandContext,
  ): Promise<{ readonly requestPath: string; readonly command: string }>;
}

export function createSessionsOrcaHandoffHandler(
  service: SessionsOrcaHandoffService,
): NonNullable<SessionsCommandHandlers["orca"]> {
  return async (session, ctx) => {
    try {
      await ctx.waitForIdle();
      const prepared = await service.prepare(session, ctx);
      const confirmed = await ctx.ui.confirm(
        "Hand off to Orca",
        `Manual recovery: ${prepared.recoveryCommand}\nResult: ${prepared.resultPath}`,
      );
      if (confirmed) ctx.shutdown();
    } catch {
      ctx.ui.notify("Session handoff could not be prepared", "error");
    }
  };
}

export function createSessionsStandaloneHandoffHandler(
  service: SessionsStandaloneHandoffService,
): NonNullable<SessionsCommandHandlers["standalone"]> {
  return async (session, ctx) => {
    try {
      await ctx.waitForIdle();
      const prepared = await service.prepare(session, ctx);
      const confirmed = await ctx.ui.confirm(
        "Hand off to standalone OMP",
        prepared.command,
      );
      if (confirmed) ctx.shutdown();
    } catch {
      ctx.ui.notify("Session handoff could not be prepared", "error");
    }
  };
}

export function createSessionsAdoptHandler(
  dependencies: SessionsAdoptHandlerDependencies,
): NonNullable<SessionsCommandHandlers["adopt"]> {
  return async (session, ctx) => {
    if (session.lifecycle === "working") {
      ctx.ui.notify("Working foreign sessions cannot be adopted", "error");
      return;
    }
    if (
      session.adoption.state !== "importable" ||
      session.nativeSessionId === undefined ||
      session.nativeSessionId.trim().length === 0 ||
      session.sourcePath === undefined ||
      session.sourcePath.trim().length === 0
    ) {
      ctx.ui.notify(
        "Selected session is not a validated foreign source",
        "error",
      );
      return;
    }

    const resolveDirectory =
      dependencies.resolveStateDirectory ??
      (async (commandContext: ExtensionCommandContext) =>
        resolveStateDir({
          env: {
            ...(process.env.OMP_WORKSPACE_STATE_DIR === undefined
              ? {}
              : {
                  OMP_WORKSPACE_STATE_DIR: process.env.OMP_WORKSPACE_STATE_DIR,
                }),
            ...(process.env.PI_CODING_AGENT_DIR === undefined
              ? {}
              : { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR }),
          },
          sessionDir: commandContext.sessionManager.getSessionDir(),
        }));
    const stateDirectory = await resolveDirectory(ctx);
    if (!stateDirectory.available) {
      ctx.ui.notify(stateDirectory.reason, "error");
      return;
    }

    const confirmed = await ctx.ui.confirm(
      "Adopt foreign session",
      [
        `Source: ${session.sessionFormat} / ${session.nativeSessionId}`,
        `Path: ${session.sourcePath}`,
        `Title: ${session.title}`,
        `CWD: ${session.cwd}`,
        "",
        "The imported OMP copy becomes the resumable source of truth. The foreign source remains read-only.",
      ].join("\n"),
    );
    if (!confirmed) return;

    if (session.orca?.live === true) {
      if (
        session.lifecycle !== "idle" ||
        session.orca.terminalHandle === undefined
      ) {
        ctx.ui.notify(
          "The linked foreign terminal is not safely idle",
          "error",
        );
        return;
      }
      if (dependencies.orca === undefined) {
        ctx.ui.notify("Orca terminal close is unavailable", "error");
        return;
      }
      const closeConfirmed = await ctx.ui.confirm(
        "Close linked terminal",
        `Close idle Orca terminal ${session.orca.terminalHandle} before adoption?`,
      );
      if (!closeConfirmed) return;

      await dependencies.orca.closeTerminal(session.orca.terminalHandle);
      const refreshed = await dependencies.orca.listTerminals();
      if (
        refreshed.terminals.some(
          (terminal) => terminal.handle === session.orca?.terminalHandle,
        )
      ) {
        ctx.ui.notify(
          "Linked Orca terminal is still present; adoption was not started",
          "error",
        );
        return;
      }
    }

    try {
      const adopted = await dependencies.service.adopt(
        session,
        stateDirectory.path,
      );
      await ctx.waitForIdle();
      const switched = await ctx.switchSession(adopted.ompSessionPath);
      if (!switched.cancelled) {
        ctx.ui.notify(`Adopted ${session.title}`, "info");
      }
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Foreign session adoption failed";
      ctx.ui.notify(message, "error");
    }
  };
}

export function registerSessionsCommand(
  pi: ExtensionAPI,
  openWorkspace: OpenWorkspace,
): void;
export function registerSessionsCommand(
  pi: ExtensionAPI,
  capabilities: CapabilityRegistry,
  source?: SessionListSource,
  handlers?: SessionsCommandHandlers,
): void;
export function registerSessionsCommand(
  pi: ExtensionAPI,
  openWorkspaceOrCapabilities: OpenWorkspace | CapabilityRegistry,
  source: SessionListSource = new OmpSessionSource(),
  handlers: SessionsCommandHandlers = {},
): void {
  if (typeof openWorkspaceOrCapabilities === "function") {
    pi.registerCommand("sessions", {
      description: "Open the Sessions tab in the workspace",
      handler: async (_args, ctx) => {
        await openWorkspaceOrCapabilities({ ctx, initialTab: "sessions" });
      },
    });
    return;
  }
  const capabilities = openWorkspaceOrCapabilities;
  pi.registerCommand("sessions", {
    description: "Browse and switch global OMP sessions",
    handler: async (_args, ctx) => {
      capabilities.inspectSessionCommand(
        ctx as unknown as Record<string, unknown>,
      );
      const capability = capabilities.require("sessions");
      if (!capability.available) {
        ctx.ui.notify(capability.reason, "error");
        return;
      }

      const sessions = await source.list();
      const action = await ctx.ui.custom<SessionsAction>(
        (tui, theme, _keybindings, done) =>
          new SessionsView(sessions, done, {
            requestRender: () => tui.requestRender(),
            getTerminalRows: () => tui.terminal.rows,
            currentSessionId: ctx.sessionManager.getSessionId(),
            theme,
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
      if (action.type === "standalone") {
        if (handlers.standalone === undefined) {
          ctx.ui.notify("Standalone session action is unavailable", "error");
          return;
        }
        await handlers.standalone(action.session, ctx);
        return;
      }

      const path = verifiedOmpSessionPath(action.session);
      if (path === undefined) {
        ctx.ui.notify("Selected session cannot be opened directly", "error");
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
