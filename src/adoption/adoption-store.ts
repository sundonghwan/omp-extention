import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { unlink } from "node:fs/promises";
import type { SourceFingerprint } from "../adapters/types";
import {
  ProtectedJsonStore,
  type ProtectedFileDependencies,
} from "./protected-files";
import type { SourceIdentity } from "./source-key";
import {
  FileLease,
  type FileLeaseAcquireResult,
  type FileLeaseDependencies,
} from "../lease/file-lease";

export interface AdoptionRecordV1 {
  readonly schemaVersion: 1;
  readonly sourceKey: string;
  readonly sessionFormat: string;
  readonly nativeSessionId: string;
  readonly ompSessionId: string;
  readonly adapterId: string;
  readonly adapterVersion: number;
  readonly adoptedAt: number;
  readonly sourceFingerprint: SourceFingerprint;
}

export interface PendingRecordV1 {
  readonly schemaVersion: 1;
  readonly sourceKey: string;
  readonly sessionFormat: string;
  readonly nativeSessionId: string;
  readonly adapterId: string;
  readonly adapterVersion: number;
  readonly nonce: string;
  readonly startedAt: number;
  readonly stage: "loading" | "persisted";
  readonly sourceFingerprint?: SourceFingerprint;
  readonly ompSessionId?: string;
  readonly ompSessionPath?: string;
}

export interface AdoptionLease {
  readonly nonce: string;
  release(): Promise<boolean>;
}

export type AdoptionLeaseAcquireResult =
  | { readonly acquired: true; readonly lease: AdoptionLease }
  | { readonly acquired: false; readonly reason: string };

export interface AdoptionStoreApi {
  coordinationKey(identity: SourceIdentity): string;
  acquireLease(identity: SourceIdentity): Promise<AdoptionLeaseAcquireResult>;
  readFinal(identity: SourceIdentity): Promise<AdoptionRecordV1 | null>;
  writeFinal(identity: SourceIdentity, record: AdoptionRecordV1): Promise<void>;
  readPending(identity: SourceIdentity): Promise<PendingRecordV1 | null>;
  writePending(identity: SourceIdentity, record: PendingRecordV1): Promise<void>;
  deletePending(identity: SourceIdentity): Promise<void>;
}

export interface AdoptionStoreDependencies extends FileLeaseDependencies {
  readonly now?: () => number;
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFingerprint(value: unknown): value is SourceFingerprint {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SourceFingerprint>;
  return (
    isString(candidate.realpath) &&
    isString(candidate.device) &&
    isString(candidate.inode) &&
    isFiniteNumber(candidate.size) &&
    candidate.size >= 0 &&
    isFiniteNumber(candidate.mtimeMs)
  );
}

function isFinalRecord(value: unknown): value is AdoptionRecordV1 {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<AdoptionRecordV1>;
  return (
    candidate.schemaVersion === 1 &&
    isString(candidate.sourceKey) &&
    isString(candidate.sessionFormat) &&
    isString(candidate.nativeSessionId) &&
    isString(candidate.ompSessionId) &&
    isString(candidate.adapterId) &&
    Number.isInteger(candidate.adapterVersion) &&
    (candidate.adapterVersion ?? 0) > 0 &&
    isFiniteNumber(candidate.adoptedAt) &&
    isFingerprint(candidate.sourceFingerprint)
  );
}

function isPendingRecord(value: unknown): value is PendingRecordV1 {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PendingRecordV1>;
  if (
    candidate.schemaVersion !== 1 ||
    !isString(candidate.sourceKey) ||
    !isString(candidate.sessionFormat) ||
    !isString(candidate.nativeSessionId) ||
    !isString(candidate.adapterId) ||
    !Number.isInteger(candidate.adapterVersion) ||
    (candidate.adapterVersion ?? 0) < 1 ||
    !isString(candidate.nonce) ||
    !isFiniteNumber(candidate.startedAt) ||
    (candidate.stage !== "loading" && candidate.stage !== "persisted") ||
    (candidate.sourceFingerprint !== undefined && !isFingerprint(candidate.sourceFingerprint))
  ) {
    return false;
  }
  if (candidate.stage === "persisted") {
    return isString(candidate.ompSessionId) && isString(candidate.ompSessionPath);
  }
  return candidate.ompSessionId === undefined && candidate.ompSessionPath === undefined;
}

function matchesIdentity(
  identity: SourceIdentity,
  record: Pick<AdoptionRecordV1, "sourceKey" | "sessionFormat" | "nativeSessionId">,
): boolean {
  return (
    record.sourceKey === identity.sourceKey &&
    record.sessionFormat === identity.sessionFormat &&
    record.nativeSessionId === identity.nativeSessionId
  );
}

function protectedFailure(reason: string): Error {
  return new Error(`Adoption state is unavailable: ${reason}`);
}

export class AdoptionStore implements AdoptionStoreApi {
  readonly #stateDir: string;
  readonly #dependencies: AdoptionStoreDependencies;

  constructor(stateDir: string, dependencies: AdoptionStoreDependencies = {}) {
    this.#stateDir = resolve(stateDir);
    this.#dependencies = dependencies;
  }

  finalPath(identity: SourceIdentity): string {
    return join(this.#stateDir, "adoptions", "v1", `${identity.digest}.json`);
  }

  pendingPath(identity: SourceIdentity): string {
    return join(this.#stateDir, "pending", "v1", `${identity.digest}.json`);
  }

  leasePath(identity: SourceIdentity): string {
    return join(this.#stateDir, "locks", `adopt-${identity.digest}.lock`);
  }

  coordinationKey(identity: SourceIdentity): string {
    return `${this.#stateDir}\0${identity.sourceKey}`;
  }

  async acquireLease(identity: SourceIdentity): Promise<AdoptionLeaseAcquireResult> {
    const now = this.#dependencies.now?.() ?? Date.now();
    const result: FileLeaseAcquireResult = await FileLease.acquire(
      this.leasePath(identity),
      {
        pid: process.pid,
        hostname: this.#dependencies.getHostname?.() ?? hostname(),
        processStart: now - process.uptime() * 1_000,
        heartbeatAt: now,
      },
      this.#dependencies,
    );
    return result;
  }

  async readFinal(identity: SourceIdentity): Promise<AdoptionRecordV1 | null> {
    const result = await this.#finalStore(identity).read();
    if (!result.ok) throw protectedFailure(result.reason);
    if (result.value !== null && !matchesIdentity(identity, result.value)) {
      throw new Error("Adoption final record source identity mismatch");
    }
    return result.value;
  }

  async writeFinal(identity: SourceIdentity, record: AdoptionRecordV1): Promise<void> {
    if (!matchesIdentity(identity, record)) {
      throw new Error("Adoption final record source identity mismatch");
    }
    const result = await this.#finalStore(identity).write(record);
    if (!result.ok) throw protectedFailure(result.reason);
  }

  async readPending(identity: SourceIdentity): Promise<PendingRecordV1 | null> {
    const result = await this.#pendingStore(identity).read();
    if (!result.ok) throw protectedFailure(result.reason);
    if (result.value !== null && !matchesIdentity(identity, result.value)) {
      throw new Error("Adoption pending record source identity mismatch");
    }
    return result.value;
  }

  async writePending(identity: SourceIdentity, record: PendingRecordV1): Promise<void> {
    if (!matchesIdentity(identity, record)) {
      throw new Error("Adoption pending record source identity mismatch");
    }
    const result = await this.#pendingStore(identity).write(record);
    if (!result.ok) throw protectedFailure(result.reason);
  }

  async deletePending(identity: SourceIdentity): Promise<void> {
    const existing = await this.readPending(identity);
    if (existing === null) return;
    try {
      await unlink(this.pendingPath(identity));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw new Error("Adoption pending record could not be removed", { cause: error });
      }
    }
  }

  #finalStore(identity: SourceIdentity): ProtectedJsonStore<AdoptionRecordV1> {
    return new ProtectedJsonStore(
      this.finalPath(identity),
      { schemaVersion: 1, validate: isFinalRecord },
      this.#dependencies as ProtectedFileDependencies,
    );
  }

  #pendingStore(identity: SourceIdentity): ProtectedJsonStore<PendingRecordV1> {
    return new ProtectedJsonStore(
      this.pendingPath(identity),
      { schemaVersion: 1, validate: isPendingRecord },
      this.#dependencies as ProtectedFileDependencies,
    );
  }
}
