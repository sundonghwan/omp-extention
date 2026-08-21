import { expect, test } from "bun:test";
import { OmpSessionSource } from "../../src/sources/omp-session-source";

test("maps every listAll metadata row into an OMP workspace session", async () => {
  let listCalls = 0;
  const source = new OmpSessionSource(async () => {
    listCalls += 1;
    return [
      {
        id: "session-1",
        path: "/tmp/s1.jsonl",
        cwd: "/work/korail",
        title: "Runtime",
        modified: new Date(1_000),
        created: new Date(500),
        status: "complete",
      },
      {
        id: "session-2",
        path: "/tmp/s2.jsonl",
        cwd: "/work/signals",
        firstMessage: "Investigate signals",
        modified: new Date(2_000),
        created: new Date(1_500),
        status: "pending",
      },
    ] as never[];
  });

  expect(await source.list()).toEqual([
    {
      key: "omp:session-1",
      catalogSource: "omp",
      sessionFormat: "omp",
      ownerAgent: "omp",
      nativeSessionId: "session-1",
      ompSessionId: "session-1",
      sessionPath: "/tmp/s1.jsonl",
      title: "Runtime",
      cwd: "/work/korail",
      createdAt: 500,
      updatedAt: 1_000,
      lifecycle: "complete",
      adoption: { state: "native" },
    },
    {
      key: "omp:session-2",
      catalogSource: "omp",
      sessionFormat: "omp",
      ownerAgent: "omp",
      nativeSessionId: "session-2",
      ompSessionId: "session-2",
      sessionPath: "/tmp/s2.jsonl",
      title: "Investigate signals",
      cwd: "/work/signals",
      createdAt: 1_500,
      updatedAt: 2_000,
      lifecycle: "working",
      adoption: { state: "native" },
    },
  ]);
  expect(listCalls).toBe(1);
});

test("groups duplicate full IDs into one conflicted non-actionable row", async () => {
  const source = new OmpSessionSource(async () =>
    [
      {
        id: "duplicate-id",
        path: "/tmp/first.jsonl",
        cwd: "/work/first",
        title: "First",
        modified: new Date(2_000),
        created: new Date(500),
        status: "complete",
      },
      {
        id: "duplicate-id",
        path: "/tmp/second.jsonl",
        cwd: "/work/second",
        title: "Second",
        modified: new Date(3_000),
        created: new Date(1_500),
        status: "complete",
      },
    ] as never[],
  );

  const sessions = await source.list();

  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({
    key: "omp:duplicate-id",
    ompSessionId: "duplicate-id",
    adoption: {
      state: "broken",
      reason: "Duplicate OMP session ID maps to multiple session files",
    },
  });
  expect(sessions[0]?.sessionPath).toBeUndefined();
});
