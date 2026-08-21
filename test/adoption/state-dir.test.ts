import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveStateDir } from "../../src/adoption/state-dir";

test("explicit state directory takes precedence", async () => {
  const result = await resolveStateDir({
    env: {
      OMP_WORKSPACE_STATE_DIR: "/explicit/state",
      PI_CODING_AGENT_DIR: "/agent",
    },
    sessionDir: "/agent/sessions/bucket",
  });

  expect(result).toEqual({
    available: true,
    path: "/explicit/state",
    source: "OMP_WORKSPACE_STATE_DIR",
  });
});

test("agent directory workspace takes precedence over session derivation", async () => {
  const result = await resolveStateDir({
    env: { PI_CODING_AGENT_DIR: "/custom/agent" },
    sessionDir: "/other/agent/sessions/bucket",
  });

  expect(result).toEqual({
    available: true,
    path: "/custom/agent/workspace",
    source: "PI_CODING_AGENT_DIR",
  });
});

test("derives workspace only from a proven canonical sessions bucket", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-state-dir-"));
  const agentDir = join(root, "agent");
  const sessionsDir = join(agentDir, "sessions");
  const bucketDir = join(sessionsDir, "bucket");
  await mkdir(bucketDir, { recursive: true });

  try {
    const result = await resolveStateDir({ env: {}, sessionDir: bucketDir });

    expect(result).toEqual({
      available: true,
      path: join(await realpath(agentDir), "workspace"),
      source: "sessionDir",
    });
  } finally {
    await rmdir(bucketDir);
    await rmdir(sessionsDir);
    await rmdir(agentDir);
    await rmdir(root);
  }
});

test("fails closed when a custom session path cannot prove the agent boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-state-custom-"));
  const customDir = join(root, "custom-session");
  await mkdir(customDir);

  try {
    const result = await resolveStateDir({ env: {}, sessionDir: customDir });

    expect(result.available).toBe(false);
    if (!result.available) {
      expect(result.reason).toContain("OMP_WORKSPACE_STATE_DIR");
    }
  } finally {
    await rmdir(customDir);
    await rmdir(root);
  }
});
