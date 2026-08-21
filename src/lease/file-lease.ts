import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import { hostname as systemHostname } from "node:os";
import { dirname, resolve } from "node:path";
import {
  ensureProtectedDirectory,
  ProtectedJsonStore,
  type ProtectedFileDependencies,
} from "../adoption/protected-files";

const LEASE_SCHEMA_VERSION = 1;
const LEASE_FILE_MODE = 0o600;
const MAX_ACQUIRE_ATTEMPTS = 8;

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

async function removeMatchingNonce(
  path: string,
  nonce: string,
  dependencies: FileLeaseDependencies,
): Promise<boolean> {
  const reread = await storeFor(path, dependencies).read();
  if (!reread.ok || reread.value === null || reread.value.nonce !== nonce) return false;

  try {
    await dependencies.beforeRemovalClaim?.(nonce);
  } catch {
    return false;
  }
  const nonceDigest = createHash("sha256").update(nonce).digest("hex");
  const claimPath = `${path}.removing-${nonceDigest}`;
  // The hard-link claim keeps the lease pathname occupied and serializes same-nonce removers
  // until the claimed inode is verified, so a later pathname replacement cannot be unlinked.
  let claimMetadata: Stats | undefined;
  try {
    await link(path, claimPath);
    claimMetadata = await lstat(claimPath);
  } catch {
    return false;
  }

  try {
    const claimed = await storeFor(claimPath, dependencies).read();
    if (!claimed.ok || claimed.value === null || claimed.value.nonce !== nonce) return false;

    const currentPath = await lstat(path);
    const currentClaim = await lstat(claimPath);
    if (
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
    await cleanupCreatedFile(claimPath, claimMetadata);
  }
}

async function cleanupCreatedFile(path: string, created: Stats): Promise<void> {
  try {
    const current = await lstat(path);
    if (current.dev === created.dev && current.ino === created.ino) await unlink(path);
  } catch {
    // A failed acquisition must not remove a path it can no longer prove it created.
  }
}

export class FileLease {
  readonly #path: string;
  readonly #record: FileLeaseRecord;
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

  async release(): Promise<boolean> {
    return removeMatchingNonce(this.#path, this.#record.nonce, this.#dependencies);
  }
}
