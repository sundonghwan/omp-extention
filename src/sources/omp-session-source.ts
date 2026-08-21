import { SessionManager, type SessionInfo } from "@oh-my-pi/pi-coding-agent";
import { normalizeOmpLifecycle } from "../catalog/lifecycle";
import type { WorkspaceSession } from "../catalog/types";

export class OmpSessionSource {
  constructor(
    private readonly listAll: () => Promise<SessionInfo[]> = () => SessionManager.listAll(),
  ) {}

  async list(): Promise<WorkspaceSession[]> {
    const sessions = await this.listAll();
    return sessions.map(session => ({
      key: `omp:${session.id}`,
      catalogSource: "omp",
      sessionFormat: "omp",
      ownerAgent: "omp",
      nativeSessionId: session.id,
      ompSessionId: session.id,
      sessionPath: session.path,
      title: session.title || session.firstMessage || session.id,
      cwd: session.cwd,
      createdAt: session.created.getTime(),
      updatedAt: session.modified.getTime(),
      lifecycle: normalizeOmpLifecycle(session.status),
      adoption: { state: "native" },
    }));
  }
}
