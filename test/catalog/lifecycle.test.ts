import { describe, expect, test } from "bun:test";
import { normalizeOmpLifecycle, normalizeOrcaLifecycle } from "../../src/catalog/lifecycle";

describe("OMP lifecycle normalization", () => {
  test("maps every specified OMP status", () => {
    expect(normalizeOmpLifecycle("complete")).toBe("complete");
    expect(normalizeOmpLifecycle("interrupted")).toBe("interrupted");
    expect(normalizeOmpLifecycle("aborted")).toBe("interrupted");
    expect(normalizeOmpLifecycle("error")).toBe("interrupted");
    expect(normalizeOmpLifecycle("pending")).toBe("working");
    expect(normalizeOmpLifecycle("unknown")).toBe("unknown");
  });

  test("maps absent and unrecognized OMP statuses to unknown", () => {
    expect(normalizeOmpLifecycle()).toBe("unknown");
    expect(normalizeOmpLifecycle("queued")).toBe("unknown");
  });
});

describe("Orca lifecycle normalization", () => {
  test("interrupted wins over working", () => {
    expect(
      normalizeOrcaLifecycle({ state: "working", interrupted: true, hasLiveTerminal: true }),
    ).toBe("interrupted");
  });

  test("working wins over an otherwise idle live terminal", () => {
    expect(normalizeOrcaLifecycle({ state: "working", hasLiveTerminal: true })).toBe("working");
  });

  test("done wins over an otherwise idle live terminal", () => {
    expect(normalizeOrcaLifecycle({ state: "done", hasLiveTerminal: true })).toBe("complete");
  });

  test("a live terminal without an agent is idle", () => {
    expect(normalizeOrcaLifecycle({ hasLiveTerminal: true })).toBe("idle");
  });

  test("insufficient or unrecognized agent information is unknown", () => {
    expect(normalizeOrcaLifecycle({})).toBe("unknown");
    expect(normalizeOrcaLifecycle({ state: "queued", hasLiveTerminal: true })).toBe("unknown");
  });
});
