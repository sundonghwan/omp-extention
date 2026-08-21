export type CapabilityName = "sessions" | "accounts" | "orca";

export type CapabilityState =
  | { readonly available: true }
  | { readonly available: false; readonly reason: string };

export interface CapabilityReport {
  readonly sessions: CapabilityState;
  readonly accounts: CapabilityState;
  readonly orca: CapabilityState;
}

export interface StaticCapabilitySurface {
  readonly sessionManagerConstructor: Record<string, unknown> | undefined;
  readonly sessionManagerPrototype: Record<string, unknown> | undefined;
  readonly createForeignSessionStore: unknown;
  readonly credentialPinHash: unknown;
}

const UNINSPECTED_SESSIONS: CapabilityState = {
  available: false,
  reason: "Static session capabilities have not been inspected",
};
const UNINSPECTED_ACCOUNTS: CapabilityState = {
  available: false,
  reason: "Static account capabilities have not been inspected",
};
const UNAVAILABLE_ORCA: CapabilityState = {
  available: false,
  reason: "Orca read-only probe has not succeeded",
};

function availableWhenNoMethodsMissing(missing: readonly string[]): CapabilityState {
  if (missing.length === 0) {
    return { available: true };
  }
  return { available: false, reason: `Missing capability methods: ${missing.join(", ")}` };
}

function missingFunction(
  surface: Record<string, unknown> | undefined,
  name: string,
  label: string,
): string | undefined {
  return typeof surface?.[name] === "function" ? undefined : label;
}

export function probeStaticCapabilities(surface: StaticCapabilitySurface): CapabilityReport {
  const missingSessionMethods = [
    missingFunction(
      surface.sessionManagerConstructor,
      "listAll",
      "SessionManager.listAll",
    ),
    missingFunction(surface.sessionManagerConstructor, "open", "SessionManager.open"),
    missingFunction(
      surface.sessionManagerPrototype,
      "persistCopy",
      "SessionManager.prototype.persistCopy",
    ),
    missingFunction(
      surface.sessionManagerPrototype,
      "dropSession",
      "SessionManager.prototype.dropSession",
    ),
    typeof surface.createForeignSessionStore === "function"
      ? undefined
      : "createForeignSessionStore",
  ].filter((method): method is string => method !== undefined);

  const missingAccountMethods =
    typeof surface.credentialPinHash === "function" ? [] : ["credentialPinHash"];

  return {
    sessions: availableWhenNoMethodsMissing(missingSessionMethods),
    accounts: availableWhenNoMethodsMissing(missingAccountMethods),
    orca: UNAVAILABLE_ORCA,
  };
}

export class CapabilityRegistry {
  readonly #report: {
    sessions: CapabilityState;
    accounts: CapabilityState;
    orca: CapabilityState;
  } = {
    sessions: UNINSPECTED_SESSIONS,
    accounts: UNINSPECTED_ACCOUNTS,
    orca: UNAVAILABLE_ORCA,
  };

  snapshot(): CapabilityReport {
    return { ...this.#report };
  }

  recordStatic(report: Pick<CapabilityReport, "sessions" | "accounts">): void {
    this.#report.sessions = report.sessions;
    this.#report.accounts = report.accounts;
  }

  inspectSessionCommand(ctx: Record<string, unknown>): void {
    if (!this.#report.sessions.available) return;
    const missingRuntimeMethods = [
      typeof ctx.switchSession === "function" ? undefined : "switchSession",
      typeof ctx.waitForIdle === "function" ? undefined : "waitForIdle",
      typeof ctx.shutdown === "function" ? undefined : "shutdown",
    ].filter((method): method is string => method !== undefined);

    if (missingRuntimeMethods.length > 0) {
      this.#report.sessions = {
        available: false,
        reason: `Missing runtime capability methods: ${missingRuntimeMethods.join(", ")}`,
      };
    }
  }

  inspectAccounts(ctx: Record<string, unknown>): void {
    if (this.#report.accounts.available) {
      const modelRegistry =
        typeof ctx.modelRegistry === "object" && ctx.modelRegistry !== null
          ? (ctx.modelRegistry as Record<string, unknown>)
          : undefined;
      const authStorage =
        typeof modelRegistry?.authStorage === "object" && modelRegistry.authStorage !== null
          ? (modelRegistry.authStorage as Record<string, unknown>)
          : undefined;
      const missingRuntimeMethods = [
        missingFunction(
          authStorage,
          "getCredentialOrigin",
          "modelRegistry.authStorage.getCredentialOrigin",
        ),
        missingFunction(
          authStorage,
          "listOAuthAccounts",
          "modelRegistry.authStorage.listOAuthAccounts",
        ),
        missingFunction(
          authStorage,
          "pinSessionOAuthAccount",
          "modelRegistry.authStorage.pinSessionOAuthAccount",
        ),
        missingFunction(
          authStorage,
          "releaseSessionCredentialForReselection",
          "modelRegistry.authStorage.releaseSessionCredentialForReselection",
        ),
      ].filter((method): method is string => method !== undefined);

      if (missingRuntimeMethods.length > 0) {
        this.#report.accounts = {
          available: false,
          reason: `Missing runtime capability methods: ${missingRuntimeMethods.join(", ")}`,
        };
      }
    }
  }

  recordOrcaProbe(result: { readonly ok: boolean; readonly reason?: string }): void {
    this.#report.orca = result.ok
      ? { available: true }
      : { available: false, reason: result.reason ?? "Orca read-only probe failed" };
  }

  require(name: CapabilityName): CapabilityState {
    return this.#report[name];
  }
}
