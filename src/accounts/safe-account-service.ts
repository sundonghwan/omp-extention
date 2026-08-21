import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";

export type AccountRef = `pin-v1:${string}` | `row-v1:${number}`;

export interface AccountSummary {
  readonly accountRef: AccountRef;
  readonly label: string;
  readonly scopeLabel?: string;
  readonly serving: boolean;
}

export interface OAuthAccountRecord {
  readonly position: number;
  readonly credentialId: number;
  readonly accountId?: string;
  readonly email?: string;
  readonly projectId?: string;
  readonly orgId?: string;
  readonly orgName?: string;
  readonly active: boolean;
}

export interface AuthStoragePort {
  getCredentialOrigin(provider: string): { readonly kind: string } | undefined;
  listOAuthAccounts(provider: string, sessionId?: string): OAuthAccountRecord[];
  pinSessionOAuthAccount(
    provider: string,
    sessionId: string,
    credentialId: number,
  ): boolean;
  releaseSessionCredentialForReselection(provider: string, sessionId: string): boolean;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function accountRef(provider: string, account: OAuthAccountRecord): AccountRef {
  const hash = credentialPinHash(provider, account);
  return hash === undefined ? `row-v1:${account.credentialId}` : `pin-v1:${hash}`;
}

function accountLabel(account: OAuthAccountRecord): string {
  return (
    nonEmpty(account.email) ??
    nonEmpty(account.accountId) ??
    nonEmpty(account.projectId) ??
    `OAuth account ${account.position + 1}`
  );
}

function accountScopeLabel(account: OAuthAccountRecord, label: string): string | undefined {
  const projectId = nonEmpty(account.projectId);
  return (
    nonEmpty(account.orgName) ??
    (projectId === label ? undefined : projectId) ??
    nonEmpty(account.orgId)
  );
}

export class SafeAccountService {
  readonly #authStorage: AuthStoragePort;

  constructor(authStorage: AuthStoragePort) {
    this.#authStorage = authStorage;
  }

  list(
    provider: string,
    sessionId: string,
  ): {
    readonly origin: string | undefined;
    readonly selectable: boolean;
    readonly accounts: AccountSummary[];
  } {
    const origin = this.#authStorage.getCredentialOrigin(provider)?.kind;
    const accounts = this.#authStorage.listOAuthAccounts(provider, sessionId).map(account => {
      const label = accountLabel(account);
      const scopeLabel = accountScopeLabel(account, label);
      return {
        accountRef: accountRef(provider, account),
        label,
        ...(scopeLabel === undefined ? {} : { scopeLabel }),
        serving: account.active,
      };
    });
    return { origin, selectable: origin === "oauth", accounts };
  }

  resolveAccountRef(
    provider: string,
    sessionId: string,
    ref: AccountRef,
  ): number | undefined {
    for (const account of this.#authStorage.listOAuthAccounts(provider, sessionId)) {
      if (accountRef(provider, account) === ref) {
        return account.credentialId;
      }
    }
    return undefined;
  }

  setAuto(provider: string, sessionId: string): boolean {
    if (this.#authStorage.getCredentialOrigin(provider)?.kind !== "oauth") {
      return false;
    }
    if (this.#authStorage.releaseSessionCredentialForReselection(provider, sessionId)) {
      return true;
    }
    return !this.#authStorage
      .listOAuthAccounts(provider, sessionId)
      .some(account => account.active);
  }

  setPreferred(
    provider: string,
    sessionId: string,
    ref: AccountRef,
  ): boolean {
    if (this.#authStorage.getCredentialOrigin(provider)?.kind !== "oauth") {
      return false;
    }
    const credentialId = this.resolveAccountRef(provider, sessionId, ref);
    return (
      credentialId !== undefined &&
      this.#authStorage.pinSessionOAuthAccount(provider, sessionId, credentialId)
    );
  }
}
