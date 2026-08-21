import { describe, expect, test } from "bun:test";
import {
  ACCOUNT_PREFERENCE_ENTRY_TYPE,
  AccountPreferenceState,
  type AccountPreference,
} from "../../src/accounts/preference-state";
import {
  type AuthStoragePort,
  SafeAccountService,
} from "../../src/accounts/safe-account-service";

function harness() {
  const events: string[] = [];
  const accounts = [
    {
      position: 0,
      credentialId: 11,
      accountId: "account-a",
      email: "a@example.com",
      active: true,
    },
    {
      position: 1,
      credentialId: 22,
      accountId: "account-b",
      email: "b@example.com",
      active: false,
    },
  ];
  const auth: AuthStoragePort = {
    getCredentialOrigin: () => ({ kind: "oauth" }),
    listOAuthAccounts: () => accounts,
    pinSessionOAuthAccount: (_provider, _sessionId, credentialId) => {
      events.push(`pin:${credentialId}`);
      return true;
    },
    releaseSessionCredentialForReselection: () => {
      events.push("release");
      return true;
    },
  };
  const service = new SafeAccountService(auth);
  const projected = service.list("openai-codex", "session-1").accounts;
  const firstRef = projected[0]?.accountRef;
  const secondRef = projected[1]?.accountRef;
  if (firstRef === undefined || secondRef === undefined) {
    throw new Error("test accounts must project to refs");
  }
  return { accounts, events, refs: [firstRef, secondRef] as const, service };
}

function entry(data: AccountPreference): Record<string, unknown> {
  return { type: "custom", customType: ACCOUNT_PREFERENCE_ENTRY_TYPE, data };
}

describe("AccountPreferenceState", () => {
  test("restoring Auto releases a Core-seeded sticky", () => {
    const { events, service } = harness();
    const state = new AccountPreferenceState(service);

    expect(
      state.restore([entry({ provider: "openai-codex", mode: "auto" })], "session-1"),
    ).toEqual([{ provider: "openai-codex", status: "applied" }]);
    expect(events).toEqual(["release"]);
    expect(state.get("openai-codex")).toEqual({ provider: "openai-codex", mode: "auto" });
  });

  test("restoring Preferred resolves its safe ref and pins the current credential ID", () => {
    const { events, refs, service } = harness();
    const state = new AccountPreferenceState(service);

    state.restore(
      [entry({ provider: "openai-codex", mode: "preferred", accountRef: refs[1]! })],
      "session-1",
    );

    expect(events).toEqual(["pin:22"]);
    expect(state.get("openai-codex")).toEqual({
      provider: "openai-codex",
      mode: "preferred",
      accountRef: refs[1],
    });
  });

  test("uses only the last valid preference per provider", () => {
    const { events, refs, service } = harness();
    const state = new AccountPreferenceState(service);

    state.restore(
      [
        entry({ provider: "openai-codex", mode: "preferred", accountRef: refs[0]! }),
        { type: "custom", customType: ACCOUNT_PREFERENCE_ENTRY_TYPE, data: { token: "secret" } },
        entry({ provider: "openai-codex", mode: "preferred", accountRef: refs[1]! }),
      ],
      "session-1",
    );

    expect(events).toEqual(["pin:22"]);
  });

  test("a missing Preferred ref releases routing and appends a token-free Auto fallback", () => {
    const { events, service } = harness();
    const state = new AccountPreferenceState(service);
    const appended: AccountPreference[] = [];
    const missing: AccountPreference[] = [];
    const missingRef = `pin-v1:${"0".repeat(64)}` as const;

    const result = state.restore(
      [
        entry({
          provider: "openai-codex",
          mode: "preferred",
          accountRef: missingRef,
        }),
      ],
      "session-1",
      {
        appendPreference(preference) {
          events.push("append:auto");
          appended.push(preference);
        },
        onMissingPreferred(preference) {
          missing.push(preference);
        },
      },
    );

    expect(result).toEqual([{ provider: "openai-codex", status: "missing-fallback" }]);
    expect(events).toEqual(["release", "append:auto"]);
    expect(appended).toEqual([{ provider: "openai-codex", mode: "auto" }]);
    expect(missing).toEqual([
      {
        provider: "openai-codex",
        mode: "preferred",
        accountRef: missingRef,
      },
    ]);
    expect(JSON.stringify(appended)).not.toContain("secret");
  });

  test("failover changes serving without changing the Preferred preference", () => {
    const { accounts, refs, service } = harness();
    const state = new AccountPreferenceState(service);
    state.restore(
      [entry({ provider: "openai-codex", mode: "preferred", accountRef: refs[0]! })],
      "session-1",
    );

    accounts[0]!.active = false;
    accounts[1]!.active = true;

    expect(state.get("openai-codex")).toEqual({
      provider: "openai-codex",
      mode: "preferred",
      accountRef: refs[0],
    });
    expect(service.list("openai-codex", "session-1").accounts).toEqual([
      expect.objectContaining({ accountRef: refs[0], serving: false }),
      expect.objectContaining({ accountRef: refs[1], serving: true }),
    ]);
  });

  test("append failure restores an existing Auto preference instead of pinning its serving account", () => {
    const { events, refs, service } = harness();
    const state = new AccountPreferenceState(service);
    state.restore([entry({ provider: "openai-codex", mode: "auto" })], "session-1");
    events.length = 0;

    const result = state.selectPreferred("openai-codex", "session-1", refs[1]!, () => {
      events.push("append:preferred");
      throw new Error("disk full");
    });

    expect(result).toEqual({ ok: false, reason: "persist_failed" });
    expect(events).toEqual(["pin:22", "append:preferred", "release"]);
    expect(state.get("openai-codex")).toEqual({ provider: "openai-codex", mode: "auto" });
  });

  test("append failure restores Preferred during failover instead of pinning the serving account", () => {
    const { accounts, events, refs, service } = harness();
    const state = new AccountPreferenceState(service);
    state.restore(
      [entry({ provider: "openai-codex", mode: "preferred", accountRef: refs[0] })],
      "session-1",
    );
    accounts[0]!.active = false;
    accounts[1]!.active = true;
    events.length = 0;

    const result = state.selectAuto("openai-codex", "session-1", () => {
      events.push("append:auto");
      throw new Error("disk full");
    });

    expect(result).toEqual({ ok: false, reason: "persist_failed" });
    expect(events).toEqual(["release", "append:auto", "pin:11"]);
    expect(state.get("openai-codex")).toEqual({
      provider: "openai-codex",
      mode: "preferred",
      accountRef: refs[0],
    });
  });

  test("rejects noncanonical persisted pin refs without copying their payload into state", () => {
    const { service } = harness();
    const state = new AccountPreferenceState(service);
    const invalidRefs = [
      "pin-v1:credential-bytes",
      `pin-v1:${"A".repeat(64)}`,
      `pin-v1:${"a".repeat(63)}`,
    ];

    for (const accountRef of invalidRefs) {
      state.load([
        entry({ provider: "openai-codex", mode: "auto" }),
        {
          type: "custom",
          customType: ACCOUNT_PREFERENCE_ENTRY_TYPE,
          data: { provider: "openai-codex", mode: "preferred", accountRef },
        },
      ]);
      expect(state.get("openai-codex")).toEqual({
        provider: "openai-codex",
        mode: "auto",
      });
      expect(JSON.stringify(state.get("openai-codex"))).not.toContain(accountRef);
    }
  });
});
