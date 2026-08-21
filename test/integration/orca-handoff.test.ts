import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { InputLeaseController } from "../../src/lease/input-lease";
import {
  executeOrcaHandoff,
  runHandoffHelper,
  type OrcaHandoffExecutionDependencies,
} from "../../src/orca/handoff-helper";
import {
  defaultDurableSessionDependencies,
  handoffRequestStore,
  handoffResultPath,
  redactedHandoffResult,
  type HandoffRequestV1,
  type SourceQuiescenceDependencies,
} from "../../src/orca/handoff";
import {
  executeStandaloneHandoff,
  type StandaloneHandoffExecutionDependencies,
} from "../../src/orca/standalone-handoff";
interface DurableFixture {
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly leafId: string;
}


async function exists(path: string): Promise<boolean> {
  return Bun.file(path).exists();
}

function quiescence(events: string[], leasePath: string): SourceQuiescenceDependencies {
  let sourceAlive = true;
  let now = 1_000;
  return {
    now: () => now,
    isProcessAlive: () => {
      events.push(sourceAlive ? "source:alive" : "source:exited");
      return sourceAlive;
    },
    leaseExists: async path => {
      const present = await exists(path);
      events.push(present ? "lease:present" : "lease:gone");
      return present;
    },
    sleep: async () => {
      now += 100;
      if (sourceAlive) {
        sourceAlive = false;
        events.push("source:exit-observed");
      } else if (await exists(leasePath)) {
        await unlink(leasePath);
        events.push("lease:released");
      }
    },
  };
}

async function durableFixture(root: string): Promise<DurableFixture> {
  const cwd = join(root, "workspace");
  const sessionDir = join(root, "agent", "sessions", "handoff-fixture");
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(sessionDir, { recursive: true })]);
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({
    role: "user",
    content: "continuity-user-turn",
    timestamp: 1_777_777_777_777,
  });
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "continuity-call",
        name: "read",
        arguments: { path: "/tmp/continuity" },
      },
    ],
    api: "openai-responses",
    provider: "openai-codex",
    model: "gpt-5.6",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 1_777_777_777_778,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "continuity-call",
    toolName: "read",
    content: [{ type: "text", text: "continuity-tool-result" }],
    isError: false,
    timestamp: 1_777_777_777_779,
  });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "continuity-assistant-complete" }],
    api: "openai-responses",
    provider: "openai-codex",
    model: "gpt-5.6",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1_777_777_777_780,
  });
  await manager.ensureOnDisk();
  await manager.flush();
  const sessionPath = manager.getSessionFile();
  const leafId = manager.getLeafId();
  if (sessionPath === undefined || leafId === null) throw new Error("handoff fixture was not durable");
  const fixture = {
    sessionId: manager.getSessionId(),
    sessionPath: await realpath(sessionPath),
    leafId,
  };
  await manager.close();
  return fixture;
}

async function captureNextProviderContext(sessionPath: string): Promise<AgentMessage[]> {
  const resumed = await SessionManager.open(sessionPath, undefined, undefined, {
    suppressBreadcrumb: true,
  });
  try {
    const context = buildSessionContext(resumed.getEntries(), resumed.getLeafId());
    return structuredClone(context.messages);
  } finally {
    await resumed.close();
  }
}

function expectCompletedContext(messages: readonly AgentMessage[]): void {
  expect(messages.map(message => message.role)).toEqual([
    "user",
    "assistant",
    "toolResult",
    "assistant",
  ]);
  expect(messages[0]).toMatchObject({ role: "user", content: "continuity-user-turn" });
  expect(messages[1]).toMatchObject({
    role: "assistant",
    content: [
      expect.objectContaining({
        type: "toolCall",
        id: "continuity-call",
        name: "read",
      }),
    ],
  });
  expect(messages[2]).toMatchObject({
    role: "toolResult",
    toolCallId: "continuity-call",
    toolName: "read",
    content: [expect.objectContaining({ type: "text", text: "continuity-tool-result" })],
  });
  expect(messages[3]).toMatchObject({
    role: "assistant",
    content: [expect.objectContaining({ type: "text", text: "continuity-assistant-complete" })],
  });
}

function request(
  fixture: DurableFixture,
  leasePath: string,
  nonce: string,
): HandoffRequestV1 {
  return {
    schemaVersion: 1,
    sourcePid: 424_242,
    sessionId: fixture.sessionId,
    sessionPath: fixture.sessionPath,
    expectedLeafId: fixture.leafId,
    worktreeSelector: "disposable-worktree",
    leasePath,
    createdAt: 1_777_777_777_777,
    nonce,
  };
}

function durableDependencies(events: string[], fixture: DurableFixture) {
  const openSession = defaultDurableSessionDependencies().openSession;
  return {
    listSessions: async () => [
      { id: fixture.sessionId, path: fixture.sessionPath },
    ],
    openSession: async (path: string) => {
      events.push("session:validate");
      const session = await openSession(path);
      return {
        getSessionId: () => session.getSessionId(),
        getLeafId: () => session.getLeafId(),
        close: async () => {
          events.push("session:closed");
          await session.close();
        },
      };
    },
  };
}

test("standalone to Orca creates no terminal until source exit, lease release, and durable leaf validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-orca-handoff-integration-"));
  const leasePath = join(root, "workspace", "locks", "input.lock");
  const requestPath = join(root, "workspace", "handoffs", "to-orca.json");
  const events: string[] = [];

  try {
    const fixture = await durableFixture(root);
    await mkdir(join(root, "workspace", "locks"), { recursive: true });
    await writeFile(leasePath, "owned", { mode: 0o600 });
    const value = request(fixture, leasePath, "11111111-1111-4111-8111-111111111111");
    expect((await handoffRequestStore(requestPath).write(value)).ok).toBe(true);

    const dependencies: OrcaHandoffExecutionDependencies = {
      ...quiescence(events, leasePath),
      ...durableDependencies(events, fixture),
      orca: {
        createTerminal: async (selector, command) => {
          events.push(`terminal:create:${selector}:${command}`);
          return { handle: "disposable-terminal", worktreeId: selector, ptyId: "disposable-pty" };
        },
        waitForTuiIdle: async handle => {
          events.push(`terminal:idle:${handle}`);
          return {
            handle,
            condition: "tui-idle",
            satisfied: true,
            status: "idle",
            exitCode: null,
          };
        },
        closeTerminal: async () => undefined,
      },
    };
    const exitCode = await runHandoffHelper("orca", requestPath, {
      now: () => 1_300,
      executeOrca: handoffRequest => executeOrcaHandoff(handoffRequest, dependencies),
      executeStandalone: async handoffRequest =>
        redactedHandoffResult(handoffRequest, false, "target_start_failed", 1_300),
    });

    expect(exitCode).toBe(0);
    expect(events).toEqual([
      "source:alive",
      "source:exit-observed",
      "source:exited",
      "lease:present",
      "lease:released",
      "lease:gone",
      "session:validate",
      "session:closed",
      `terminal:create:disposable-worktree:omp --resume ${fixture.sessionId}`,
      "terminal:idle:disposable-terminal",
    ]);
    expect(await Bun.file(handoffResultPath(requestPath)).json()).toEqual({
      schemaVersion: 1,
      ok: true,
      code: "complete",
      completedAt: 1_200,
      nonce: value.nonce,
      recoveryCommand: `omp --resume ${fixture.sessionId}`,
    });
    expectCompletedContext(await captureNextProviderContext(fixture.sessionPath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Orca to standalone helper consumes its request only after quiescence and validation, then execs the exact full ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-standalone-handoff-integration-"));
  const leasePath = join(root, "workspace", "locks", "input.lock");
  const requestPath = join(root, "workspace", "handoffs", "to-standalone.json");
  const events: string[] = [];

  try {
    const fixture = await durableFixture(root);
    await mkdir(join(root, "workspace", "locks"), { recursive: true });
    await writeFile(leasePath, "owned", { mode: 0o600 });
    const value = request(fixture, leasePath, "22222222-2222-4222-8222-222222222222");
    expect((await handoffRequestStore(requestPath).write(value)).ok).toBe(true);

    const dependencies: StandaloneHandoffExecutionDependencies = {
      ...quiescence(events, leasePath),
      ...durableDependencies(events, fixture),
      execOmp: async fullSessionId => {
        events.push(`omp:exec:${fullSessionId}`);
        expect(await exists(`${requestPath}.claimed`)).toBe(false);
        return 0;
      },
    };
    const exitCode = await runHandoffHelper("standalone", requestPath, {
      now: () => 1_300,
      executeOrca: async handoffRequest =>
        redactedHandoffResult(handoffRequest, false, "target_start_failed", 1_300),
      executeStandalone: (handoffRequest, consumeClaim) =>
        executeStandaloneHandoff(handoffRequest, dependencies, async () => {
          events.push("request:consume");
          await consumeClaim();
        }),
    });

    expect(exitCode).toBe(0);
    expect(events).toEqual([
      "source:alive",
      "source:exit-observed",
      "source:exited",
      "lease:present",
      "lease:released",
      "lease:gone",
      "session:validate",
      "session:closed",
      "request:consume",
      `omp:exec:${fixture.sessionId}`,
    ]);
    expect(await Bun.file(handoffResultPath(requestPath)).json()).toEqual({
      schemaVersion: 1,
      ok: true,
      code: "complete",
      completedAt: 1_200,
      nonce: value.nonce,
      recoveryCommand: `omp --resume ${fixture.sessionId}`,
    });
    expectCompletedContext(await captureNextProviderContext(fixture.sessionPath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("blocked InputLeaseController retries and acquires after the original owner shuts down", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-integration-"));
  const timers = {
    setInterval: () => Symbol("heartbeat"),
    clearTimer: () => undefined,
  };
  const owner = new InputLeaseController({ stateDir: root, timers });
  const blocked = new InputLeaseController({ stateDir: root, timers });
  const sessionId = "0198cf0e-9d66-7000-8000-000000000088";

  try {
    await owner.start(sessionId);
    await blocked.start(sessionId);
    expect(await blocked.beforeInput(sessionId)).toEqual({ handled: true });

    await owner.shutdown();
    expect(await blocked.beforeInput(sessionId)).toEqual({});
    expect(await exists(blocked.getLeasePath(sessionId))).toBe(true);

    await blocked.shutdown();
    expect(await exists(blocked.getLeasePath(sessionId))).toBe(false);
  } finally {
    await owner.shutdown();
    await blocked.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
