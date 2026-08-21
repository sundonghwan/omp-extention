import { describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  RegisteredCommand,
} from "@oh-my-pi/pi-coding-agent";
import extension from "../../src/index";
import type { WorkspaceSession } from "../../src/catalog/types";
import { registerSessionsCommand } from "../../src/commands/sessions";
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
    expect(notifications).toEqual([{ message: "Selected session has no path", type: "error" }]);
  });

  test("dispatches adopt and Orca actions through provided handlers", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const adopted: WorkspaceSession[] = [];
    const openedInOrca: WorkspaceSession[] = [];
    const handler = captureHandler(availableRegistry(), events, [selected], {
      adopt: session => {
        events.push("adopt");
        adopted.push(session);
      },
      orca: session => {
        events.push("orca");
        openedInOrca.push(session);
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

    expect(events).toEqual(["list", "custom", "adopt", "list", "custom", "orca"]);
    expect(adopted).toEqual([selected]);
    expect(openedInOrca).toEqual([selected]);
    expect(notifications).toEqual([]);
  });

  test("reports unavailable adopt and Orca actions instead of silently closing", async () => {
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

    expect(events).toEqual(["list", "custom", "list", "custom"]);
    expect(notifications).toEqual([
      { message: "Session adoption is unavailable", type: "error" },
      { message: "Orca session action is unavailable", type: "error" },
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
    } as unknown as ExtensionAPI;

    await extension(api);

    expect(registered).toContain("sessions");
  });
});
