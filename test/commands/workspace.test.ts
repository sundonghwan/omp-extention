import { describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  RegisteredCommand,
} from "@oh-my-pi/pi-coding-agent";
import type { WorkspaceSession } from "../../src/catalog/types";
import { registerAccountCommand } from "../../src/commands/account";
import { registerSessionsCommand } from "../../src/commands/sessions";
import {
  createOpenWorkspace,
  type OpenWorkspace,
  registerWorkspaceCommand,
} from "../../src/commands/workspace";
import { CapabilityRegistry } from "../../src/runtime/capabilities";
import type { WorkspaceOverlayAction } from "../../src/ui/workspace-overlay";

function row(overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    key: "omp:session-1",
    catalogSource: "omp",
    sessionFormat: "omp",
    ownerAgent: "omp",
    nativeSessionId: "session-1",
    ompSessionId: "session-1",
    sessionPath: "/omp/session-1.jsonl",
    title: "Runtime",
    cwd: "/work/runtime",
    lifecycle: "complete",
    adoption: { state: "native" },
    ...overrides,
  };
}

function sessionsRegistry(): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.recordStatic({
    sessions: { available: true },
    accounts: { available: false, reason: "Accounts unavailable in this test" },
  });
  return registry;
}

function context(
  action: WorkspaceOverlayAction,
  notifications: string[] = [],
): ExtensionCommandContext {
  return {
    ui: {
      custom: async () => action,
      notify: (message: string) => notifications.push(message),
    },
    waitForIdle: async () => undefined,
    switchSession: async () => ({ cancelled: false }),
    shutdown: () => undefined,
    sessionManager: {
      getSessionId: () => "session-1",
      getBranch: () => [],
    },
  } as unknown as ExtensionCommandContext;
}

describe("workspace commands", () => {
  test("/workspace uses the default Sessions tab while aliases request their shared initial tabs", async () => {
    const commands = new Map<string, RegisteredCommand["handler"]>();
    const api = {
      registerCommand(name: string, command: RegisteredCommand) {
        commands.set(name, command.handler);
      },
    } as unknown as ExtensionAPI;
    const opened: Array<"sessions" | "accounts" | undefined> = [];
    const openWorkspace: OpenWorkspace = async (options) => {
      opened.push(options.initialTab);
    };

    registerWorkspaceCommand(api, openWorkspace);
    registerSessionsCommand(api, openWorkspace);
    registerAccountCommand(api, openWorkspace);
    const ctx = context({ type: "cancel" });
    await commands.get("workspace")?.("", ctx);
    await commands.get("sessions")?.("", ctx);
    await commands.get("account")?.("", ctx);

    expect(opened).toEqual([undefined, "sessions", "accounts"]);
  });

  test("dispatches an exact fresh live handle directly to Orca once", async () => {
    const live = row({
      key: "foreign-live",
      catalogSource: "foreign-store",
      sessionFormat: "codex",
      nativeSessionId: "native-1",
      adoption: { state: "importable", adapterId: "codex" },
      orca: {
        worktreeId: "worktree",
        worktreePath: "/work/runtime",
        terminalHandle: "fresh-handle",
        live: true,
      },
    });
    const switched: string[] = [];
    let handoffs = 0;
    const openWorkspace = createOpenWorkspace({} as ExtensionAPI, {
      capabilities: sessionsRegistry(),
      catalog: { scan: async () => ({ sessions: [live], warnings: [] }) },
      orca: {
        switchTerminal: async (handle) => {
          switched.push(handle);
        },
      },
      sessionHandlers: {
        orca: async () => {
          handoffs += 1;
        },
      },
    });

    await openWorkspace({
      ctx: context({
        type: "session",
        action: { type: "orca", session: live },
      }),
      initialTab: "sessions",
    });

    expect(switched).toEqual(["fresh-handle"]);
    expect(handoffs).toBe(0);
  });

  test("dispatches an adopted OMP row without a live handle to quiesced handoff", async () => {
    const adopted = row({
      adoption: {
        state: "adopted",
        ompSessionId: "session-1",
        sourceFormat: "codex",
      },
    });
    const handoffs: WorkspaceSession[] = [];
    const openWorkspace = createOpenWorkspace({} as ExtensionAPI, {
      capabilities: sessionsRegistry(),
      catalog: { scan: async () => ({ sessions: [adopted], warnings: [] }) },
      orca: { switchTerminal: async () => undefined },
      sessionHandlers: {
        orca: async (session) => {
          handoffs.push(session);
        },
      },
    });

    const ctx = context({
      type: "session",
      action: { type: "orca", session: adopted },
    });
    await openWorkspace({ ctx, initialTab: "sessions" });

    expect(handoffs).toEqual([adopted]);
  });

  test("rejects unresolved adopted O and S actions before any handoff handler", async () => {
    const unresolved = {
      ...row({
        adoption: {
          state: "adopted",
          ompSessionId: "session-1",
          sourceFormat: "codex",
        },
      }),
    };
    Reflect.deleteProperty(unresolved, "sessionPath");
    const handlers: string[] = [];
    const notifications: string[] = [];
    const openWorkspace = createOpenWorkspace({} as ExtensionAPI, {
      capabilities: sessionsRegistry(),
      catalog: { scan: async () => ({ sessions: [unresolved], warnings: [] }) },
      orca: { switchTerminal: async () => undefined },
      sessionHandlers: {
        orca: async () => {
          handlers.push("orca");
        },
        standalone: async () => {
          handlers.push("standalone");
        },
      },
    });

    await openWorkspace({
      ctx: context(
        { type: "session", action: { type: "orca", session: unresolved } },
        notifications,
      ),
      initialTab: "sessions",
    });
    await openWorkspace({
      ctx: context(
        {
          type: "session",
          action: { type: "standalone", session: unresolved },
        },
        notifications,
      ),
      initialTab: "sessions",
    });

    expect(handlers).toEqual([]);
    expect(notifications).toEqual([
      "OMP source unavailable: selected session path is unverified",
      "OMP source unavailable: selected session path is unverified",
    ]);
  });

  test("never guesses an Orca action for an unsupported row without a unique handle", async () => {
    const unsupported = row({
      key: "orca-runtime:worktree:pane",
      catalogSource: "orca",
      adoption: {
        state: "unsupported",
        code: "native_id_missing",
        reason: "No stable native transcript ID",
      },
      orca: {
        worktreeId: "worktree",
        worktreePath: "/work/runtime",
        live: false,
      },
    });
    let switches = 0;
    let handoffs = 0;
    const notifications: string[] = [];
    const openWorkspace = createOpenWorkspace({} as ExtensionAPI, {
      capabilities: sessionsRegistry(),
      catalog: {
        scan: async () => ({ sessions: [unsupported], warnings: [] }),
      },
      orca: {
        switchTerminal: async () => {
          switches += 1;
        },
      },
      sessionHandlers: {
        orca: async () => {
          handoffs += 1;
        },
      },
    });

    await openWorkspace({
      ctx: context(
        { type: "session", action: { type: "orca", session: unsupported } },
        notifications,
      ),
      initialTab: "sessions",
    });

    expect(switches).toBe(0);
    expect(handoffs).toBe(0);
    expect(notifications).toEqual([
      "native_id_missing: No stable native transcript ID",
    ]);
  });

  test("workspace open dispatch rejects a foreign source path before switchSession", async () => {
    const foreign = row({
      key: "foreign",
      catalogSource: "foreign-store",
      sessionFormat: "codex",
      sourcePath: "/foreign/native.jsonl",
      sessionPath: "/foreign/native.jsonl",
      adoption: { state: "importable", adapterId: "codex" },
    });
    const notifications: string[] = [];
    let switchCalls = 0;
    const ctx = context(
      { type: "session", action: { type: "open", session: foreign } },
      notifications,
    ) as unknown as {
      switchSession: ExtensionCommandContext["switchSession"];
    };
    ctx.switchSession = async () => {
      switchCalls += 1;
      return { cancelled: false };
    };
    const openWorkspace = createOpenWorkspace({} as ExtensionAPI, {
      capabilities: sessionsRegistry(),
      catalog: { scan: async () => ({ sessions: [foreign], warnings: [] }) },
      orca: { switchTerminal: async () => undefined },
    });

    await openWorkspace({
      ctx: ctx as unknown as ExtensionCommandContext,
      initialTab: "sessions",
    });

    expect(switchCalls).toBe(0);
    expect(notifications).toEqual([
      "Selected session cannot be opened directly",
    ]);
  });
  test("retrieves byte-exact scanned recovery values from narrow workspace actions", async () => {
    const recoveryCommand = "omp --resume 0198cf0e-9d66-7000-8000-000000000001";
    const resultPath =
      "/very/long/state/directory/handoffs/11111111-1111-4111-8111-111111111111.request.json.result";
    const inserted: string[] = [];
    const renders: string[][] = [];
    let scans = 0;
    const openWorkspace = createOpenWorkspace({} as ExtensionAPI, {
      capabilities: sessionsRegistry(),
      catalog: {
        scan: async () => {
          scans += 1;
          return {
            sessions: [],
            warnings: [
              {
                source: "handoff:nonce",
                reason: "Handoff target_not_ready",
                recoveryCommand,
                resultPath,
              },
            ],
          };
        },
      },
      orca: { switchTerminal: async () => undefined },
    });

    for (const key of ["C", "P"]) {
      const ctx = {
        ui: {
          custom: async (
            factory: (
              tui: {
                requestRender: () => void;
                terminal: { rows: number };
              },
              theme: unknown,
              keybindings: unknown,
              done: (action: WorkspaceOverlayAction) => void,
            ) =>
              | {
                  render(width: number): readonly string[];
                  handleInput(data: string): void;
                }
              | Promise<{
                  render(width: number): readonly string[];
                  handleInput(data: string): void;
                }>,
          ) => {
            let selected: WorkspaceOverlayAction | undefined;
            const component = await factory(
              { requestRender: () => undefined, terminal: { rows: 24 } },
              undefined,
              undefined,
              (action) => {
                selected = action;
              },
            );
            renders.push([...component.render(24)]);
            component.handleInput(key);
            return selected ?? { type: "cancel" };
          },
          setEditorText: (text: string) => inserted.push(text),
        },
        waitForIdle: async () => undefined,
        switchSession: async () => ({ cancelled: false }),
        shutdown: () => undefined,
        sessionManager: {
          getSessionId: () => "session-1",
          getBranch: () => [],
        },
      } as unknown as ExtensionCommandContext;

      await openWorkspace({ ctx });
    }

    expect(scans).toBe(2);
    for (const rendered of renders) {
      expect(rendered).toContain("Recovery 1/1");
      expect(rendered).toContain("C: command  P: path");
      expect(rendered.join("\n")).not.toContain(recoveryCommand);
      expect(rendered.join("\n")).not.toContain(resultPath);
    }
    expect(inserted).toEqual([recoveryCommand, resultPath]);
  });

  test("passes current session identity and theme into grouped Sessions rendering", async () => {
    let rendered = "";
    const openWorkspace = createOpenWorkspace({} as ExtensionAPI, {
      capabilities: sessionsRegistry(),
      catalog: {
        scan: async () => ({ sessions: [row()], warnings: [] }),
      },
      orca: { switchTerminal: async () => undefined },
    });
    const ctx = {
      ui: {
        custom: async (
          factory: (
            tui: {
              requestRender: () => void;
              terminal: { rows: number };
            },
            theme: unknown,
            keybindings: unknown,
            done: (action: WorkspaceOverlayAction) => void,
          ) => {
            render(width: number): readonly string[];
          },
        ) => {
          const component = factory(
            { requestRender: () => undefined, terminal: { rows: 24 } },
            {
              fg: (_role: string, text: string) =>
                `\u001b[36m${text}\u001b[39m`,
              bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
            },
            undefined,
            () => undefined,
          );
          rendered = component.render(100).join("\n");
          return { type: "cancel" } satisfies WorkspaceOverlayAction;
        },
      },
      waitForIdle: async () => undefined,
      switchSession: async () => ({ cancelled: false }),
      shutdown: () => undefined,
      sessionManager: {
        getSessionId: () => "session-1",
        getBranch: () => [],
      },
    } as unknown as ExtensionCommandContext;

    await openWorkspace({ ctx });

    expect(rendered).toContain("●");
    expect(rendered).toContain("\u001b[1m");
  });
});
