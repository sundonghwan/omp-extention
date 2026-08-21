import { SessionManager, type SessionInfo } from "@oh-my-pi/pi-coding-agent";
import { normalizeOmpLifecycle } from "../catalog/lifecycle";
import type { WorkspaceSession } from "../catalog/types";

export interface OmpSessionTarget {
  readonly id: string;
  readonly path?: string;
}

export function resolveUniqueOmpSessionTarget<T extends OmpSessionTarget>(
  sessions: readonly T[],
  fullId: string,
  expectedPath?: string,
): T | undefined {
  const matches = sessions.filter(session => session.id === fullId);
  if (matches.length !== 1) return undefined;
  const target = matches[0]!;
  const path = target.path?.trim();
  if (!path || (expectedPath !== undefined && path !== expectedPath)) return undefined;
  return target;
}

export class OmpSessionSource {
  constructor(
    private readonly listAll: () => Promise<SessionInfo[]> = () => SessionManager.listAll(),
  ) {}

  async list(): Promise<WorkspaceSession[]> {
    const groups = new Map<string, SessionInfo[]>();
    for (const session of await this.listAll()) {
      const group = groups.get(session.id);
      if (group === undefined) {
        groups.set(session.id, [session]);
      } else {
        group.push(session);
      }
    }

    const projected: WorkspaceSession[] = [];
    for (const [id, group] of groups) {
      const session = [...group].sort(
        (left, right) => right.modified.getTime() - left.modified.getTime(),
      )[0]!;
      const duplicate = group.length !== 1;
      projected.push({
        key: `omp:${id}`,
        catalogSource: "omp",
        sessionFormat: "omp",
        ownerAgent: "omp",
        nativeSessionId: id,
        ompSessionId: id,
        ...(!duplicate && session.path.trim().length > 0
          ? { sessionPath: session.path }
          : {}),
        title: session.title || session.firstMessage || id,
        cwd: session.cwd,
        createdAt: session.created.getTime(),
        updatedAt: session.modified.getTime(),
        lifecycle: normalizeOmpLifecycle(session.status),
        adoption: duplicate
          ? {
              state: "broken",
              reason: "Duplicate OMP session ID maps to multiple session files",
            }
          : { state: "native" },
      });
    }
    return projected;
  }
}
