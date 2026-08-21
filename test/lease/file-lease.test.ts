import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { FileLease, type FileLeaseOwner } from "../../src/lease/file-lease";

function owner(pid: number): FileLeaseOwner {
  return {
    pid,
    hostname: hostname(),
    processStart: Date.now() - 1_000,
    heartbeatAt: Date.now(),
  };
}

test("only one O_EXCL lease owner succeeds", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-lease-race-"));
  const directory = join(root, "locks");
  const path = join(directory, "session.lock");
  await mkdir(directory, { mode: 0o700 });

  try {
    const [a, b] = await Promise.all([
      FileLease.acquire(path, owner(process.pid)),
      FileLease.acquire(path, owner(process.pid)),
    ]);

    expect([a.acquired, b.acquired].sort()).toEqual([false, true]);
    const acquired = a.acquired ? a : b.acquired ? b : undefined;
    expect(acquired).toBeDefined();
    if (acquired) expect(await acquired.lease.release()).toBe(true);
  } finally {
    await rmdir(directory);
    await rmdir(root);
  }
});

test("an old owner cannot release a replacement lease with a different nonce", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-lease-nonce-"));
  const directory = join(root, "locks");
  const path = join(directory, "session.lock");
  await mkdir(directory, { mode: 0o700 });
  const first = await FileLease.acquire(path, owner(process.pid));
  expect(first.acquired).toBe(true);
  if (!first.acquired) throw new Error("Expected first lease acquisition");

  try {
    await unlink(path);
    const second = await FileLease.acquire(path, owner(process.pid));
    expect(second.acquired).toBe(true);
    if (!second.acquired) throw new Error("Expected replacement lease acquisition");

    expect(await first.lease.release()).toBe(false);
    expect(JSON.parse(await readFile(path, "utf8")).nonce).toBe(second.lease.nonce);
    expect(await second.lease.release()).toBe(true);
  } finally {
    await rmdir(directory);
    await rmdir(root);
  }
});

test("recovers a dead same-host PID lease before acquiring", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-lease-stale-"));
  const directory = join(root, "locks");
  const path = join(directory, "session.lock");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 1,
      nonce: "stale-nonce",
      ...owner(99_999),
    }),
    { mode: 0o600 },
  );
  await chmod(path, 0o600);

  try {
    const result = await FileLease.acquire(path, owner(process.pid), {
      isProcessAlive: (pid) => pid !== 99_999,
    });

    expect(result.acquired).toBe(true);
    if (!result.acquired) throw new Error(`Expected stale recovery: ${result.reason}`);
    expect(result.lease.nonce).not.toBe("stale-nonce");
    expect(await result.lease.release()).toBe(true);
  } finally {
    await rmdir(directory);
    await rmdir(root);
  }
});
