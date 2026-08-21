import type { Subprocess } from "bun";

export const ORCA_DISCOVERY_TIMEOUT_MS = 15_000;
export const ORCA_READINESS_TIMEOUT_MS = 60_000;
export const ORCA_READINESS_GRACE_MS = 5_000;
export const ORCA_READINESS_RUNNER_TIMEOUT_MS =
  ORCA_READINESS_TIMEOUT_MS + ORCA_READINESS_GRACE_MS;
export const ORCA_MAX_STDOUT_BYTES = 16 * 1024 * 1024;

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface OrcaRunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
}

export type OrcaRunner = (
  args: readonly string[],
  options: OrcaRunOptions,
) => Promise<CommandResult>;

export interface OrcaCallOptions {
  readonly signal?: AbortSignal;
}

export interface OrcaStatus {
  readonly runtime: {
    readonly reachable: boolean;
  };
}

export interface OrcaAgent {
  readonly paneKey: string;
  readonly state?: string;
  readonly agentType: string;
  readonly interrupted?: boolean;
  readonly updatedAt?: number;
}

export interface OrcaWorktree {
  readonly worktreeId: string;
  readonly path: string;
  readonly lastActivityAt?: number;
  readonly status?: string;
  readonly agents: readonly OrcaAgent[];
}

export interface OrcaWorktreePs {
  readonly worktrees: readonly OrcaWorktree[];
}

export interface OrcaTerminal {
  readonly handle: string;
  readonly worktreeId: string;
  readonly worktreePath: string;
  readonly tabId: string;
  readonly leafId: string;
  readonly lastOutputAt?: number;
}

export interface OrcaTerminalList {
  readonly terminals: readonly OrcaTerminal[];
}

export interface OrcaCreatedTerminal {
  readonly handle: string;
  readonly worktreeId: string;
  readonly ptyId: string;
}

export interface OrcaWaitResult {
  readonly handle: string;
  readonly condition: string;
  readonly satisfied: boolean;
  readonly status: string;
  readonly exitCode: number | null;
}

export type OrcaClientErrorCode =
  | "aborted"
  | "timeout"
  | "stdout_limit"
  | "execution_failed"
  | "invalid_json"
  | "invalid_schema"
  | "process_failed"
  | "remote_error"
  | (string & {});

export class OrcaClientError extends Error {
  readonly command: string;
  readonly code: OrcaClientErrorCode;
  readonly exitCode?: number;

  constructor(command: string, code: OrcaClientErrorCode, exitCode?: number) {
    super(`Orca ${command} failed (${code})`);
    this.name = "OrcaClientError";
    this.command = command;
    this.code = code;
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

type UnknownRecord = Record<string, unknown>;
type RunnerFailureCode = "aborted" | "timeout" | "stdout_limit";

class InvalidSchemaError extends Error {}

class RunnerFailure extends Error {
  constructor(readonly code: RunnerFailureCode) {
    super(code);
  }
}

function record(value: unknown): UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidSchemaError();
  }
  return value as UnknownRecord;
}

function stringField(value: UnknownRecord, key: string): string {
  const field = value[key];
  if (typeof field !== "string") throw new InvalidSchemaError();
  return field;
}

function booleanField(value: UnknownRecord, key: string): boolean {
  const field = value[key];
  if (typeof field !== "boolean") throw new InvalidSchemaError();
  return field;
}

function numberField(value: UnknownRecord, key: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isFinite(field)) throw new InvalidSchemaError();
  return field;
}

function optionalStringField(value: UnknownRecord, key: string): string | undefined {
  return value[key] === undefined ? undefined : stringField(value, key);
}

function optionalBooleanField(value: UnknownRecord, key: string): boolean | undefined {
  return value[key] === undefined ? undefined : booleanField(value, key);
}

function optionalNumberField(value: UnknownRecord, key: string): number | undefined {
  return value[key] === undefined ? undefined : numberField(value, key);
}

function arrayField(value: UnknownRecord, key: string): readonly unknown[] {
  const field = value[key];
  if (!Array.isArray(field)) throw new InvalidSchemaError();
  return field;
}

function remoteCode(value: string): string {
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(value) ? value : "remote_error";
}

function projectAgent(value: unknown): OrcaAgent {
  const agent = record(value);
  const state = optionalStringField(agent, "state");
  const interrupted = optionalBooleanField(agent, "interrupted");
  const updatedAt = optionalNumberField(agent, "updatedAt");
  return {
    paneKey: stringField(agent, "paneKey"),
    agentType: stringField(agent, "agentType"),
    ...(state === undefined ? {} : { state }),
    ...(interrupted === undefined ? {} : { interrupted }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

function projectWorktree(value: unknown): OrcaWorktree {
  const worktree = record(value);
  const lastActivityAt = optionalNumberField(worktree, "lastActivityAt");
  const status = optionalStringField(worktree, "status");
  return {
    worktreeId: stringField(worktree, "worktreeId"),
    path: stringField(worktree, "path"),
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    ...(status === undefined ? {} : { status }),
    agents: arrayField(worktree, "agents").map(projectAgent),
  };
}

function projectTerminal(value: unknown): OrcaTerminal {
  const terminal = record(value);
  const lastOutputAt = optionalNumberField(terminal, "lastOutputAt");
  return {
    handle: stringField(terminal, "handle"),
    worktreeId: stringField(terminal, "worktreeId"),
    worktreePath: stringField(terminal, "worktreePath"),
    tabId: stringField(terminal, "tabId"),
    leafId: stringField(terminal, "leafId"),
    ...(lastOutputAt === undefined ? {} : { lastOutputAt }),
  };
}

function projectStatus(value: unknown): OrcaStatus {
  const result = record(value);
  const runtime = record(result.runtime);
  return { runtime: { reachable: booleanField(runtime, "reachable") } };
}

function projectWorktreePs(value: unknown): OrcaWorktreePs {
  const result = record(value);
  return { worktrees: arrayField(result, "worktrees").map(projectWorktree) };
}

function projectTerminalList(value: unknown): OrcaTerminalList {
  const result = record(value);
  return { terminals: arrayField(result, "terminals").map(projectTerminal) };
}

function projectCreatedTerminal(value: unknown): OrcaCreatedTerminal {
  const terminal = record(record(value).terminal);
  return {
    handle: stringField(terminal, "handle"),
    worktreeId: stringField(terminal, "worktreeId"),
    ptyId: stringField(terminal, "ptyId"),
  };
}

function projectWaitResult(value: unknown): OrcaWaitResult {
  const wait = record(record(value).wait);
  const exitCodeValue = wait.exitCode;
  if (exitCodeValue !== null && (typeof exitCodeValue !== "number" || !Number.isFinite(exitCodeValue))) {
    throw new InvalidSchemaError();
  }
  return {
    handle: stringField(wait, "handle"),
    condition: stringField(wait, "condition"),
    satisfied: booleanField(wait, "satisfied"),
    status: stringField(wait, "status"),
    exitCode: exitCodeValue,
  };
}

function validateAcknowledgement(value: unknown): void {
  if (value !== undefined) record(value);
}

function killProcessTree(processId: number): void {
  try {
    if (process.platform !== "win32") process.kill(-processId, "SIGKILL");
    else process.kill(processId, "SIGKILL");
  } catch {
    // The process may already have exited.
  }
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimit: () => void,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let byteCount = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      byteCount += value.byteLength;
      if (byteCount > maxBytes) {
        onLimit();
        throw new RunnerFailure("stdout_limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(byteCount);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export const runOrcaCommand: OrcaRunner = async (args, options) => {
  if (options.signal?.aborted) throw new RunnerFailure("aborted");

  const controller = new AbortController();
  let failureCode: "aborted" | "timeout" | undefined;
  const abortFromCaller = () => {
    failureCode = "aborted";
    controller.abort();
  };
  options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => {
    failureCode = "timeout";
    controller.abort();
  }, options.timeoutMs);

  let subprocess: Subprocess<"ignore", "pipe", "pipe">;
  try {
    subprocess = Bun.spawn(["orca", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
      signal: controller.signal,
      killSignal: "SIGKILL",
    });
  } catch {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
    throw new Error("Orca command could not start");
  }

  const kill = () => killProcessTree(subprocess.pid);
  controller.signal.addEventListener("abort", kill, { once: true });
  try {
    const [exitCode, [stdout, stderr]] = await Promise.all([
      subprocess.exited,
      Promise.all([
        readBounded(subprocess.stdout, options.maxStdoutBytes, kill),
        readBounded(subprocess.stderr, options.maxStdoutBytes, kill),
      ]),
    ]);
    if (failureCode !== undefined) throw new RunnerFailure(failureCode);
    return { exitCode, stdout, stderr };
  } catch (error) {
    kill();
    await subprocess.exited.catch(() => undefined);
    if (error instanceof RunnerFailure) throw error;
    if (failureCode !== undefined) throw new RunnerFailure(failureCode);
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
    controller.signal.removeEventListener("abort", kill);
  }
};

export class OrcaClient {
  constructor(private readonly runner: OrcaRunner = runOrcaCommand) {}

  async status(options: OrcaCallOptions = {}): Promise<OrcaStatus> {
    return this.call("status", ["status", "--json"], projectStatus, options);
  }

  async worktreePs(options: OrcaCallOptions = {}): Promise<OrcaWorktreePs> {
    return this.call("worktree ps", ["worktree", "ps", "--json"], projectWorktreePs, options);
  }

  async listTerminals(options: OrcaCallOptions = {}): Promise<OrcaTerminalList> {
    return this.call(
      "terminal list",
      ["terminal", "list", "--json"],
      projectTerminalList,
      options,
    );
  }

  async switchTerminal(handle: string, options: OrcaCallOptions = {}): Promise<void> {
    await this.call(
      "terminal switch",
      ["terminal", "switch", "--terminal", handle, "--json"],
      validateAcknowledgement,
      options,
    );
  }

  async createTerminal(
    worktreeSelector: string,
    command: string,
    options: OrcaCallOptions = {},
  ): Promise<OrcaCreatedTerminal> {
    return this.call(
      "terminal create",
      [
        "terminal",
        "create",
        "--worktree",
        worktreeSelector,
        "--command",
        command,
        "--json",
      ],
      projectCreatedTerminal,
      options,
    );
  }

  async waitForTuiIdle(handle: string, options: OrcaCallOptions = {}): Promise<OrcaWaitResult> {
    return this.call(
      "terminal wait",
      [
        "terminal",
        "wait",
        "--terminal",
        handle,
        "--for",
        "tui-idle",
        "--timeout-ms",
        String(ORCA_READINESS_TIMEOUT_MS),
        "--json",
      ],
      projectWaitResult,
      options,
      ORCA_READINESS_RUNNER_TIMEOUT_MS,
    );
  }

  async closeTerminal(handle: string, options: OrcaCallOptions = {}): Promise<void> {
    await this.call(
      "terminal close",
      ["terminal", "close", "--terminal", handle, "--json"],
      validateAcknowledgement,
      options,
    );
  }

  private async call<T>(
    command: string,
    args: readonly string[],
    project: (value: unknown) => T,
    options: OrcaCallOptions,
    timeoutMs = ORCA_DISCOVERY_TIMEOUT_MS,
  ): Promise<T> {
    let response: CommandResult;
    try {
      response = await this.runner(args, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs,
        maxStdoutBytes: ORCA_MAX_STDOUT_BYTES,
      });
    } catch (error) {
      const code =
        error instanceof RunnerFailure
          ? error.code
          : options.signal?.aborted
            ? "aborted"
            : "execution_failed";
      throw new OrcaClientError(command, code);
    }

    if (Buffer.byteLength(response.stdout) > ORCA_MAX_STDOUT_BYTES) {
      throw new OrcaClientError(command, "stdout_limit", response.exitCode);
    }

    let envelope: UnknownRecord;
    try {
      envelope = record(JSON.parse(response.stdout));
    } catch (error) {
      if (error instanceof InvalidSchemaError) {
        throw new OrcaClientError(command, "invalid_schema", response.exitCode);
      }
      throw new OrcaClientError(command, "invalid_json", response.exitCode);
    }

    let result: unknown;
    try {
      const ok = booleanField(envelope, "ok");
      if (!ok) {
        const remoteError = record(envelope.error);
        const code = remoteCode(stringField(remoteError, "code"));
        stringField(remoteError, "message");
        throw new OrcaClientError(command, code, response.exitCode);
      }
      result = envelope.result;
    } catch (error) {
      if (error instanceof OrcaClientError) throw error;
      throw new OrcaClientError(command, "invalid_schema", response.exitCode);
    }

    if (response.exitCode !== 0) {
      throw new OrcaClientError(command, "process_failed", response.exitCode);
    }

    try {
      return project(result);
    } catch {
      throw new OrcaClientError(command, "invalid_schema", response.exitCode);
    }
  }
}
