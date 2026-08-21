import { describe, expect, test } from "bun:test";
import { AdapterRegistry } from "../../src/adapters/registry";
import type { ExternalSession, ForeignSessionAdapter } from "../../src/adapters/types";
import type { AdoptionRecordV1 } from "../../src/adoption/adoption-store";
import { makeSourceIdentity } from "../../src/adoption/source-key";
import { WorkspaceCatalogService } from "../../src/catalog/workspace-catalog";
import type { WorkspaceSession } from "../../src/catalog/types";

function omp(id: string, title = "OMP session"): WorkspaceSession {
  return {
    key: `omp:${id}`,
    catalogSource: "omp",
    sessionFormat: "omp",
    ownerAgent: "omp",
    nativeSessionId: id,
    ompSessionId: id,
    sessionPath: `/omp/${id}.jsonl`,
    title,
    cwd: "/work/project",
    updatedAt: 20,
    lifecycle: "complete",
    adoption: { state: "native" },
  };
}

function orca(overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    key: "orca-runtime:worktree:pane",
    catalogSource: "orca",
    sessionFormat: "codex",
    ownerAgent: "codex",
    title: "Orca activity",
    cwd: "/work/project",
    updatedAt: 30,
    lifecycle: "working",
    adoption: {
      state: "unsupported",
      code: "native_id_missing",
      reason: "Orca activity has no stable native transcript ID",
    },
    orca: {
      worktreeId: "worktree",
      worktreePath: "/work/project",
      terminalHandle: "fresh-handle",
      live: true,
    },
    ...overrides,
  };
}

function adapter(id: string, sessions: ExternalSession[]): ForeignSessionAdapter {
  return {
    id,
    sessionFormat: id,
    version: 1,
    discover: async () => sessions,
    load: async () => {
      throw new Error("not used");
    },
    fingerprint: async () => ({
      realpath: "/foreign/session.jsonl",
      device: "1",
      inode: "2",
      size: 3,
      mtimeMs: 4,
    }),
  };
}

function adoptionRecord(sessionFormat: string, nativeSessionId: string, ompSessionId: string): AdoptionRecordV1 {
  const identity = makeSourceIdentity(sessionFormat, nativeSessionId);
  return {
    schemaVersion: 1,
    sourceKey: identity.sourceKey,
    sessionFormat,
    nativeSessionId,
    ompSessionId,
    adapterId: sessionFormat,
    adapterVersion: 1,
    adoptedAt: 100,
    sourceFingerprint: {
      realpath: "/foreign/session.jsonl",
      device: "1",
      inode: "2",
      size: 3,
      mtimeMs: 4,
    },
  };
}

describe("WorkspaceCatalogService", () => {
  test("preserves successful sources and reports each failed source as a warning", async () => {
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [omp("omp-1")] },
      orcaSource: { list: async () => { throw new Error("raw orca output"); } },
      adapters: new AdapterRegistry([
        {
          ...adapter("codex", []),
          discover: async () => { throw new Error("private transcript text"); },
        },
      ]),
    });

    const result = await service.scan();

    expect(result.sessions.map(session => session.key)).toEqual(["omp:omp-1"]);
    expect(result.warnings).toEqual([
      { source: "orca", reason: "Source scan failed" },
      { source: "foreign:codex", reason: "Source scan failed" },
    ]);
    expect(JSON.stringify(result)).not.toContain("raw orca output");
    expect(JSON.stringify(result)).not.toContain("private transcript text");
  });

  test("never looks up ephemeral Orca activity in the adoption store", async () => {
    let adoptionReads = 0;
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [] },
      orcaSource: { list: async () => [orca()] },
      adapters: new AdapterRegistry(),
      adoptionStore: {
        readFinal: async () => {
          adoptionReads += 1;
          return null;
        },
      },
    });

    const result = await service.scan();

    expect(adoptionReads).toBe(0);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.key).toBe("orca-runtime:worktree:pane");
  });

  test("merges foreign metadata with Orca live metadata only for an exact native identity", async () => {
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [] },
      orcaSource: {
        list: async () => [
          orca({
            key: makeSourceIdentity("codex", "native-1").sourceKey,
            nativeSessionId: "native-1",
          }),
        ],
      },
      adapters: new AdapterRegistry([
        adapter("codex", [
          {
            sessionFormat: "codex",
            nativeSessionId: "native-1",
            path: "/foreign/native-1.jsonl",
            cwd: "/foreign/cwd",
            title: "Foreign title",
            createdAt: 10,
            updatedAt: 20,
          },
        ]),
      ]),
      adoptionStore: { readFinal: async () => null },
    });

    const result = await service.scan();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      key: makeSourceIdentity("codex", "native-1").sourceKey,
      catalogSource: "foreign-store",
      nativeSessionId: "native-1",
      sourcePath: "/foreign/native-1.jsonl",
      title: "Foreign title",
      cwd: "/foreign/cwd",
      lifecycle: "working",
      adoption: { state: "importable", adapterId: "codex" },
      orca: { terminalHandle: "fresh-handle", live: true },
    });
    expect(result.sessions[0]?.sessionPath).toBeUndefined();
  });

  test("keeps one distinct live handle actionable across duplicate exact-identity rows", async () => {
    const identity = makeSourceIdentity("codex", "native-1");
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [] },
      orcaSource: {
        list: async () => [
          orca({
            key: identity.sourceKey,
            nativeSessionId: "native-1",
          }),
          orca({
            key: identity.sourceKey,
            nativeSessionId: "native-1",
            orca: {
              worktreeId: "worktree",
              worktreePath: "/work/project",
              live: false,
            },
          }),
        ],
      },
      adapters: new AdapterRegistry([
        adapter("codex", [
          {
            sessionFormat: "codex",
            nativeSessionId: "native-1",
            path: "/foreign/native-1.jsonl",
            cwd: "/foreign/cwd",
          },
        ]),
      ]),
      adoptionStore: { readFinal: async () => null },
    });

    const result = await service.scan();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      adoption: { state: "importable", adapterId: "codex" },
      orca: { terminalHandle: "fresh-handle", live: true },
    });
  });

  test("replaces an adopted external identity with one OMP row carrying provenance", async () => {
    const record = adoptionRecord("codex", "native-1", "omp-adopted");
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [omp("omp-adopted", "Adopted OMP")] },
      orcaSource: { list: async () => [] },
      adapters: new AdapterRegistry([
        adapter("codex", [
          {
            sessionFormat: "codex",
            nativeSessionId: "native-1",
            path: "/foreign/native-1.jsonl",
            cwd: "/foreign/cwd",
          },
        ]),
      ]),
      adoptionStore: { readFinal: async () => record },
    });

    const result = await service.scan();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      key: "omp:omp-adopted",
      catalogSource: "omp",
      ompSessionId: "omp-adopted",
      adoption: { state: "adopted", ompSessionId: "omp-adopted", sourceFormat: "codex" },
    });
  });

  test("does not mark an adopted target broken when the OMP listing failed", async () => {
    const record = adoptionRecord("codex", "native-1", "omp-adopted");
    const service = new WorkspaceCatalogService({
      ompSource: {
        list: async () => {
          throw new Error("temporary OMP listing failure");
        },
      },
      orcaSource: { list: async () => [] },
      adapters: new AdapterRegistry([
        adapter("codex", [
          {
            sessionFormat: "codex",
            nativeSessionId: "native-1",
            path: "/foreign/native-1.jsonl",
            cwd: "/foreign/cwd",
          },
        ]),
      ]),
      adoptionStore: { readFinal: async () => record },
    });

    const result = await service.scan();

    expect(result.warnings).toContainEqual({
      source: "omp",
      reason: "Source scan failed",
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.adoption).toEqual({
      state: "adopted",
      ompSessionId: "omp-adopted",
      sourceFormat: "codex",
    });
    expect(result.sessions[0]?.sessionPath).toBeUndefined();
  });

  test("removes guessed terminal actions when an exact identity has multiple live Orca rows", async () => {
    const identity = makeSourceIdentity("codex", "native-1");
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [] },
      orcaSource: {
        list: async () => [
          orca({
            key: identity.sourceKey,
            nativeSessionId: "native-1",
          }),
          orca({
            key: identity.sourceKey,
            nativeSessionId: "native-1",
            orca: {
              worktreeId: "other-worktree",
              worktreePath: "/work/project",
              terminalHandle: "other-handle",
              live: true,
            },
          }),
        ],
      },
      adapters: new AdapterRegistry([
        adapter("codex", [
          {
            sessionFormat: "codex",
            nativeSessionId: "native-1",
            path: "/foreign/native-1.jsonl",
            cwd: "/foreign/cwd",
          },
        ]),
      ]),
      adoptionStore: { readFinal: async () => null },
    });

    const result = await service.scan();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.orca?.terminalHandle).toBeUndefined();
    expect(result.sessions[0]?.orca?.live).toBe(false);
    expect(result.sessions[0]?.adoption).toEqual({
      state: "unsupported",
      code: "orca_terminal_unavailable",
      reason: "Multiple live Orca terminals match this exact native session ID",
    });
  });

  test("does not merge title, CWD, or timestamps without an exact native identity", async () => {
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [] },
      orcaSource: {
        list: async () => [
          orca({ title: "Same", cwd: "/same", updatedAt: 42 }),
        ],
      },
      adapters: new AdapterRegistry([
        adapter("codex", [
          {
            sessionFormat: "codex",
            nativeSessionId: "native-1",
            path: "/foreign/native-1.jsonl",
            cwd: "/same",
            title: "Same",
            updatedAt: 42,
          },
        ]),
      ]),
      adoptionStore: { readFinal: async () => null },
    });

    const result = await service.scan();

    expect(result.sessions).toHaveLength(2);
    expect(result.sessions.map(session => session.key).sort()).toEqual([
      makeSourceIdentity("codex", "native-1").sourceKey,
      "orca-runtime:worktree:pane",
    ].sort());
  });

  test("validates every foreign fingerprint without loading transcripts and isolates unreadable rows", async () => {
    let loadCalls = 0;
    const fingerprinted: string[] = [];
    const foreignAdapter: ForeignSessionAdapter = {
      ...adapter("codex", []),
      discover: async () => [
        {
          sessionFormat: "codex",
          nativeSessionId: "blocked",
          path: "/outside/blocked.jsonl",
          cwd: "/work/project",
        },
        {
          sessionFormat: "codex",
          nativeSessionId: "valid",
          path: "/foreign/valid.jsonl",
          cwd: "/work/project",
        },
      ],
      fingerprint: async ref => {
        fingerprinted.push(ref.nativeSessionId);
        if (ref.nativeSessionId === "blocked") {
          throw new Error("raw boundary detail");
        }
        return {
          realpath: ref.path,
          device: "1",
          inode: "2",
          size: 3,
          mtimeMs: 4,
        };
      },
      load: async () => {
        loadCalls += 1;
        throw new Error("catalog must not load transcript");
      },
    };
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [] },
      orcaSource: { list: async () => [] },
      adapters: new AdapterRegistry([foreignAdapter]),
      adoptionStore: { readFinal: async () => null },
    });

    const result = await service.scan();

    expect(fingerprinted.sort()).toEqual(["blocked", "valid"]);
    expect(loadCalls).toBe(0);
    expect(result.sessions.find(session => session.nativeSessionId === "blocked")).toMatchObject({
      sourcePath: "/outside/blocked.jsonl",
      adoption: {
        state: "unsupported",
        code: "source_unreadable",
        reason: "Foreign source failed boundary validation",
      },
    });
    expect(result.sessions.find(session => session.nativeSessionId === "valid")).toMatchObject({
      sourcePath: "/foreign/valid.jsonl",
      adoption: { state: "importable", adapterId: "codex" },
    });
    expect(JSON.stringify(result)).not.toContain("raw boundary detail");
  });

  test("does not resolve an adoption record through duplicate OMP IDs", async () => {
    const record = adoptionRecord("codex", "native-1", "duplicate");
    const service = new WorkspaceCatalogService({
      ompSource: {
        list: async () => [
          omp("duplicate", "First"),
          { ...omp("duplicate", "Second"), sessionPath: "/omp/other.jsonl" },
        ],
      },
      orcaSource: { list: async () => [] },
      adapters: new AdapterRegistry([
        adapter("codex", [
          {
            sessionFormat: "codex",
            nativeSessionId: "native-1",
            path: "/foreign/native-1.jsonl",
            cwd: "/foreign/cwd",
          },
        ]),
      ]),
      adoptionStore: { readFinal: async () => record },
    });

    const result = await service.scan();

    expect(
      result.sessions.some(session => session.adoption.state === "adopted"),
    ).toBe(false);
    expect(
      result.sessions.find(session => session.catalogSource === "foreign-store")?.adoption,
    ).toEqual({
      state: "broken",
      reason: "Adopted OMP session duplicate is unavailable",
    });
  });

  test("preserves structured durable handoff recovery values in each workspace scan", async () => {
    const recoveryCommand = "omp --resume 0198cf0e-9d66-7000-8000-000000000001";
    const resultPath =
      "/safe/handoffs/11111111-1111-4111-8111-111111111111.request.json.result";
    const service = new WorkspaceCatalogService({
      ompSource: { list: async () => [] },
      orcaSource: { list: async () => [] },
      adapters: new AdapterRegistry(),
      handoffResults: {
        list: async () => [
          {
            source: "handoff:nonce",
            reason: "Handoff target_not_ready",
            recoveryCommand,
            resultPath,
          },
        ],
      },
    });

    const result = await service.scan();

    expect(result.warnings).toEqual([
      {
        source: "handoff:nonce",
        reason: "Handoff target_not_ready",
        recoveryCommand,
        resultPath,
      },
    ]);
  });
});
