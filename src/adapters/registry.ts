import type { ForeignSessionAdapter } from "./types";

export type AdapterResolution =
  | { readonly ok: true; readonly adapter: ForeignSessionAdapter }
  | {
      readonly ok: false;
      readonly code: "adapter_missing";
      readonly reason: string;
    };

export class AdapterRegistry {
  readonly #byId = new Map<string, ForeignSessionAdapter>();
  readonly #byFormat = new Map<string, ForeignSessionAdapter>();

  constructor(adapters: readonly ForeignSessionAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: ForeignSessionAdapter): void {
    if (adapter.id.trim().length === 0) throw new Error("Foreign adapter ID cannot be blank");
    if (adapter.sessionFormat.trim().length === 0) {
      throw new Error("Foreign adapter session format cannot be blank");
    }
    if (!Number.isInteger(adapter.version) || adapter.version < 1) {
      throw new Error(`Foreign adapter ${adapter.id} has an invalid version`);
    }
    if (this.#byId.has(adapter.id)) {
      throw new Error(`Duplicate foreign adapter ID: ${adapter.id}`);
    }
    if (this.#byFormat.has(adapter.sessionFormat)) {
      throw new Error(`Duplicate foreign adapter session format: ${adapter.sessionFormat}`);
    }
    this.#byId.set(adapter.id, adapter);
    this.#byFormat.set(adapter.sessionFormat, adapter);
  }

  resolve(sessionFormat: string): AdapterResolution {
    const adapter = this.#byFormat.get(sessionFormat);
    if (adapter) return { ok: true, adapter };
    return {
      ok: false,
      code: "adapter_missing",
      reason: `No foreign session adapter is registered for ${sessionFormat}`,
    };
  }

  resolveById(adapterId: string): AdapterResolution {
    const adapter = this.#byId.get(adapterId);
    if (adapter) return { ok: true, adapter };
    return {
      ok: false,
      code: "adapter_missing",
      reason: `No foreign session adapter is registered for ${adapterId}`,
    };
  }

  list(): readonly ForeignSessionAdapter[] {
    return [...this.#byId.values()];
  }
}
