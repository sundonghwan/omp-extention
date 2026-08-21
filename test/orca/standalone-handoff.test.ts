import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { OrcaWorktree } from "../../src/orca/client";
import type { HandoffRequestV1 } from "../../src/orca/handoff";
import {
  executeStandaloneHandoff,
  prepareStandaloneHandoff,
  type StandaloneHandoffExecutionDependencies,
} from "../../src/orca/standalone-handoff";

const SESSION_ID = "0198cf0e-9d66-7000-8000-000000000001";
const REQUEST: HandoffRequestV1 = {
  schemaVersion: 1,
  sourcePid: 9876,
  sessionId: SESSION_ID,
  sessionPath: "/protected/session.jsonl",
  expectedLeafId: "leaf-exact",
  worktreeSelector: "worktree-full-id",
  leasePath: "/protected/locks/exact.lock",
  createdAt: 1_777_777_777_777,
  nonce: "11111111-1111-4111-8111-111111111111",
};

function worktree(path: string): OrcaWorktree {
  return { worktreeId: "worktree-full-id", path, agents: [] };
}

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "omp-standalone-handoff-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function dependencies(events: string[]): StandaloneHandoffExecutionDependencies {
  let phase = 0;
  return {
    now: () => 100 + phase,
    sleep: async () => { phase += 1; },
    isProcessAlive: () => {
      const alive = phase < 1;
      events.push(alive ? "source:alive" : "source:exited");
      return alive;
    },
    leaseExists: async () => {
      const exists = phase < 2;
      events.push(exists ? "lease:present" : "lease:gone");
      return exists;
    },
    listSessions: async () => {
      events.push("sessions:list");
      return [{ id: SESSION_ID, path: REQUEST.sessionPath }];
    },
    openSession: async path => {
      events.push(`session:open:${path}`);
      return {
        getSessionId: () => SESSION_ID,
        getLeafId: () => "leaf-exact",
        close: async () => { events.push("session:close"); },
      };
    },
    execOmp: fullId => {
      events.push(`exec:omp --resume ${fullId}`);
      return Promise.resolve(0);
    },
  };
}

describe("standalone handoff", () => {
  test("prepares the visible wrapper command around a protected request", async () => {
    await withTempRoot(async root => {
      const cwd = join(root, "work tree");
      const sessionPath = join(root, "session.jsonl");
      await mkdir(cwd);
      await writeFile(sessionPath, "{}\n");

      const prepared = await prepareStandaloneHandoff(
        {
          sourcePid: 9876,
          orca: { worktreePs: async () => ({ worktrees: [worktree(cwd)] }) },
          inputLease: { getLeasePath: () => join(root, "locks", "exact.lock") },
          sessionManager: {
            getCwd: () => cwd,
            getSessionId: () => SESSION_ID,
            getSessionFile: () => sessionPath,
            getLeafId: () => "leaf-exact",
            isSessionOnDisk: () => true,
          },
        },
        {
          now: () => 1_777_777_777_777,
          randomUUID: () => "11111111-1111-4111-8111-111111111111",
        },
      );

      expect(prepared.command).toBe(
        `omp-workspace-handoff --mode standalone --request '${prepared.requestPath}'`,
      );
      expect(await Bun.file(prepared.requestPath).json()).toMatchObject({
        sessionId: SESSION_ID,
        expectedLeafId: "leaf-exact",
        worktreeSelector: "worktree-full-id",
      });
    });
  });

  test("refuses to exec OMP until the Orca source exited, its lease disappeared, and the exact durable leaf matched", async () => {
    const events: string[] = [];

    const result = await executeStandaloneHandoff(
      REQUEST,
      dependencies(events),
      async () => {
        events.push("claim:consumed");
      },
    );

    expect(result).toEqual({
      schemaVersion: 1,
      ok: true,
      code: "complete",
      completedAt: 102,
      nonce: REQUEST.nonce,
      recoveryCommand: `omp --resume ${SESSION_ID}`,
    });
    expect(events).toEqual([
      "source:alive",
      "source:exited",
      "lease:present",
      "lease:gone",
      "sessions:list",
      "session:open:/protected/session.jsonl",
      "session:close",
      "claim:consumed",
      `exec:omp --resume ${SESSION_ID}`,
    ]);
  });

  test("never execs OMP when the durable leaf does not match", async () => {
    const events: string[] = [];
    const deps = dependencies(events);
    deps.openSession = async () => ({
      getSessionId: () => SESSION_ID,
      getLeafId: () => "other-private-leaf",
      close: async () => undefined,
    });

    const result = await executeStandaloneHandoff(REQUEST, deps);

    expect(result).toEqual({
      schemaVersion: 1,
      ok: false,
      code: "session_mismatch",
      completedAt: 102,
      nonce: REQUEST.nonce,
      recoveryCommand: `omp --resume ${SESSION_ID}`,
    });
    expect(JSON.stringify(result)).not.toContain("other-private-leaf");
    expect(events.some(event => event.startsWith("exec:"))).toBe(false);
  });

  test("returns a redacted failure after claim consumption when exec setup fails", async () => {
    const events: string[] = [];
    const deps = dependencies(events);
    deps.execOmp = () => {
      events.push("exec:setup-failed");
      throw new Error("raw executable lookup failure");
    };

    const result = await executeStandaloneHandoff(
      REQUEST,
      deps,
      async () => {
        events.push("claim:consumed");
      },
    );

    expect(result).toEqual({
      schemaVersion: 1,
      ok: false,
      code: "target_start_failed",
      completedAt: 102,
      nonce: REQUEST.nonce,
      recoveryCommand: `omp --resume ${SESSION_ID}`,
    });
    expect(events.slice(-2)).toEqual(["claim:consumed", "exec:setup-failed"]);
    expect(JSON.stringify(result)).not.toContain("executable lookup");
  });

  test("never execs OMP while the Orca source PID remains alive through timeout", async () => {
    let now = 0;
    let execCount = 0;

    const result = await executeStandaloneHandoff(REQUEST, {
      now: () => now,
      sleep: async milliseconds => { now += milliseconds; },
      isProcessAlive: () => true,
      leaseExists: async () => false,
      listSessions: async () => [],
      openSession: async () => { throw new Error("must not open while source is alive"); },
      execOmp: () => { execCount += 1; return Promise.resolve(0); },
    });

    expect(result.code).toBe("source_timeout");
    expect(execCount).toBe(0);
  });
});
