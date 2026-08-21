import { describe, expect, test } from "bun:test";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import {
  type AuthStoragePort,
  SafeAccountService,
} from "../../src/accounts/safe-account-service";

function storage(
  origin = "oauth",
): AuthStoragePort & {
  accounts: Array<Record<string, unknown> & {
    position: number;
    credentialId: number;
    active: boolean;
  }>;
  pinned: number[];
  releases: number;
} {
  const fake = {
    accounts: [
      {
        position: 0,
        credentialId: 41,
        accountId: "acct-1",
        email: "one@example.com",
        projectId: "project-1",
        orgId: "org-1",
        orgName: "Workspace One",
        active: true,
        accessToken: "access-secret",
        refreshToken: "refresh-secret",
      },
      {
        position: 1,
        credentialId: 57,
        orgName: "Workspace Two",
        active: false,
        accessToken: "second-access-secret",
      },
    ],
    pinned: [] as number[],
    releases: 0,
    getCredentialOrigin: () => ({ kind: origin }),
    listOAuthAccounts: () => fake.accounts,
    pinSessionOAuthAccount: (_provider: string, _sessionId: string, credentialId: number) => {
      fake.pinned.push(credentialId);
      return true;
    },
    releaseSessionCredentialForReselection: () => {
      fake.releases += 1;
      return true;
    },
  };
  return fake;
}

describe("SafeAccountService", () => {
  test("projects token-free account summaries with stable refs and serving state", () => {
    const auth = storage();
    const result = new SafeAccountService(auth).list("openai-codex", "session-1");

    const expectedHash = credentialPinHash("openai-codex", {
      accountId: "acct-1",
      email: "one@example.com",
      projectId: "project-1",
      orgId: "org-1",
    });
    expect(result).toEqual({
      origin: "oauth",
      selectable: true,
      accounts: [
        {
          accountRef: `pin-v1:${expectedHash}`,
          label: "one@example.com",
          scopeLabel: "Workspace One",
          serving: true,
        },
        {
          accountRef: "row-v1:57",
          label: "OAuth account 2",
          scopeLabel: "Workspace Two",
          serving: false,
        },
      ],
    });
    expect(Object.keys(result.accounts[0]!).sort()).toEqual([
      "accountRef",
      "label",
      "scopeLabel",
      "serving",
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("access-secret");
    expect(serialized).not.toContain("refresh-secret");
    expect(serialized).not.toContain("credentialId");
    expect(serialized).not.toContain("accountId");
  });

  test("resolves refs to current credential IDs and applies Auto or Preferred routing", () => {
    const auth = storage();
    const service = new SafeAccountService(auth);
    const accountRef = service.list("openai-codex", "session-1").accounts[0]!.accountRef;

    expect(service.resolveAccountRef("openai-codex", "session-1", accountRef)).toBe(41);
    expect(service.setPreferred("openai-codex", "session-1", accountRef)).toBe(true);
    expect(auth.pinned).toEqual([41]);
    expect(service.setAuto("openai-codex", "session-1")).toBe(true);
    expect(auth.releases).toBe(1);
    expect(service.setPreferred("openai-codex", "session-1", "row-v1:999")).toBe(false);
    expect(auth.pinned).toEqual([41]);
  });

  test("treats Auto as successful when release reports no sticky and a fresh list is inactive", () => {
    let listCalls = 0;
    const auth: AuthStoragePort = {
      getCredentialOrigin: () => ({ kind: "oauth" }),
      listOAuthAccounts: () => {
        listCalls += 1;
        return [
          {
            position: 0,
            credentialId: 41,
            email: "one@example.com",
            active: false,
          },
        ];
      },
      pinSessionOAuthAccount: () => true,
      releaseSessionCredentialForReselection: () => false,
    };

    expect(new SafeAccountService(auth).setAuto("openai-codex", "session-1")).toBe(true);
    expect(listCalls).toBe(1);
  });

  test("reports Auto failure when release fails and a fresh list still has an active sticky", () => {
    let listCalls = 0;
    const auth: AuthStoragePort = {
      getCredentialOrigin: () => ({ kind: "oauth" }),
      listOAuthAccounts: () => {
        listCalls += 1;
        return [
          {
            position: 0,
            credentialId: 41,
            email: "one@example.com",
            active: true,
          },
        ];
      },
      pinSessionOAuthAccount: () => true,
      releaseSessionCredentialForReselection: () => false,
    };

    expect(new SafeAccountService(auth).setAuto("openai-codex", "session-1")).toBe(false);
    expect(listCalls).toBe(1);
  });

  test.each(["runtime", "config"])("marks %s credential origins unselectable", origin => {
    const auth = storage(origin);
    const service = new SafeAccountService(auth);

    expect(service.list("anthropic", "session-1").selectable).toBe(false);
    expect(service.setPreferred("anthropic", "session-1", "row-v1:41")).toBe(false);
    expect(service.setAuto("anthropic", "session-1")).toBe(false);
    expect(auth.pinned).toEqual([]);
    expect(auth.releases).toBe(0);
  });
});
