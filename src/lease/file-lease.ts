import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { hostname as systemHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ensureProtectedDirectory,
  ProtectedJsonStore,
  validateProtectedDirectory,
  type ProtectedFileDependencies,
} from "../adoption/protected-files";

const LEASE_SCHEMA_VERSION = 1;
const LEASE_FILE_MODE = 0o600;
const MAX_ACQUIRE_ATTEMPTS = 8;
const REMOVAL_GUARD_MODE = 0o700;

export interface FileLeaseOwner {
  readonly pid: number;
  readonly hostname: string;
  readonly processStart: number;
  readonly heartbeatAt: number;
}

export interface FileLeaseRecord extends FileLeaseOwner {
  readonly schemaVersion: 1;
  readonly nonce: string;
}

export interface FileLeaseDependencies extends ProtectedFileDependencies {
  readonly getHostname?: () => string;
  readonly isProcessAlive?: (
    pid: number,
  ) => boolean | undefined | Promise<boolean | undefined>;
  readonly beforeRemovalClaim?: (expectedNonce: string) => void | Promise<void>;
}

export type FileLeaseAcquireResult =
  | { readonly acquired: true; readonly lease: FileLease }
  | { readonly acquired: false; readonly reason: string };

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return String(error.code);
}

function isFileLeaseRecord(value: unknown): value is FileLeaseRecord {
  if (typeof value !== "object" || value === null) return false;
  const keys = Object.keys(value).sort();
  if (
    keys.length !== 6 ||
    keys[0] !== "heartbeatAt" ||
    keys[1] !== "hostname" ||
    keys[2] !== "nonce" ||
    keys[3] !== "pid" ||
    keys[4] !== "processStart" ||
    keys[5] !== "schemaVersion"
  ) {
    return false;
  }
  if (
    !("schemaVersion" in value) ||
    value.schemaVersion !== LEASE_SCHEMA_VERSION ||
    !("nonce" in value) ||
    typeof value.nonce !== "string" ||
    value.nonce.length === 0 ||
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    !("hostname" in value) ||
    typeof value.hostname !== "string" ||
    value.hostname.length === 0 ||
    !("processStart" in value) ||
    typeof value.processStart !== "number" ||
    !Number.isFinite(value.processStart) ||
    !("heartbeatAt" in value) ||
    typeof value.heartbeatAt !== "number" ||
    !Number.isFinite(value.heartbeatAt)
  ) {
    return false;
  }
  return true;
}

function validOwner(owner: FileLeaseOwner, currentHostname: string): boolean {
  return (
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 0 &&
    owner.hostname === currentHostname &&
    Number.isFinite(owner.processStart) &&
    Number.isFinite(owner.heartbeatAt)
  );
}

function defaultProcessLiveness(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "ESRCH" ? false : undefined;
  }
}

function storeFor(
  path: string,
  dependencies: ProtectedFileDependencies,
): ProtectedJsonStore<FileLeaseRecord> {
  return new ProtectedJsonStore<FileLeaseRecord>(
    path,
    { schemaVersion: LEASE_SCHEMA_VERSION, validate: isFileLeaseRecord },
    dependencies,
  );
}

async function cleanupCreatedFile(path: string, created: Stats): Promise<void> {
  try {
    const current = await lstat(path);
    if (current.dev === created.dev && current.ino === created.ino) await unlink(path);
  } catch {
    // Exact-file cleanup must not remove a path it can no longer prove it created.
  }
}

interface RemovalGuard {
  readonly directory: string;
  readonly tokenPath: string;
  readonly tokenMetadata: Stats;
}

async function releaseRemovalGuard(guard: RemovalGuard): Promise<void> {
  await cleanupCreatedFile(guard.tokenPath, guard.tokenMetadata);
  try {
    await rmdir(guard.directory);
  } catch {
    // A replacement guard is non-empty, so a delayed release cannot remove it.
  }
}

async function cleanupStagingGuard(directory: string, tokenPath: string): Promise<void> {
  try {
    const metadata = await lstat(tokenPath);
    await cleanupCreatedFile(tokenPath, metadata);
  } catch {
    // The staging token may not have been persisted.
  }
  try {
    await rmdir(directory);
  } catch {
    // Staging cleanup is exact and never recursive.
  }
}

async function acquireRemovalGuard(
  path: string,
  dependencies: FileLeaseDependencies,
): Promise<RemovalGuard | undefined> {
  const guardDirectory = `${path}.removal-guard`;
  const currentHostname = dependencies.getHostname?.() ?? systemHostname();
  const processLiveness = dependencies.isProcessAlive ?? defaultProcessLiveness;
  const makeNonce = dependencies.randomUUID ?? randomUUID;

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    const nonce = makeNonce();
    const nonceDigest = createHash("sha256").update(nonce).digest("hex");
    const tokenName = `${nonceDigest}.json`;
    const stagingDirectory = `${guardDirectory}.staging-${nonceDigest}`;
    const stagingTokenPath = join(stagingDirectory, tokenName);
    try {
      await mkdir(stagingDirectory, { mode: REMOVAL_GUARD_MODE });
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      return undefined;
    }

    const tokenRecord: FileLeaseRecord = {
      schemaVersion: LEASE_SCHEMA_VERSION,
      nonce,
      pid: process.pid,
      hostname: currentHostname,
      processStart: Date.now() - process.uptime() * 1_000,
      heartbeatAt: Date.now(),
    };
    const writeResult = await storeFor(stagingTokenPath, dependencies).write(tokenRecord);
    if (!writeResult.ok) {
      await cleanupStagingGuard(stagingDirectory, stagingTokenPath);
      return undefined;
    }

    try {
      await rename(stagingDirectory, guardDirectory);
      const tokenPath = join(guardDirectory, tokenName);
      return {
        directory: guardDirectory,
        tokenPath,
        tokenMetadata: await lstat(tokenPath),
      };
    } catch {
      await cleanupStagingGuard(stagingDirectory, stagingTokenPath);
    }

    let guardMetadata: Stats;
    try {
      guardMetadata = await lstat(guardDirectory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      return undefined;
    }
    if (!guardMetadata.isDirectory()) return undefined;
    const directoryResult = await validateProtectedDirectory(guardDirectory, dependencies);
    if (!directoryResult.ok) return undefined;

    let entries;
    try {
      entries = await readdir(guardDirectory, { withFileTypes: true });
    } catch {
      return undefined;
    }
    if (entries.length === 0) {
      try {
        await rmdir(guardDirectory);
      } catch {
        // Another contender either removed or populated the guard.
      }
      continue;
    }
    if (entries.length !== 1 || !entries[0]?.isFile()) return undefined;

    const existingTokenPath = join(guardDirectory, entries[0].name);
    const existing = await storeFor(existingTokenPath, dependencies).read();
    if (!existing.ok || existing.value === null) return undefined;
    if (existing.value.hostname !== currentHostname) return undefined;

    let alive: boolean | undefined;
    try {
      alive = await processLiveness(existing.value.pid);
    } catch {
      alive = undefined;
    }
    if (alive !== false) return undefined;

    let existingMetadata: Stats;
    try {
      existingMetadata = await lstat(existingTokenPath);
    } catch {
      continue;
    }
    await cleanupCreatedFile(existingTokenPath, existingMetadata);
    try {
      await rmdir(guardDirectory);
    } catch {
      // A concurrently installed non-empty guard remains protected.
    }
  }
  return undefined;
}

async function removeMatchingNonce(
  path: string,
  nonce: string,
  dependencies: FileLeaseDependencies,
): Promise<boolean> {
  const initialRead = await storeFor(path, dependencies).read();
  if (!initialRead.ok) return false;
  if (initialRead.value?.nonce === nonce) {
    try {
      await dependencies.beforeRemovalClaim?.(nonce);
    } catch {
      return false;
    }
  }

  const guard = await acquireRemovalGuard(path, dependencies);
  if (!guard) return false;

  const nonceDigest = createHash("sha256").update(nonce).digest("hex");
  const claimPath = `${path}.removing-${nonceDigest}`;
  let claimMetadata: Stats | undefined;
  let cleanupClaim = false;
  try {
    const current = await storeFor(path, dependencies).read();
    if (!current.ok) return false;

    try {
      claimMetadata = await lstat(claimPath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return false;
      if (current.value === null || current.value.nonce !== nonce) return false;
      try {
        await link(path, claimPath);
        claimMetadata = await lstat(claimPath);
      } catch {
        return false;
      }
    }

    const claimed = await storeFor(claimPath, dependencies).read();
    if (!claimed.ok || claimed.value === null) return false;
    cleanupClaim = true;
    if (current.value === null) return false;

    const currentPath = await lstat(path);
    const currentClaim = await lstat(claimPath);
    if (
      current.value.nonce !== nonce ||
      claimed.value.nonce !== nonce ||
      currentPath.dev !== currentClaim.dev ||
      currentPath.ino !== currentClaim.ino ||
      currentClaim.dev !== claimMetadata.dev ||
      currentClaim.ino !== claimMetadata.ino
    ) {
      return false;
    }

    const finalReread = await storeFor(path, dependencies).read();
    if (!finalReread.ok || finalReread.value === null || finalReread.value.nonce !== nonce) {
      return false;
    }
    await unlink(path);
    return true;
  } catch {
    return false;
  } finally {
    if (cleanupClaim && claimMetadata) {
      await cleanupCreatedFile(claimPath, claimMetadata);
    }
    await releaseRemovalGuard(guard);
  }
}

export class FileLease {
  readonly #path: string;
  #record: FileLeaseRecord;
  readonly #dependencies: FileLeaseDependencies;

  private constructor(
    path: string,
    record: FileLeaseRecord,
    dependencies: FileLeaseDependencies,
  ) {
    this.#path = path;
    this.#record = record;
    this.#dependencies = dependencies;
  }

  get path(): string {
    return this.#path;
  }

  get nonce(): string {
    return this.#record.nonce;
  }

  get owner(): FileLeaseOwner {
    return {
      pid: this.#record.pid,
      hostname: this.#record.hostname,
      processStart: this.#record.processStart,
      heartbeatAt: this.#record.heartbeatAt,
    };
  }

  static async acquire(
    path: string,
    owner: FileLeaseOwner,
    dependencies: FileLeaseDependencies = {},
  ): Promise<FileLeaseAcquireResult> {
    const canonicalPath = resolve(path);
    const currentHostname = dependencies.getHostname?.() ?? systemHostname();
    if (!validOwner(owner, currentHostname)) {
      return { acquired: false, reason: "lease owner metadata is invalid for this host" };
    }

    const protectedDependencies: ProtectedFileDependencies = dependencies;
    const directoryResult = await ensureProtectedDirectory(
      dirname(canonicalPath),
      protectedDependencies,
    );
    if (!directoryResult.ok) {
      return { acquired: false, reason: directoryResult.reason };
    }

    const makeNonce = dependencies.randomUUID ?? randomUUID;
    const record: FileLeaseRecord = {
      schemaVersion: LEASE_SCHEMA_VERSION,
      nonce: makeNonce(),
      ...owner,
    };
    const contents = `${JSON.stringify(record)}\n`;
    const processLiveness = dependencies.isProcessAlive ?? defaultProcessLiveness;

    for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
      let handle;
      try {
        handle = await open(
          canonicalPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          LEASE_FILE_MODE,
        );
      } catch (error) {
        if (errorCode(error) !== "EEXIST") {
          return { acquired: false, reason: "lease file could not be created exclusively" };
        }

        const existing = await storeFor(canonicalPath, protectedDependencies).read();
        if (!existing.ok) return { acquired: false, reason: existing.reason };
        if (existing.value === null) continue;
        if (existing.value.hostname !== currentHostname) {
          return { acquired: false, reason: "lease is owned by another host" };
        }

        const alive = await processLiveness(existing.value.pid);
        if (alive !== false) {
          return {
            acquired: false,
            reason: alive ? "lease owner process is alive" : "lease owner process is indeterminate",
          };
        }

        if (
          !(await removeMatchingNonce(canonicalPath, existing.value.nonce, dependencies))
        ) {
          return { acquired: false, reason: "stale lease changed before recovery" };
        }
        continue;
      }

      const created = await handle.stat();
      try {
        await handle.chmod(LEASE_FILE_MODE);
        await handle.writeFile(contents, "utf8");
        await handle.sync();
        await handle.close();
        return {
          acquired: true,
          lease: new FileLease(canonicalPath, record, dependencies),
        };
      } catch {
        try {
          await handle.close();
        } catch {
          // Persistence failure remains the actionable acquisition error.
        }
        await cleanupCreatedFile(canonicalPath, created);
        return { acquired: false, reason: "lease owner record could not be persisted" };
      }
    }

    return { acquired: false, reason: "lease acquisition did not stabilize" };
  }

  async heartbeat(heartbeatAt = Date.now()): Promise<boolean> {
    if (!Number.isFinite(heartbeatAt)) return false;

    const guard = await acquireRemovalGuard(this.#path, this.#dependencies);
    if (!guard) return false;
    try {
      const current = await storeFor(this.#path, this.#dependencies).read();
      if (!current.ok || current.value?.nonce !== this.#record.nonce) return false;

      const updated: FileLeaseRecord = {
        ...current.value,
        heartbeatAt,
      };
      const written = await storeFor(this.#path, this.#dependencies).write(updated);
      if (!written.ok) return false;
      this.#record = updated;
      return true;
    } finally {
      await releaseRemovalGuard(guard);
    }
  }

  async release(): Promise<boolean> {
    return removeMatchingNonce(this.#path, this.#record.nonce, this.#dependencies);
  }
}
