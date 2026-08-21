import type { AdapterRegistry } from "../adapters/registry";
import type { ExternalSession, ForeignSessionAdapter } from "../adapters/types";
import type { AdoptionRecordV1 } from "../adoption/adoption-store";
import { makeSourceIdentity, type SourceIdentity } from "../adoption/source-key";
import { rankWorkspaceSessions } from "./search";
import {
  resolveUniqueOmpSessionTarget,
  type OmpSessionTarget,
} from "../sources/omp-session-source";
import type { WorkspaceSession } from "./types";

export interface CatalogWarning {
  readonly source: string;
  readonly reason: string;
  readonly recoveryCommand?: string;
  readonly resultPath?: string;
}

export interface CatalogScan {
  readonly sessions: WorkspaceSession[];
  readonly warnings: CatalogWarning[];
}

export interface WorkspaceCatalogOmpSource {
  list(signal?: AbortSignal): Promise<WorkspaceSession[]>;
}

export interface WorkspaceCatalogOrcaSource {
  list(options?: { readonly signal?: AbortSignal }): Promise<WorkspaceSession[]>;
}

export interface WorkspaceCatalogAdoptionStore {
  readFinal(identity: SourceIdentity): Promise<AdoptionRecordV1 | null>;
}

export interface WorkspaceCatalogHandoffResults {
  list(): Promise<CatalogScan["warnings"]>;
}

export interface WorkspaceCatalogDependencies {
  readonly ompSource: WorkspaceCatalogOmpSource;
  readonly orcaSource: WorkspaceCatalogOrcaSource;
  readonly adapters: AdapterRegistry;
  readonly adoptionStore?: WorkspaceCatalogAdoptionStore;
  readonly handoffResults?: WorkspaceCatalogHandoffResults;
}

interface SourceTask {
  readonly source: string;
  readonly run: () => Promise<WorkspaceSession[]>;
}

interface StableExternal {
  readonly identity: SourceIdentity;
  readonly session: WorkspaceSession;
}

interface CatalogOmpTarget extends OmpSessionTarget {
  readonly session: WorkspaceSession;
}

const SOURCE_FAILURE_REASON = "Source scan failed";
const ADOPTION_FAILURE_REASON = "Adoption state could not be read";

function foreignSession(
  ref: ExternalSession,
  adapter: ForeignSessionAdapter,
  readable: boolean,
): StableExternal {
  const identity = makeSourceIdentity(ref.sessionFormat, ref.nativeSessionId);
  return {
    identity,
    session: {
      key: identity.sourceKey,
      catalogSource: "foreign-store",
      sessionFormat: ref.sessionFormat,
      ownerAgent: ref.sessionFormat,
      nativeSessionId: ref.nativeSessionId,
      sourcePath: ref.path,
      title: ref.title ?? ref.firstMessage ?? ref.nativeSessionId,
      cwd: ref.cwd,
      ...(ref.createdAt === undefined ? {} : { createdAt: ref.createdAt }),
      ...(ref.updatedAt === undefined ? {} : { updatedAt: ref.updatedAt }),
      lifecycle: "unknown",
      adoption: readable
        ? { state: "importable", adapterId: adapter.id }
        : {
            state: "unsupported",
            code: "source_unreadable",
            reason: "Foreign source failed boundary validation",
          },
    },
  };
}

async function projectForeignSessions(
  adapter: ForeignSessionAdapter,
  signal?: AbortSignal,
): Promise<WorkspaceSession[]> {
  const discovered = await adapter.discover(signal);
  return Promise.all(
    discovered.map(async ref => {
      signal?.throwIfAborted();
      try {
        await adapter.fingerprint(ref);
        signal?.throwIfAborted();
        return foreignSession(ref, adapter, true).session;
      } catch {
        signal?.throwIfAborted();
        return foreignSession(ref, adapter, false).session;
      }
    }),
  );
}

function stableOrcaSession(
  session: WorkspaceSession,
  adapters: AdapterRegistry,
): StableExternal | undefined {
  const nativeSessionId = session.nativeSessionId?.trim();
  if (nativeSessionId === undefined || nativeSessionId.length === 0) return undefined;
  const identity = makeSourceIdentity(session.sessionFormat, nativeSessionId);
  const resolution = adapters.resolve(session.sessionFormat);
  const adoption = resolution.ok
    ? {
        state: "unsupported" as const,
        code: "source_unreadable" as const,
        reason: "No validated foreign source matches this native session ID",
      }
    : {
        state: "unsupported" as const,
        code: resolution.code,
        reason: resolution.reason,
      };
  return {
    identity,
    session: {
      ...session,
      key: identity.sourceKey,
      nativeSessionId,
      adoption,
    },
  };
}

function mergeExactOrca(
  foreign: WorkspaceSession,
  orca: WorkspaceSession,
): WorkspaceSession {
  return {
    ...foreign,
    lifecycle: orca.lifecycle,
    ...(orca.orca === undefined ? {} : { orca: orca.orca }),
  };
}
function ambiguousExactOrca(session: WorkspaceSession): WorkspaceSession {
  const orca = session.orca;
  return {
    ...session,
    adoption: {
      state: "unsupported",
      code: "orca_terminal_unavailable",
      reason: "Multiple live Orca terminals match this exact native session ID",
    },
    ...(orca === undefined
      ? {}
      : {
          orca: {
            worktreeId: orca.worktreeId,
            worktreePath: orca.worktreePath,
            live: false,
          },
        }),
  };
}


function adoptedOmpSession(
  omp: WorkspaceSession,
  external: WorkspaceSession,
  record: AdoptionRecordV1,
): WorkspaceSession {
  return {
    ...omp,
    adoption: {
      state: "adopted",
      ompSessionId: record.ompSessionId,
      sourceFormat: record.sessionFormat,
    },
    ...(external.orca === undefined ? {} : { orca: external.orca }),
  };
}
function unresolvedAdoptedSession(
  session: WorkspaceSession,
  record: AdoptionRecordV1,
): WorkspaceSession {
  if (
    session.adoption.state === "unsupported" &&
    session.adoption.code === "orca_terminal_unavailable"
  ) {
    return session;
  }
  const unresolved = { ...session };
  delete unresolved.sessionPath;
  return {
    ...unresolved,
    ompSessionId: record.ompSessionId,
    adoption: {
      state: "adopted",
      ompSessionId: record.ompSessionId,
      sourceFormat: record.sessionFormat,
    },
  };
}


function brokenAdoption(session: WorkspaceSession, record: AdoptionRecordV1): WorkspaceSession {
  return {
    ...session,
    adoption: {
      state: "broken",
      reason: `Adopted OMP session ${record.ompSessionId} is unavailable`,
    },
  };
}

export class WorkspaceCatalogService {
  readonly #dependencies: WorkspaceCatalogDependencies;

  constructor(dependencies: WorkspaceCatalogDependencies) {
    this.#dependencies = dependencies;
  }

  async scan(signal?: AbortSignal): Promise<CatalogScan> {
    signal?.throwIfAborted();
    const adapters = this.#dependencies.adapters.list();
    const tasks: SourceTask[] = [
      {
        source: "omp",
        run: () => this.#dependencies.ompSource.list(signal),
      },
      {
        source: "orca",
        run: () => this.#dependencies.orcaSource.list({ ...(signal === undefined ? {} : { signal }) }),
      },
      ...adapters.map(adapter => ({
        source: `foreign:${adapter.id}`,
        run: () => projectForeignSessions(adapter, signal),
      })),
    ];

    const settled = await Promise.allSettled(tasks.map(task => task.run()));
    const handoffResults = this.#dependencies.handoffResults
      ? await Promise.allSettled([this.#dependencies.handoffResults.list()])
      : [];
    signal?.throwIfAborted();
    const warnings: CatalogScan["warnings"] = [];
    if (handoffResults[0]?.status === "fulfilled") {
      warnings.push(...handoffResults[0].value);
    } else if (handoffResults[0]?.status === "rejected") {
      warnings.push({
        source: "handoff",
        reason: "Handoff results could not be read",
      });
    }
    let ompSessions: WorkspaceSession[] = [];
    let ompSourceAvailable = false;
    let orcaSessions: WorkspaceSession[] = [];
    const foreignSessions: WorkspaceSession[] = [];
    for (let index = 0; index < settled.length; index += 1) {
      const task = tasks[index]!;
      const result = settled[index]!;
      if (result.status === "rejected") {
        warnings.push({ source: task.source, reason: SOURCE_FAILURE_REASON });
        continue;
      }
      if (task.source === "omp") {
        ompSessions = result.value;
        ompSourceAvailable = true;
      } else if (task.source === "orca") {
        orcaSessions = result.value;
      } else {
        foreignSessions.push(...result.value);
      }
    }

    const stable = new Map<string, StableExternal>();
    for (const session of foreignSessions) {
      const nativeSessionId = session.nativeSessionId;
      if (nativeSessionId === undefined) continue;
      const identity = makeSourceIdentity(session.sessionFormat, nativeSessionId);
      stable.set(identity.sourceKey, { identity, session });
    }

    const ephemeralOrca: WorkspaceSession[] = [];
    const exactOrcaByIdentity = new Map<string, StableExternal[]>();
    for (const session of orcaSessions) {
      const projected = stableOrcaSession(session, this.#dependencies.adapters);
      if (projected === undefined) {
        ephemeralOrca.push(session);
        continue;
      }
      const matches = exactOrcaByIdentity.get(projected.identity.sourceKey);
      if (matches === undefined) {
        exactOrcaByIdentity.set(projected.identity.sourceKey, [projected]);
      } else {
        matches.push(projected);
      }
    }
    for (const [sourceKey, matches] of exactOrcaByIdentity) {
      const first = matches[0]!;
      const existing = stable.get(sourceKey);
      const base = existing?.session ?? first.session;
      const liveByHandle = new Map<string, StableExternal>();
      for (const match of matches) {
        const handle = match.session.orca?.terminalHandle?.trim();
        if (match.session.orca?.live === true && handle) {
          liveByHandle.set(handle, match);
        }
      }
      const liveMatches = [...liveByHandle.values()];
      const session =
        liveMatches.length > 1
          ? ambiguousExactOrca(mergeExactOrca(base, first.session))
          : mergeExactOrca(base, liveMatches[0]?.session ?? first.session);
      stable.set(sourceKey, {
        identity: existing?.identity ?? first.identity,
        session,
      });
    }

    const stableRows = [...stable.values()];
    const adoptionStore = this.#dependencies.adoptionStore;
    const adoptionResults = adoptionStore
      ? await Promise.allSettled(stableRows.map(row => adoptionStore.readFinal(row.identity)))
      : stableRows.map(() => ({ status: "fulfilled", value: null }) as const);
    signal?.throwIfAborted();

    const ompTargets: CatalogOmpTarget[] = ompSessions.flatMap(session =>
      session.ompSessionId === undefined
        ? []
        : [
            {
              id: session.ompSessionId,
              ...(session.sessionPath === undefined
                ? {}
                : { path: session.sessionPath }),
              session,
            },
          ],
    );
    const adoptedOmpById = new Map<string, WorkspaceSession>();
    const externalRows: WorkspaceSession[] = [];
    for (let index = 0; index < stableRows.length; index += 1) {
      const row = stableRows[index]!;
      const adoption = adoptionResults[index]!;
      if (adoption.status === "rejected") {
        warnings.push({
          source: `adoption:${row.identity.sourceKey}`,
          reason: ADOPTION_FAILURE_REASON,
        });
        externalRows.push(row.session);
        continue;
      }
      if (adoption.value === null) {
        externalRows.push(row.session);
        continue;
      }
      const ompSession = resolveUniqueOmpSessionTarget(
        ompTargets,
        adoption.value.ompSessionId,
      )?.session;
      if (ompSession === undefined) {
        externalRows.push(
          ompSourceAvailable
            ? brokenAdoption(row.session, adoption.value)
            : unresolvedAdoptedSession(row.session, adoption.value),
        );
        continue;
      }
      const adoptedId = adoption.value.ompSessionId;
      if (!adoptedOmpById.has(adoptedId)) {
        adoptedOmpById.set(
          adoptedId,
          adoptedOmpSession(ompSession, row.session, adoption.value),
        );
      }
    }

    const adoptedIds = new Set(adoptedOmpById.keys());
    ompSessions = ompSessions.map(session =>
      session.ompSessionId !== undefined && adoptedIds.has(session.ompSessionId)
        ? adoptedOmpById.get(session.ompSessionId)!
        : session,
    );

    return {
      sessions: rankWorkspaceSessions(
        [...ompSessions, ...externalRows, ...ephemeralOrca],
        "",
      ),
      warnings,
    };
  }
}
