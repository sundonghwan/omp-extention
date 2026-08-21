import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { OrcaWorktree } from "../../src/orca/client";
import {
  HandoffError,
  prepareOrcaHandoff,
  selectOrcaWorktree,
  spawnHandoffHelper,
  type HandoffSpawnOptions,
  type HandoffRequestV1,
} from "../../src/orca/handoff";

const SESSION_ID = "0198cf0e-9d66-7000-8000-000000000001";
const LEAF_ID = "leaf-exact";

function worktree(worktreeId: string, path: string): OrcaWorktree {
  return { worktreeId, path, agents: [] };
}

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "omp-handoff-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("Orca handoff preparation", () => {
  test("selects an exact canonical worktree match before an ancestor", async () => {
    await withTempRoot(async root => {
      const parent = join(root, "parent");
      const exact = join(parent, "exact");
      await mkdir(exact, { recursive: true });

      const selected = await selectOrcaWorktree(exact, [
        worktree("parent-id", parent),
        worktree("exact-id", exact),
      ]);

      expect(selected.worktreeId).toBe("exact-id");
    });
  });

  test("selects the longest canonical ancestor", async () => {
    await withTempRoot(async root => {
      const parent = join(root, "parent");
      const nested = join(parent, "nested");
      const cwd = join(nested, "src");
      await mkdir(cwd, { recursive: true });

      const selected = await selectOrcaWorktree(cwd, [
        worktree("parent-id", parent),
        worktree("nested-id", nested),
      ]);

      expect(selected.worktreeId).toBe("nested-id");
    });
  });

  test("accepts descendants whose first relative component begins with two dots", async () => {
    await withTempRoot(async root => {
      const repository = join(root, "repo");
      const cwd = join(repository, "..cache", "src");
      await mkdir(cwd, { recursive: true });

      const selected = await selectOrcaWorktree(cwd, [
        worktree("repo-id", repository),
      ]);

      expect(selected.worktreeId).toBe("repo-id");
    });
  });

  test("rejects a real parent traversal outside the worktree", async () => {
    await withTempRoot(async root => {
      const repository = join(root, "repo");
      const outside = join(root, "outside");
      await mkdir(repository);
      await mkdir(outside);

      await expect(
        selectOrcaWorktree(outside, [worktree("repo-id", repository)]),
      ).rejects.toMatchObject({ code: "worktree_not_found" });
    });
  });

  test("rejects equal-length canonical matches", async () => {
    await withTempRoot(async root => {
      const cwd = join(root, "project");
      await mkdir(cwd, { recursive: true });

      await expect(
        selectOrcaWorktree(cwd, [worktree("one", cwd), worktree("two", cwd)]),
      ).rejects.toMatchObject({ code: "worktree_ambiguous" });
    });
  });

  test("rejects a deleted current working directory", async () => {
    await withTempRoot(async root => {
      const cwd = join(root, "deleted");
      await mkdir(cwd);
      await rm(cwd, { recursive: true });

      await expect(selectOrcaWorktree(cwd, [worktree("root", root)])).rejects.toMatchObject({
        code: "cwd_unavailable",
      });
    });
  });

  test("rejects abbreviated session IDs before writing or spawning", async () => {
    await withTempRoot(async root => {
      const sessionPath = join(root, "session.jsonl");
      await writeFile(sessionPath, "{}\n");
      let spawned = false;

      await expect(
        prepareOrcaHandoff(
          {
            sourcePid: 123,
            orca: { worktreePs: async () => ({ worktrees: [worktree("worktree-id", root)] }) },
            inputLease: { getLeasePath: () => join(root, "locks", "lease.lock") },
            sessionManager: {
              getCwd: () => root,
              getSessionId: () => "0198cf0e",
              getSessionFile: () => sessionPath,
              getLeafId: () => LEAF_ID,
              isSessionOnDisk: () => true,
            },
          },
          { spawnHelper: async () => { spawned = true; return { ok: true }; } },
        ),
      ).rejects.toMatchObject({ code: "invalid_session_id" });
      expect(spawned).toBe(false);
    });
  });

  test("rejects lazy or nonexistent session files", async () => {
    await withTempRoot(async root => {
      const base = {
        sourcePid: 123,
        orca: { worktreePs: async () => ({ worktrees: [worktree("worktree-id", root)] }) },
        inputLease: { getLeasePath: () => join(root, "locks", "lease.lock") },
        sessionManager: {
          getCwd: () => root,
          getSessionId: () => SESSION_ID,
          getSessionFile: () => join(root, "missing.jsonl"),
          getLeafId: () => LEAF_ID,
          isSessionOnDisk: () => false,
        },
      };

      await expect(prepareOrcaHandoff(base)).rejects.toMatchObject({
        code: "session_not_durable",
      });
      await expect(
        prepareOrcaHandoff({
          ...base,
          sessionManager: { ...base.sessionManager, isSessionOnDisk: () => true },
        }),
      ).rejects.toMatchObject({ code: "session_not_durable" });
    });
  });

  test("writes a protected request with the exact full ID and lease path before spawning", async () => {
    await withTempRoot(async root => {
      const sessionPath = join(root, "session.jsonl");
      const leasePath = join(root, "locks", "exact.lock");
      await writeFile(sessionPath, "{}\n");
      let spawnedRequestPath: string | undefined;
      let requestAtSpawn: HandoffRequestV1 | undefined;

      const prepared = await prepareOrcaHandoff(
        {
          sourcePid: 123,
          orca: { worktreePs: async () => ({ worktrees: [worktree("full-worktree-id", root)] }) },
          inputLease: { getLeasePath: () => leasePath },
          sessionManager: {
            getCwd: () => root,
            getSessionId: () => SESSION_ID,
            getSessionFile: () => sessionPath,
            getLeafId: () => LEAF_ID,
            isSessionOnDisk: () => true,
          },
        },
        {
          now: () => 1_777_777_777_777,
          randomUUID: () => "11111111-1111-4111-8111-111111111111",
          spawnHelper: async (_mode, requestPath) => {
            spawnedRequestPath = requestPath;
            requestAtSpawn = await Bun.file(requestPath).json();
            return { ok: true };
          },
        },
      );

      expect(spawnedRequestPath).toBe(prepared.requestPath);
      expect(requestAtSpawn).toEqual({
        schemaVersion: 1,
        sourcePid: 123,
        sessionId: SESSION_ID,
        sessionPath: await realpath(sessionPath),
        expectedLeafId: LEAF_ID,
        worktreeSelector: "full-worktree-id",
        leasePath,
        createdAt: 1_777_777_777_777,
        nonce: "11111111-1111-4111-8111-111111111111",
      });
      expect((await Bun.file(prepared.requestPath).stat()).mode & 0o777).toBe(0o600);
      expect((await Bun.file(join(root, "handoffs")).stat()).mode & 0o777).toBe(0o700);
    });
  });

  test("reports helper process creation failure without a successful preparation", async () => {
    await withTempRoot(async root => {
      const sessionPath = join(root, "session.jsonl");
      await writeFile(sessionPath, "{}\n");

      const promise = prepareOrcaHandoff(
        {
          sourcePid: 123,
          orca: { worktreePs: async () => ({ worktrees: [worktree("worktree-id", root)] }) },
          inputLease: { getLeasePath: () => join(root, "locks", "lease.lock") },
          sessionManager: {
            getCwd: () => root,
            getSessionId: () => SESSION_ID,
            getSessionFile: () => sessionPath,
            getLeafId: () => LEAF_ID,
            isSessionOnDisk: () => true,
          },
        },
        { spawnHelper: async () => ({ ok: false, reason: "safe failure" }) },
      );

      await expect(promise).rejects.toEqual(new HandoffError("helper_spawn_failed"));
    });
  });

  test("spawns Orca mode with the current Bun executable detached and stdio ignored", () => {
    const calls: Array<{ command: string[]; options: HandoffSpawnOptions }> = [];
    let unrefCount = 0;

    const result = spawnHandoffHelper(
      "orca",
      "/protected/request.json",
      (command, options) => {
        calls.push({ command, options });
        return { unref: () => { unrefCount += 1; } };
      },
    );

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command[0]).toBe(process.execPath);
    expect(calls[0]?.command[1]?.endsWith("/src/orca/handoff-helper.ts")).toBe(true);
    expect(calls[0]?.command.slice(2)).toEqual([
      "--mode",
      "orca",
      "--request",
      "/protected/request.json",
    ]);
    expect(calls[0]?.options).toEqual({
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(unrefCount).toBe(1);
  });

  test("spawns standalone mode attached to the visible terminal", () => {
    const calls: HandoffSpawnOptions[] = [];

    const result = spawnHandoffHelper(
      "standalone",
      "/protected/request.json",
      (_command, options) => {
        calls.push(options);
        return { unref: () => undefined };
      },
    );

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
    ]);
  });
});
