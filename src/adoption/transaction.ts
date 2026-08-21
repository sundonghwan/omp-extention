import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import type { WorkspaceLifecycle } from "../catalog/types";
import type { AdapterRegistry } from "../adapters/registry";
import {
  fingerprintsEqual,
  type ExternalSessionRef,
  type SourceFingerprint,
  ForeignSourceChangedError,
} from "../adapters/types";
import type {
  AdoptionRecordV1,
  AdoptionStoreApi,
  PendingRecordV1,
} from "./adoption-store";
import {
  adoptionProvenanceFromLastEntry,
  appendAdoptionProvenance,
  type AdoptionProvenanceData,
} from "./provenance";
import { makeSourceIdentity, type SourceIdentity } from "./source-key";
import { resolveUniqueOmpSessionTarget } from "../sources/omp-session-source";

const RECOVERY_SESSION_LIMIT = 256;

export type AdoptionErrorCode =
  | "adapter_missing"
  | "source_active"
  | "source_unreadable"
  | "format_unsupported"
  | "source_changed"
  | "adoption_busy"
  | "adoption_broken"
  | "recovery_conflict"
  | "state_broken"
  | "persistence_failed"
  | "final_record_failed"
  | "rollback_failed";

export class AdoptionError extends Error {
  constructor(
    readonly code: AdoptionErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AdoptionError";
  }
}

export interface AdoptionRequest {
  readonly adapterId: string;
  readonly lifecycle: WorkspaceLifecycle;
  readonly ref: ExternalSessionRef;
}

export interface AdoptionSessionTarget {
  readonly id: string;
  readonly path: string;
  readonly createdAt: number;
}

export interface AdoptionSessionCatalog {
  listAll(): Promise<readonly AdoptionSessionTarget[]>;
  readLastProvenance(path: string): Promise<AdoptionProvenanceData | null>;
}

export interface AdoptionOutcome {
  readonly ompSessionId: string;
  readonly ompSessionPath: string;
  readonly recovered: boolean;
}

export interface AdoptionDependencies {
  readonly registry: AdapterRegistry;
  readonly store: AdoptionStoreApi;
  readonly sessions?: AdoptionSessionCatalog;
  readonly now?: () => number;
}

const activeAdoptions = new Map<string, Promise<AdoptionOutcome>>();

export const ompSessionCatalog: AdoptionSessionCatalog = {
  async listAll(): Promise<readonly AdoptionSessionTarget[]> {
    const sessions = await SessionManager.listAll();
    return sessions.map(session => ({
      id: session.id,
      path: session.path,
      createdAt: session.created.getTime(),
    }));
  },
  async readLastProvenance(path: string): Promise<AdoptionProvenanceData | null> {
    const manager = await SessionManager.open(path);
    return adoptionProvenanceFromLastEntry(manager.getEntries());
  },
};

function sameProvenance(
  pending: PendingRecordV1,
  provenance: AdoptionProvenanceData,
): boolean {
  return (
    provenance.sourceKey === pending.sourceKey &&
    provenance.sessionFormat === pending.sessionFormat &&
    provenance.nativeSessionId === pending.nativeSessionId &&
    provenance.adapterId === pending.adapterId &&
    provenance.adapterVersion === pending.adapterVersion &&
    provenance.importedAt >= pending.startedAt
  );
}

function finalFromPending(
  pending: PendingRecordV1,
  ompSessionId: string,
  adoptedAt: number,
): AdoptionRecordV1 {
  if (pending.sourceFingerprint === undefined) {
    throw new AdoptionError("state_broken", "Recovered adoption has no source fingerprint");
  }
  return {
    schemaVersion: 1,
    sourceKey: pending.sourceKey,
    sessionFormat: pending.sessionFormat,
    nativeSessionId: pending.nativeSessionId,
    ompSessionId,
    adapterId: pending.adapterId,
    adapterVersion: pending.adapterVersion,
    adoptedAt,
    sourceFingerprint: pending.sourceFingerprint,
  };
}

function exactTarget(
  sessions: readonly AdoptionSessionTarget[],
  ompSessionId: string,
  ompSessionPath?: string,
): AdoptionSessionTarget | null {
  return resolveUniqueOmpSessionTarget(
    sessions,
    ompSessionId,
    ompSessionPath,
  ) ?? null;
}

async function existingFinalOutcome(
  record: AdoptionRecordV1,
  sessions: AdoptionSessionCatalog,
): Promise<AdoptionOutcome> {
  const target = exactTarget(await sessions.listAll(), record.ompSessionId);
  if (target === null) {
    throw new AdoptionError(
      "adoption_broken",
      "The adopted OMP session is missing or no longer uniquely identifiable",
    );
  }
  return {
    ompSessionId: target.id,
    ompSessionPath: target.path,
    recovered: false,
  };
}

async function recoverPending(
  identity: SourceIdentity,
  pending: PendingRecordV1,
  store: AdoptionStoreApi,
  sessions: AdoptionSessionCatalog,
): Promise<AdoptionOutcome | null> {
  if (pending.stage === "persisted") {
    const target = exactTarget(
      await sessions.listAll(),
      pending.ompSessionId!,
      pending.ompSessionPath!,
    );
    if (target === null) {
      await store.deletePending(identity);
      return null;
    }
    const final = finalFromPending(pending, target.id, pending.startedAt);
    await store.writeFinal(identity, final);
    await store.deletePending(identity);
    return {
      ompSessionId: target.id,
      ompSessionPath: target.path,
      recovered: true,
    };
  }

  if (pending.sourceFingerprint === undefined) {
    await store.deletePending(identity);
    return null;
  }

  const allSessions = await sessions.listAll();
  const candidates = allSessions
    .filter(session => session.createdAt >= pending.startedAt)
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, RECOVERY_SESSION_LIMIT);
  const matches: Array<{
    target: AdoptionSessionTarget;
    provenance: AdoptionProvenanceData;
  }> = [];
  for (const target of candidates) {
    const provenance = await sessions.readLastProvenance(target.path);
    if (provenance !== null && sameProvenance(pending, provenance)) {
      matches.push({ target, provenance });
    }
  }

  if (matches.length === 0) {
    await store.deletePending(identity);
    return null;
  }
  if (matches.length > 1) {
    throw new AdoptionError(
      "recovery_conflict",
      "Multiple OMP sessions match the pending foreign adoption",
    );
  }

  const match = matches[0]!;
  const target = exactTarget(allSessions, match.target.id, match.target.path);
  if (target === null) {
    throw new AdoptionError(
      "recovery_conflict",
      "The recovered OMP session ID does not identify exactly one session file",
    );
  }
  const final = finalFromPending(
    pending,
    target.id,
    match.provenance.importedAt,
  );
  await store.writeFinal(identity, final);
  await store.deletePending(identity);
  return {
    ompSessionId: target.id,
    ompSessionPath: target.path,
    recovered: true,
  };
}

async function removeLoadingPending(
  store: AdoptionStoreApi,
  identity: SourceIdentity,
): Promise<void> {
  try {
    await store.deletePending(identity);
  } catch (error) {
    throw new AdoptionError(
      "state_broken",
      "Failed adoption state could not be cleaned up safely",
      { cause: error },
    );
  }
}

async function runAdoption(
  request: AdoptionRequest,
  dependencies: AdoptionDependencies,
): Promise<AdoptionOutcome> {
  if (request.lifecycle === "working") {
    throw new AdoptionError("source_active", "Working foreign sessions cannot be adopted");
  }
  if (request.ref.path.trim().length === 0) {
    throw new AdoptionError("source_unreadable", "Foreign session source path is missing");
  }

  const resolved = dependencies.registry.resolveById(request.adapterId);
  if (!resolved.ok) {
    throw new AdoptionError(resolved.code, resolved.reason);
  }
  const adapter = resolved.adapter;
  if (adapter.sessionFormat !== request.ref.sessionFormat) {
    throw new AdoptionError(
      "adapter_missing",
      "The selected adapter does not own this foreign session format",
    );
  }

  const identity = makeSourceIdentity(
    request.ref.sessionFormat,
    request.ref.nativeSessionId,
  );
  const leaseResult = await dependencies.store.acquireLease(identity);
  if (!leaseResult.acquired) {
    throw new AdoptionError("adoption_busy", leaseResult.reason);
  }

  const sessions = dependencies.sessions ?? ompSessionCatalog;
  const now = dependencies.now ?? Date.now;
  const lease = leaseResult.lease;
  try {
    const existing = await dependencies.store.readFinal(identity);
    if (existing !== null) {
      const outcome = await existingFinalOutcome(existing, sessions);
      if ((await dependencies.store.readPending(identity)) !== null) {
        await dependencies.store.deletePending(identity);
      }
      return outcome;
    }

    const interrupted = await dependencies.store.readPending(identity);
    if (interrupted !== null) {
      const recovered = await recoverPending(
        identity,
        interrupted,
        dependencies.store,
        sessions,
      );
      if (recovered !== null) return recovered;
    }

    const startedAt = now();
    let pending: PendingRecordV1 = {
      schemaVersion: 1,
      sourceKey: identity.sourceKey,
      sessionFormat: identity.sessionFormat,
      nativeSessionId: identity.nativeSessionId,
      adapterId: adapter.id,
      adapterVersion: adapter.version,
      nonce: lease.nonce,
      startedAt,
      stage: "loading",
    };
    await dependencies.store.writePending(identity, pending);

    let fingerprintA: SourceFingerprint;
    try {
      fingerprintA = await adapter.fingerprint(request.ref);
    } catch (error) {
      await removeLoadingPending(dependencies.store, identity);
      throw new AdoptionError(
        "source_unreadable",
        "Foreign session source could not be fingerprinted",
        { cause: error },
      );
    }
    pending = { ...pending, sourceFingerprint: fingerprintA };
    await dependencies.store.writePending(identity, pending);

    let manager: SessionManager;
    try {
      manager = await adapter.load(request.ref);
    } catch (error) {
      await removeLoadingPending(dependencies.store, identity);
      if (error instanceof ForeignSourceChangedError) {
        throw new AdoptionError(
          "source_changed",
          "Foreign session source changed during loading",
          { cause: error },
        );
      }
      throw new AdoptionError(
        "format_unsupported",
        "Foreign session source could not be loaded completely",
        { cause: error },
      );
    }

    const importedAt = now();
    appendAdoptionProvenance(manager, {
      sourceKey: identity.sourceKey,
      sessionFormat: identity.sessionFormat,
      nativeSessionId: identity.nativeSessionId,
      adapterId: adapter.id,
      adapterVersion: adapter.version,
      importedAt,
    });

    let fingerprintB: SourceFingerprint;
    try {
      fingerprintB = await adapter.fingerprint(request.ref);
    } catch (error) {
      await removeLoadingPending(dependencies.store, identity);
      throw new AdoptionError(
        "source_unreadable",
        "Foreign session source could not be re-fingerprinted",
        { cause: error },
      );
    }
    if (!fingerprintsEqual(fingerprintA, fingerprintB)) {
      await removeLoadingPending(dependencies.store, identity);
      throw new AdoptionError("source_changed", "Foreign session source changed during adoption");
    }

    let persisted: SessionManager;
    try {
      persisted = await manager.persistCopy({ suppressBreadcrumb: true });
    } catch (error) {
      await removeLoadingPending(dependencies.store, identity);
      throw new AdoptionError("persistence_failed", "OMP session copy could not be persisted", {
        cause: error,
      });
    }
    const ompSessionId = persisted.getSessionId();
    const ompSessionPath = persisted.getSessionFile();
    if (ompSessionId.trim().length === 0 || ompSessionPath === undefined) {
      throw new AdoptionError(
        "persistence_failed",
        "Persisted OMP session did not expose an exact ID and path",
      );
    }

    pending = {
      ...pending,
      stage: "persisted",
      ompSessionId,
      ompSessionPath,
    };
    await dependencies.store.writePending(identity, pending);

    const final: AdoptionRecordV1 = {
      schemaVersion: 1,
      sourceKey: identity.sourceKey,
      sessionFormat: identity.sessionFormat,
      nativeSessionId: identity.nativeSessionId,
      ompSessionId,
      adapterId: adapter.id,
      adapterVersion: adapter.version,
      adoptedAt: importedAt,
      sourceFingerprint: fingerprintB,
    };
    try {
      await dependencies.store.writeFinal(identity, final);
    } catch (finalError) {
      try {
        await persisted.dropSession(ompSessionPath);
      } catch (rollbackError) {
        throw new AdoptionError(
          "rollback_failed",
          `Final adoption record and rollback both failed; orphaned OMP session: ${ompSessionPath}`,
          { cause: new AggregateError([finalError, rollbackError]) },
        );
      }
      await removeLoadingPending(dependencies.store, identity);
      throw new AdoptionError(
        "final_record_failed",
        "Final adoption record could not be committed; the OMP copy was rolled back",
        { cause: finalError },
      );
    }

    await dependencies.store.deletePending(identity);
    return { ompSessionId, ompSessionPath, recovered: false };
  } catch (error) {
    if (error instanceof AdoptionError) throw error;
    throw new AdoptionError("state_broken", "Adoption state failed closed", { cause: error });
  } finally {
    const released = await lease.release();
    if (!released) {
      throw new AdoptionError("state_broken", "Adoption lock ownership changed before release");
    }
  }
}

export function adoptSession(
  request: AdoptionRequest,
  dependencies: AdoptionDependencies,
): Promise<AdoptionOutcome> {
  const identity = makeSourceIdentity(
    request.ref.sessionFormat,
    request.ref.nativeSessionId,
  );
  const key = dependencies.store.coordinationKey(identity);
  const active = activeAdoptions.get(key);
  if (active !== undefined) return active;

  const operation = runAdoption(request, dependencies);
  activeAdoptions.set(key, operation);
  const cleanup = () => {
    if (activeAdoptions.get(key) === operation) activeAdoptions.delete(key);
  };
  void operation.then(cleanup, cleanup);
  return operation;
}
