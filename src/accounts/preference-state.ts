import {
  type AccountRef,
  type SafeAccountService,
} from "./safe-account-service";

export const ACCOUNT_PREFERENCE_ENTRY_TYPE =
  "com.sundonghwan.omp-workspace.account-preference.v1";

export type AccountPreference =
  | {
      readonly provider: string;
      readonly mode: "auto";
    }
  | {
      readonly provider: string;
      readonly mode: "preferred";
      readonly accountRef: AccountRef;
    };

export type PreferenceRestoreStatus =
  | "applied"
  | "missing-fallback"
  | "unavailable"
  | "routing-failed"
  | "persist-failed";

export interface PreferenceRestoreResult {
  readonly provider: string;
  readonly status: PreferenceRestoreStatus;
}

export type PreferenceSelectionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "routing_failed" | "persist_failed" };

interface PreferenceEntryLike {
  readonly type?: unknown;
  readonly customType?: unknown;
  readonly data?: unknown;
}

export interface PreferenceRestoreOptions {
  readonly appendPreference?: (preference: AccountPreference) => void;
  readonly onMissingPreferred?: (
    preference: Extract<AccountPreference, { mode: "preferred" }>,
  ) => void;
}

function isAccountRef(value: unknown): value is AccountRef {
  if (typeof value !== "string") {
    return false;
  }
  if (value.startsWith("pin-v1:")) {
    return /^pin-v1:[0-9a-f]{64}$/.test(value);
  }
  if (!value.startsWith("row-v1:")) {
    return false;
  }
  const credentialId = value.slice("row-v1:".length);
  return /^(0|[1-9]\d*)$/.test(credentialId) && Number.isSafeInteger(Number(credentialId));
}

function parsePreference(value: unknown): AccountPreference | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const data = value as Record<string, unknown>;
  const provider = typeof data.provider === "string" ? data.provider.trim() : "";
  if (!provider) {
    return undefined;
  }
  if (data.mode === "auto") {
    return { provider, mode: "auto" };
  }
  if (data.mode === "preferred" && isAccountRef(data.accountRef)) {
    return { provider, mode: "preferred", accountRef: data.accountRef };
  }
  return undefined;
}

export function lastAccountPreferences(
  entries: readonly unknown[],
): ReadonlyMap<string, AccountPreference> {
  const preferences = new Map<string, AccountPreference>();
  for (const candidate of entries) {
    if (typeof candidate !== "object" || candidate === null) {
      continue;
    }
    const entry = candidate as PreferenceEntryLike;
    if (entry.type !== "custom" || entry.customType !== ACCOUNT_PREFERENCE_ENTRY_TYPE) {
      continue;
    }
    const preference = parsePreference(entry.data);
    if (preference !== undefined) {
      preferences.set(preference.provider, preference);
    }
  }
  return preferences;
}

export class AccountPreferenceState {
  readonly #service: SafeAccountService;
  #preferences = new Map<string, AccountPreference>();

  constructor(service: SafeAccountService) {
    this.#service = service;
  }

  get(provider: string): AccountPreference | undefined {
    return this.#preferences.get(provider);
  }

  load(entries: readonly unknown[]): void {
    this.#preferences = new Map(lastAccountPreferences(entries));
  }

  restore(
    entries: readonly unknown[],
    sessionId: string,
    options: PreferenceRestoreOptions = {},
  ): PreferenceRestoreResult[] {
    this.load(entries);
    const results: PreferenceRestoreResult[] = [];

    for (const preference of this.#preferences.values()) {
      const accountList = this.#service.list(preference.provider, sessionId);
      if (!accountList.selectable) {
        results.push({ provider: preference.provider, status: "unavailable" });
        continue;
      }

      if (preference.mode === "auto") {
        results.push({
          provider: preference.provider,
          status: this.#service.setAuto(preference.provider, sessionId)
            ? "applied"
            : "routing-failed",
        });
        continue;
      }

      if (
        this.#service.resolveAccountRef(
          preference.provider,
          sessionId,
          preference.accountRef,
        ) !== undefined
      ) {
        results.push({
          provider: preference.provider,
          status: this.#service.setPreferred(
            preference.provider,
            sessionId,
            preference.accountRef,
          )
            ? "applied"
            : "routing-failed",
        });
        continue;
      }

      if (!this.#service.setAuto(preference.provider, sessionId)) {
        results.push({ provider: preference.provider, status: "routing-failed" });
        continue;
      }
      const fallback: AccountPreference = { provider: preference.provider, mode: "auto" };
      try {
        options.appendPreference?.(fallback);
      } catch {
        results.push({ provider: preference.provider, status: "persist-failed" });
        continue;
      }
      this.#preferences.set(preference.provider, fallback);
      options.onMissingPreferred?.(preference);
      results.push({ provider: preference.provider, status: "missing-fallback" });
    }

    return results;
  }

  selectAuto(
    provider: string,
    sessionId: string,
    appendPreference: (preference: AccountPreference) => void,
  ): PreferenceSelectionResult {
    return this.#select(
      { provider, mode: "auto" },
      sessionId,
      appendPreference,
    );
  }

  selectPreferred(
    provider: string,
    sessionId: string,
    accountRef: AccountRef,
    appendPreference: (preference: AccountPreference) => void,
  ): PreferenceSelectionResult {
    return this.#select(
      { provider, mode: "preferred", accountRef },
      sessionId,
      appendPreference,
    );
  }

  #select(
    preference: AccountPreference,
    sessionId: string,
    appendPreference: (preference: AccountPreference) => void,
  ): PreferenceSelectionResult {
    const previousPreference = this.#preferences.get(preference.provider);
    const previousServingRef =
      previousPreference === undefined
        ? this.#service
            .list(preference.provider, sessionId)
            .accounts.find(account => account.serving)?.accountRef
        : undefined;
    const routed =
      preference.mode === "auto"
        ? this.#service.setAuto(preference.provider, sessionId)
        : this.#service.setPreferred(preference.provider, sessionId, preference.accountRef);
    if (!routed) {
      return { ok: false, reason: "routing_failed" };
    }

    try {
      appendPreference(preference);
    } catch {
      if (previousPreference?.mode === "auto") {
        this.#service.setAuto(preference.provider, sessionId);
      } else if (previousPreference?.mode === "preferred") {
        this.#service.setPreferred(
          preference.provider,
          sessionId,
          previousPreference.accountRef,
        );
      } else if (previousServingRef === undefined) {
        this.#service.setAuto(preference.provider, sessionId);
      } else {
        this.#service.setPreferred(preference.provider, sessionId, previousServingRef);
      }
      if (previousPreference === undefined) {
        this.#preferences.delete(preference.provider);
      } else {
        this.#preferences.set(preference.provider, previousPreference);
      }
      return { ok: false, reason: "persist_failed" };
    }

    this.#preferences.set(preference.provider, preference);
    return { ok: true };
  }
}
