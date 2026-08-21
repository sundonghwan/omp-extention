import { describe, expect, test } from "bun:test";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { ClaudeAdapter } from "../../src/adapters/claude";
import { CodexAdapter } from "../../src/adapters/codex";

function info(source: "codex" | "claude", path: string) {
  return {
    source,
    id: `${source}-id`,
    path,
    cwd: "/workspace",
    title: `${source} title`,
    created: new Date(1_000),
    modified: new Date(2_000),
  } as const;
}

describe("foreign store adapters", () => {
  test("Codex discovers, fingerprints, and loads without modifying source bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-codex-adapter-"));
    const sourcePath = join(root, "session.jsonl");
    const sourceBytes = '{"type":"session_meta"}\n';
    await writeFile(sourcePath, sourceBytes);
    const manager = {} as SessionManager;
    const sourceInfo = info("codex", sourcePath);
    const store = {
      source: "codex" as const,
      list: async () => [sourceInfo],
      load: async () => manager,
    };

    try {
      const adapter = new CodexAdapter({ root, store });
      const discovered = await adapter.discover();

      expect(discovered).toEqual([
        {
          sessionFormat: "codex",
          nativeSessionId: "codex-id",
          path: sourcePath,
          cwd: "/workspace",
          title: "codex title",
          createdAt: 1_000,
          updatedAt: 2_000,
        },
      ]);
      expect(await adapter.fingerprint(discovered[0]!)).toMatchObject({
        realpath: await realpath(sourcePath),
        size: Buffer.byteLength(sourceBytes),
      });
      expect(await adapter.load(discovered[0]!)).toBe(manager);
      expect(await readFile(sourcePath, "utf8")).toBe(sourceBytes);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Claude rejects roots escaped by a source symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-claude-adapter-"));
    const outside = await mkdtemp(join(tmpdir(), "omp-claude-outside-"));
    const outsidePath = join(outside, "session.jsonl");
    const linkedPath = join(root, "linked.jsonl");
    await writeFile(outsidePath, "{}\n");
    await symlink(outsidePath, linkedPath);
    const store = {
      source: "claude" as const,
      list: async () => [info("claude", linkedPath)],
      load: async () => ({}) as SessionManager,
    };

    try {
      const adapter = new ClaudeAdapter({ root, store });
      await expect(adapter.fingerprint((await adapter.discover())[0]!)).rejects.toThrow(
        "regular file",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("rejects files above the one GiB cap before loading", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-codex-large-"));
    const sourcePath = join(root, "large.jsonl");
    await writeFile(sourcePath, "x");
    await truncate(sourcePath, 1024 ** 3 + 1);
    let loadCalls = 0;
    const store = {
      source: "codex" as const,
      list: async () => [info("codex", sourcePath)],
      load: async () => {
        loadCalls += 1;
        return {} as SessionManager;
      },
    };

    try {
      const adapter = new CodexAdapter({ root, store });
      await expect(adapter.load((await adapter.discover())[0]!)).rejects.toThrow("one GiB");
      expect(loadCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a source changed by the loader", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-claude-changed-"));
    const sourcePath = join(root, "session.jsonl");
    await writeFile(sourcePath, "before\n");
    const sourceInfo = info("claude", sourcePath);
    const store = {
      source: "claude" as const,
      list: async () => [sourceInfo],
      load: async () => {
        await writeFile(sourcePath, "after with different size\n");
        return {} as SessionManager;
      },
    };

    try {
      const adapter = new ClaudeAdapter({ root, store });
      await expect(adapter.load((await adapter.discover())[0]!)).rejects.toThrow(
        "changed while loading",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
