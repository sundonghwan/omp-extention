import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { rankWorkspaceSessions } from "../../src/catalog/search";
import type { WorkspaceSession } from "../../src/catalog/types";

const REPO_ROOT = join(import.meta.dir, "..", "..");

async function writeSession(
  agentDir: string,
  fixture: {
    id: string;
    cwd: string;
    title: string;
    firstMessage: string;
    createdAt: string;
    modifiedAt: Date;
  },
): Promise<string> {
  const sessionDir = SessionManager.getDefaultSessionDir(fixture.cwd, agentDir);
  const path = join(sessionDir, `${fixture.createdAt.replaceAll(":", "-")}_${fixture.id}.jsonl`);
  const header = {
    type: "session",
    version: 3,
    id: fixture.id,
    timestamp: fixture.createdAt,
    cwd: fixture.cwd,
    title: fixture.title,
  };
  const message = {
    type: "message",
    id: `${fixture.id}-message`,
    parentId: null,
    timestamp: fixture.createdAt,
    message: { role: "user", content: fixture.firstMessage, timestamp: Date.parse(fixture.createdAt) },
  };
  await mkdir(sessionDir, { recursive: true });
  await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, { mode: 0o600 });
  await utimes(path, fixture.modifiedAt, fixture.modifiedAt);
  return path;
}

test("lists durable OMP sessions across encoded CWD buckets with exact metadata and deterministic search order", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-global-sessions-"));
  const agentDir = join(root, "agent");
  const cwdA = join(root, "worktrees", "alpha project");
  const cwdB = join(root, "worktrees", "beta-project");

  try {
    await Promise.all([mkdir(cwdA, { recursive: true }), mkdir(cwdB, { recursive: true })]);
    const olderPath = await writeSession(agentDir, {
      id: "0198cf0e-9d66-7000-8000-000000000011",
      cwd: cwdA,
      title: "Shared deployment investigation",
      firstMessage: "Inspect alpha deployment",
      createdAt: "2026-08-21T10:00:00.000Z",
      modifiedAt: new Date("2026-08-21T10:05:00.000Z"),
    });
    const newerPath = await writeSession(agentDir, {
      id: "0198cf0e-9d66-7000-8000-000000000022",
      cwd: cwdB,
      title: "Shared deployment review",
      firstMessage: "Inspect beta deployment",
      createdAt: "2026-08-21T11:00:00.000Z",
      modifiedAt: new Date("2026-08-21T11:05:00.000Z"),
    });

    expect(dirname(olderPath)).toBe(SessionManager.getDefaultSessionDir(cwdA, agentDir));
    expect(dirname(newerPath)).toBe(SessionManager.getDefaultSessionDir(cwdB, agentDir));
    expect(dirname(olderPath)).not.toBe(dirname(newerPath));

    const script = [
      'import { OmpSessionSource } from "./src/sources/omp-session-source.ts";',
      "const sessions = await new OmpSessionSource().list();",
      "process.stdout.write(JSON.stringify(sessions));",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "--eval", script], {
      cwd: REPO_ROOT,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, stderr).toBe(0);

    const sessions = JSON.parse(stdout) as WorkspaceSession[];
    expect(sessions).toEqual([
      expect.objectContaining({
        key: "omp:0198cf0e-9d66-7000-8000-000000000022",
        nativeSessionId: "0198cf0e-9d66-7000-8000-000000000022",
        ompSessionId: "0198cf0e-9d66-7000-8000-000000000022",
        title: "Shared deployment review",
        cwd: cwdB,
        createdAt: new Date("2026-08-21T11:00:00.000Z").getTime(),
        updatedAt: new Date("2026-08-21T11:05:00.000Z").getTime(),
        sessionPath: newerPath,
      }),
      expect.objectContaining({
        key: "omp:0198cf0e-9d66-7000-8000-000000000011",
        nativeSessionId: "0198cf0e-9d66-7000-8000-000000000011",
        ompSessionId: "0198cf0e-9d66-7000-8000-000000000011",
        title: "Shared deployment investigation",
        cwd: cwdA,
        createdAt: new Date("2026-08-21T10:00:00.000Z").getTime(),
        updatedAt: new Date("2026-08-21T10:05:00.000Z").getTime(),
        sessionPath: olderPath,
      }),
    ]);
    expect(rankWorkspaceSessions(sessions, "shared deployment").map(session => session.key)).toEqual([
      "omp:0198cf0e-9d66-7000-8000-000000000022",
      "omp:0198cf0e-9d66-7000-8000-000000000011",
    ]);
    expect(rankWorkspaceSessions([...sessions].reverse(), "shared deployment").map(session => session.key)).toEqual([
      "omp:0198cf0e-9d66-7000-8000-000000000022",
      "omp:0198cf0e-9d66-7000-8000-000000000011",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
