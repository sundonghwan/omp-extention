import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { ClaudeSessionStore } from "@oh-my-pi/pi-coding-agent/session/claude-session-store";
import { CodexSessionStore } from "@oh-my-pi/pi-coding-agent/session/codex-session-store";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { ClaudeAdapter } from "../../src/adapters/claude";
import { CodexAdapter } from "../../src/adapters/codex";
import { AdapterRegistry } from "../../src/adapters/registry";
import type { ExternalSessionRef, ForeignSessionAdapter } from "../../src/adapters/types";
import {
  AdoptionStore,
  type AdoptionStoreApi,
  type PendingRecordV1,
} from "../../src/adoption/adoption-store";
import { appendAdoptionProvenance } from "../../src/adoption/provenance";
import { makeSourceIdentity } from "../../src/adoption/source-key";
import {
  AdoptionError,
  adoptSession,
  type AdoptionRequest,
} from "../../src/adoption/transaction";

async function checksum(path: string): Promise<string> {
  return new Bun.CryptoHasher("sha256").update(await readFile(path)).digest("hex");
}

async function preservingSource<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const before = await checksum(path);
  try {
    return await operation();
  } finally {
    expect(await checksum(path)).toBe(before);
  }
}

async function captureAdoptionError(operation: () => Promise<unknown>): Promise<AdoptionError> {
  try {
    await operation();
  } catch (error) {
    expect(error).toBeInstanceOf(AdoptionError);
    return error as AdoptionError;
  }
  throw new Error("Expected adoption to fail");
}

function request(adapterId: string, ref: ExternalSessionRef): AdoptionRequest {
  return { adapterId, lifecycle: "complete", ref };
}

async function writeCodexFixture(root: string, id: string, cwd: string): Promise<string> {
  const directory = join(root, "sessions", "2026", "08", "21");
  const path = join(directory, `rollout-${id}.jsonl`);
  const records = [
    {
      type: "session_meta",
      timestamp: "2026-08-21T10:00:00.000Z",
      payload: { id, cwd, timestamp: "2026-08-21T10:00:00.000Z" },
    },
    { type: "turn_context", timestamp: "2026-08-21T10:00:01.000Z", payload: { model: "gpt-5.6-codex" } },
    {
      type: "response_item",
      timestamp: "2026-08-21T10:00:02.000Z",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "fixture-user-token" }] },
    },
    {
      type: "response_item",
      timestamp: "2026-08-21T10:00:03.000Z",
      payload: { type: "function_call", call_id: "codex-call-1", name: "read", arguments: { path: "/tmp/input" } },
    },
    {
      type: "response_item",
      timestamp: "2026-08-21T10:00:04.000Z",
      payload: { type: "function_call_output", call_id: "codex-call-1", output: "fixture-tool-result" },
    },
    {
      type: "response_item",
      timestamp: "2026-08-21T10:00:05.000Z",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "fixture-last-message" }] },
    },
  ];
  await mkdir(directory, { recursive: true });
  await writeFile(path, `${records.map(record => JSON.stringify(record)).join("\n")}\n{\"interrupted_tail\"`, { mode: 0o600 });
  return path;
}

async function writeClaudeFixture(root: string, id: string, cwd: string): Promise<string> {
  const directory = join(root, "projects", cwd.replaceAll("/", "-"));
  const path = join(directory, `${id}.jsonl`);
  const records = [
    {
      type: "user",
      uuid: "claude-user-1",
      parentUuid: null,
      cwd,
      timestamp: "2026-08-21T11:00:00.000Z",
      message: { role: "user", content: "claude-fixture-user-token" },
    },
    {
      type: "assistant",
      uuid: "claude-assistant-1",
      parentUuid: "claude-user-1",
      cwd,
      timestamp: "2026-08-21T11:00:01.000Z",
      message: {
        id: "message-1",
        role: "assistant",
        model: "claude-opus-4-1",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "claude-call-1", name: "Read", input: { file_path: "/tmp/input" } }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      type: "user",
      uuid: "claude-result-1",
      parentUuid: "claude-assistant-1",
      cwd,
      timestamp: "2026-08-21T11:00:02.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "claude-call-1", content: "claude-fixture-tool-result" }],
      },
    },
    {
      type: "assistant",
      uuid: "claude-assistant-2",
      parentUuid: "claude-result-1",
      cwd,
      timestamp: "2026-08-21T11:00:03.000Z",
      message: {
        id: "message-2",
        role: "assistant",
        model: "claude-opus-4-1",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "claude-fixture-last-message" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
  await mkdir(directory, { recursive: true });
  await writeFile(path, `${records.map(record => JSON.stringify(record)).join("\n")}\n{\"interrupted_tail\"`, { mode: 0o600 });
  return path;
}

function forwardingStore(base: AdoptionStore, writeFinal: AdoptionStoreApi["writeFinal"]): AdoptionStoreApi {
  return {
    coordinationKey: identity => base.coordinationKey(identity),
    acquireLease: identity => base.acquireLease(identity),
    readFinal: identity => base.readFinal(identity),
    writeFinal,
    readPending: identity => base.readPending(identity),
    writePending: (identity, record) => base.writePending(identity, record),
    deletePending: identity => base.deletePending(identity),
  };
}

test("foreign adoption preserves native bytes across complete imports, rejection, rollback, recovery, resume, and duplicate calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-foreign-adoption-integration-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  const codexRoot = join(root, "codex");
  const claudeRoot = join(root, "claude");
  const previousAgentDir = getAgentDir();
  const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;

  try {
    await mkdir(cwd, { recursive: true });
    setAgentDir(agentDir);

    const codexPath = await writeCodexFixture(codexRoot, "codex-complete", cwd);
    const codexAdapter = new CodexAdapter({ root: codexRoot, store: new CodexSessionStore(codexRoot) });
    const codexRef = (await codexAdapter.discover()).find(session => session.path === codexPath);
    if (codexRef === undefined) throw new Error("Codex fixture was not discovered");
    const codexStore = new AdoptionStore(join(root, "state-codex"));
    const codexRequest = request("codex", codexRef);
    const [firstCodex, secondCodex] = await preservingSource(codexPath, () =>
      Promise.all([
        adoptSession(codexRequest, { registry: new AdapterRegistry([codexAdapter]), store: codexStore }),
        adoptSession(codexRequest, { registry: new AdapterRegistry([codexAdapter]), store: codexStore }),
      ]),
    );
    expect(secondCodex).toEqual(firstCodex);
    expect((await SessionManager.listAll()).filter(session => session.id === firstCodex.ompSessionId)).toHaveLength(1);

    await preservingSource(codexPath, async () => {
      const resumed = await SessionManager.open(firstCodex.ompSessionPath, undefined, undefined, {
        suppressBreadcrumb: true,
      });
      const messages = resumed.getEntries().filter(entry => entry.type === "message").map(entry => entry.message);
      expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
      expect(messages[1]).toMatchObject({
        role: "assistant",
        content: [expect.objectContaining({ type: "toolCall", id: "codex-call-1", name: "read" })],
      });
      expect(messages[2]).toMatchObject({ role: "toolResult", toolCallId: "codex-call-1", toolName: "read" });
      await resumed.close();
    });

    const brokenTargetId = firstCodex.ompSessionId;
    await unlink(firstCodex.ompSessionPath);
    const broken = await preservingSource(codexPath, () =>
      captureAdoptionError(() =>
        adoptSession(codexRequest, { registry: new AdapterRegistry([codexAdapter]), store: codexStore }),
      ),
    );
    expect(broken.code).toBe("adoption_broken");
    expect((await SessionManager.listAll()).some(session => session.id === brokenTargetId)).toBe(false);

    const activePath = await writeCodexFixture(codexRoot, "codex-active", cwd);
    const activeRef = (await codexAdapter.discover()).find(session => session.path === activePath);
    if (activeRef === undefined) throw new Error("active Codex fixture was not discovered");
    const active = await preservingSource(activePath, () =>
      captureAdoptionError(() =>
        adoptSession(
          { adapterId: "codex", lifecycle: "working", ref: activeRef },
          { registry: new AdapterRegistry([codexAdapter]), store: new AdoptionStore(join(root, "state-active")) },
        ),
      ),
    );
    expect(active.code).toBe("source_active");

    const changedPath = await writeCodexFixture(codexRoot, "codex-changed", cwd);
    const changedRef = (await codexAdapter.discover()).find(session => session.path === changedPath);
    if (changedRef === undefined) throw new Error("changed Codex fixture was not discovered");
    let fingerprintCalls = 0;
    const changedAdapter: ForeignSessionAdapter = {
      id: codexAdapter.id,
      sessionFormat: codexAdapter.sessionFormat,
      version: codexAdapter.version,
      discover: signal => codexAdapter.discover(signal),
      load: (ref, signal) => codexAdapter.load(ref, signal),
      fingerprint: async ref => {
        const fingerprint = await codexAdapter.fingerprint(ref);
        fingerprintCalls += 1;
        return fingerprintCalls === 1 ? fingerprint : { ...fingerprint, mtimeMs: fingerprint.mtimeMs + 1 };
      },
    };
    const changed = await preservingSource(changedPath, () =>
      captureAdoptionError(() =>
        adoptSession(request("codex", changedRef), {
          registry: new AdapterRegistry([changedAdapter]),
          store: new AdoptionStore(join(root, "state-changed")),
        }),
      ),
    );
    expect(changed.code).toBe("source_changed");

    const rollbackPath = await writeCodexFixture(codexRoot, "codex-rollback", cwd);
    const rollbackRef = (await codexAdapter.discover()).find(session => session.path === rollbackPath);
    if (rollbackRef === undefined) throw new Error("rollback Codex fixture was not discovered");
    const rollbackBase = new AdoptionStore(join(root, "state-rollback"));
    const sessionsBeforeRollback = new Set((await SessionManager.listAll()).map(session => session.id));
    const rollback = await preservingSource(rollbackPath, () =>
      captureAdoptionError(() =>
        adoptSession(request("codex", rollbackRef), {
          registry: new AdapterRegistry([codexAdapter]),
          store: forwardingStore(rollbackBase, async () => {
            throw new Error("final state unavailable");
          }),
        }),
      ),
    );
    expect(rollback.code).toBe("final_record_failed");
    expect((await SessionManager.listAll()).map(session => session.id).filter(id => !sessionsBeforeRollback.has(id))).toEqual([]);
    expect(await rollbackBase.readPending(makeSourceIdentity("codex", rollbackRef.nativeSessionId))).toBeNull();

    const recoveryPath = await writeCodexFixture(codexRoot, "codex-recovery", cwd);
    const recoveryRef = (await codexAdapter.discover()).find(session => session.path === recoveryPath);
    if (recoveryRef === undefined) throw new Error("recovery Codex fixture was not discovered");
    const recoveryIdentity = makeSourceIdentity("codex", recoveryRef.nativeSessionId);
    const recoveryStore = new AdoptionStore(join(root, "state-recovery"));
    const startedAt = Date.now() - 5_000;
    const importedAt = Date.now();
    const recoveredTarget = await preservingSource(recoveryPath, async () => {
      const manager = await codexAdapter.load(recoveryRef);
      appendAdoptionProvenance(manager, {
        sourceKey: recoveryIdentity.sourceKey,
        sessionFormat: "codex",
        nativeSessionId: recoveryRef.nativeSessionId,
        adapterId: "codex",
        adapterVersion: 1,
        importedAt,
      });
      const persisted = await manager.persistCopy({ suppressBreadcrumb: true });
      await persisted.close();
      return { id: persisted.getSessionId(), path: persisted.getSessionFile()! };
    });
    const recoveryPending: PendingRecordV1 = {
      schemaVersion: 1,
      sourceKey: recoveryIdentity.sourceKey,
      sessionFormat: "codex",
      nativeSessionId: recoveryRef.nativeSessionId,
      adapterId: "codex",
      adapterVersion: 1,
      nonce: "recovery-nonce",
      startedAt,
      stage: "loading",
      sourceFingerprint: await codexAdapter.fingerprint(recoveryRef),
    };
    await recoveryStore.writePending(recoveryIdentity, recoveryPending);
    const recovered = await preservingSource(recoveryPath, () =>
      adoptSession(request("codex", recoveryRef), {
        registry: new AdapterRegistry([codexAdapter]),
        store: recoveryStore,
      }),
    );
    expect(recovered).toEqual({
      ompSessionId: recoveredTarget.id,
      ompSessionPath: recoveredTarget.path,
      recovered: true,
    });
    expect(await recoveryStore.readPending(recoveryIdentity)).toBeNull();

    const claudePath = await writeClaudeFixture(claudeRoot, "claude-complete", cwd);
    const claudeAdapter = new ClaudeAdapter({ root: claudeRoot, store: new ClaudeSessionStore(claudeRoot) });
    const claudeRef = (await claudeAdapter.discover()).find(session => session.path === claudePath);
    if (claudeRef === undefined) throw new Error("Claude fixture was not discovered");
    const adoptedClaude = await preservingSource(claudePath, () =>
      adoptSession(request("claude", claudeRef), {
        registry: new AdapterRegistry([claudeAdapter]),
        store: new AdoptionStore(join(root, "state-claude")),
      }),
    );
    await preservingSource(claudePath, async () => {
      const resumed = await SessionManager.open(adoptedClaude.ompSessionPath, undefined, undefined, {
        suppressBreadcrumb: true,
      });
      const messages = resumed.getEntries().filter(entry => entry.type === "message").map(entry => entry.message);
      expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
      expect(messages[1]).toMatchObject({
        role: "assistant",
        content: [expect.objectContaining({ type: "toolCall", id: "claude-call-1", name: "Read" })],
      });
      expect(messages[2]).toMatchObject({ role: "toolResult", toolCallId: "claude-call-1", toolName: "Read" });
      await resumed.close();
    });
  } finally {
    setAgentDir(previousAgentDir);
    if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
