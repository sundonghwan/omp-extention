import type { WorkspaceLifecycle } from "./types";

export interface OrcaLifecycleSignals {
  readonly state?: string;
  readonly interrupted?: boolean;
  readonly hasLiveTerminal?: boolean;
}

export function normalizeOmpLifecycle(status?: string): WorkspaceLifecycle {
  switch (status) {
    case "complete":
      return "complete";
    case "interrupted":
    case "aborted":
    case "error":
      return "interrupted";
    case "pending":
      return "working";
    default:
      return "unknown";
  }
}

export function normalizeOrcaLifecycle(signals: OrcaLifecycleSignals): WorkspaceLifecycle {
  if (signals.interrupted === true) {
    return "interrupted";
  }
  if (signals.state === "working") {
    return "working";
  }
  if (signals.state === "done") {
    return "complete";
  }
  if (signals.state === undefined && signals.hasLiveTerminal === true) {
    return "idle";
  }
  return "unknown";
}
