import { describe, expect, test } from "bun:test";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { AdapterRegistry } from "../../src/adapters/registry";
import { ForeignSourceChangedError } from "../../src/adapters/types";
import type {
  ExternalSessionRef,
  ForeignSessionAdapter,
  SourceFingerprint,
} from "../../src/adapters/types";
import type {
  AdoptionRecordV1,
  AdoptionStoreApi,
  PendingRecordV1,
} from "../../src/adoption/adoption-store";
import {
  AdoptionError,
  adoptSession,
  type AdoptionRequest,
  type AdoptionSessionCatalog,
  type AdoptionSessionTarget,
} from "../../src/adoption/transaction";
import {
  PROVENANCE_CUSTOM_TYPE,
  type AdoptionProvenanceData,
} from "../../src/adoption/provenance";
import { makeSourceIdentity, type SourceIdentity } from "../../src/adoption/source-key";

const sourceFingerprint: SourceFingerprint = {
  realpath: "/foreign/session.jsonl",
  device: "1",
  inode: "2",
  size: 3,
  mtimeMs: 4,
};

const changedFingerprint: SourceFingerprint = { ...sourceFingerprint, size: 5 };

const request: AdoptionRequest = {
  adapterId: "codex",
  lifecycle: "complete",
  ref: {
    sessionFormat: "codex",
    nativeSessionId: "native-1",
    path: "/foreign/session.jsonl",
    cwd: "/workspace",
    title: "Foreign session",
    createdAt: 1,
    updatedAt: 2,
  },
};

class MemoryStore implements AdoptionStoreApi {
  final: AdoptionRecordV1 | null = null;
  pending: PendingRecordV1 | null = null;
  finalWriteError: Error | undefined;
  leaseAcquisitions = 0;
  leaseReleases = 0;

  coordinationKey(identity: SourceIdentity): string {
    return `memory:${identity.sourceKey}`;
  }

  async acquireLease(identity: SourceIdentity) {
    this.leaseAcquisitions += 1;
    return {
      acquired: true as const,
      lease: {
        nonce: `nonce-${this.leaseAcquisitions}`,
        release: async () => {
          this.leaseReleases += 1;
          return true;
        },
      },
    };
  }

  async readFinal(_identity: SourceIdentity) {
    return this.final;
  }

  async writeFinal(_identity: SourceIdentity, record: AdoptionRecordV1) {
    if (this.finalWriteError) throw this.finalWriteError;
    this.final = record;
  }

  async readPending(_identity: SourceIdentity) {
    return this.pending;
  }

  async writePending(_identity: SourceIdentity, record: PendingRecordV1) {
    this.pending = structuredClone(record);
  }

  async deletePending(_identity: SourceIdentity) {
    this.pending = null;
  }
}

class MemoryCatalog implements AdoptionSessionCatalog {
  readonly sessions: AdoptionSessionTarget[] = [];
  readonly provenance = new Map<string, AdoptionProvenanceData | null>();

  async listAll() {
    return [...this.sessions];
  }

  async readLastProvenance(path: string) {
    return this.provenance.get(path) ?? null;
  }
}

class FakeManager {
  readonly entries: Array<{ customType: string; data: unknown }> = [];
  readonly id: string;
  readonly path: string;
  dropError: Error | undefined;
  dropCalls = 0;

  constructor(
    id: string,
    path: string,
    private readonly catalog: MemoryCatalog,
    private readonly onPersist: () => void,
    private readonly persisted = false,
  ) {
    this.id = id;
    this.path = path;
  }

  appendCustomEntry(customType: string, data?: unknown) {
    this.entries.push({ customType, data });
    return "entry";
  }

  async persistCopy() {
    this.onPersist();
    const copy = new FakeManager(this.id, this.path, this.catalog, this.onPersist, true);
    copy.entries.push(...this.entries);
    copy.dropError = this.dropError;
    this.catalog.sessions.push({ id: copy.id, path: copy.path, createdAt: 10_000 });
    const last = copy.entries.at(-1);
    this.catalog.provenance.set(
      copy.path,
      last?.customType === PROVENANCE_CUSTOM_TYPE
        ? (last.data as AdoptionProvenanceData)
        : null,
    );
    return copy;
  }

  getSessionId() {
    return this.id;
  }

  getSessionFile() {
    return this.persisted ? this.path : undefined;
  }

  async dropSession(path: string) {
    this.dropCalls += 1;
    if (this.dropError) throw this.dropError;
    const index = this.catalog.sessions.findIndex(session => session.path === path);
    if (index >= 0) this.catalog.sessions.splice(index, 1);
    this.catalog.provenance.delete(path);
  }
}

function harness(options: {
  fingerprints?: SourceFingerprint[];
  finalWriteError?: Error;
  dropError?: Error;
} = {}) {
  const store = new MemoryStore();
  store.finalWriteError = options.finalWriteError;
  const catalog = new MemoryCatalog();
  let persistCalls = 0;
  let fingerprintCalls = 0;
  let loadCalls = 0;
  const manager = new FakeManager("omp-1", "/omp/omp-1.jsonl", catalog, () => {
    persistCalls += 1;
  });
  manager.dropError = options.dropError;
  const fingerprints = options.fingerprints ?? [sourceFingerprint, sourceFingerprint];
  const adapter: ForeignSessionAdapter = {
    id: "codex",
    sessionFormat: "codex",
    version: 1,
    discover: async () => [],
    fingerprint: async () => fingerprints[Math.min(fingerprintCalls++, fingerprints.length - 1)]!,
    load: async (_ref: ExternalSessionRef) => {
      loadCalls += 1;
      return manager as unknown as SessionManager;
    },
  };
  const registry = new AdapterRegistry([adapter]);
  return {
    store,
    catalog,
    manager,
    registry,
    counts: () => ({ persistCalls, fingerprintCalls, loadCalls }),
  };
}

function pending(stage: PendingRecordV1["stage"], withFingerprint = true): PendingRecordV1 {
  const identity = makeSourceIdentity("codex", "native-1");
  return {
    schemaVersion: 1,
    sourceKey: identity.sourceKey,
    sessionFormat: identity.sessionFormat,
    nativeSessionId: identity.nativeSessionId,
    adapterId: "codex",
    adapterVersion: 1,
    nonce: "old-nonce",
    startedAt: 9_000,
    stage,
    ...(withFingerprint ? { sourceFingerprint } : {}),
    ...(stage === "persisted"
      ? { ompSessionId: "omp-old", ompSessionPath: "/omp/omp-old.jsonl" }
      : {}),
  };
}

async function captureAdoptionError(run: () => Promise<unknown>): Promise<AdoptionError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AdoptionError);
    return error as AdoptionError;
  }
  throw new Error("Expected adoption to fail");
}

describe("adoptSession", () => {
  test("repeated and concurrent adoption persists one OMP session and returns one exact ID", async () => {
    const h = harness();
    const dependencies = { registry: h.registry, store: h.store, sessions: h.catalog, now: () => 10_000 };

    const concurrent = await Promise.all([
      adoptSession(request, dependencies),
      adoptSession(request, dependencies),
      adoptSession(request, dependencies),
    ]);
    const repeated = await adoptSession(request, dependencies);

    expect([...concurrent, repeated].map(result => result.ompSessionId)).toEqual([
      "omp-1",
      "omp-1",
      "omp-1",
      "omp-1",
    ]);
    expect([...concurrent, repeated].map(result => result.ompSessionPath)).toEqual([
      "/omp/omp-1.jsonl",
      "/omp/omp-1.jsonl",
      "/omp/omp-1.jsonl",
      "/omp/omp-1.jsonl",
    ]);
    expect(h.counts().persistCalls).toBe(1);
    expect(h.store.final?.sourceKey).toStartWith("foreign-v1:");
    expect(h.store.pending).toBeNull();
  });

  test("rejects an active source before reading or persisting it", async () => {
    const h = harness();
    const error = await captureAdoptionError(() =>
      adoptSession({ ...request, lifecycle: "working" }, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(error.code).toBe("source_active");
    expect(h.counts()).toEqual({ persistCalls: 0, fingerprintCalls: 0, loadCalls: 0 });
    expect(h.store.pending).toBeNull();
  });

  test("aborts before persistence when source fingerprints A and B differ", async () => {
    const h = harness({ fingerprints: [sourceFingerprint, changedFingerprint] });
    const error = await captureAdoptionError(() =>
      adoptSession(request, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(error.code).toBe("source_changed");
    expect(h.counts()).toEqual({ persistCalls: 0, fingerprintCalls: 2, loadCalls: 1 });
    expect(h.store.pending).toBeNull();
  });

  test("preserves a loader-detected source change as a changed-source rejection", async () => {
    const h = harness();
    const resolution = h.registry.resolve("codex");
    if (!resolution.ok) throw new Error("Expected Codex adapter");
    resolution.adapter.load = async () => {
      throw new ForeignSourceChangedError();
    };

    const error = await captureAdoptionError(() =>
      adoptSession(request, {
        registry: h.registry,
        store: h.store,
        sessions: h.catalog,
      }),
    );

    expect(error.code).toBe("source_changed");
    expect(h.counts().persistCalls).toBe(0);
    expect(h.store.pending).toBeNull();
  });

  test("rolls back the copied session when the final record cannot be written", async () => {
    const h = harness({ finalWriteError: new Error("final failed") });
    const error = await captureAdoptionError(() =>
      adoptSession(request, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(error.code).toBe("final_record_failed");
    expect(h.manager.dropCalls).toBe(0);
    expect(h.catalog.sessions).toEqual([]);
    expect(h.store.pending).toBeNull();
  });

  test("retains persisted pending state after rollback failure and never imports a duplicate", async () => {
    const h = harness({
      finalWriteError: new Error("final failed"),
      dropError: new Error("rollback failed"),
    });
    const first = await captureAdoptionError(() =>
      adoptSession(request, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(first.code).toBe("rollback_failed");
    expect(h.store.pending).toMatchObject({
      stage: "persisted",
      ompSessionId: "omp-1",
      ompSessionPath: "/omp/omp-1.jsonl",
    });

    h.store.finalWriteError = undefined;
    const recovered = await adoptSession(request, {
      registry: h.registry,
      store: h.store,
      sessions: h.catalog,
    });
    expect(recovered.ompSessionId).toBe("omp-1");
    expect(h.counts().persistCalls).toBe(1);
  });

  test("loading recovery with zero provenance matches removes pending and retries", async () => {
    const h = harness();
    h.store.pending = pending("loading");

    const result = await adoptSession(request, {
      registry: h.registry,
      store: h.store,
      sessions: h.catalog,
      now: () => 10_000,
    });

    expect(result.ompSessionId).toBe("omp-1");
    expect(h.counts().persistCalls).toBe(1);
  });

  test("loading recovery with one exact provenance match finalizes without importing", async () => {
    const h = harness();
    h.store.pending = pending("loading");
    h.catalog.sessions.push({ id: "omp-recovered", path: "/omp/recovered.jsonl", createdAt: 9_500 });
    h.catalog.provenance.set("/omp/recovered.jsonl", {
      sourceKey: makeSourceIdentity("codex", "native-1").sourceKey,
      sessionFormat: "codex",
      nativeSessionId: "native-1",
      adapterId: "codex",
      adapterVersion: 1,
      importedAt: 9_100,
    });

    const result = await adoptSession(request, {
      registry: h.registry,
      store: h.store,
      sessions: h.catalog,
    });

    expect(result).toMatchObject({
      ompSessionId: "omp-recovered",
      ompSessionPath: "/omp/recovered.jsonl",
      recovered: true,
    });
    expect(h.counts().persistCalls).toBe(0);
    expect(h.store.pending).toBeNull();
  });

  test("loading recovery rejects a duplicate full ID when only one path matches provenance", async () => {
    const h = harness();
    h.store.pending = pending("loading");
    const matchingPath = "/omp/recovered.jsonl";
    h.catalog.sessions.push(
      { id: "omp-recovered", path: matchingPath, createdAt: 9_500 },
      { id: "omp-recovered", path: "/omp/duplicate.jsonl", createdAt: 9_400 },
    );
    h.catalog.provenance.set(matchingPath, {
      sourceKey: makeSourceIdentity("codex", "native-1").sourceKey,
      sessionFormat: "codex",
      nativeSessionId: "native-1",
      adapterId: "codex",
      adapterVersion: 1,
      importedAt: 9_100,
    });

    const error = await captureAdoptionError(() =>
      adoptSession(request, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(error.code).toBe("recovery_conflict");
    expect(h.counts().persistCalls).toBe(0);
    expect(h.store.final).toBeNull();
    expect(h.store.pending).not.toBeNull();
  });

  test("loading recovery with two provenance matches fails closed", async () => {
    const h = harness();
    h.store.pending = pending("loading");
    const provenance: AdoptionProvenanceData = {
      sourceKey: makeSourceIdentity("codex", "native-1").sourceKey,
      sessionFormat: "codex",
      nativeSessionId: "native-1",
      adapterId: "codex",
      adapterVersion: 1,
      importedAt: 9_100,
    };
    for (const id of ["one", "two"]) {
      const path = `/omp/${id}.jsonl`;
      h.catalog.sessions.push({ id, path, createdAt: 9_500 });
      h.catalog.provenance.set(path, provenance);
    }

    const error = await captureAdoptionError(() =>
      adoptSession(request, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(error.code).toBe("recovery_conflict");
    expect(h.counts().persistCalls).toBe(0);
    expect(h.store.pending).not.toBeNull();
  });

  test("an existing final record with no exact OMP target is broken and cannot re-import", async () => {
    const h = harness();
    const identity = makeSourceIdentity("codex", "native-1");
    h.store.final = {
      schemaVersion: 1,
      sourceKey: identity.sourceKey,
      sessionFormat: identity.sessionFormat,
      nativeSessionId: identity.nativeSessionId,
      ompSessionId: "deleted",
      adapterId: "codex",
      adapterVersion: 1,
      adoptedAt: 1,
      sourceFingerprint,
    };

    const error = await captureAdoptionError(() =>
      adoptSession(request, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(error.code).toBe("adoption_broken");
    expect(h.counts()).toEqual({ persistCalls: 0, fingerprintCalls: 0, loadCalls: 0 });
  });

  test("an existing final record fails closed when its full OMP ID is duplicated", async () => {
    const h = harness();
    const identity = makeSourceIdentity("codex", "native-1");
    h.store.final = {
      schemaVersion: 1,
      sourceKey: identity.sourceKey,
      sessionFormat: identity.sessionFormat,
      nativeSessionId: identity.nativeSessionId,
      ompSessionId: "duplicate",
      adapterId: "codex",
      adapterVersion: 1,
      adoptedAt: 1,
      sourceFingerprint,
    };
    h.catalog.sessions.push(
      { id: "duplicate", path: "/omp/first.jsonl", createdAt: 1 },
      { id: "duplicate", path: "/omp/second.jsonl", createdAt: 2 },
    );

    const error = await captureAdoptionError(() =>
      adoptSession(request, { registry: h.registry, store: h.store, sessions: h.catalog }),
    );

    expect(error.code).toBe("adoption_broken");
    expect(h.counts()).toEqual({ persistCalls: 0, fingerprintCalls: 0, loadCalls: 0 });
  });
});
