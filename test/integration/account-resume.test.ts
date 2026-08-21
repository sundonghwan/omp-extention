import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import {
  ACCOUNT_PREFERENCE_ENTRY_TYPE,
  AccountPreferenceState,
} from "../../src/accounts/preference-state";
import {
  type AuthStoragePort,
  SafeAccountService,
} from "../../src/accounts/safe-account-service";

const PROVIDER = "openai-codex";


test("resumed account history restores last Auto and Preferred choices without changing preference on failover", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-account-resume-"));
  const cwd = join(root, "workspace");
  const sessionDir = join(root, "agent", "sessions", "account-fixture");
  const events: string[] = [];
  const accounts = [
    {
      position: 0,
      credentialId: 101,
      accountId: "account-a",
      email: "a@example.test",
      active: true,
    },
    {
      position: 1,
      credentialId: 202,
      accountId: "account-b",
      email: "b@example.test",
      active: false,
    },
  ];
  const auth: AuthStoragePort = {
    getCredentialOrigin: () => ({ kind: "oauth" }),
    listOAuthAccounts: () => accounts,
    pinSessionOAuthAccount: (_provider, _sessionId, credentialId) => {
      events.push(`pin:${credentialId}`);
      for (const account of accounts) account.active = account.credentialId === credentialId;
      return true;
    },
    releaseSessionCredentialForReselection: () => {
      events.push("release");
      for (const account of accounts) account.active = false;
      return true;
    },
  };
  const service = new SafeAccountService(auth);
  const refs = service.list(PROVIDER, "fixture-session").accounts.map(account => account.accountRef);
  const firstRef = refs[0];
  const secondRef = refs[1];
  if (firstRef === undefined || secondRef === undefined || !firstRef.startsWith("pin-v1:")) {
    throw new Error("fixture accounts must expose stable credential pin refs");
  }

  try {
    await Promise.all([mkdir(cwd, { recursive: true }), mkdir(sessionDir, { recursive: true })]);
    const manager = SessionManager.create(cwd, sessionDir);
    manager.appendCredentialPin(PROVIDER, firstRef.slice("pin-v1:".length));
    manager.appendCustomEntry(
      ACCOUNT_PREFERENCE_ENTRY_TYPE,
      { provider: PROVIDER, mode: "preferred", accountRef: firstRef },
    );
    manager.appendCustomEntry(ACCOUNT_PREFERENCE_ENTRY_TYPE, { provider: PROVIDER, mode: "auto" });
    await manager.ensureOnDisk();
    await manager.flush();
    const sessionPath = manager.getSessionFile();
    const sessionId = manager.getSessionId();
    if (sessionPath === undefined) throw new Error("account fixture was not persisted");
    await manager.close();

    const resumedAuto = await SessionManager.open(sessionPath, sessionDir, undefined, {
      suppressBreadcrumb: true,
    });
    expect(resumedAuto.getCredentialPins().get(PROVIDER)?.hash).toBe(firstRef.slice("pin-v1:".length));
    const autoState = new AccountPreferenceState(service);
    expect(autoState.restore(resumedAuto.getEntries(), sessionId)).toEqual([
      { provider: PROVIDER, status: "applied" },
    ]);
    expect(events).toEqual(["release"]);
    expect(autoState.get(PROVIDER)).toEqual({ provider: PROVIDER, mode: "auto" });

    expect(
      autoState.selectPreferred(PROVIDER, sessionId, secondRef, preference => {
        resumedAuto.appendCustomEntry(ACCOUNT_PREFERENCE_ENTRY_TYPE, preference);
      }),
    ).toEqual({ ok: true });
    await resumedAuto.flush();
    await resumedAuto.close();

    events.length = 0;
    const resumedPreferred = await SessionManager.open(sessionPath, sessionDir, undefined, {
      suppressBreadcrumb: true,
    });
    const preferredState = new AccountPreferenceState(service);
    expect(preferredState.restore(resumedPreferred.getEntries(), sessionId)).toEqual([
      { provider: PROVIDER, status: "applied" },
    ]);
    expect(events).toEqual(["pin:202"]);
    expect(preferredState.get(PROVIDER)).toEqual({
      provider: PROVIDER,
      mode: "preferred",
      accountRef: secondRef,
    });

    accounts[0]!.active = true;
    accounts[1]!.active = false;
    expect(service.list(PROVIDER, sessionId).accounts).toEqual([
      expect.objectContaining({ accountRef: firstRef, serving: true }),
      expect.objectContaining({ accountRef: secondRef, serving: false }),
    ]);
    expect(preferredState.get(PROVIDER)).toEqual({
      provider: PROVIDER,
      mode: "preferred",
      accountRef: secondRef,
    });
    expect(
      resumedPreferred.getEntries().flatMap(entry =>
        entry.type === "custom" && entry.customType === ACCOUNT_PREFERENCE_ENTRY_TYPE
          ? [entry.data]
          : [],
      ),
    ).toEqual([
      { provider: PROVIDER, mode: "preferred", accountRef: firstRef },
      { provider: PROVIDER, mode: "auto" },
      { provider: PROVIDER, mode: "preferred", accountRef: secondRef },
    ]);
    await resumedPreferred.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
