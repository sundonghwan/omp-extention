import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdoptionStore, type AdoptionRecordV1, type PendingRecordV1 } from "../../src/adoption/adoption-store";
import { makeSourceIdentity } from "../../src/adoption/source-key";

const fingerprint = {
  realpath: "/foreign/session.jsonl",
  device: "1",
  inode: "2",
  size: 3,
  mtimeMs: 4,
};

function finalRecord(): AdoptionRecordV1 {
  const identity = makeSourceIdentity("codex", "native-1");
  return {
    schemaVersion: 1,
    sourceKey: identity.sourceKey,
    sessionFormat: identity.sessionFormat,
    nativeSessionId: identity.nativeSessionId,
    ompSessionId: "omp-1",
    adapterId: "codex",
    adapterVersion: 1,
    adoptedAt: 5,
    sourceFingerprint: fingerprint,
  };
}

function pendingRecord(): PendingRecordV1 {
  const record = finalRecord();
  return {
    schemaVersion: 1,
    sourceKey: record.sourceKey,
    sessionFormat: record.sessionFormat,
    nativeSessionId: record.nativeSessionId,
    adapterId: record.adapterId,
    adapterVersion: record.adapterVersion,
    nonce: "nonce-1",
    startedAt: 5,
    stage: "loading",
  };
}

describe("AdoptionStore", () => {
  test("stores final and pending records under digest filenames with protected modes", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-adoption-store-"));
    await chmod(root, 0o700);
    const store = new AdoptionStore(root);
    const identity = makeSourceIdentity("codex", "native-1");

    try {
      const final = finalRecord();
      const pending = pendingRecord();
      await store.writeFinal(identity, final);
      await store.writePending(identity, pending);

      expect(await store.readFinal(identity)).toEqual(final);
      expect(await store.readPending(identity)).toEqual(pending);
      expect(JSON.parse(await readFile(store.finalPath(identity), "utf8")).sourceKey).toBe(
        identity.sourceKey,
      );
      expect(store.finalPath(identity)).toEndWith(`/adoptions/v1/${identity.digest}.json`);
      expect(store.pendingPath(identity)).toEndWith(`/pending/v1/${identity.digest}.json`);
      expect((await stat(store.finalPath(identity))).mode & 0o777).toBe(0o600);
      expect((await stat(join(root, "adoptions", "v1"))).mode & 0o777).toBe(0o700);

      await store.deletePending(identity);
      expect(await store.readPending(identity)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails closed on malformed protected state", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-adoption-malformed-"));
    await chmod(root, 0o700);
    const store = new AdoptionStore(root);
    const identity = makeSourceIdentity("claude", "native-2");
    const directory = join(root, "adoptions", "v1");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(join(root, "adoptions"), 0o700);
    await chmod(directory, 0o700);
    await writeFile(store.finalPath(identity), "{broken", { mode: 0o600 });

    try {
      await expect(store.readFinal(identity)).rejects.toThrow("malformed JSON");
      expect(await readFile(store.finalPath(identity), "utf8")).toBe("{broken");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a valid record stored under a different source identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-adoption-mismatch-"));
    await chmod(root, 0o700);
    const store = new AdoptionStore(root);
    const requested = makeSourceIdentity("codex", "other");

    try {
      await expect(store.writeFinal(requested, finalRecord())).rejects.toThrow("source identity");
      expect(await store.readFinal(requested)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
