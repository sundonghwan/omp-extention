#!/usr/bin/env bun
import { rename, unlink } from "node:fs/promises";
import {
  defaultDurableSessionDependencies,
  defaultSourceQuiescenceDependencies,
  type DurableSessionDependencies,
  type HandoffMode,
  type HandoffRequestV1,
  type HandoffResultV1,
  handoffRequestStore,
  handoffResultPath,
  handoffResultStore,
  redactedHandoffResult,
  type SourceQuiescenceDependencies,
  validateDurableSession,
  waitForSourceQuiescence,
} from "./handoff";
import {
  OrcaClient,
  type OrcaCreatedTerminal,
  type OrcaWaitResult,
} from "./client";
import {
  type BeforeStandaloneExec,
  executeStandaloneHandoff,
} from "./standalone-handoff";

export interface OrcaHandoffExecutionDependencies
  extends SourceQuiescenceDependencies,
    DurableSessionDependencies {
  orca: Pick<OrcaClient, "createTerminal" | "waitForTuiIdle" | "closeTerminal">;
}


async function failedAfterCreate(
  request: HandoffRequestV1,
  dependencies: OrcaHandoffExecutionDependencies,
  handle: string,
  code: "target_start_failed" | "target_not_ready",
): Promise<HandoffResultV1> {
  try {
    await dependencies.orca.closeTerminal(handle);
  } catch {
    return redactedHandoffResult(
      request,
      false,
      "target_cleanup_failed",
      dependencies.now(),
    );
  }
  return redactedHandoffResult(request, false, code, dependencies.now());
}
export async function executeOrcaHandoff(
  request: HandoffRequestV1,
  dependencies: OrcaHandoffExecutionDependencies = defaultOrcaDependencies(),
): Promise<HandoffResultV1> {
  const quiescence = await waitForSourceQuiescence(request, dependencies);
  if (quiescence !== "ready") {
    return redactedHandoffResult(request, false, quiescence, dependencies.now());
  }
  if (!(await validateDurableSession(request, dependencies))) {
    return redactedHandoffResult(
      request,
      false,
      "session_mismatch",
      dependencies.now(),
    );
  }

  let created: OrcaCreatedTerminal;
  try {
    created = await dependencies.orca.createTerminal(
      request.worktreeSelector,
      `omp --resume ${request.sessionId}`,
    );
  } catch {
    return redactedHandoffResult(
      request,
      false,
      "target_start_failed",
      dependencies.now(),
    );
  }

  let readiness: OrcaWaitResult;
  try {
    readiness = await dependencies.orca.waitForTuiIdle(created.handle);
  } catch {
    return failedAfterCreate(
      request,
      dependencies,
      created.handle,
      "target_start_failed",
    );
  }
  if (!readiness.satisfied) {
    return failedAfterCreate(
      request,
      dependencies,
      created.handle,
      "target_not_ready",
    );
  }
  return redactedHandoffResult(request, true, "complete", dependencies.now());
}

function defaultOrcaDependencies(): OrcaHandoffExecutionDependencies {
  return {
    ...defaultSourceQuiescenceDependencies(),
    ...defaultDurableSessionDependencies(),
    orca: new OrcaClient(),
  };
}

type StandaloneExecutor = (
  request: HandoffRequestV1,
  beforeExec: BeforeStandaloneExec,
) => Promise<HandoffResultV1>;

interface HelperCliDependencies {
  executeOrca: typeof executeOrcaHandoff;
  executeStandalone: StandaloneExecutor;
  now: () => number;
}

const INVALID_REQUEST_NONCE = "00000000-0000-4000-8000-000000000000";

export async function runHandoffHelper(
  mode: HandoffMode,
  requestPath: string,
  dependencies: HelperCliDependencies = {
    executeOrca: executeOrcaHandoff,
    executeStandalone: (request, beforeExec) =>
      executeStandaloneHandoff(request, undefined, beforeExec),
    now: Date.now,
  },
): Promise<number> {
  const claimedPath = `${requestPath}.claimed`;
  try {
    await rename(requestPath, claimedPath);
  } catch {
    return 1;
  }
  let claimPresent = true;
  const consumeClaim = async (): Promise<void> => {
    if (!claimPresent) return;
    await unlink(claimedPath);
    claimPresent = false;
  };

  try {
    const loaded = await handoffRequestStore(claimedPath).read();
    if (!loaded.ok || loaded.value === null) {
      const invalid = redactedHandoffResult(
        { nonce: INVALID_REQUEST_NONCE },
        false,
        "invalid_request",
        dependencies.now(),
      );
      await handoffResultStore(handoffResultPath(requestPath)).write(invalid);
      return 1;
    }

    const result =
      mode === "orca"
        ? await dependencies.executeOrca(loaded.value)
        : await dependencies.executeStandalone(loaded.value, consumeClaim);
    const written = await handoffResultStore(handoffResultPath(requestPath)).write(result);
    return written.ok && result.ok ? 0 : 1;
  } finally {
    if (claimPresent) {
      try {
        await unlink(claimedPath);
      } catch {
        // The request is already consumed; cleanup cannot make it replayable.
      }
    }
  }
}

function parseArguments(args: readonly string[]): { mode: HandoffMode; requestPath: string } | null {
  if (
    args.length !== 4 ||
    args[0] !== "--mode" ||
    (args[1] !== "orca" && args[1] !== "standalone") ||
    args[2] !== "--request" ||
    args[3] === undefined ||
    args[3].length === 0
  ) {
    return null;
  }
  return { mode: args[1], requestPath: args[3] };
}

if (import.meta.main) {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed === null) {
    console.error("Usage: omp-workspace-handoff --mode orca|standalone --request <path>");
    process.exitCode = 2;
  } else {
    const exitCode = await runHandoffHelper(parsed.mode, parsed.requestPath);
    if (parsed.mode === "standalone" && exitCode !== 0) {
      console.error("Standalone handoff did not start; inspect the protected result file");
    }
    process.exitCode = exitCode;
  }
}
