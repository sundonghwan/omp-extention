import { describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from "@oh-my-pi/pi-coding-agent";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import {
  ACCOUNT_PREFERENCE_ENTRY_TYPE,
  type AccountPreference,
} from "../../src/accounts/preference-state";
import type { AuthStoragePort } from "../../src/accounts/safe-account-service";
import {
  registerAccountCommand,
  registerAccountLifecycle,
} from "../../src/commands/account";
import { CapabilityRegistry } from "../../src/runtime/capabilities";
import type { AccountsAction } from "../../src/ui/accounts-view";

function availableRegistry(): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.recordStatic({
    sessions: { available: false, reason: "not needed" },
    accounts: { available: true },
  });
  return registry;
}

function authStorage(events: string[], pinSucceeds = true): AuthStoragePort {
  return {
    getCredentialOrigin: () => ({ kind: "oauth" }),
    listOAuthAccounts: () => [
      {
        position: 0,
        credentialId: 31,
        email: "one@example.com",
        accountId: "account-one",
        active: true,
      },
      {
        position: 1,
        credentialId: 32,
        email: "two@example.com",
        accountId: "account-two",
        active: false,
      },
    ],
    pinSessionOAuthAccount: (_provider, _sessionId, credentialId) => {
      events.push(`route:pin:${credentialId}`);
      return pinSucceeds;
    },
    releaseSessionCredentialForReselection: () => {
      events.push("route:auto");
      return true;
    },
  };
}

function captureCommand(
  registry: CapabilityRegistry,
  events: string[],
  appended: AccountPreference[],
): RegisteredCommand["handler"] {
  let handler: RegisteredCommand["handler"] | undefined;
  const api = {
    registerCommand(name: string, options: { handler: RegisteredCommand["handler"] }) {
      expect(name).toBe("account");
      handler = options.handler;
    },
    appendEntry(customType: string, data: AccountPreference) {
      events.push(`append:${data.mode}`);
      expect(customType).toBe(ACCOUNT_PREFERENCE_ENTRY_TYPE);
      appended.push(data);
    },
  } as unknown as ExtensionAPI;
  registerAccountCommand(api, registry);
  if (!handler) throw new Error("account command was not registered");
  return handler;
}

function commandContext(
  action: AccountsAction,
  auth: AuthStoragePort,
  events: string[],
  notifications: Array<{ message: string; type: string | undefined }>,
  branch: unknown[] = [],
): ExtensionCommandContext {
  return {
    model: { provider: "openai-codex" },
    modelRegistry: { authStorage: auth },
    sessionManager: {
      getSessionId: () => "session-1",
      getBranch: () => branch,
    },
    ui: {
      custom: async () => {
        events.push("view");
        return action;
      },
      notify(message: string, type?: "info" | "warning" | "error") {
        events.push(`notify:${type ?? "none"}`);
        notifications.push({ message, type });
      },
    },
  } as unknown as ExtensionCommandContext;
}

describe("/account command", () => {
  test("gates the command before reading AuthStorage", async () => {
    const events: string[] = [];
    const appended: AccountPreference[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureCommand(new CapabilityRegistry(), events, appended);
    let authReads = 0;
    const ctx = commandContext({ type: "cancel" }, authStorage(events), events, notifications);
    Object.defineProperty(ctx, "modelRegistry", {
      get() {
        authReads += 1;
        return { authStorage: authStorage(events) };
      },
    });

    await handler("", ctx);

    expect(authReads).toBe(0);
    expect(events).toEqual(["notify:error"]);
    expect(notifications).toEqual([
      {
        message: "Static account capabilities have not been inspected",
        type: "error",
      },
    ]);
  });

  test("routes Auto before appending and only then reports success", async () => {
    const events: string[] = [];
    const appended: AccountPreference[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureCommand(availableRegistry(), events, appended);

    await handler(
      "",
      commandContext({ type: "auto" }, authStorage(events), events, notifications),
    );

    expect(events).toEqual(["view", "route:auto", "append:auto", "notify:info"]);
    expect(appended).toEqual([{ provider: "openai-codex", mode: "auto" }]);
    expect(notifications).toEqual([
      { message: "openai-codex account preference set to Auto", type: "info" },
    ]);
  });

  test("routes Preferred before appending its safe ref", async () => {
    const events: string[] = [];
    const appended: AccountPreference[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const auth = authStorage(events);
    const hash = credentialPinHash("openai-codex", {
      accountId: "account-two",
      email: "two@example.com",
    });
    if (hash === undefined) throw new Error("test account must be hashable");
    const accountRef = `pin-v1:${hash}` as const;
    const handler = captureCommand(availableRegistry(), events, appended);

    await handler(
      "",
      commandContext(
        { type: "preferred", accountRef },
        auth,
        events,
        notifications,
      ),
    );

    expect(events).toEqual(["view", "route:pin:32", "append:preferred", "notify:info"]);
    expect(appended).toEqual([
      { provider: "openai-codex", mode: "preferred", accountRef },
    ]);
    expect(JSON.stringify(appended)).not.toContain("two@example.com");
  });

  test("does not append or report success when routing fails", async () => {
    const events: string[] = [];
    const appended: AccountPreference[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    const handler = captureCommand(availableRegistry(), events, appended);
    const hash = credentialPinHash("openai-codex", {
      accountId: "account-one",
      email: "one@example.com",
    });
    if (hash === undefined) throw new Error("test account must be hashable");

    await handler(
      "",
      commandContext(
        { type: "preferred", accountRef: `pin-v1:${hash}` },
        authStorage(events, false),
        events,
        notifications,
      ),
    );

    expect(events).toEqual(["view", "route:pin:31", "notify:error"]);
    expect(appended).toEqual([]);
    expect(notifications).toEqual([
      { message: "Could not change the openai-codex account preference", type: "error" },
    ]);
  });
});

describe("account preference lifecycle", () => {
  test("registers every restore event and applies the last branch preference", async () => {
    const events: string[] = [];
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void>();
    const api = {
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
        handlers.set(name, handler);
      },
      appendEntry: () => events.push("append"),
    } as unknown as ExtensionAPI;
    registerAccountLifecycle(api, availableRegistry());
    expect([...handlers.keys()]).toEqual([
      "session_start",
      "session_switch",
      "session_branch",
      "session_tree",
    ]);
    const hash = credentialPinHash("openai-codex", {
      accountId: "account-two",
      email: "two@example.com",
    });
    if (hash === undefined) throw new Error("test account must be hashable");

    const branch = [
      {
        type: "custom",
        customType: ACCOUNT_PREFERENCE_ENTRY_TYPE,
        data: { provider: "openai-codex", mode: "auto" },
      },
      {
        type: "custom",
        customType: ACCOUNT_PREFERENCE_ENTRY_TYPE,
        data: {
          provider: "openai-codex",
          mode: "preferred",
          accountRef: `pin-v1:${hash}`,
        },
      },
    ];
    const ctx = commandContext(
      { type: "cancel" },
      authStorage(events),
      events,
      [],
      branch,
    ) as unknown as ExtensionContext;

    await handlers.get("session_start")?.({ type: "session_start" }, ctx);

    expect(events).toEqual(["route:pin:32"]);
  });

  test("missing lifecycle preference falls back to Auto and appends only after release", async () => {
    const events: string[] = [];
    const notifications: Array<{ message: string; type: string | undefined }> = [];
    let start: ((event: unknown, ctx: ExtensionContext) => Promise<void> | void) | undefined;
    const api = {
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
        if (name === "session_start") start = handler;
      },
      appendEntry(customType: string, data: AccountPreference) {
        expect(customType).toBe(ACCOUNT_PREFERENCE_ENTRY_TYPE);
        expect(data).toEqual({ provider: "openai-codex", mode: "auto" });
        events.push("append:auto");
      },
    } as unknown as ExtensionAPI;
    registerAccountLifecycle(api, availableRegistry());
    const ctx = commandContext(
      { type: "cancel" },
      authStorage(events),
      events,
      notifications,
      [
        {
          type: "custom",
          customType: ACCOUNT_PREFERENCE_ENTRY_TYPE,
          data: {
            provider: "openai-codex",
            mode: "preferred",
            accountRef: `pin-v1:${"0".repeat(64)}`,
          },
        },
      ],
    ) as unknown as ExtensionContext;

    await start?.({ type: "session_start" }, ctx);

    expect(events).toEqual(["route:auto", "append:auto", "notify:warning"]);
    expect(notifications).toEqual([
      {
        message: "Preferred openai-codex account is unavailable; using Auto",
        type: "warning",
      },
    ]);
  });
});
