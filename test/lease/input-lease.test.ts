import { expect, test } from "bun:test";
import { lstat, mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionMode,
} from "@oh-my-pi/pi-coding-agent";
import { registerInputLeaseLifecycle } from "../../src/index";
import { FileLease, type FileLeaseOwner } from "../../src/lease/file-lease";
import {
  InputLeaseController,
  type InputLeaseManagedTimers,
} from "../../src/lease/input-lease";

interface CapturedTimer {
  readonly callback: () => void | Promise<void>;
  readonly intervalMs: number;
}

function owner(now: number): FileLeaseOwner {
  return {
    pid: process.pid,
    hostname: hostname(),
    processStart: now - 1_000,
    heartbeatAt: now,
  };
}

function captureTimers(): {
  readonly timers: InputLeaseManagedTimers;
  readonly scheduled: CapturedTimer[];
  readonly cleared: unknown[];
} {
  const scheduled: CapturedTimer[] = [];
  const cleared: unknown[] = [];
  return {
    timers: {
      setInterval(callback, intervalMs) {
        const timer = { callback, intervalMs };
        scheduled.push(timer);
        return timer;
      },
      clearTimer(timer) {
        cleared.push(timer);
      },
    },
    scheduled,
    cleared,
  };
}

async function removeTempRoot(root: string): Promise<void> {
  await rmdir(join(root, "locks"));
  await rmdir(root);
}
async function removePossiblyUnusedTempRoot(root: string): Promise<void> {
  try {
    await rmdir(join(root, "locks"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await rmdir(root);
}


async function expectMissing(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
}

function makeContext(
  state: { sessionId: string },
  timers: InputLeaseManagedTimers,
  mode: ExtensionMode = "tui",
): ExtensionContext {
  return {
    mode,
    sessionManager: {
      getSessionId: () => state.sessionId,
      getSessionDir: () => "/unused/session-dir",
    },
    setInterval: timers.setInterval,
    clearTimer: timers.clearTimer,
  } as unknown as ExtensionContext;
}

function captureHandlers() {
  const handlers = new Map<
    string,
    (event: never, ctx: ExtensionContext) => Promise<unknown> | unknown
  >();
  const pi = {
    on(name: string, handler: (event: never, ctx: ExtensionContext) => Promise<unknown>) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  return { handlers, pi };
}

test("second live owner interactive input is handled", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-conflict-"));
  const firstTimers = captureTimers();
  const secondTimers = captureTimers();
  const first = new InputLeaseController({
    stateDir: root,
    timers: firstTimers.timers,
  });
  const second = new InputLeaseController({
    stateDir: root,
    timers: secondTimers.timers,
  });

  try {
    await first.start("shared");
    await second.start("shared");

    expect(await second.beforeInput("shared")).toEqual({ handled: true });
    expect(await first.beforeInput("shared")).toEqual({});
  } finally {
    await second.shutdown();
    await first.shutdown();
    await removeTempRoot(root);
  }
});

test("a cancelled switch never releases the current lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-cancel-"));
  const timers = captureTimers();
  const controller = new InputLeaseController({ stateDir: root, timers: timers.timers });

  try {
    await controller.start("current");
    const currentPath = controller.getLeasePath("current");

    // A cancelled built-in switch emits no session_switch event.
    expect(await controller.beforeInput("current")).toEqual({});
    expect(JSON.parse(await readFile(currentPath, "utf8")).nonce).toBeString();
  } finally {
    await controller.shutdown();
    await removeTempRoot(root);
  }
});

test("successful switch releases previous and defers target until input", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-switch-"));
  const timers = captureTimers();
  const controller = new InputLeaseController({ stateDir: root, timers: timers.timers });

  try {
    await controller.start("previous");
    const previousPath = controller.getLeasePath("previous");
    const targetPath = controller.getLeasePath("target");

    await controller.switch("previous", "target");

    await expectMissing(previousPath);
    await expectMissing(targetPath);
    expect(await controller.beforeInput("target")).toEqual({});
    expect(JSON.parse(await readFile(targetPath, "utf8")).nonce).toBeString();
  } finally {
    await controller.shutdown();
    await removeTempRoot(root);
  }
});

test("shutdown never removes a replacement nonce", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-nonce-"));
  const timers = captureTimers();
  const controller = new InputLeaseController({ stateDir: root, timers: timers.timers });
  await controller.start("shared");
  const path = controller.getLeasePath("shared");
  await unlink(path);
  const replacement = await FileLease.acquire(path, owner(Date.now()));
  expect(replacement.acquired).toBe(true);
  if (!replacement.acquired) throw new Error("Expected replacement lease");

  try {
    await controller.shutdown();

    expect(JSON.parse(await readFile(path, "utf8")).nonce).toBe(replacement.lease.nonce);
  } finally {
    await replacement.lease.release();
    await removeTempRoot(root);
  }
});

test("heartbeat uses the managed timer and stops on shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-heartbeat-"));
  const timers = captureTimers();
  let now = 1_000_000;
  const controller = new InputLeaseController({
    stateDir: root,
    timers: timers.timers,
    now: () => now,
    owner: () => owner(now),
  });

  try {
    await controller.start("heartbeat");
    const path = controller.getLeasePath("heartbeat");
    const initial = JSON.parse(await readFile(path, "utf8"));
    expect(timers.scheduled).toHaveLength(1);
    expect(timers.scheduled[0]?.intervalMs).toBe(5_000);

    now += 5_000;
    await timers.scheduled[0]?.callback();

    expect(JSON.parse(await readFile(path, "utf8")).heartbeatAt).toBe(now);
    expect(initial.heartbeatAt).toBe(now - 5_000);
    await controller.shutdown();
    expect(timers.cleared).toEqual([timers.scheduled[0]]);
    await expectMissing(path);
  } finally {
    await controller.shutdown();
    await removeTempRoot(root);
  }
});

test.each(["print", "rpc", "json"] as const)(
  "%s startup leaves InputLease disabled",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), `omp-input-lease-${mode}-`));
    const { handlers, pi } = captureHandlers();
    const timers = captureTimers();
    const state = { sessionId: "non-interactive" };
    const ctx = makeContext(state, timers.timers, mode);
    registerInputLeaseLifecycle(pi, {
      env: { OMP_WORKSPACE_STATE_DIR: root },
    });

    try {
      await handlers.get("session_start")?.({ type: "session_start" } as never, ctx);

      await expectMissing(join(root, "locks", "session-non-interactive.lock"));
      expect(timers.scheduled).toHaveLength(0);
    } finally {
      await handlers.get("session_shutdown")?.(
        { type: "session_shutdown" } as never,
        ctx,
      );
      await removePossiblyUnusedTempRoot(root);
    }
  },
);

test("live-owner resume controls remain unhandled while prompts are blocked", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-resume-bypass-"));
  const firstCapture = captureHandlers();
  const secondCapture = captureHandlers();
  const firstTimers = captureTimers();
  const secondTimers = captureTimers();
  const firstState = { sessionId: "shared" };
  const secondState = { sessionId: "shared" };
  const firstContext = makeContext(firstState, firstTimers.timers);
  const secondContext = makeContext(secondState, secondTimers.timers);
  const options = { env: { OMP_WORKSPACE_STATE_DIR: root } };
  registerInputLeaseLifecycle(firstCapture.pi, options);
  registerInputLeaseLifecycle(secondCapture.pi, options);

  try {
    await firstCapture.handlers
      .get("session_start")
      ?.({ type: "session_start" } as never, firstContext);
    await secondCapture.handlers
      .get("session_start")
      ?.({ type: "session_start" } as never, secondContext);

    for (const text of [
      "  /resume  ",
      "  /resume target-session  ",
      "  /resume:target-session  ",
      "  /resume:  ",
    ]) {
      expect(
        await secondCapture.handlers.get("input")?.(
          { type: "input", source: "interactive", text } as never,
          secondContext,
        ),
      ).toBeUndefined();
    }
    for (const text of ["normal prompt", "/resumex"]) {
      expect(
        await secondCapture.handlers.get("input")?.(
          { type: "input", source: "interactive", text } as never,
          secondContext,
        ),
      ).toEqual({ handled: true });
    }
  } finally {
    await secondCapture.handlers
      .get("session_shutdown")
      ?.({ type: "session_shutdown" } as never, secondContext);
    await firstCapture.handlers
      .get("session_shutdown")
      ?.({ type: "session_shutdown" } as never, firstContext);
    await removeTempRoot(root);
  }
});

test("registers only built-in resume lifecycle hooks and interactive input", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-input-lease-hooks-"));
  const { handlers, pi } = captureHandlers();
  const timers = captureTimers();
  const state = { sessionId: "previous" };
  const ctx = makeContext(state, timers.timers);
  registerInputLeaseLifecycle(pi, {
    env: { OMP_WORKSPACE_STATE_DIR: root },
  });

  expect([...handlers.keys()]).toEqual([
    "session_start",
    "session_switch",
    "session_shutdown",
    "input",
  ]);

  try {
    await handlers.get("session_start")?.({ type: "session_start" } as never, ctx);
    const previousPath = join(root, "locks", "session-previous.lock");
    expect(JSON.parse(await readFile(previousPath, "utf8")).nonce).toBeString();

    // No session_switch is emitted for a cancelled /resume.
    expect(
      await handlers.get("input")?.(
        { type: "input", source: "interactive", text: "still previous" } as never,
        ctx,
      ),
    ).toEqual({});
    expect(JSON.parse(await readFile(previousPath, "utf8")).nonce).toBeString();

    state.sessionId = "target";
    await handlers.get("session_switch")?.(
      { type: "session_switch", reason: "resume", previousSessionFile: "/previous.jsonl" } as never,
      ctx,
    );
    const targetPath = join(root, "locks", "session-target.lock");
    await expectMissing(previousPath);
    await expectMissing(targetPath);

    expect(
      await handlers.get("input")?.(
        { type: "input", source: "rpc", text: "not interactive" } as never,
        ctx,
      ),
    ).toBeUndefined();
    await expectMissing(targetPath);

    expect(
      await handlers.get("input")?.(
        { type: "input", source: "interactive", text: "acquire target" } as never,
        ctx,
      ),
    ).toEqual({});
    expect(JSON.parse(await readFile(targetPath, "utf8")).nonce).toBeString();

    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown" } as never,
      ctx,
    );
    await expectMissing(targetPath);
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown" } as never,
      ctx,
    );
    await removeTempRoot(root);
  }
});
