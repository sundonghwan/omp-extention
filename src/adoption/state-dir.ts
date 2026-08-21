import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export type StateDirSource =
  | "OMP_WORKSPACE_STATE_DIR"
  | "PI_CODING_AGENT_DIR"
  | "sessionDir";

export type StateDirResolution =
  | {
      readonly available: true;
      readonly path: string;
      readonly source: StateDirSource;
    }
  | {
      readonly available: false;
      readonly reason: string;
    };

export interface StateDirEnvironment {
  readonly OMP_WORKSPACE_STATE_DIR?: string;
  readonly PI_CODING_AGENT_DIR?: string;
}

export interface ResolveStateDirOptions {
  readonly env: StateDirEnvironment;
  readonly sessionDir?: string | null;
}

function configuredPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? resolve(trimmed) : undefined;
}

export async function resolveStateDir(
  options: ResolveStateDirOptions,
): Promise<StateDirResolution> {
  const explicit = configuredPath(options.env.OMP_WORKSPACE_STATE_DIR);
  if (explicit) {
    return {
      available: true,
      path: explicit,
      source: "OMP_WORKSPACE_STATE_DIR",
    };
  }

  const agentDir = configuredPath(options.env.PI_CODING_AGENT_DIR);
  if (agentDir) {
    return {
      available: true,
      path: join(agentDir, "workspace"),
      source: "PI_CODING_AGENT_DIR",
    };
  }

  if (!options.sessionDir) {
    return {
      available: false,
      reason:
        "State directory is unavailable; set OMP_WORKSPACE_STATE_DIR or PI_CODING_AGENT_DIR",
    };
  }

  let canonicalSessionDir: string;
  try {
    canonicalSessionDir = await realpath(options.sessionDir);
  } catch {
    return {
      available: false,
      reason:
        "Session directory cannot prove the agent boundary; set OMP_WORKSPACE_STATE_DIR or PI_CODING_AGENT_DIR",
    };
  }

  const sessionsDir = dirname(canonicalSessionDir);
  const bucket = basename(canonicalSessionDir);
  if (basename(sessionsDir) !== "sessions" || bucket.length === 0) {
    return {
      available: false,
      reason:
        "Session directory is not a proven <agent>/sessions/<bucket> path; set OMP_WORKSPACE_STATE_DIR or PI_CODING_AGENT_DIR",
    };
  }

  return {
    available: true,
    path: join(dirname(sessionsDir), "workspace"),
    source: "sessionDir",
  };
}
