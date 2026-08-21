import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from "@oh-my-pi/pi-coding-agent";
import extension from "../../src/index";
import type { WorkspaceSession } from "../../src/catalog/types";
import { registerAccountLifecycle } from "../../src/commands/account";
import {
  createSessionsAdoptHandler,
  createSessionsOrcaHandoffHandler,
  createSessionsStandaloneHandoffHandler,
  registerSessionsCommand,
} from "../../src/commands/sessions";
import { CapabilityRegistry } from "../../src/runtime/capabilities";
import type { SessionsAction } from "../../src/ui/sessions-view";

const selected: WorkspaceSession = {
  key: "omp:session-1",
  catalogSource: "omp",
  sessionFormat: "omp",
  ownerAgent: "omp",
  nativeSessionId: "session-1",
  ompSessionId: "session-1",
  sessionPath: "/tmp/s1.jsonl",
  title: "Runtime",
  cwd: "/work/korail",
  updatedAt: 1_000,
  lifecycle: "complete",
  adoption: { state: "native" },
};

function availableRegistry(): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.recordStatic({
    sessions: { available: true },
    accounts: { available: false, reason: "not needed" },
  });
  return registry;
}

function captureHandler(
  registry: CapabilityRegistry,
  events: string[],
  sessions: readonly WorkspaceSession[] = [selected],
  handlers: {
    adopt?: (
      session: WorkspaceSession,
      ctx: ExtensionCommandContext,
    ) => Promise<void> | void;
    orca?: (
      session: WorkspaceSession,
      ctx: ExtensionCommandContext,
    ) => Promise<void> | void;
    standalone?: (
      session: WorkspaceSession,
      ctx: ExtensionCommandContext,
    ) => Promise<void> | void;
  } = {},
): RegisteredCommand["handler"] {
  let handler: RegisteredCommand["handler"] | undefined;
  const api = {
    registerCommand: (name: string, options: { handler: RegisteredCommand["handler"] }) => {
      expect(name).toBe("sessions");
      handler = options.handler;
    },
  } as unknown as ExtensionAPI;
  registerSessionsCommand(
    api,
    registry,
    {
      list: async () => {
        events.push("list");
        return [...sessions];
      },
    },
    handlers,
  );
  if (!handler) {
    throw new Error("sessions command was not registered");
  }
  return handler;
}

function commandContext(
  action: SessionsAction,
  events: string[],
  notifications: Array<{ message: string; type: string | undefined }>,
  cancelled = false,
): ExtensionCommandContext {
  return {
    ui: {
      custom: async () => {
        events.push("custom");
        return action;
      },
      notify: (message: string, type?: "info" | "warning" | "error") => {
        notifications.push({ message, type });
      },
    },
    waitForIdle: async () => {
      events.push("idle");
    },
    switchSession: async (path: string) => {
      events.push(`switch:${path}`);
      return { cancelled };
    },
    shutdown: () => undefined,
  } as unknown as ExtensionCommandContext;
}

describe("/sessions command", () => {
  test("gates listing on the sessions capability and shows its exact reason", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureHandler(new CapabilityRegistry(), events);

    await handler("", commandContext({ type: "cancel" }, events, notifications));

    expect(events).toEqual([]);
    expect(notifications).toEqual([
      {
        message: "Static session capabilities have not been inspected",
        type: "error",
      },
    ]);
  });

  test("checks runtime session capabilities before listing", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureHandler(availableRegistry(), events);
    const ctx = commandContext({ type: "cancel" }, events, notifications) as unknown as Record<
      string,
      unknown
    >;
    delete ctx.shutdown;

    await handler("", ctx as unknown as ExtensionCommandContext);

    expect(events).toEqual([]);
    expect(notifications).toEqual([
      {
        message: "Missing runtime capability methods: shutdown",
        type: "error",
      },
    ]);
  });

  test("plain session lifecycle inspection cannot poison command-only sessions capabilities", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const registry = availableRegistry();
    registry.recordStatic({
      sessions: { available: true },
      accounts: { available: true },
    });
    let sessionStart:
      | ((event: unknown, ctx: ExtensionContext) => Promise<void> | void)
      | undefined;
    const lifecycleApi = {
      appendEntry: () => undefined,
      on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) => {
        if (event === "session_start") sessionStart = handler;
      },
    } as unknown as ExtensionAPI;
    registerAccountLifecycle(lifecycleApi, registry);
    if (sessionStart === undefined) throw new Error("session_start handler was not registered");

    await sessionStart({}, {
      modelRegistry: {
        authStorage: {
          getCredentialOrigin: () => ({ kind: "oauth" }),
          listOAuthAccounts: () => [],
          pinSessionOAuthAccount: () => true,
          releaseSessionCredentialForReselection: () => true,
        },
      },
      sessionManager: {
        getBranch: () => [],
        getSessionId: () => "session-lifecycle",
      },
      ui: { notify: () => undefined },
    } as unknown as ExtensionContext);

    const handler = captureHandler(registry, events);
    await handler("", commandContext({ type: "cancel" }, events, notifications));

    expect(events).toEqual(["list", "custom"]);
    expect(notifications).toEqual([]);
    expect(registry.require("sessions")).toEqual({ available: true });
  });

  test("waits for idle then switches the selected exact session path once", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureHandler(availableRegistry(), events);

    await handler(
      "",
      commandContext({ type: "open", session: selected }, events, notifications),
    );

    expect(events).toEqual(["list", "custom", "idle", "switch:/tmp/s1.jsonl"]);
    expect(events.filter(event => event.startsWith("switch:"))).toHaveLength(1);
    expect(notifications).toEqual([{ message: "Switched to Runtime", type: "info" }]);
  });

  test("does not report switch success when the switch is cancelled", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureHandler(availableRegistry(), events);

    await handler(
      "",
      commandContext({ type: "open", session: selected }, events, notifications, true),
    );

    expect(events).toEqual(["list", "custom", "idle", "switch:/tmp/s1.jsonl"]);
    expect(notifications).toEqual([]);
  });

  test("rejects an open action without a valid session path", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureHandler(availableRegistry(), events, [
      { ...selected, sessionPath: undefined } as unknown as WorkspaceSession,
    ]);
    const withoutPath = { ...selected, sessionPath: undefined } as unknown as WorkspaceSession;

    await handler(
      "",
      commandContext({ type: "open", session: withoutPath }, events, notifications),
    );

    expect(events).toEqual(["list", "custom"]);
    expect(notifications).toEqual([
      { message: "Selected session cannot be opened directly", type: "error" },
    ]);
  });

  test("dispatches adopt, Orca, and standalone actions through provided handlers", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const adopted: WorkspaceSession[] = [];
    const openedInOrca: WorkspaceSession[] = [];
    const openedStandalone: WorkspaceSession[] = [];
    const handler = captureHandler(availableRegistry(), events, [selected], {
      adopt: session => {
        events.push("adopt");
        adopted.push(session);
      },
      orca: session => {
        events.push("orca");
        openedInOrca.push(session);
      },
      standalone: session => {
        events.push("standalone");
        openedStandalone.push(session);
      },
    });

    await handler(
      "",
      commandContext({ type: "adopt", session: selected }, events, notifications),
    );
    await handler(
      "",
      commandContext({ type: "orca", session: selected }, events, notifications),
    );
    await handler(
      "",
      commandContext({ type: "standalone", session: selected }, events, notifications),
    );

    expect(events).toEqual([
      "list",
      "custom",
      "adopt",
      "list",
      "custom",
      "orca",
      "list",
      "custom",
      "standalone",
    ]);
    expect(adopted).toEqual([selected]);
    expect(openedInOrca).toEqual([selected]);
    expect(openedStandalone).toEqual([selected]);
    expect(notifications).toEqual([]);
  });

  test("reports unavailable handoff actions instead of silently closing", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureHandler(availableRegistry(), events);

    await handler(
      "",
      commandContext({ type: "adopt", session: selected }, events, notifications),
    );
    await handler(
      "",
      commandContext({ type: "orca", session: selected }, events, notifications),
    );
    await handler(
      "",
      commandContext({ type: "standalone", session: selected }, events, notifications),
    );

    expect(events).toEqual(["list", "custom", "list", "custom", "list", "custom"]);
    expect(notifications).toEqual([
      { message: "Session adoption is unavailable", type: "error" },
      { message: "Orca session action is unavailable", type: "error" },
      { message: "Standalone session action is unavailable", type: "error" },
    ]);
  });

  test("Orca handoff confirms exact recovery command and result path before source shutdown", async () => {
    const events: string[] = [];
    const recoveryCommand = "omp --resume 0198cf0e-9d66-7000-8000-000000000001";
    const resultPath = "/safe/handoffs/request.json.result";
    const handler = createSessionsOrcaHandoffHandler({
      prepare: async () => {
        events.push("prepare:spawned");
        return {
          requestPath: "/safe/handoffs/request.json",
          resultPath,
          recoveryCommand,
        };
      },
    });
    const context = {
      waitForIdle: async () => {
        events.push("idle");
      },
      shutdown: () => {
        events.push("shutdown");
      },
      ui: {
        confirm: async (title: string, body: string) => {
          events.push(`confirm:${title}:${body}`);
          return true;
        },
        notify: () => {
          events.push("notify");
        },
      },
    } as unknown as ExtensionCommandContext;

    await handler(selected, context);

    expect(events).toEqual([
      "idle",
      "prepare:spawned",
      `confirm:Hand off to Orca:Manual recovery: ${recoveryCommand}\nResult: ${resultPath}`,
      "shutdown",
    ]);
  });

  test("cancelling the Orca recovery confirmation preserves the source process", async () => {
    const events: string[] = [];
    const handler = createSessionsOrcaHandoffHandler({
      prepare: async () => ({
        requestPath: "/safe/handoffs/request.json",
        resultPath: "/safe/handoffs/request.json.result",
        recoveryCommand: "omp --resume 0198cf0e-9d66-7000-8000-000000000001",
      }),
    });
    const context = {
      waitForIdle: async () => {
        events.push("idle");
      },
      shutdown: () => {
        events.push("shutdown");
      },
      ui: {
        confirm: async () => {
          events.push("confirm");
          return false;
        },
        notify: () => {
          events.push("notify");
        },
      },
    } as unknown as ExtensionCommandContext;

    await handler(selected, context);

    expect(events).toEqual(["idle", "confirm"]);
  });

  test("Orca handoff preparation failure leaves the source running", async () => {
    const events: string[] = [];
    const handler = createSessionsOrcaHandoffHandler({
      prepare: async () => {
        throw new Error("raw private path");
      },
    });
    const context = {
      waitForIdle: async () => {
        events.push("idle");
      },
      shutdown: () => {
        events.push("shutdown");
      },
      ui: {
        notify: (message: string) => {
          events.push(`notify:${message}`);
        },
      },
    } as unknown as ExtensionCommandContext;

    await handler(selected, context);

    expect(events).toEqual(["idle", "notify:Session handoff could not be prepared"]);
    expect(events.join(" ")).not.toContain("raw private path");
  });

  test("standalone handoff shows the exact wrapper command and shuts down only after confirmation", async () => {
    const events: string[] = [];
    const command = "omp-workspace-handoff --mode standalone --request '/safe/request.json'";
    const handler = createSessionsStandaloneHandoffHandler({
      prepare: async () => {
        events.push("prepare");
        return { requestPath: "/safe/request.json", command };
      },
    });
    const context = {
      waitForIdle: async () => {
        events.push("idle");
      },
      shutdown: () => {
        events.push("shutdown");
      },
      ui: {
        confirm: async (title: string, body: string) => {
          events.push(`confirm:${title}:${body}`);
          return true;
        },
        notify: () => {
          events.push("notify");
        },
      },
    } as unknown as ExtensionCommandContext;

    await handler(selected, context);

    expect(events).toEqual([
      "idle",
      "prepare",
      `confirm:Hand off to standalone OMP:${command}`,
      "shutdown",
    ]);
  });

  test("the extension entrypoint registers /sessions", async () => {
    const registered: string[] = [];
    class SessionManagerShape {
      static listAll() {}
      static open() {}
      persistCopy() {}
      dropSession() {}
    }
    const api = {
      pi: { SessionManager: SessionManagerShape },
      registerCommand: (name: string) => registered.push(name),
      on: () => undefined,
    } as unknown as ExtensionAPI;

    await extension(api);

    expect(registered).toContain("sessions");
  });
  test("the adoption handler confirms identity, closes a linked idle terminal, adopts, and switches exact path", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const confirmations: Array<{ title: string; message: string }> = [];
    let terminalPresent = true;
    const foreign: WorkspaceSession = {
      key: "foreign:codex-1",
      catalogSource: "foreign-store",
      sessionFormat: "codex",
      ownerAgent: "codex",
      nativeSessionId: "codex-1",
      sourcePath: "/foreign/codex-1.jsonl",
      title: "Foreign session",
      cwd: "/work/korail",
      updatedAt: 1_000,
      lifecycle: "idle",
      adoption: { state: "importable", adapterId: "codex" },
      orca: {
        worktreeId: "worktree-1",
        worktreePath: "/work/korail",
        terminalHandle: "term-1",
        live: true,
      },
    };
    const handler = createSessionsAdoptHandler({
      service: {
        adopt: async (session, stateDir) => {
          events.push(`adopt:${session.nativeSessionId}:${stateDir}`);
          return {
            ompSessionId: "omp-adopted",
            ompSessionPath: "/omp/omp-adopted.jsonl",
            recovered: false,
          };
        },
      },
      orca: {
        closeTerminal: async handle => {
          events.push(`close:${handle}`);
          terminalPresent = false;
        },
        listTerminals: async () => {
          events.push("terminals");
          return {
            terminals: terminalPresent
              ? [
                  {
                    handle: "term-1",
                    worktreeId: "worktree-1",
                    worktreePath: "/work/korail",
                    tabId: "tab",
                    leafId: "leaf",
                  },
                ]
              : [],
          };
        },
      },
      resolveStateDirectory: async () => ({
        available: true,
        path: "/state",
        source: "OMP_WORKSPACE_STATE_DIR",
      }),
    });
    const ctx = commandContext({ type: "cancel" }, events, notifications) as unknown as {
      ui: ExtensionCommandContext["ui"];
      waitForIdle: ExtensionCommandContext["waitForIdle"];
      switchSession: ExtensionCommandContext["switchSession"];
    };
    ctx.ui.confirm = async (title, message) => {
      confirmations.push({ title, message });
      return true;
    };

    await handler(foreign, ctx as unknown as ExtensionCommandContext);

    expect(confirmations).toHaveLength(2);
    expect(confirmations[0]?.message).toContain("codex-1");
    expect(confirmations[0]?.message).toContain("Foreign session");
    expect(confirmations[0]?.message).toContain("/work/korail");
    expect(events).toEqual([
      "close:term-1",
      "terminals",
      "adopt:codex-1:/state",
      "idle",
      "switch:/omp/omp-adopted.jsonl",
    ]);
    expect(notifications).toEqual([
      { message: "Adopted Foreign session", type: "info" },
    ]);
  });

  test("the adoption handler rejects a working source before confirmation", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    let confirmations = 0;
    const handler = createSessionsAdoptHandler({
      service: {
        adopt: async () => {
          events.push("adopt");
          return {
            ompSessionId: "unused",
            ompSessionPath: "/unused",
            recovered: false,
          };
        },
      },
      resolveStateDirectory: async () => ({
        available: true,
        path: "/state",
        source: "OMP_WORKSPACE_STATE_DIR",
      }),
    });
    const ctx = commandContext({ type: "cancel" }, events, notifications);
    ctx.ui.confirm = async () => {
      confirmations += 1;
      return true;
    };

    await handler(
      {
        ...selected,
        catalogSource: "foreign-store",
        sessionFormat: "codex",
        lifecycle: "working",
        adoption: { state: "importable", adapterId: "codex" },
      },
      ctx,
    );

    expect(confirmations).toBe(0);
    expect(events).toEqual([]);
    expect(notifications).toEqual([
      { message: "Working foreign sessions cannot be adopted", type: "error" },
    ]);
  });

  test("never opens a foreign JSONL path or changes its checksum", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-sessions-open-guard-"));
    const path = join(root, "codex.jsonl");
    const transcript = `${JSON.stringify({ type: "session_meta", payload: { id: "native-1" } })}\n`;
    try {
      await writeFile(path, transcript, { mode: 0o600 });
      const before = createHash("sha256").update(await readFile(path)).digest("hex");
      const foreign: WorkspaceSession = {
        ...selected,
        key: "foreign",
        catalogSource: "foreign-store",
        sessionFormat: "codex",
        sourcePath: path,
        sessionPath: path,
        adoption: { state: "importable", adapterId: "codex" },
      };
      const events: string[] = [];
      const notifications: Array<{ message: string; type: string | undefined }> = [];
      const handler = captureHandler(availableRegistry(), events, [foreign]);

      await handler(
        "",
        commandContext({ type: "open", session: foreign }, events, notifications),
      );

      expect(events).toEqual(["list", "custom"]);
      expect(notifications).toEqual([
        { message: "Selected session cannot be opened directly", type: "error" },
      ]);
      expect(
        createHash("sha256").update(await readFile(path)).digest("hex"),
      ).toBe(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
