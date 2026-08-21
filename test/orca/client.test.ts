import { describe, expect, test } from "bun:test";
import {
  ORCA_DISCOVERY_TIMEOUT_MS,
  ORCA_READINESS_GRACE_MS,
  ORCA_READINESS_RUNNER_TIMEOUT_MS,
  ORCA_MAX_STDOUT_BYTES,
  ORCA_READINESS_TIMEOUT_MS,
  OrcaClient,
  OrcaClientError,
  type OrcaRunner,
} from "../../src/orca/client";

const commandResult = (body: unknown, exitCode = 0, stderr = "") => ({
  exitCode,
  stdout: JSON.stringify(body),
  stderr,
});

async function capturedError(operation: () => Promise<unknown>): Promise<OrcaClientError> {
  try {
    await operation();
  } catch (error) {
    expect(error).toBeInstanceOf(OrcaClientError);
    return error as OrcaClientError;
  }
  throw new Error("Expected Orca operation to fail");
}

describe("OrcaClient safety", () => {
  test("schema errors never include raw prompt output or stderr", async () => {
    const client = new OrcaClient(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, result: { prompt: "SECRET PROMPT" } }),
      stderr: "SECRET STDERR",
    }));

    const error = await capturedError(() => client.listTerminals());

    expect(error.code).toBe("invalid_schema");
    expect(String(error)).not.toContain("SECRET");
    expect(JSON.stringify(error)).not.toContain("SECRET");
  });

  test("read-only discovery uses a 15-second timeout and a 16 MiB stdout cap", async () => {
    let seenOptions: Parameters<OrcaRunner>[1] | undefined;
    const client = new OrcaClient(async (_args, options) => {
      seenOptions = options;
      return commandResult({ ok: true, result: { runtime: { reachable: true } } });
    });

    await client.status();

    expect(seenOptions?.timeoutMs).toBe(ORCA_DISCOVERY_TIMEOUT_MS);
    expect(seenOptions?.timeoutMs).toBe(15_000);
    expect(seenOptions?.maxStdoutBytes).toBe(ORCA_MAX_STDOUT_BYTES);
    expect(seenOptions?.maxStdoutBytes).toBe(16 * 1024 * 1024);
  });

  test("propagates the caller AbortSignal to the runner", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const client = new OrcaClient(async (_args, options) => {
      seenSignal = options.signal;
      return commandResult({ ok: true, result: { terminals: [] } });
    });

    await client.listTerminals({ signal: controller.signal });

    expect(seenSignal).toBe(controller.signal);
  });

  test("rejects stdout larger than 16 MiB without retaining it", async () => {
    const client = new OrcaClient(async () => ({
      exitCode: 0,
      stdout: "x".repeat(ORCA_MAX_STDOUT_BYTES + 1),
      stderr: "SECRET STDERR",
    }));

    const error = await capturedError(() => client.status());

    expect(error.code).toBe("stdout_limit");
    expect(error.command).toBe("status");
    expect(String(error)).not.toContain("SECRET");
  });

  test("parses failed envelopes while discarding the remote message", async () => {
    const client = new OrcaClient(async () =>
      commandResult(
        {
          ok: false,
          error: { code: "runtime_unavailable", message: "SECRET REMOTE MESSAGE" },
        },
        7,
        "SECRET STDERR",
      ),
    );

    const error = await capturedError(() => client.worktreePs());

    expect(error.command).toBe("worktree ps");
    expect(error.code).toBe("runtime_unavailable");
    expect(error.exitCode).toBe(7);
    expect(String(error)).not.toContain("SECRET");
    expect(Object.keys(error).sort()).toEqual(["code", "command", "exitCode", "name"]);
  });

  test("converts runner failures into redacted typed errors", async () => {
    const client = new OrcaClient(async () => {
      throw new Error("SECRET PROCESS FAILURE");
    });

    const error = await capturedError(() => client.status());

    expect(error.code).toBe("execution_failed");
    expect(String(error)).not.toContain("SECRET");
    expect("cause" in error).toBe(false);
  });

  test("returns allowlisted read-only fields and drops sensitive extras", async () => {
    const responses = [
      commandResult({
        ok: true,
        result: { runtime: { reachable: true, preview: "SECRET" }, prompt: "SECRET" },
      }),
      commandResult({
        ok: true,
        result: {
          worktrees: [
            {
              worktreeId: "wt-1",
              path: "/work/one",
              status: "active",
              lastActivityAt: 10,
              prompt: "SECRET",
              agents: [
                {
                  paneKey: "tab:leaf",
                  state: "working",
                  agentType: "codex",
                  interrupted: false,
                  updatedAt: 9,
                  lastMessage: "SECRET",
                },
              ],
            },
          ],
        },
      }),
      commandResult({
        ok: true,
        result: {
          terminals: [
            {
              handle: "term-1",
              worktreeId: "wt-1",
              worktreePath: "/work/one",
              tabId: "tab",
              leafId: "leaf",
              lastOutputAt: 11,
              preview: "SECRET",
            },
          ],
        },
      }),
    ];
    const client = new OrcaClient(async () => responses.shift()!);

    const value = [await client.status(), await client.worktreePs(), await client.listTerminals()];

    expect(JSON.stringify(value)).not.toContain("SECRET");
    expect(value).toEqual([
      { runtime: { reachable: true } },
      {
        worktrees: [
          {
            worktreeId: "wt-1",
            path: "/work/one",
            status: "active",
            lastActivityAt: 10,
            agents: [
              {
                paneKey: "tab:leaf",
                state: "working",
                agentType: "codex",
                interrupted: false,
                updatedAt: 9,
              },
            ],
          },
        ],
      },
      {
        terminals: [
          {
            handle: "term-1",
            worktreeId: "wt-1",
            worktreePath: "/work/one",
            tabId: "tab",
            leafId: "leaf",
            lastOutputAt: 11,
          },
        ],
      },
    ]);
  });
});

describe("OrcaClient actions", () => {
  test("invokes action commands only when their method is called and validates typed results", async () => {
    const calls: Array<{ args: readonly string[]; timeoutMs: number }> = [];
    const runner: OrcaRunner = async (args, options) => {
      calls.push({ args, timeoutMs: options.timeoutMs });
      const command = args.slice(0, 2).join(" ");
      if (command === "terminal switch") {
        return commandResult({ ok: true, result: {} });
      }
      if (command === "terminal create") {
        return commandResult({
          ok: true,
          result: { terminal: { handle: "term-new", worktreeId: "wt-1", ptyId: "pty-1" } },
        });
      }
      if (command === "terminal wait") {
        return commandResult({
          ok: true,
          result: {
            wait: {
              handle: "term-new",
              condition: "tui-idle",
              satisfied: true,
              status: "idle",
              exitCode: null,
            },
          },
        });
      }
      return commandResult({ ok: true, result: {} });
    };
    const client = new OrcaClient(runner);

    expect(calls).toHaveLength(0);
    await client.switchTerminal("term-new");
    expect(await client.createTerminal("path:/work/one", "omp")).toEqual({
      handle: "term-new",
      worktreeId: "wt-1",
      ptyId: "pty-1",
    });
    expect(await client.waitForTuiIdle("term-new")).toEqual({
      handle: "term-new",
      condition: "tui-idle",
      satisfied: true,
      status: "idle",
      exitCode: null,
    });
    await client.closeTerminal("term-new");

    expect(calls).toEqual([
      {
        args: ["terminal", "switch", "--terminal", "term-new", "--json"],
        timeoutMs: ORCA_DISCOVERY_TIMEOUT_MS,
      },
      {
        args: [
          "terminal",
          "create",
          "--worktree",
          "path:/work/one",
          "--command",
          "omp",
          "--json",
        ],
        timeoutMs: ORCA_DISCOVERY_TIMEOUT_MS,
      },
      {
        args: [
          "terminal",
          "wait",
          "--terminal",
          "term-new",
          "--for",
          "tui-idle",
          "--timeout-ms",
          String(ORCA_READINESS_TIMEOUT_MS),
          "--json",
        ],
        timeoutMs: ORCA_READINESS_RUNNER_TIMEOUT_MS,
      },
      {
        args: ["terminal", "close", "--terminal", "term-new", "--json"],
        timeoutMs: ORCA_DISCOVERY_TIMEOUT_MS,
      },
    ]);
  });

  test("keeps the CLI wait at 60 seconds while the outer runner allows grace for typed output", async () => {
    let cliTimeoutMs: number | undefined;
    let runnerTimeoutMs: number | undefined;
    const client = new OrcaClient(async (args, options) => {
      cliTimeoutMs = Number(args[args.indexOf("--timeout-ms") + 1]);
      runnerTimeoutMs = options.timeoutMs;
      return commandResult({
        ok: true,
        result: {
          wait: {
            handle: "term-wait",
            condition: "tui-idle",
            satisfied: false,
            status: "timeout",
            exitCode: null,
          },
        },
      });
    });

    const result = await client.waitForTuiIdle("term-wait");

    expect(cliTimeoutMs).toBe(60_000);
    expect(cliTimeoutMs).toBe(ORCA_READINESS_TIMEOUT_MS);
    expect(runnerTimeoutMs).toBe(ORCA_READINESS_RUNNER_TIMEOUT_MS);
    expect(runnerTimeoutMs).toBe(ORCA_READINESS_TIMEOUT_MS + ORCA_READINESS_GRACE_MS);
    expect(runnerTimeoutMs!).toBeGreaterThan(cliTimeoutMs!);
    expect(result).toEqual({
      handle: "term-wait",
      condition: "tui-idle",
      satisfied: false,
      status: "timeout",
      exitCode: null,
    });
  });
});
