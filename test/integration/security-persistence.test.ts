import { expect, test } from "bun:test";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdoptionStore, type AdoptionRecordV1 } from "../../src/adoption/adoption-store";
import { makeSourceIdentity } from "../../src/adoption/source-key";
import {
  handoffRequestStore,
  handoffResultPath,
  handoffResultStore,
  type HandoffRequestV1,
} from "../../src/orca/handoff";

const PRIVATE_VALUES = [
  "fixture-access-token-4f18d3",
  "fixture-refresh-token-90ac71",
  "raw-orca-prompt-do-not-persist",
  "raw-orca-last-message-do-not-persist",
  "raw-orca-preview-do-not-persist",
] as const;

async function filesBelow(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(path));
    else files.push(path);
  }
  return files.sort();
}

test("protected persistence keeps secrets and raw Orca content out of state, temp files, errors, and logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-security-persistence-"));
  const stateDir = join(root, "workspace-state");
  const identity = makeSourceIdentity("codex", "native-session-id");
  const adoptionStore = new AdoptionStore(stateDir);
  const caughtErrors: string[] = [];
  const capturedLogs: string[] = [];
  const originalWarn = console.warn;
  const originalError = console.error;

  try {
    console.warn = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(" ")); };

    const finalRecord: AdoptionRecordV1 = {
      schemaVersion: 1,
      sourceKey: identity.sourceKey,
      sessionFormat: identity.sessionFormat,
      nativeSessionId: identity.nativeSessionId,
      ompSessionId: "0198cf0e-9d66-7000-8000-000000000077",
      adapterId: "codex",
      adapterVersion: 1,
      adoptedAt: 1_777_777_777_777,
      sourceFingerprint: {
        realpath: join(root, "foreign", "session.jsonl"),
        device: "1",
        inode: "2",
        size: 123,
        mtimeMs: 1_777_777_777_000,
      },
    };
    await adoptionStore.writeFinal(identity, finalRecord);
    expect(await adoptionStore.readFinal(identity)).toEqual(finalRecord);

    try {
      await adoptionStore.writeFinal(makeSourceIdentity("codex", "wrong-session"), finalRecord);
    } catch (error) {
      caughtErrors.push(error instanceof Error ? error.message : String(error));
    }

    const requestPath = join(stateDir, "handoffs", "request.json");
    const request: HandoffRequestV1 = {
      schemaVersion: 1,
      sourcePid: 42,
      sessionId: finalRecord.ompSessionId,
      sessionPath: join(root, "agent", "sessions", "bucket", "session.jsonl"),
      expectedLeafId: "leaf-id",
      worktreeSelector: "disposable-worktree-id",
      leasePath: join(stateDir, "locks", "input.lock"),
      createdAt: 1_777_777_777_777,
      nonce: "33333333-3333-4333-8333-333333333333",
    };
    expect((await handoffRequestStore(requestPath).write(request)).ok).toBe(true);
    expect(
      (
        await handoffResultStore(handoffResultPath(requestPath)).write({
          schemaVersion: 1,
          ok: false,
          code: "target_start_failed",
          completedAt: 1_777_777_777_888,
          nonce: request.nonce,
        })
      ).ok,
    ).toBe(true);

    const rejectedRawRequest = await handoffRequestStore(join(stateDir, "handoffs", "invalid.json")).write({
      ...request,
      accessToken: PRIVATE_VALUES[0],
      refreshToken: PRIVATE_VALUES[1],
      orcaPrompt: PRIVATE_VALUES[2],
      lastMessage: PRIVATE_VALUES[3],
      preview: PRIVATE_VALUES[4],
    } as never);
    expect(rejectedRawRequest.ok).toBe(false);
    if (!rejectedRawRequest.ok) caughtErrors.push(rejectedRawRequest.reason);

    const allFiles = await filesBelow(stateDir);
    const stateFiles = allFiles.filter(path => !path.includes(".tmp"));
    const temporaryFiles = allFiles.filter(path => path.includes(".tmp"));
    const serializedState = await Promise.all(
      stateFiles.map(async path => ({
        path: path.slice(stateDir.length),
        mode: (await lstat(path)).mode & 0o777,
        content: await readFile(path, "utf8"),
      })),
    );
    const diagnostics = JSON.stringify({
      state: serializedState,
      tempFiles: temporaryFiles,
      caughtErrors,
      capturedLogs,
    });

    expect(stateFiles.length).toBeGreaterThanOrEqual(3);
    expect(temporaryFiles).toEqual([]);
    expect(serializedState.every(file => file.mode === 0o600)).toBe(true);
    expect(caughtErrors).toEqual([
      "Adoption final record source identity mismatch",
      expect.any(String),
    ]);
    for (const privateValue of PRIVATE_VALUES) expect(diagnostics).not.toContain(privateValue);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    await rm(root, { recursive: true, force: true });
  }
});
