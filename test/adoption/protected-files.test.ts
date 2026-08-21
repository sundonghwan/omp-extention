import { expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtectedJsonStore } from "../../src/adoption/protected-files";

type TestRecord = {
  schemaVersion: 1;
  value: string;
};

function isTestRecord(value: unknown): value is TestRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1 && typeof record.value === "string";
}

const options = { schemaVersion: 1, validate: isTestRecord } as const;

test("creates protected directories and JSON files with exact modes", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-protected-modes-"));
  const directory = join(root, "state");
  const path = join(directory, "record.json");
  const store = new ProtectedJsonStore<TestRecord>(path, options);

  try {
    expect(await store.write({ schemaVersion: 1, value: "safe" })).toEqual({ ok: true });
    expect((await lstat(directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await store.read()).toEqual({
      ok: true,
      value: { schemaVersion: 1, value: "safe" },
    });
  } finally {
    await unlink(path);
    await rmdir(directory);
    await rmdir(root);
  }
});

test("rejects a symlink at the final path without modifying its target", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-protected-symlink-"));
  const directory = join(root, "state");
  const target = join(root, "target.json");
  const path = join(directory, "record.json");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(target, '{"schemaVersion":1,"value":"target"}', { mode: 0o600 });
  await chmod(target, 0o600);
  await symlink(target, path);
  const store = new ProtectedJsonStore<TestRecord>(path, options);

  try {
    const result = await store.write({ schemaVersion: 1, value: "replacement" });

    expect(result.ok).toBe(false);
    expect(await readFile(target, "utf8")).toBe('{"schemaVersion":1,"value":"target"}');
  } finally {
    await unlink(path);
    await unlink(target);
    await rmdir(directory);
    await rmdir(root);
  }
});

test("fails closed when the current-user dependency does not own the file", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-protected-owner-"));
  const path = join(root, "record.json");
  await writeFile(path, '{"schemaVersion":1,"value":"safe"}', { mode: 0o600 });
  await chmod(path, 0o600);
  const actualUid = (await lstat(path)).uid;
  const store = new ProtectedJsonStore<TestRecord>(path, options, {
    getUid: () => actualUid + 1,
  });

  try {
    const result = await store.read();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("owner");
  } finally {
    await unlink(path);
    await rmdir(root);
  }
});

test("malformed JSON fails closed without truncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-protected-malformed-"));
  const path = join(root, "record.json");
  const malformed = "{not-json";
  await writeFile(path, malformed, { mode: 0o600 });
  await chmod(path, 0o600);
  const store = new ProtectedJsonStore<TestRecord>(path, options);

  try {
    expect((await store.read()).ok).toBe(false);
    expect(await store.write({ schemaVersion: 1, value: "replacement" })).toMatchObject({
      ok: false,
    });
    expect(await readFile(path, "utf8")).toBe(malformed);
  } finally {
    await unlink(path);
    await rmdir(root);
  }
});

test("unknown schema JSON fails closed without truncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-protected-schema-"));
  const path = join(root, "record.json");
  const unknown = '{"schemaVersion":2,"value":"future"}';
  await writeFile(path, unknown, { mode: 0o600 });
  await chmod(path, 0o600);
  const store = new ProtectedJsonStore<TestRecord>(path, options);

  try {
    const result = await store.read();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("schema");
    expect(await store.write({ schemaVersion: 1, value: "replacement" })).toMatchObject({
      ok: false,
    });
    expect(await readFile(path, "utf8")).toBe(unknown);
  } finally {
    await unlink(path);
    await rmdir(root);
  }
});

test("refuses to write a value with an unknown schema version", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-protected-write-schema-"));
  const path = join(root, "record.json");
  const store = new ProtectedJsonStore<{ schemaVersion: number }>(path, {
    schemaVersion: 1,
    validate: (value): value is { schemaVersion: number } =>
      typeof value === "object" &&
      value !== null &&
      "schemaVersion" in value &&
      typeof value.schemaVersion === "number",
  });

  try {
    const result = await store.write({ schemaVersion: 2 });

    expect(result.ok).toBe(false);
  } finally {
    try {
      await unlink(path);
    } catch {
      // A correctly rejected write has no file to clean up.
    }
    await rmdir(root);
  }
});
