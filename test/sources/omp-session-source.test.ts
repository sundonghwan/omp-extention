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
