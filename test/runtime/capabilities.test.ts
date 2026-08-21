import { describe, expect, test } from "bun:test";
import extension, { capabilityRegistry } from "../../src/index";
import { CapabilityRegistry, probeStaticCapabilities } from "../../src/runtime/capabilities";

describe("capability inspection", () => {
  test("separates constructor, prototype, and runtime surfaces without invoking them", () => {
    let invocations = 0;
    const untouched = () => {
      invocations += 1;
    };
    const report = probeStaticCapabilities({
      sessionManagerConstructor: { listAll: untouched, open: untouched },
      sessionManagerPrototype: { persistCopy: untouched, dropSession: untouched },
      createForeignSessionStore: undefined,
      credentialPinHash: undefined,
    });

    expect(report.sessions.available).toBe(false);
    expect(report.accounts.available).toBe(false);
    if (report.sessions.available) {
      throw new Error("Expected sessions to be unavailable");
    }
    expect(report.sessions.reason).toContain("createForeignSessionStore");
    expect(invocations).toBe(0);
  });

  test("accepts complete static shapes without invoking capability methods", () => {
    let invocations = 0;
    const untouched = () => {
      invocations += 1;
    };

    const report = probeStaticCapabilities({
      sessionManagerConstructor: { listAll: untouched, open: untouched },
      sessionManagerPrototype: { persistCopy: untouched, dropSession: untouched },
      createForeignSessionStore: untouched,
      credentialPinHash: untouched,
    });

    expect(report.sessions).toEqual({ available: true });
    expect(report.accounts).toEqual({ available: true });
    expect(invocations).toBe(0);
  });

  test("inspects runtime action shapes without invoking them", () => {
    let invocations = 0;
    const untouched = () => {
      invocations += 1;
    };
    const registry = new CapabilityRegistry();
    registry.recordStatic({
      sessions: { available: true },
      accounts: { available: true },
    });

    const runtime = {
      switchSession: untouched,
      waitForIdle: untouched,
      shutdown: untouched,
      modelRegistry: {
        authStorage: {
          getCredentialOrigin: untouched,
          listOAuthAccounts: untouched,
          pinSessionOAuthAccount: untouched,
          releaseSessionCredentialForReselection: untouched,
        },
      },
    };
    registry.inspectSessionCommand(runtime);
    registry.inspectAccounts(runtime);

    expect(registry.require("sessions")).toEqual({ available: true });
    expect(registry.require("accounts")).toEqual({ available: true });
    expect(invocations).toBe(0);
  });

  test("records exact reasons for missing runtime function shapes", () => {
    const registry = new CapabilityRegistry();
    registry.recordStatic({
      sessions: { available: true },
      accounts: { available: true },
    });

    registry.inspectSessionCommand({});
    registry.inspectAccounts({});

    expect(registry.require("sessions")).toEqual({
      available: false,
      reason: "Missing runtime capability methods: switchSession, waitForIdle, shutdown",
    });
    expect(registry.require("accounts")).toEqual({
      available: false,
      reason:
        "Missing runtime capability methods: modelRegistry.authStorage.getCredentialOrigin, modelRegistry.authStorage.listOAuthAccounts, modelRegistry.authStorage.pinSessionOAuthAccount, modelRegistry.authStorage.releaseSessionCredentialForReselection",
    });
  });

  test("rejects incomplete session and AuthStorage runtime surfaces", () => {
    const available = () => undefined;
    const registry = new CapabilityRegistry();
    registry.recordStatic({
      sessions: { available: true },
      accounts: { available: true },
    });

    const runtime = {
      switchSession: available,
      shutdown: available,
      modelRegistry: {
        authStorage: {
          getCredentialOrigin: available,
          listOAuthAccounts: available,
          pinSessionOAuthAccount: available,
        },
      },
    };
    registry.inspectSessionCommand(runtime);
    registry.inspectAccounts(runtime);

    expect(registry.require("sessions")).toEqual({
      available: false,
      reason: "Missing runtime capability methods: waitForIdle",
    });
    expect(registry.require("accounts")).toEqual({
      available: false,
      reason:
        "Missing runtime capability methods: modelRegistry.authStorage.releaseSessionCredentialForReselection",
    });
  });

  test("starts Orca unavailable until a read-only probe succeeds", () => {
    const registry = new CapabilityRegistry();

    expect(registry.snapshot().orca.available).toBe(false);
    registry.recordOrcaProbe({ ok: true });
    expect(registry.snapshot().orca.available).toBe(true);
  });

  test("loads subpath capabilities and records real registry availability", async () => {
    let invocations = 0;
    const registeredCommands: string[] = [];
    const untouched = () => {
      invocations += 1;
    };
    class SessionManagerShape {
      static listAll = untouched;
      static open = untouched;
      persistCopy() {
        untouched();
      }
      dropSession() {
        untouched();
      }
    }
    const api = {
      pi: {
        SessionManager: SessionManagerShape,
      },
      registerCommand: (name: string) => {
        registeredCommands.push(name);
      },
      on: () => undefined,
    } as unknown as Parameters<typeof extension>[0];

    await extension(api);

    expect(capabilityRegistry.require("sessions")).toEqual({ available: true });
    expect(capabilityRegistry.require("accounts")).toEqual({ available: true });
    expect(registeredCommands).toEqual(["workspace", "sessions", "account"]);
    expect(invocations).toBe(0);
  });
});
