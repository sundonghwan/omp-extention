import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { WorkspaceSession } from "./types";

export type CanonicalizeProjectCwd = (cwd: string) => string;

export interface SessionProjectGroup {
  readonly key: string;
  readonly cwd: string;
  readonly displayName: string;
  readonly latestActivity?: number;
  readonly sessions: readonly WorkspaceSession[];
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareActivity(
  left: number | undefined,
  right: number | undefined,
): number {
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  return right - left;
}

function compareSessions(
  left: WorkspaceSession,
  right: WorkspaceSession,
): number {
  return (
    compareActivity(left.updatedAt, right.updatedAt) ||
    compareText(left.title.normalize("NFKC"), right.title.normalize("NFKC")) ||
    compareText(left.key, right.key)
  );
}

export function canonicalizeProjectCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

export function groupSessionsByProject(
  sessions: readonly WorkspaceSession[],
  canonicalizeCwd: CanonicalizeProjectCwd = canonicalizeProjectCwd,
): SessionProjectGroup[] {
  const grouped = new Map<string, WorkspaceSession[]>();
  for (const session of sessions) {
    const cwd = canonicalizeCwd(session.cwd);
    const rows = grouped.get(cwd);
    if (rows === undefined) grouped.set(cwd, [session]);
    else rows.push(session);
  }

  return [...grouped.entries()]
    .map(([cwd, rows]): SessionProjectGroup => {
      const sorted = [...rows].sort(compareSessions);
      return {
        key: cwd,
        cwd,
        displayName: basename(cwd) || cwd,
        ...(sorted[0]?.updatedAt === undefined
          ? {}
          : { latestActivity: sorted[0].updatedAt }),
        sessions: sorted,
      };
    })
    .sort(
      (left, right) =>
        compareActivity(left.latestActivity, right.latestActivity) ||
        compareText(
          left.displayName.normalize("NFKC"),
          right.displayName.normalize("NFKC"),
        ) ||
        compareText(left.key, right.key),
    );
}
