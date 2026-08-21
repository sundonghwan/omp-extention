import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrcaCreatedTerminal, OrcaWaitResult } from "../../src/orca/client";
import {
  executeOrcaHandoff,
  runHandoffHelper,
  type OrcaHandoffExecutionDependencies,
} from "../../src/orca/handoff-helper";
import {
  handoffRequestStore,
  handoffResultPath,
  listHandoffResultWarnings,
  redactedHandoffResult,
  type HandoffRequestV1,
} from "../../src/orca/handoff";

const SESSION_ID = "0198cf0e-9d66-7000-8000-000000000001";
const REQUEST: HandoffRequestV1 = {
  schemaVersion: 1,
  sourcePid: 4321,
  sessionId: SESSION_ID,
  sessionPath: "/protected/session.jsonl",
  expectedLeafId: "leaf-exact",
  worktreeSelector: "worktree-full-id",
  leasePath: "/protected/locks/exact.lock",
  createdAt: 1_777_777_777_777,
  nonce: "11111111-1111-4111-8111-111111111111",
};

function createdTerminal(): OrcaCreatedTerminal {
  return { handle: "terminal-handle", worktreeId: "worktree-full-id", ptyId: "pty-id" };
}

function idleResult(): OrcaWaitResult {
  return {
    handle: "terminal-handle",
    condition: "tui-idle",
    satisfied: true,
    status: "idle",
    exitCode: null,
  };
}

function quiescingDependencies(events: string[]): OrcaHandoffExecutionDependencies {
  let phase = 0;
  return {
    now: () => 10 + phase,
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
    orca: {
      createTerminal: async (selector, command) => {
        events.push(`create:${selector}:${command}`);
        return createdTerminal();
      },
      waitForTuiIdle: async handle => {
        events.push(`wait:${handle}`);
        return idleResult();
      },
      closeTerminal: async handle => {
        events.push(`close:${handle}`);
      },
    },
  };
}

describe("Orca handoff helper", () => {
  test("does not create the target until the source exited, its exact lease disappeared, and the durable leaf matched", async () => {
    const events: string[] = [];

    const result = await executeOrcaHandoff(REQUEST, quiescingDependencies(events));

    expect(result).toEqual({
      schemaVersion: 1,
      ok: true,
      code: "complete",
      completedAt: 12,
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
      `create:worktree-full-id:omp --resume ${SESSION_ID}`,
      "wait:terminal-handle",
    ]);
  });

  test("session or leaf mismatch returns only a redacted result and never starts target OMP", async () => {
    const events: string[] = [];
    const dependencies = quiescingDependencies(events);
    dependencies.openSession = async () => ({
      getSessionId: () => "0198cf0e-9d66-7000-8000-000000000099",
      getLeafId: () => "private-leaf-that-must-not-leak",
      close: async () => undefined,
    });

    const result = await executeOrcaHandoff(REQUEST, dependencies);

    expect(result).toEqual({
      schemaVersion: 1,
      ok: false,
      code: "session_mismatch",
      completedAt: 12,
      nonce: REQUEST.nonce,
      recoveryCommand: `omp --resume ${SESSION_ID}`,
    });
    expect(JSON.stringify(result)).not.toContain("private-leaf");
    expect(events.some(event => event.startsWith("create:"))).toBe(false);
  });

  test("source timeout returns only a redacted result and never starts target OMP", async () => {
    let now = 0;
    let targetStarted = false;
    const result = await executeOrcaHandoff(REQUEST, {
      now: () => now,
      sleep: async milliseconds => { now += milliseconds; },
      isProcessAlive: () => true,
      leaseExists: async () => false,
      listSessions: async () => [],
      openSession: async () => { throw new Error("raw session path must not leak"); },
      orca: {
        createTerminal: async () => { targetStarted = true; return createdTerminal(); },
        waitForTuiIdle: async () => idleResult(),
        closeTerminal: async () => undefined,
      },
    });

    expect(result).toEqual({
      schemaVersion: 1,
      ok: false,
      code: "source_timeout",
      completedAt: 30_000,
      nonce: REQUEST.nonce,
      recoveryCommand: `omp --resume ${SESSION_ID}`,
    });
    expect(Object.keys(result).sort()).toEqual([
      "code",
      "completedAt",
      "nonce",
      "ok",
      "recoveryCommand",
      "schemaVersion",
    ]);
    expect(targetStarted).toBe(false);
  });

  test("writes mismatch results with only the protected redacted schema", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-helper-result-test-"));
    const requestPath = join(root, "handoffs", "request.json");
    try {
      expect((await handoffRequestStore(requestPath).write(REQUEST)).ok).toBe(true);
      const exitCode = await runHandoffHelper("orca", requestPath, {
        now: () => 12,
        executeOrca: request =>
          executeOrcaHandoff(request, {
            now: () => 12,
            sleep: async () => undefined,
            isProcessAlive: () => false,
            leaseExists: async () => false,
            listSessions: async () => [{ id: SESSION_ID, path: REQUEST.sessionPath }],
            openSession: async () => ({
              getSessionId: () => "0198cf0e-9d66-7000-8000-000000000099",
              getLeafId: () => "raw-private-leaf",
              close: async () => undefined,
            }),
            orca: {
              createTerminal: async () => {
                throw new Error("must not start");
              },
              waitForTuiIdle: async () => idleResult(),
              closeTerminal: async () => undefined,
            },
          }),
        executeStandalone: async request =>
          redactedHandoffResult(request, false, "target_start_failed", 12),
      });

      const resultPath = handoffResultPath(requestPath);
      const result = await Bun.file(resultPath).json();
      expect(exitCode).toBe(1);
      expect(result).toEqual({
        schemaVersion: 1,
        ok: false,
        code: "session_mismatch",
        completedAt: 12,
        nonce: REQUEST.nonce,
        recoveryCommand: `omp --resume ${SESSION_ID}`,
      });
      expect(JSON.stringify(result)).not.toContain("raw-private-leaf");
      expect((await Bun.file(resultPath).stat()).mode & 0o777).toBe(0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("durably surfaces a failed helper result with the exact recovery command and result path", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-helper-recovery-test-"));
    const requestPath = join(root, "handoffs", `${REQUEST.nonce}.request.json`);
    try {
      expect((await handoffRequestStore(requestPath).write(REQUEST)).ok).toBe(true);
      expect(
        await runHandoffHelper("orca", requestPath, {
          now: () => 12,
          executeOrca: async request =>
            redactedHandoffResult(request, false, "target_not_ready", 12),
          executeStandalone: async request =>
            redactedHandoffResult(request, false, "target_start_failed", 12),
        }),
      ).toBe(1);

      const resultPath = handoffResultPath(requestPath);
      const stored = await Bun.file(resultPath).json();
      expect(stored.recoveryCommand).toBe(`omp --resume ${SESSION_ID}`);
      expect(await listHandoffResultWarnings(root)).toEqual([
        {
          source: `handoff:${REQUEST.nonce}`,
          reason: "Handoff target_not_ready",
          recoveryCommand: `omp --resume ${SESSION_ID}`,
          resultPath,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("claims a protected request once so replay cannot start a second target", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-helper-once-test-"));
    const requestPath = join(root, "handoffs", "request.json");
    let executions = 0;
    try {
      expect((await handoffRequestStore(requestPath).write(REQUEST)).ok).toBe(true);
      const dependencies = {
        now: () => 12,
        executeOrca: async (request: HandoffRequestV1) => {
          executions += 1;
          return redactedHandoffResult(request, true, "complete", 12);
        },
        executeStandalone: async (request: HandoffRequestV1) =>
          redactedHandoffResult(request, true, "complete", 12),
      };

      expect(await runHandoffHelper("orca", requestPath, dependencies)).toBe(0);
      expect(await runHandoffHelper("orca", requestPath, dependencies)).toBe(1);
      expect(executions).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("removes the claimed request immediately before standalone exec", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-helper-exec-cleanup-test-"));
    const requestPath = join(root, "handoffs", "request.json");
    let claimPresentAtExec: boolean | undefined;
    try {
      expect((await handoffRequestStore(requestPath).write(REQUEST)).ok).toBe(true);

      const exitCode = await runHandoffHelper("standalone", requestPath, {
        now: () => 12,
        executeOrca: async request =>
          redactedHandoffResult(request, true, "complete", 12),
        executeStandalone: async (
          request: HandoffRequestV1,
          consumeClaim: () => Promise<void>,
        ) => {
          await consumeClaim();
          claimPresentAtExec = await Bun.file(`${requestPath}.claimed`).exists();
          return redactedHandoffResult(request, true, "complete", 12);
        },
      });

      expect(exitCode).toBe(0);
      expect(claimPresentAtExec).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("closes the exact created terminal when tui-idle readiness is false", async () => {
    const events: string[] = [];
    const dependencies = quiescingDependencies(events);
    dependencies.orca.waitForTuiIdle = async handle => {
      events.push(`wait:${handle}`);
      return {
        ...idleResult(),
        satisfied: false,
        status: "timeout",
      };
    };

    const result = await executeOrcaHandoff(REQUEST, dependencies);

    expect(result.code).toBe("target_not_ready");
    expect(result.ok).toBe(false);
    expect(events.at(-1)).toBe("close:terminal-handle");
  });

  test("closes the exact created terminal when readiness throws", async () => {
    const events: string[] = [];
    const dependencies = quiescingDependencies(events);
    dependencies.orca.waitForTuiIdle = async handle => {
      events.push(`wait:${handle}`);
      throw new Error("raw wait failure");
    };

    const result = await executeOrcaHandoff(REQUEST, dependencies);

    expect(result.code).toBe("target_start_failed");
    expect(result.ok).toBe(false);
    expect(events.at(-1)).toBe("close:terminal-handle");
  });

  test("distinguishes target cleanup failure after readiness failure", async () => {
    const events: string[] = [];
    const dependencies = quiescingDependencies(events);
    dependencies.orca.waitForTuiIdle = async () => ({
      ...idleResult(),
      satisfied: false,
      status: "timeout",
    });
    dependencies.orca.closeTerminal = async handle => {
      events.push(`close:${handle}`);
      throw new Error("raw close failure");
    };

    const result = await executeOrcaHandoff(REQUEST, dependencies);

    expect(result.code).toBe("target_cleanup_failed");
    expect(result.ok).toBe(false);
    expect(events.at(-1)).toBe("close:terminal-handle");
    expect(JSON.stringify(result)).not.toContain("raw close failure");
  });

  test("fails closed before opening or launching when the resume ID is duplicated", async () => {
    const events: string[] = [];
    const dependencies = quiescingDependencies(events);
    dependencies.listSessions = async () => [
      { id: SESSION_ID, path: REQUEST.sessionPath },
      { id: SESSION_ID, path: "/protected/duplicate.jsonl" },
    ];

    const result = await executeOrcaHandoff(REQUEST, dependencies);

    expect(result.code).toBe("session_mismatch");
    expect(events.some(event => event.startsWith("session:open"))).toBe(false);
    expect(events.some(event => event.startsWith("create:"))).toBe(false);
  });
});
