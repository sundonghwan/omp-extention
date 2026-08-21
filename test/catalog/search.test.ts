import { describe, expect, test } from "bun:test";
import { rankWorkspaceSessions } from "../../src/catalog/search";
import type { WorkspaceSession } from "../../src/catalog/types";

function row(
  key: string,
  title: string,
  cwd: string,
  updatedAt?: number,
  overrides: Partial<WorkspaceSession> = {},
): WorkspaceSession {
  const session: WorkspaceSession = {
    key,
    catalogSource: "omp",
    sessionFormat: "omp",
    ownerAgent: "omp",
    title,
    cwd,
    lifecycle: "complete",
    adoption: { state: "native" },
    ...overrides,
  };
  return updatedAt === undefined ? session : { ...session, updatedAt };
}

describe("workspace session search matching", () => {
  test("NFKC tokens use AND matching and slash normalization", () => {
    const sessions = [
      row("b", "Pantograph Runtime", "\\work\\korail", 10),
      row("a", "Pantograph Refactor", "/work/korail", 10),
      row("missing-cwd", "Pantograph Only", "/work/depot", 20),
    ];

    expect(
      rankWorkspaceSessions(sessions, "Ｐａｎｔｏｇｒａｐｈ \\work\\korail").map(
        (session) => session.key,
      ),
    ).toEqual(["b", "a"]);
  });

  test("matches every token against the best title, cwd, source, or agent field", () => {
    const sessions = [
      row("match", "Maintenance", "/work", 10, {
        catalogSource: "orca",
        sessionFormat: "claude",
        ownerAgent: "claude",
      }),
      row("wrong-agent", "Maintenance", "/work", 10, {
        catalogSource: "orca",
        sessionFormat: "claude",
        ownerAgent: "codex",
      }),
    ];

    expect(rankWorkspaceSessions(sessions, "orca claude").map((session) => session.key)).toEqual([
      "match",
    ]);
  });

  test("uses the exact substring formula and exact-title bonus", () => {
    const sessions = [
      row("long-tail", "needlexxxxxxxxxx", "/work", 10),
      row("late-start", "xneedle", "/work", 10),
      row("exact", "needle", "/work", 10),
    ];

    expect(rankWorkspaceSessions(sessions, "needle").map((session) => session.key)).toEqual([
      "exact",
      "late-start",
      "long-tail",
    ]);
  });

  test("accepts subsequences at score 300 and rejects lower scores", () => {
    const sessions = [
      row("literal", "cd", "/work", 10),
      row("threshold", `c${"x".repeat(40)}d`, "/work", 10),
      row("below", `c${"x".repeat(41)}d`, "/work", 10),
    ];

    expect(rankWorkspaceSessions(sessions, "cd").map((session) => session.key)).toEqual([
      "literal",
      "threshold",
    ]);
  });

  test("places candidates with a literal token before fuzzy-only candidates", () => {
    const sessions = [
      row("fuzzy-only", "a-b", "c-d", 10),
      row("has-literal", `${"x".repeat(200)}ab${"x".repeat(200)}`, `c${"x".repeat(40)}d`, 10),
    ];

    expect(rankWorkspaceSessions(sessions, "ab cd").map((session) => session.key)).toEqual([
      "has-literal",
      "fuzzy-only",
    ]);
  });
});

describe("workspace session search ordering", () => {
  test("breaks score ties by timestamp, normalized UTF-16 title, then key", () => {
    const sessions = [
      row("unknown-time", "aardvark", "/work"),
      row("later-title", "ä", "/work", 20),
      row("earlier-title", "Z", "/work", 20),
      row("older", "alpha", "/work", 10),
      row("same-b", "Ｆｏｏ", "/work", 5),
      row("same-a", "foo", "/work", 5),
    ];

    expect(rankWorkspaceSessions(sessions, "omp").map((session) => session.key)).toEqual([
      "earlier-title",
      "later-title",
      "older",
      "same-a",
      "same-b",
      "unknown-time",
    ]);
  });
});
