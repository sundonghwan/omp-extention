import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { ProtectedJsonStore } from "../adoption/protected-files";
import type { OrcaClient, OrcaWorktree } from "./client";

export const HANDOFF_SOURCE_TIMEOUT_MS = 30_000;
const HANDOFF_POLL_INTERVAL_MS = 100;
const HANDOFF_REQUEST_SCHEMA_VERSION = 1;
const HANDOFF_RESULT_SCHEMA_VERSION = 1;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type HandoffMode = "orca" | "standalone";

export interface HandoffRequestV1 {
  readonly schemaVersion: 1;
  readonly sourcePid: number;
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly expectedLeafId: string;
  readonly worktreeSelector: string;
  readonly leasePath: string;
  readonly createdAt: number;
  readonly nonce: string;
}

export type HandoffResultCode =
  | "complete"
  | "invalid_request"
  | "source_timeout"
  | "lease_timeout"
  | "session_mismatch"
  | "target_start_failed"
  | "target_not_ready";

export interface HandoffResultV1 {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly code: HandoffResultCode;
  readonly completedAt: number;
  readonly nonce: string;
}

export type HandoffErrorCode =
  | "cwd_unavailable"
  | "worktree_unavailable"
  | "worktree_not_found"
  | "worktree_ambiguous"
  | "invalid_source_pid"
  | "invalid_session_id"
  | "session_not_durable"
  | "invalid_leaf_id"
  | "invalid_lease_path"
  | "request_write_failed"
  | "helper_spawn_failed";

export class HandoffError extends Error {
  constructor(readonly code: HandoffErrorCode) {
    super(code);
    this.name = "HandoffError";
  }
}

export interface HandoffSessionManager {
  getCwd(): string;
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getLeafId(): string | null;
  isSessionOnDisk(): boolean;
}

export interface HandoffInputLease {
  getLeasePath(sessionId: string): string;
}

export interface HandoffPreparationInput {
  readonly sourcePid?: number;
  readonly orca: Pick<OrcaClient, "worktreePs">;
  readonly inputLease: HandoffInputLease;
  readonly sessionManager: HandoffSessionManager;
}

export interface HandoffPreparedRequest {
  readonly requestPath: string;
  readonly request: HandoffRequestV1;
}

export type SpawnHandoffResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface HandoffSpawnOptions {
  readonly detached?: boolean;
  readonly stdin: "ignore" | "inherit";
  readonly stdout: "ignore" | "inherit";
  readonly stderr: "ignore" | "inherit";
}

export type HandoffSpawner = (
  command: string[],
  options: HandoffSpawnOptions,
) => { unref(): void };

export interface HandoffPreparationDependencies {
  readonly now?: () => number;
  readonly randomUUID?: () => string;
  readonly spawnHelper?: (
    mode: HandoffMode,
    requestPath: string,
  ) => Promise<SpawnHandoffResult> | SpawnHandoffResult;
}

export interface DurableSessionView {
  getSessionId(): string;
  getLeafId(): string | null;
  close(): Promise<void>;
}

export interface SourceQuiescenceDependencies {
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  isProcessAlive: (pid: number) => boolean;
  leaseExists: (path: string) => Promise<boolean>;
}

export interface DurableSessionDependencies {
  openSession: (path: string) => Promise<DurableSessionView>;
}


function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isSafeString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4_096 &&
    !/[\0\r\n]/.test(value)
  );
}

export function isHandoffRequestV1(value: unknown): value is HandoffRequestV1 {
  if (typeof value !== "object" || value === null) return false;
  const fields = value as Record<string, unknown>;
  if (
    !hasExactKeys(fields, [
      "schemaVersion",
      "sourcePid",
      "sessionId",
      "sessionPath",
      "expectedLeafId",
      "worktreeSelector",
      "leasePath",
      "createdAt",
      "nonce",
    ])
  ) {
    return false;
  }
  return (
    fields.schemaVersion === HANDOFF_REQUEST_SCHEMA_VERSION &&
    typeof fields.sourcePid === "number" &&
    Number.isSafeInteger(fields.sourcePid) &&
    fields.sourcePid > 0 &&
    typeof fields.sessionId === "string" &&
    UUID_PATTERN.test(fields.sessionId) &&
    isSafeString(fields.sessionPath) &&
    isAbsolute(fields.sessionPath) &&
    isSafeString(fields.expectedLeafId) &&
    isSafeString(fields.worktreeSelector) &&
    isSafeString(fields.leasePath) &&
    isAbsolute(fields.leasePath) &&
    typeof fields.createdAt === "number" &&
    Number.isFinite(fields.createdAt) &&
    typeof fields.nonce === "string" &&
    UUID_PATTERN.test(fields.nonce)
  );
}

export function isHandoffResultV1(value: unknown): value is HandoffResultV1 {
  if (typeof value !== "object" || value === null) return false;
  const fields = value as Record<string, unknown>;
  if (!hasExactKeys(fields, ["schemaVersion", "ok", "code", "completedAt", "nonce"])) {
    return false;
  }
  return (
    fields.schemaVersion === HANDOFF_RESULT_SCHEMA_VERSION &&
    typeof fields.ok === "boolean" &&
    (fields.code === "complete" ||
      fields.code === "invalid_request" ||
      fields.code === "source_timeout" ||
      fields.code === "lease_timeout" ||
      fields.code === "session_mismatch" ||
      fields.code === "target_start_failed" ||
      fields.code === "target_not_ready") &&
    typeof fields.completedAt === "number" &&
    Number.isFinite(fields.completedAt) &&
    typeof fields.nonce === "string" &&
    UUID_PATTERN.test(fields.nonce)
  );
}

export function handoffRequestStore(path: string): ProtectedJsonStore<HandoffRequestV1> {
  return new ProtectedJsonStore(path, {
    schemaVersion: HANDOFF_REQUEST_SCHEMA_VERSION,
    validate: isHandoffRequestV1,
  });
}

export function handoffResultPath(requestPath: string): string {
  return `${requestPath}.result`;
}

export function handoffResultStore(path: string): ProtectedJsonStore<HandoffResultV1> {
  return new ProtectedJsonStore(path, {
    schemaVersion: HANDOFF_RESULT_SCHEMA_VERSION,
    validate: isHandoffResultV1,
  });
}

export async function selectOrcaWorktree(
  cwd: string,
  worktrees: readonly OrcaWorktree[],
): Promise<OrcaWorktree> {
  let canonicalCwd: string;
  try {
    canonicalCwd = await realpath(cwd);
  } catch {
    throw new HandoffError("cwd_unavailable");
  }

  const matches: Array<{ worktree: OrcaWorktree; canonicalPath: string }> = [];
  for (const worktree of worktrees) {
    if (worktree.worktreeId.trim().length === 0) continue;
    let canonicalPath: string;
    try {
      canonicalPath = await realpath(worktree.path);
    } catch {
      continue;
    }
    const descendant = relative(canonicalPath, canonicalCwd);
    if (
      descendant === "" ||
      (descendant !== ".." &&
        !descendant.startsWith(`..${sep}`) &&
        !isAbsolute(descendant))
    ) {
      matches.push({ worktree, canonicalPath });
    }
  }

  if (matches.length === 0) throw new HandoffError("worktree_not_found");
  const longest = Math.max(...matches.map(match => match.canonicalPath.length));
  const best = matches.filter(match => match.canonicalPath.length === longest);
  if (best.length !== 1) throw new HandoffError("worktree_ambiguous");
  return best[0]!.worktree;
}

async function canonicalSessionPath(sessionManager: HandoffSessionManager): Promise<string> {
  const path = sessionManager.getSessionFile();
  if (!sessionManager.isSessionOnDisk() || path === undefined || !isAbsolute(path)) {
    throw new HandoffError("session_not_durable");
  }
  try {
    const canonical = await realpath(path);
    const metadata = await stat(canonical);
    if (!metadata.isFile()) throw new HandoffError("session_not_durable");
    return canonical;
  } catch (error) {
    if (error instanceof HandoffError) throw error;
    throw new HandoffError("session_not_durable");
  }
}

export async function prepareHandoffRequest(
  input: HandoffPreparationInput,
  dependencies: HandoffPreparationDependencies = {},
): Promise<HandoffPreparedRequest> {
  const sourcePid = input.sourcePid ?? process.pid;
  if (!Number.isSafeInteger(sourcePid) || sourcePid <= 0) {
    throw new HandoffError("invalid_source_pid");
  }

  const sessionId = input.sessionManager.getSessionId();
  if (!UUID_PATTERN.test(sessionId)) throw new HandoffError("invalid_session_id");
  const expectedLeafId = input.sessionManager.getLeafId();
  if (!isSafeString(expectedLeafId)) throw new HandoffError("invalid_leaf_id");
  const sessionPath = await canonicalSessionPath(input.sessionManager);

  const leasePath = input.inputLease.getLeasePath(sessionId);
  if (
    !isAbsolute(leasePath) ||
    resolve(leasePath) !== leasePath ||
    basename(dirname(leasePath)) !== "locks"
  ) {
    throw new HandoffError("invalid_lease_path");
  }

  let worktrees: readonly OrcaWorktree[];
  try {
    worktrees = (await input.orca.worktreePs()).worktrees;
  } catch {
    throw new HandoffError("worktree_unavailable");
  }
  const worktree = await selectOrcaWorktree(input.sessionManager.getCwd(), worktrees);

  const makeUuid = dependencies.randomUUID ?? randomUUID;
  const nonce = makeUuid();
  if (!UUID_PATTERN.test(nonce)) throw new HandoffError("request_write_failed");
  const request: HandoffRequestV1 = {
    schemaVersion: HANDOFF_REQUEST_SCHEMA_VERSION,
    sourcePid,
    sessionId,
    sessionPath,
    expectedLeafId,
    worktreeSelector: worktree.worktreeId,
    leasePath,
    createdAt: (dependencies.now ?? Date.now)(),
    nonce,
  };
  const stateDirectory = dirname(dirname(leasePath));
  const requestPath = join(stateDirectory, "handoffs", `${nonce}.request.json`);
  const written = await handoffRequestStore(requestPath).write(request);
  if (!written.ok) throw new HandoffError("request_write_failed");
  return { requestPath, request };
}

export async function prepareOrcaHandoff(
  input: HandoffPreparationInput,
  dependencies: HandoffPreparationDependencies = {},
): Promise<HandoffPreparedRequest> {
  const prepared = await prepareHandoffRequest(input, dependencies);
  const spawn = dependencies.spawnHelper ?? spawnHandoffHelper;
  const spawned = await spawn("orca", prepared.requestPath);
  if (!spawned.ok) throw new HandoffError("helper_spawn_failed");
  return prepared;
}

export function spawnHandoffHelper(
  mode: HandoffMode,
  requestPath: string,
  spawn: HandoffSpawner = (command, options) => Bun.spawn(command, options),
): SpawnHandoffResult {
  if (!isAbsolute(requestPath)) {
    return { ok: false, reason: "Handoff helper could not be started" };
  }
  const helperPath = fileURLToPath(new URL("./handoff-helper.ts", import.meta.url));
  try {
    const child = spawn(
      [process.execPath, helperPath, "--mode", mode, "--request", requestPath],
      mode === "orca"
        ? { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }
        : { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
    );
    child.unref();
    return { ok: true };
  } catch {
    return { ok: false, reason: "Handoff helper could not be started" };
  }
}

export function redactedHandoffResult(
  request: Pick<HandoffRequestV1, "nonce">,
  ok: boolean,
  code: HandoffResultCode,
  completedAt: number,
): HandoffResultV1 {
  return {
    schemaVersion: HANDOFF_RESULT_SCHEMA_VERSION,
    ok,
    code,
    completedAt,
    nonce: request.nonce,
  };
}

export async function waitForSourceQuiescence(
  request: HandoffRequestV1,
  dependencies: SourceQuiescenceDependencies,
): Promise<"ready" | "source_timeout" | "lease_timeout"> {
  const deadline = dependencies.now() + HANDOFF_SOURCE_TIMEOUT_MS;
  while (dependencies.isProcessAlive(request.sourcePid)) {
    const remaining = deadline - dependencies.now();
    if (remaining <= 0) return "source_timeout";
    await dependencies.sleep(Math.min(HANDOFF_POLL_INTERVAL_MS, remaining));
  }

  while (await dependencies.leaseExists(request.leasePath)) {
    const remaining = deadline - dependencies.now();
    if (remaining <= 0) return "lease_timeout";
    await dependencies.sleep(Math.min(HANDOFF_POLL_INTERVAL_MS, remaining));
  }
  return "ready";
}

export async function validateDurableSession(
  request: HandoffRequestV1,
  dependencies: DurableSessionDependencies,
): Promise<boolean> {
  let session: DurableSessionView;
  try {
    session = await dependencies.openSession(request.sessionPath);
  } catch {
    return false;
  }
  try {
    return (
      session.getSessionId() === request.sessionId &&
      session.getLeafId() === request.expectedLeafId
    );
  } catch {
    return false;
  } finally {
    try {
      await session.close();
    } catch {
      // Validation failure remains redacted and cannot be made less safe by close failure.
    }
  }
}

export function defaultSourceQuiescenceDependencies(): SourceQuiescenceDependencies {
  return {
    now: Date.now,
    sleep: Bun.sleep,
    isProcessAlive: pid => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ESRCH";
      }
    },
    leaseExists: async path => {
      try {
        await lstat(path);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ENOENT";
      }
    },
  };
}

export function defaultDurableSessionDependencies(): DurableSessionDependencies {
  return {
    openSession: async path => {
      const canonical = await realpath(path);
      if (canonical !== path) throw new Error("session path mismatch");
      const metadata = await stat(canonical);
      if (!metadata.isFile()) throw new Error("session is not durable");
      return SessionManager.open(canonical, undefined, undefined, {
        suppressBreadcrumb: true,
      });
    },
  };
}
