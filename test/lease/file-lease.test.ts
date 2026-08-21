import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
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

test("a second nonce-A remover never deletes replacement nonce B", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-lease-interleave-"));
  const directory = join(root, "locks");
  const path = join(directory, "session.lock");
  await mkdir(directory, { mode: 0o700 });

  let signalBothReaders: (() => void) | undefined;
  const bothReaders = new Promise<void>((resolve) => {
    signalBothReaders = resolve;
  });
  const continueRemoval: Array<() => void> = [];
  const dependencies = {
    beforeRemovalClaim: async () => {
      if (continueRemoval.length >= 2) return;
      await new Promise<void>((resolve) => {
        continueRemoval.push(resolve);
        if (continueRemoval.length === 2) signalBothReaders?.();
      });
    },
  };
  const initial = await FileLease.acquire(path, owner(process.pid), dependencies);
  expect(initial.acquired).toBe(true);
  if (!initial.acquired) throw new Error("Expected initial lease acquisition");

  try {
    const releaseA = initial.lease.release();
    const releaseB = initial.lease.release();
    const bothReadBeforeCompletion = await Promise.race([
      bothReaders.then(() => true),
      Promise.all([releaseA, releaseB]).then(() => false),
    ]);
    expect(bothReadBeforeCompletion).toBe(true);

    continueRemoval[0]?.();
    expect(await Promise.race([releaseA, releaseB])).toBe(true);

    const replacement = await FileLease.acquire(path, owner(process.pid), dependencies);
    expect(replacement.acquired).toBe(true);
    if (!replacement.acquired) throw new Error("Expected replacement lease acquisition");

    continueRemoval[1]?.();
    expect((await Promise.all([releaseA, releaseB])).sort()).toEqual([false, true]);
    expect(JSON.parse(await readFile(path, "utf8")).nonce).toBe(replacement.lease.nonce);
    expect(await replacement.lease.release()).toBe(true);
  } finally {
    try {
      await unlink(path);
    } catch {
      // The successful release has already removed the exact lease file.
    }
    await rmdir(directory);
    await rmdir(root);
  }
});

test("recovers an orphaned removal claim for the same lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-lease-orphan-same-"));
  const directory = join(root, "locks");
  const path = join(directory, "session.lock");
  await mkdir(directory, { mode: 0o700 });
  const acquired = await FileLease.acquire(path, owner(process.pid));
  expect(acquired.acquired).toBe(true);
  if (!acquired.acquired) throw new Error("Expected lease acquisition");
  const claimPath = `${path}.removing-${createHash("sha256")
    .update(acquired.lease.nonce)
    .digest("hex")}`;
  await link(path, claimPath);

  try {
    expect(await acquired.lease.release()).toBe(true);
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(claimPath)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    try {
      await unlink(path);
    } catch {
      // The recovered release removed the active lease.
    }
    try {
      await unlink(claimPath);
    } catch {
      // The recovered release removed the orphaned claim.
    }
    await rmdir(directory);
    await rmdir(root);
  }
});

test("reclaims an orphaned old claim without deleting its replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-lease-orphan-replacement-"));
  const directory = join(root, "locks");
  const path = join(directory, "session.lock");
  await mkdir(directory, { mode: 0o700 });
  const initial = await FileLease.acquire(path, owner(process.pid));
  expect(initial.acquired).toBe(true);
  if (!initial.acquired) throw new Error("Expected initial lease acquisition");
  const claimPath = `${path}.removing-${createHash("sha256")
    .update(initial.lease.nonce)
    .digest("hex")}`;
  await link(path, claimPath);
  await unlink(path);
  const replacement = await FileLease.acquire(path, owner(process.pid));
  expect(replacement.acquired).toBe(true);
  if (!replacement.acquired) throw new Error("Expected replacement lease acquisition");

  try {
    expect(await initial.lease.release()).toBe(false);
    expect(JSON.parse(await readFile(path, "utf8")).nonce).toBe(replacement.lease.nonce);
    await expect(lstat(claimPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await replacement.lease.release()).toBe(true);
  } finally {
    try {
      await unlink(path);
    } catch {
      // The replacement release removed its active lease.
    }
    try {
      await unlink(claimPath);
    } catch {
      // The obsolete claim was reclaimed.
    }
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
