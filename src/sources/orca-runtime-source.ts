import { normalizeOrcaLifecycle } from "../catalog/lifecycle";
import type { WorkspaceSession } from "../catalog/types";
import type {
  OrcaAgent,
  OrcaCallOptions,
  OrcaClient,
  OrcaTerminal,
  OrcaTerminalList,
  OrcaWorktree,
  OrcaWorktreePs,
  OrcaStatus,
} from "../orca/client";
import type { CapabilityRegistry } from "../runtime/capabilities";

const NATIVE_ID_MISSING = {
  state: "unsupported",
  code: "native_id_missing",
  reason: "Orca activity has no stable native transcript ID",
} as const;

type OrcaReadOnlyClient = Pick<OrcaClient, "status" | "worktreePs" | "listTerminals">;

function paneKey(terminal: OrcaTerminal): string {
  return `${terminal.tabId}:${terminal.leafId}`;
}

function terminalGroupKey(worktreeId: string, terminalPaneKey: string): string {
  return `${worktreeId}\0${terminalPaneKey}`;
}


function projectAgentRow(
  worktree: OrcaWorktree,
  agent: OrcaAgent,
  terminals: readonly OrcaTerminal[],
): WorkspaceSession {
  const uniqueTerminal = terminals.length === 1 ? terminals[0] : undefined;
  const updatedAt = agent.updatedAt ?? worktree.lastActivityAt;
  return {
    key: `orca-runtime:${worktree.worktreeId}:${agent.paneKey}`,
    catalogSource: "orca",
    sessionFormat: agent.agentType,
    ownerAgent: agent.agentType,
    title: agent.agentType,
    cwd: worktree.path,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    lifecycle: normalizeOrcaLifecycle({
      ...(agent.state === undefined ? {} : { state: agent.state }),
      ...(agent.interrupted === undefined ? {} : { interrupted: agent.interrupted }),
      hasLiveTerminal: terminals.length > 0,
    }),
    adoption: NATIVE_ID_MISSING,
    orca: {
      worktreeId: worktree.worktreeId,
      worktreePath: worktree.path,
      ...(uniqueTerminal === undefined ? {} : { terminalHandle: uniqueTerminal.handle }),
      live: uniqueTerminal !== undefined,
    },
  };
}

function projectTerminalRow(terminals: readonly OrcaTerminal[]): WorkspaceSession {
  const terminal = terminals[0];
  if (terminal === undefined) throw new Error("Terminal group cannot be empty");
  const uniqueTerminal = terminals.length === 1 ? terminal : undefined;
  const terminalPaneKey = paneKey(terminal);
  return {
    key: `orca-runtime:${terminal.worktreeId}:${terminalPaneKey}`,
    catalogSource: "orca",
    sessionFormat: "orca-terminal",
    ownerAgent: "orca",
    title: "Orca terminal",
    cwd: terminal.worktreePath,
    ...(terminal.lastOutputAt === undefined ? {} : { updatedAt: terminal.lastOutputAt }),
    lifecycle: "idle",
    adoption: NATIVE_ID_MISSING,
    orca: {
      worktreeId: terminal.worktreeId,
      worktreePath: terminal.worktreePath,
      ...(uniqueTerminal === undefined ? {} : { terminalHandle: uniqueTerminal.handle }),
      live: uniqueTerminal !== undefined,
    },
  };
}

export class OrcaRuntimeSource {
  constructor(
    private readonly client: OrcaReadOnlyClient,
    private readonly capabilities: CapabilityRegistry,
  ) {}

  async list(options: OrcaCallOptions = {}): Promise<WorkspaceSession[]> {
    let status: OrcaStatus;
    let worktreePs: OrcaWorktreePs;
    let terminalList: OrcaTerminalList;
    try {
      [status, worktreePs, terminalList] = await Promise.all([
        this.client.status(options),
        this.client.worktreePs(options),
        this.client.listTerminals(options),
      ]);
    } catch (error) {
      this.capabilities.recordOrcaProbe({ ok: false, reason: "Orca read-only probe failed" });
      throw error;
    }

    if (!status.runtime.reachable) {
      this.capabilities.recordOrcaProbe({ ok: false, reason: "Orca runtime is unreachable" });
      return [];
    }
    this.capabilities.recordOrcaProbe({ ok: true });

    const terminalsByPane = new Map<string, OrcaTerminal[]>();
    for (const terminal of terminalList.terminals) {
      const key = terminalGroupKey(terminal.worktreeId, paneKey(terminal));
      const group = terminalsByPane.get(key);
      if (group === undefined) terminalsByPane.set(key, [terminal]);
      else group.push(terminal);
    }

    const terminalGroupsWithAgents = new Set<string>();
    const rows: WorkspaceSession[] = [];
    for (const worktree of worktreePs.worktrees) {
      for (const agent of worktree.agents) {
        const groupKey = terminalGroupKey(worktree.worktreeId, agent.paneKey);
        const terminals = terminalsByPane.get(groupKey) ?? [];
        if (terminals.length > 0) terminalGroupsWithAgents.add(groupKey);
        rows.push(projectAgentRow(worktree, agent, terminals));
      }
    }

    for (const [groupKey, terminals] of terminalsByPane) {
      if (!terminalGroupsWithAgents.has(groupKey)) rows.push(projectTerminalRow(terminals));
    }
    return rows;
  }
}
