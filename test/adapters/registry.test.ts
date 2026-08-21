import { describe, expect, test } from "bun:test";
import { AdapterRegistry } from "../../src/adapters/registry";
import type { ForeignSessionAdapter } from "../../src/adapters/types";

function adapter(id: string, sessionFormat = id): ForeignSessionAdapter {
  return {
    id,
    sessionFormat,
    version: 1,
    discover: async () => [],
    load: async () => {
      throw new Error("unused");
    },
    fingerprint: async () => {
      throw new Error("unused");
    },
  };
}

describe("AdapterRegistry", () => {
  test("resolves one registered adapter by its session format", () => {
    const codex = adapter("codex");
    const registry = new AdapterRegistry([codex]);

    expect(registry.resolve("codex")).toEqual({ ok: true, adapter: codex });
  });

  test("returns adapter_missing instead of a successful empty adapter", () => {
    const registry = new AdapterRegistry();

    expect(registry.resolve("future-agent")).toEqual({
      ok: false,
      code: "adapter_missing",
      reason: "No foreign session adapter is registered for future-agent",
    });
  });

  test("rejects duplicate adapter IDs and session formats", () => {
    expect(() => new AdapterRegistry([adapter("first", "codex"), adapter("first", "claude")])).toThrow(
      "adapter ID",
    );
    expect(() => new AdapterRegistry([adapter("first", "codex"), adapter("second", "codex")])).toThrow(
      "session format",
    );
  });
});
