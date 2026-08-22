import { describe, expect, test } from "bun:test";
import { groupSessionsByProject } from "../../src/catalog/session-groups";
import type { WorkspaceSession } from "../../src/catalog/types";

const NOW = Date.UTC(2026, 7, 21, 12, 0, 0);

function session(
  key: string,
  title: string,
  cwd: string,
  updatedAt: number | undefined,
): WorkspaceSession {
  return {
    key,
    catalogSource: "omp",
    sessionFormat: "omp",
    ownerAgent: "omp",
    nativeSessionId: key,
    ompSessionId: key,
    sessionPath: `/omp/${key}.jsonl`,
    title,
    cwd,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    lifecycle: "complete",
    adoption: { state: "native" },
  };
}

describe("groupSessionsByProject", () => {
  test("groups canonical CWD aliases and sorts projects and sessions by recent activity", () => {
    const groups = groupSessionsByProject(
      [
        session("older", "Older", "/alias/korail", NOW - 20_000),
        session("edge", "Edge", "/work/edge-os", NOW - 10_000),
        session("newer", "Newer", "/work/korail", NOW - 1_000),
      ],
      (cwd) => (cwd === "/alias/korail" ? "/work/korail" : cwd),
    );

    expect(groups.map((group) => group.displayName)).toEqual([
      "korail",
      "edge-os",
    ]);
    expect(groups[0]).toEqual(
      expect.objectContaining({
        key: "/work/korail",
        cwd: "/work/korail",
        latestActivity: NOW - 1_000,
      }),
    );
    expect(groups[0]?.sessions.map((row) => row.key)).toEqual([
      "newer",
      "older",
    ]);
  });

  test("puts unknown activity projects and sessions last with deterministic ties", () => {
    const groups = groupSessionsByProject([
      session("z", "Zulu", "/work/zeta", undefined),
      session("a", "Alpha", "/work/alpha", undefined),
    ]);

    expect(groups.map((group) => group.displayName)).toEqual(["alpha", "zeta"]);
    expect(groups.every((group) => group.latestActivity === undefined)).toBe(
      true,
    );
  });
});
