# OMP Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** OMP 전체 세션, Orca agent activity, 외부 세션 채택, 세션별 OAuth 계정 선택을 하나의 extension workspace에서 제공한다.

**Architecture:** OMP session이 채택 이후의 단일 원본이다. Extension은 OMP public subpath API와 Orca public CLI를 typed adapter 뒤에서 사용하고, protected local state와 per-source transaction으로 중복 채택을 막는다. Orca와 standalone은 같은 full OMP session ID를 순차적으로 resume한다.

**Tech Stack:** Bun, TypeScript, `@oh-my-pi/pi-coding-agent` 17.4.x extension API, `@oh-my-pi/pi-tui`, Bun test, Orca CLI JSON API.

**Spec:** `docs/superpowers/specs/2026-08-21-omp-workspace-orca-session-design.md`

## Global Constraints

- 구현 worktree: `/Users/polaris/orca/workspaces/omp-extention/omp-workspace`
- 구현 branch: `sundonghwan/omp-workspace`
- Peer range: `@oh-my-pi/pi-coding-agent >=17.4.0 <18`
- 기존 `/resume`은 변경하거나 대체하지 않는다.
- Native transcript와 OMP JSONL을 양방향 수정하지 않는다.
- Terminal scrollback을 transcript import fallback으로 사용하지 않는다.
- 첫 import adapter는 OMP native, Codex, Claude만 지원한다.
- Orca native ID가 없는 activity는 표시만 하고 채택하지 않는다.
- Account preference는 현재 session에만 적용하며 `Auto`와 `Preferred`를 제공한다.
- Preferred account 실패 시 OMP의 기존 failover를 유지한다.
- Credential bytes, Orca prompt, last message, terminal preview를 extension state·temp·exception·log에 기록하지 않는다.
- Extension이 로드된 interactive process의 prompt만 InputLease로 직렬화한다.
- Source process가 flush·exit하기 전에 target OMP를 시작하지 않는다.
- 각 task는 해당 test를 먼저 실패시키고 minimal implementation으로 통과시킨 뒤 commit한다.

---

## File Map

```text
package.json                         Package metadata, OMP extension manifest, scripts
 tsconfig.json                       Strict TypeScript configuration
 biome.json                          Formatting and lint policy
 src/index.ts                        Extension factory and lifecycle wiring
 src/runtime/capabilities.ts         Non-destructive OMP/Orca capability checks
 src/catalog/types.ts                WorkspaceSession and shared contracts
 src/catalog/lifecycle.ts            Source lifecycle normalization
 src/catalog/search.ts               Deterministic search and ranking
 src/catalog/workspace-catalog.ts    Source merge and adopted-row deduplication
 src/sources/omp-session-source.ts   SessionManager.listAll adapter
 src/sources/orca-runtime-source.ts  Orca worktree/agent/terminal projection
 src/orca/client.ts                  Redacted typed Orca CLI client
 src/orca/handoff.ts                 Quiesced handoff request creation
 src/orca/handoff-helper.ts          One-shot post-exit Orca launcher
 src/adapters/types.ts               ForeignSessionAdapter contract
 src/adapters/registry.ts            Adapter registration and lookup
 src/adapters/codex.ts               OMP built-in Codex foreign store wrapper
 src/adapters/claude.ts              OMP built-in Claude foreign store wrapper
 src/adoption/state-dir.ts           Effective protected state directory
 src/adoption/protected-files.ts     No-symlink owner/mode checked JSON I/O
 src/adoption/source-key.ts          Canonical foreign key digest
 src/adoption/adoption-store.ts      Final/pending record persistence and recovery
 src/adoption/transaction.ts         Load/fingerprint/persist/rollback transaction
 src/accounts/safe-account-service.ts Token-free AuthStorage projection and routing
 src/accounts/preference-state.ts    Session entry restore and last-entry rules
 src/lease/file-lease.ts             O_EXCL nonce-safe lease primitive
 src/lease/input-lease.ts            Session lifecycle and input interception
 src/ui/workspace-overlay.ts         Tabbed custom overlay
 src/ui/sessions-view.ts             Search, filters, session actions
 src/ui/accounts-view.ts             Auto/preferred and serving display
 src/commands/sessions.ts            /sessions handler
 src/commands/account.ts             /account handler
 src/commands/workspace.ts           /workspace handler
 test/...                            Unit and integration tests matching modules
```

---

### Task 1: Package Foundation and Capability Boundary

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `biome.json`
- Create: `src/index.ts`
- Create: `src/runtime/capabilities.ts`
- Create: `test/runtime/capabilities.test.ts`

**Interfaces:**
- Produces: `CapabilityRegistry`, `probeStaticCapabilities()`, `CapabilityRegistry.inspectRuntime()`, extension default factory.
- Consumes: OMP exported constructor/prototype shapes only; no capability method is invoked as a probe.

- [ ] **Step 1: Create package metadata and strict compiler configuration**

```json
{
  "name": "@sundonghwan/omp-workspace",
  "version": "0.1.0",
  "private": false,
  "type": "module",
  "peerDependencies": {
    "@oh-my-pi/pi-coding-agent": ">=17.4.0 <18",
    "@oh-my-pi/pi-tui": ">=17.4.0 <18"
  },
  "devDependencies": {
    "@biomejs/biome": "^2.2.0",
    "@oh-my-pi/pi-coding-agent": "17.4.0",
    "@oh-my-pi/pi-tui": "17.4.0",
    "@types/bun": "latest",
    "typescript": "^5.9.0"
  },
  "scripts": {
    "test": "bun test",
    "typecheck": "tsc --noEmit",
    "check": "bun run typecheck && bun test"
  },
  "omp": {
    "extensions": ["./src/index.ts"]
  }
}
```

`tsconfig.json`은 `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `moduleResolution: "Bundler"`, `types: ["bun"]`를 사용한다.

- [ ] **Step 2: Write the failing capability tests**

```ts
import { describe, expect, test } from "bun:test";
import { CapabilityRegistry, probeStaticCapabilities } from "../../src/runtime/capabilities";

describe("capability inspection", () => {
  test("separates constructor, prototype, and runtime surfaces without invoking them", () => {
    const report = probeStaticCapabilities({
      sessionManagerConstructor: { listAll: () => [], open: () => ({}) },
      sessionManagerPrototype: { persistCopy: () => ({}), dropSession: () => undefined },
      createForeignSessionStore: undefined,
      credentialPinHash: undefined,
    });
    expect(report.sessions.available).toBe(false);
    expect(report.accounts.available).toBe(false);
    expect(report.sessions.reason).toContain("createForeignSessionStore");
  });

  test("starts Orca unavailable until a read-only probe succeeds", () => {
    const registry = new CapabilityRegistry();
    expect(registry.snapshot().orca.available).toBe(false);
    registry.recordOrcaProbe({ ok: true });
    expect(registry.snapshot().orca.available).toBe(true);
  });
});
```

- [ ] **Step 3: Run the test and verify failure**

Run: `bun test test/runtime/capabilities.test.ts`

Expected: FAIL because `src/runtime/capabilities.ts` does not exist.

- [ ] **Step 4: Implement non-destructive capability inspection and gating**

```ts
export type CapabilityName = "sessions" | "accounts" | "orca";
export type CapabilityState =
  | { available: true }
  | { available: false; reason: string };

export interface CapabilityReport {
  sessions: CapabilityState;
  accounts: CapabilityState;
  orca: CapabilityState;
}

export class CapabilityRegistry {
  snapshot(): CapabilityReport;
  recordStatic(report: Pick<CapabilityReport, "sessions" | "accounts">): void;
  inspectRuntime(pi: Record<string, unknown>, ctx: Record<string, unknown>): void;
  recordOrcaProbe(result: { ok: boolean; reason?: string }): void;
  require(name: CapabilityName): CapabilityState;
}
```

`probeStaticCapabilities()` checks `SessionManager` constructor methods, prototype methods, `createForeignSessionStore`, and `credentialPinHash` separately. `inspectRuntime()` checks function shapes only; it never calls `switchSession`, `shutdown`, or auth routing as a probe. Orca starts unavailable and Task 4 records the read-only probe result.

`src/index.ts` owns one `CapabilityRegistry` and passes it into every command/source factory. `/sessions`, `/account`, Orca actions must call `require()` before work and render the exact unavailable reason instead of throwing.

- [ ] **Step 5: Install and verify package foundation**

Run: `bun install && bun run check`

Expected: typecheck PASS, capability test PASS.

- [ ] **Step 6: Commit**

```bash
git add package.json bun.lock tsconfig.json biome.json src/index.ts src/runtime/capabilities.ts test/runtime/capabilities.test.ts
git commit -m "chore: initialize OMP workspace extension"
```

---

### Task 2: Workspace Session Contracts, Lifecycle, and Search

**Files:**
- Create: `src/catalog/types.ts`
- Create: `src/catalog/lifecycle.ts`
- Create: `src/catalog/search.ts`
- Create: `test/catalog/lifecycle.test.ts`
- Create: `test/catalog/search.test.ts`

**Interfaces:**
- Produces: `WorkspaceSession`, `UnsupportedCode`, `normalizeOmpLifecycle()`, `normalizeOrcaLifecycle()`, `rankWorkspaceSessions()`.
- Consumes: no runtime APIs.

- [ ] **Step 1: Write failing lifecycle tests**

```ts
import { expect, test } from "bun:test";
import { normalizeOmpLifecycle, normalizeOrcaLifecycle } from "../../src/catalog/lifecycle";

test("interrupted wins over working", () => {
  expect(normalizeOrcaLifecycle({ state: "working", interrupted: true, hasLiveTerminal: true }))
    .toBe("interrupted");
});

test("OMP pending maps to working", () => {
  expect(normalizeOmpLifecycle("pending")).toBe("working");
});
```

- [ ] **Step 2: Write failing deterministic search tests**

```ts
import { expect, test } from "bun:test";
import { rankWorkspaceSessions } from "../../src/catalog/search";
import type { WorkspaceSession } from "../../src/catalog/types";

const row = (key: string, title: string, cwd: string, updatedAt?: number): WorkspaceSession => ({
  key,
  catalogSource: "omp",
  sessionFormat: "omp",
  ownerAgent: "omp",
  title,
  cwd,
  updatedAt,
  lifecycle: "complete",
  adoption: { state: "native" },
});

test("NFKC tokens use AND matching and deterministic ties", () => {
  const sessions = [
    row("b", "Pantograph Runtime", "/work/korail", 10),
    row("a", "Pantograph Refactor", "/work/korail", 10),
  ];
  expect(rankWorkspaceSessions(sessions, "Ｐａｎｔｏｇｒａｐｈ korail").map((x) => x.key))
    .toEqual(["a", "b"]);
});
```

- [ ] **Step 3: Run tests and verify failure**

Run: `bun test test/catalog/lifecycle.test.ts test/catalog/search.test.ts`

Expected: FAIL because catalog modules do not exist.

- [ ] **Step 4: Implement exact contracts from the spec**

Define `WorkspaceSession` with separate `catalogSource`, `sessionFormat`, and `ownerAgent`. Implement lifecycle precedence `interrupted > working > complete > idle > unknown`.

Implement:

```ts
export function rankWorkspaceSessions(
  sessions: readonly WorkspaceSession[],
  query: string,
): WorkspaceSession[];
```

Use NFKC, slash normalization, token AND, the exact substring/subsequence formula from the spec, then `score desc`, `updatedAt desc`, normalized-title UTF-16 order, `key asc`.

Task 3 consumes the shared `CapabilityRegistry`: `/sessions` must require `sessions` before listing or switching and expose the unavailable reason without mounting a broken selector.

- [ ] **Step 5: Run tests**

Run: `bun test test/catalog`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/catalog test/catalog
git commit -m "feat: define workspace session search contracts"
```

---

### Task 3: OMP Global Session Source and `/sessions`

**Files:**
- Create: `src/sources/omp-session-source.ts`
- Create: `src/ui/sessions-view.ts`
- Create: `src/commands/sessions.ts`
- Modify: `src/index.ts`
- Create: `test/sources/omp-session-source.test.ts`
- Create: `test/ui/sessions-view.test.ts`
- Create: `test/commands/sessions.test.ts`

**Interfaces:**
- Consumes: `WorkspaceSession`, `rankWorkspaceSessions()`.
- Produces: `OmpSessionSource.list()`, `SessionsView`, `registerSessionsCommand()`.

- [ ] **Step 1: Write failing OMP source test**

```ts
import { expect, test } from "bun:test";
import { OmpSessionSource } from "../../src/sources/omp-session-source";

test("maps every listAll row without reading full transcripts", async () => {
  const source = new OmpSessionSource(async () => [{
    id: "session-1",
    path: "/tmp/s1.jsonl",
    cwd: "/work/korail",
    title: "Runtime",
    modified: new Date(1000),
    created: new Date(500),
    status: "complete",
  }] as never[]);
  expect(await source.list()).toEqual([
    expect.objectContaining({ key: "omp:session-1", title: "Runtime", cwd: "/work/korail" }),
  ]);
});
```

- [ ] **Step 2: Write failing view and command tests**

Test that typing updates the query, Down changes selection, Enter returns `{ type: "open", session }`, Escape returns cancel, and rendered rows include title, CWD, and relative activity. Test that command waits for idle and calls `ctx.switchSession(selected.sessionPath)` exactly once.

```ts
expect(switchSession).toHaveBeenCalledWith("/tmp/s1.jsonl");
```

- [ ] **Step 3: Run tests and verify failure**

Run: `bun test test/sources/omp-session-source.test.ts test/ui/sessions-view.test.ts test/commands/sessions.test.ts`

Expected: FAIL because source/view/command modules do not exist.

- [ ] **Step 4: Implement OMP mapping and focused SessionsView**

```ts
export class OmpSessionSource {
  constructor(private readonly listAll: () => Promise<SessionInfo[]> = () => SessionManager.listAll()) {}
  async list(): Promise<WorkspaceSession[]> { /* pure mapping */ }
}

export type SessionsAction =
  | { type: "open"; session: WorkspaceSession }
  | { type: "adopt"; session: WorkspaceSession }
  | { type: "orca"; session: WorkspaceSession }
  | { type: "cancel" };
```

`SessionsView` implements `Component`, owns query/selection/filter state, and uses `rankWorkspaceSessions()`. It does not load sessions or switch runtime itself.

- [ ] **Step 5: Register `/sessions`**

Use `ctx.ui.custom<SessionsAction>()`. On `open`, validate `sessionPath`, call `await ctx.waitForIdle()`, then `await ctx.switchSession(path)`. Treat `{ cancelled: true }` as no switch and show no false success notification.

- [ ] **Step 6: Run tests and typecheck**

Run: `bun run typecheck && bun test test/sources test/ui test/commands/sessions.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/sources/omp-session-source.ts src/ui/sessions-view.ts src/commands/sessions.ts src/index.ts test
git commit -m "feat: browse and switch global OMP sessions"
```

---

### Task 4: Typed Orca Client and Runtime Catalog

**Files:**
- Create: `src/orca/client.ts`
- Create: `src/sources/orca-runtime-source.ts`
- Create: `test/orca/client.test.ts`
- Create: `test/sources/orca-runtime-source.test.ts`
- Create: `test/fixtures/orca/status.json`
- Create: `test/fixtures/orca/worktree-ps.json`
- Create: `test/fixtures/orca/terminal-list.json`

**Interfaces:**
- Produces: `OrcaClient`, `OrcaRuntimeSource.list()`, typed redacted errors.
- Consumes: `WorkspaceSession`, lifecycle normalizer.

- [ ] **Step 1: Write failing client safety tests**

```ts
import { expect, test } from "bun:test";
import { OrcaClient, OrcaClientError } from "../../src/orca/client";

test("schema errors never include raw prompt output", async () => {
  const client = new OrcaClient(async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ ok: true, result: { prompt: "SECRET PROMPT" } }),
    stderr: "SECRET STDERR",
  }));
  await expect(client.listTerminals()).rejects.toBeInstanceOf(OrcaClientError);
  try { await client.listTerminals(); } catch (error) {
    expect(String(error)).not.toContain("SECRET");
  }
});
```

Also test 15-second timeout, AbortSignal propagation, 16 MiB stdout rejection, and `{ ok: false, error }` parsing.

- [ ] **Step 2: Write failing runtime projection tests**

Use fixture rows where `agent.paneKey === terminal.tabId + ":" + terminal.leafId`. Assert exact handle attachment, interrupted precedence, ephemeral `orca-runtime` key, and `native_id_missing`. Assert prompt/preview fields are absent from the returned object.

- [ ] **Step 3: Run tests and verify failure**

Run: `bun test test/orca test/sources/orca-runtime-source.test.ts`

Expected: FAIL because Orca modules do not exist.

- [ ] **Step 4: Implement the redacted client**

```ts
export interface CommandResult { exitCode: number; stdout: string; stderr: string }
export type OrcaRunner = (
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number; maxStdoutBytes: number },
) => Promise<CommandResult>;
```

Expose read-only `status()`, `worktreePs()`, `listTerminals()` and lazy action methods `switchTerminal()`, `createTerminal()`, `waitForTuiIdle()`, `closeTerminal()`. Error objects retain command name/code only.

- [ ] **Step 5: Implement Orca runtime projection**

Do not infer native IDs from title/CWD/time. Link agent and terminal only by exact pane key. Multiple terminal matches disable live actions.
Task 4 records the read-only `status/worktree ps/terminal list` probe in the shared `CapabilityRegistry`. Orca action methods remain lazy-validated on their first real user action.

- [ ] **Step 6: Run tests**

Run: `bun run typecheck && bun test test/orca test/sources/orca-runtime-source.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/orca src/sources/orca-runtime-source.ts test/orca test/sources test/fixtures/orca
git commit -m "feat: catalog Orca runtime activity safely"
```

---

### Task 5: Protected State Directory and File Lease

**Files:**
- Create: `src/adoption/state-dir.ts`
- Create: `src/adoption/protected-files.ts`
- Create: `src/lease/file-lease.ts`
- Create: `test/adoption/state-dir.test.ts`
- Create: `test/adoption/protected-files.test.ts`
- Create: `test/lease/file-lease.test.ts`

**Interfaces:**
- Produces: `resolveStateDir()`, `ProtectedJsonStore`, `FileLease`.
- Consumes: current session directory and environment projection.

- [ ] **Step 1: Write failing state-directory precedence tests**

Test explicit `OMP_WORKSPACE_STATE_DIR`, then `PI_CODING_AGENT_DIR/workspace`, then proven `<agent>/sessions/<bucket>` derivation. An unprovable custom session path must return `{ available: false, reason }`.

- [ ] **Step 2: Write failing protected-file tests**

Create a temp directory and assert:

- directory mode is `0700`
- file mode is `0600`
- symlink final path is rejected
- owner mismatch dependency returns failure
- malformed/unknown-schema JSON fails closed without truncation

- [ ] **Step 3: Write failing lease race tests**

```ts
test("only one O_EXCL lease owner succeeds", async () => {
  const [a, b] = await Promise.all([
    FileLease.acquire(path, ownerA),
    FileLease.acquire(path, ownerB),
  ]);
  expect([a.acquired, b.acquired].sort()).toEqual([false, true]);
});
```

Test nonce-safe release and dead-PID stale recovery.

- [ ] **Step 4: Run tests and verify failure**

Run: `bun test test/adoption/state-dir.test.ts test/adoption/protected-files.test.ts test/lease/file-lease.test.ts`

Expected: FAIL because state and lease modules do not exist.

- [ ] **Step 5: Implement protected primitives**

Use `lstat`, `realpath`, current UID, `open(..., O_CREAT|O_EXCL, 0o600)`, same-directory temp files, rename, and nonce re-read before unlink. Do not use recursive removal.

- [ ] **Step 6: Run tests**

Run: `bun run typecheck && bun test test/adoption test/lease/file-lease.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/adoption/state-dir.ts src/adoption/protected-files.ts src/lease/file-lease.ts test/adoption test/lease
git commit -m "feat: protect workspace state and leases"
```

---

### Task 6: Foreign Adapters and Transactional Adoption

**Files:**
- Create: `src/adapters/types.ts`
- Create: `src/adapters/registry.ts`
- Create: `src/adapters/codex.ts`
- Create: `src/adapters/claude.ts`
- Create: `src/adoption/source-key.ts`
- Create: `src/adoption/adoption-store.ts`
- Create: `src/adoption/transaction.ts`
- Create: `src/adoption/provenance.ts`
- Create: `test/adapters/registry.test.ts`
- Create: `test/adoption/source-key.test.ts`
- Create: `test/adoption/adoption-store.test.ts`
- Create: `test/adoption/transaction.test.ts`

**Interfaces:**
- Consumes: `FileLease`, `ProtectedJsonStore`, OMP foreign store APIs.
- Produces: `ForeignSessionAdapter`, `AdapterRegistry`, `AdoptionStore`, `adoptSession()`.

- [ ] **Step 1: Write failing source-key and registry tests**


```ts
expect(makeSourceIdentity("codex", "abc")).toEqual({
  digest: expect.stringMatching(/^[a-f0-9]{64}$/),
  sourceKey: expect.stringMatching(/^foreign-v1:/),
});
```

Assert adapter missing returns `adapter_missing`, never a successful empty adapter.

- [ ] **Step 2: Write failing transaction tests**

Use injected fake adapter/persistence to cover:

- repeated and concurrent adoption returns one OMP ID
- active source is rejected
- fingerprint A/B mismatch aborts before persist
- final-record failure calls `dropSession`
- rollback failure leaves persisted pending and blocks retry
- crash recovery 0/1/2+ matches
- existing final record with missing OMP session returns broken

- [ ] **Step 3: Run tests and verify failure**

Run: `bun test test/adapters test/adoption`

Expected: FAIL because adoption modules do not exist.

- [ ] **Step 4: Implement adapter wrappers**

```ts
export interface ForeignSessionAdapter {
  readonly id: string;
  readonly sessionFormat: string;
  readonly version: number;
  discover(signal?: AbortSignal): Promise<ExternalSession[]>;
  load(ref: ExternalSessionRef, signal?: AbortSignal): Promise<SessionManager>;
  fingerprint(ref: ExternalSessionRef): Promise<SourceFingerprint>;
}
```

Codex and Claude call `createForeignSessionStore(source)`, reuse `list/load`, enforce canonical store root, regular-file ownership, 1 GiB cap, and load-before/load-after fingerprint equality.

- [ ] **Step 5: Implement adoption transaction and recovery**

Follow the 15-step spec transaction exactly. Append provenance to the non-persistent manager before `persistCopy()`. Final record filenames use digest; record/provenance store logical `foreign-v1:<digest>`.

- [ ] **Step 6: Wire adopt action into `/sessions`**

Require confirmation showing source, title, and CWD. Reject working sources. For linked live-idle terminal, confirm close, call `closeTerminal`, refresh terminal list, then start adoption. On success switch to exact persisted path.

- [ ] **Step 7: Run tests**

Run: `bun run typecheck && bun test test/adapters test/adoption test/commands/sessions.test.ts`

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/adapters src/adoption src/commands/sessions.ts test/adapters test/adoption test/commands/sessions.test.ts
git commit -m "feat: adopt validated foreign sessions once"
```

---

### Task 7: Session-Scoped Account Selection

**Files:**
- Create: `src/accounts/safe-account-service.ts`
- Create: `src/accounts/preference-state.ts`
- Create: `src/ui/accounts-view.ts`
- Create: `src/commands/account.ts`
- Modify: `src/index.ts`
- Create: `test/accounts/safe-account-service.test.ts`
- Create: `test/accounts/preference-state.test.ts`
- Create: `test/ui/accounts-view.test.ts`
- Create: `test/commands/account.test.ts`

**Interfaces:**
- Consumes: `AuthStoragePort`, public `credentialPinHash`, extension `appendEntry`, branch entries, `CapabilityRegistry`.
- Produces: `SafeAccountService.list()`, `setAuto()`, `setPreferred()`, `resolveAccountRef()`, `AccountPreferenceState`, `/account`.

- [ ] **Step 1: Write failing token-free account tests**

Create a fake AuthStorage containing access/refresh tokens. Assert returned `AccountSummary` contains only `accountRef`, `label`, `scopeLabel`, `serving`. Serialize the result and assert tokens are absent.

- [ ] **Step 2: Write failing preference transition tests**

Cover:

- Auto releases Core-seeded sticky on resume
- Preferred resolves ref and pins credential ID
- Missing preferred appends Auto
- Failover changes serving marker but leaves Preferred entry
- runtime/config origin disables selection

- [ ] **Step 3: Write failing AccountsView and command tests**

Assert render distinguishes `preferred` and `serving`. Selecting Auto or an account calls routing first, then `pi.appendEntry("com.sundonghwan.omp-workspace.account-preference.v1", data)`. A routing failure must not append or notify success.

- [ ] **Step 4: Run tests and verify failure**

Run: `bun test test/accounts test/ui/accounts-view.test.ts test/commands/account.test.ts`

Expected: FAIL because account modules do not exist.

- [ ] **Step 5: Implement safe projection and preference restore**

```ts
export type AccountRef = `pin-v1:${string}` | `row-v1:${number}`;

export interface AccountSummary {
  accountRef: AccountRef;
  label: string;
  scopeLabel?: string;
  serving: boolean;
}
```

```ts
export interface AuthStoragePort {
  getCredentialOrigin(provider: string): { kind: string } | undefined;
  listOAuthAccounts(provider: string, sessionId?: string): Array<{
    position: number;
    credentialId: number;
    accountId?: string;
    email?: string;
    projectId?: string;
    orgId?: string;
    orgName?: string;
    active: boolean;
  }>;
  pinSessionOAuthAccount(provider: string, sessionId: string, credentialId: number): boolean;
  releaseSessionCredentialForReselection(provider: string, sessionId: string): boolean;
}

export class SafeAccountService {
  list(provider: string, sessionId: string): {
    origin: string | undefined;
    selectable: boolean;
    accounts: AccountSummary[];
  };
  resolveAccountRef(provider: string, sessionId: string, ref: AccountRef): number | undefined;
  setAuto(provider: string, sessionId: string): boolean;
  setPreferred(provider: string, sessionId: string, ref: AccountRef): boolean;
}
```

`/account` requires the shared `accounts` capability before reading AuthStorage.

Only `SafeAccountService` receives AuthStorage. Use public `credentialPinHash`; never reimplement its canonicalization.

- [ ] **Step 6: Register `/account` and lifecycle restore**

Register command and `session_start`, `session_switch`, `session_branch`, `session_tree` handlers. Read `ctx.sessionManager.getBranch()`, take the last preference per provider, then apply Auto/Preferred.

- [ ] **Step 7: Run tests**

Run: `bun run typecheck && bun test test/accounts test/ui/accounts-view.test.ts test/commands/account.test.ts`

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/accounts src/ui/accounts-view.ts src/commands/account.ts src/index.ts test/accounts test/ui/accounts-view.test.ts test/commands/account.test.ts
git commit -m "feat: select session OAuth accounts safely"
```

---

### Task 8: InputLease Lifecycle Enforcement

**Files:**
- Create: `src/lease/input-lease.ts`
- Modify: `src/index.ts`
- Create: `test/lease/input-lease.test.ts`

**Interfaces:**
- Consumes: `FileLease`, `resolveStateDir()`, OMP lifecycle events.
- Produces: `InputLeaseController`, `getLeasePath(sessionId)`, input interception handlers.

- [ ] **Step 1: Write failing lifecycle tests**

Test:

- session_start acquires current lease
- input without target lease attempts acquire
- live owner conflict returns `{ handled: true }`
- cancelled switch never releases old lease
- successful session_switch releases previous nonce and defers target acquire until input
- shutdown releases only matching nonce
- heartbeat uses managed timer and stops on shutdown

- [ ] **Step 2: Run test and verify failure**

Run: `bun test test/lease/input-lease.test.ts`

Expected: FAIL because `InputLeaseController` does not exist.

- [ ] **Step 3: Implement controller**

```ts
export class InputLeaseController {
  getLeasePath(sessionId: string): string;
  onSessionStart(sessionId: string): Promise<void>;
  onSessionSwitch(previousId: string, nextId: string): Promise<void>;
  beforeInput(sessionId: string): Promise<{ handled?: boolean }>;
  shutdown(): Promise<void>;
}
```

Do not claim Core writer locking. Block only extension-loaded interactive prompt flow.

- [ ] **Step 4: Register lifecycle and input handlers**

Wire `session_start`, `session_switch`, `session_shutdown`, and `input`. Use `ctx.setInterval` for heartbeat; never raw detached timer.

- [ ] **Step 5: Run tests**

Run: `bun run typecheck && bun test test/lease`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/lease/input-lease.ts src/index.ts test/lease/input-lease.test.ts
git commit -m "feat: serialize interactive session input"
```

---

### Task 9: Quiesced Orca Handoff

**Files:**
- Create: `src/orca/handoff.ts`
- Create: `src/orca/handoff-helper.ts`
- Create: `src/orca/standalone-handoff.ts`
- Modify: `package.json`
- Modify: `src/orca/client.ts`
- Modify: `src/ui/sessions-view.ts`
- Modify: `src/commands/sessions.ts`
- Create: `test/orca/handoff.test.ts`
- Create: `test/orca/handoff-helper.test.ts`
- Create: `test/orca/standalone-handoff.test.ts`

**Interfaces:**
- Consumes: `OrcaClient`, current session ID/path/leaf, `InputLeaseController.getLeasePath()`.
- Produces: `prepareOrcaHandoff()`, `prepareStandaloneHandoff()`, `spawnHandoffHelper(mode, requestPath)`, one-shot helper executable.

- [ ] **Step 1: Write failing worktree-selection tests**

Test exact canonical CWD match, longest ancestor match, equal-length ambiguity, deleted CWD, invalid full session ID, and lazy/nonexistent session file rejection.

- [ ] **Step 2: Write failing helper sequencing tests**

Use injected process and Orca fakes. Assert helper does not call `createTerminal()` until:

1. source PID exited
2. old lease disappeared
3. `SessionManager.open(path)` returns expected session ID and leaf ID

Assert mismatch or timeout writes only a redacted result and never starts target OMP.

For the reverse direction, assert the standalone helper refuses to spawn OMP while the Orca source PID is alive, validates expected session/leaf after exit, and only then replaces itself with `omp --resume <full-id>`.

- [ ] **Step 3: Run tests and verify failure**

Run: `bun test test/orca/handoff.test.ts test/orca/handoff-helper.test.ts test/orca/standalone-handoff.test.ts`

Expected: FAIL because handoff modules do not exist.

- [ ] **Step 4: Implement protected request and one-shot helper**

```ts
export interface HandoffRequestV1 {
  schemaVersion: 1;
  sourcePid: number;
  sessionId: string;
  sessionPath: string;
  expectedLeafId: string;
  worktreeSelector: string;
  leasePath: string;
  createdAt: number;
  nonce: string;
}
```

`package.json` adds:

```json
{
  "bin": {
    "omp-workspace-handoff": "./src/orca/handoff-helper.ts"
  }
}
```
`spawnHandoffHelper(mode, requestPath)` launches the current Bun executable with the helper module and `--mode orca|standalone --request <protected-path>`, detached and stdio-ignored for Orca mode. The standalone command runs the same helper in the user's external terminal so it can wait visibly and then `exec` OMP. Process creation failure is returned before source shutdown.

Helper waits at most 30 seconds for source exit/lease removal, verifies durable session, creates terminal with `omp --resume <validated-full-id>`, then waits for `tui-idle` for 60 seconds. Raw stdout/stderr never enter result files.

- [ ] **Step 5: Wire both handoff directions**

Standalone → Orca: `waitForIdle()` → write protected request with `getLeasePath(sessionId)` → `spawnHandoffHelper("orca", requestPath)` → if spawn succeeds call `ctx.shutdown()`. Never create target terminal before shutdown.

Orca → standalone: `waitForIdle()` → write a protected request containing source PID, expected session/leaf, and full ID → show the exact command `omp-workspace-handoff --mode standalone --request <path>` in a confirmation dialog → on confirmation call `ctx.shutdown()`. The user runs that command in the external terminal; the helper waits for source exit and lease removal, validates the durable leaf, then `exec`s `omp --resume <full-id>`. Target OMP does not exist before source exit.

- [ ] **Step 6: Run tests**

Run: `bun run typecheck && bun test test/orca`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add package.json src/orca src/ui/sessions-view.ts src/commands/sessions.ts test/orca
git commit -m "feat: hand off OMP sessions through Orca safely"
```

---

### Task 10: Unified Workspace Catalog and Overlay

**Files:**
- Create: `src/catalog/workspace-catalog.ts`
- Create: `src/ui/workspace-overlay.ts`
- Create: `src/commands/workspace.ts`
- Modify: `src/commands/sessions.ts`
- Modify: `src/commands/account.ts`
- Modify: `src/index.ts`
- Create: `test/catalog/workspace-catalog.test.ts`
- Create: `test/ui/workspace-overlay.test.ts`
- Create: `test/commands/workspace.test.ts`

**Interfaces:**
- Consumes: OMP source, Orca source, adapter registry, adoption store, SessionsView, AccountsView.
- Produces: `WorkspaceCatalogService.scan()`, `/workspace` tabbed overlay, shared command entry points.

- [ ] **Step 1: Write failing catalog merge tests**

Assert:

- OMP native rows are preserved when Orca source fails
- source failures produce warnings, not empty global failure
- ephemeral Orca rows do not enter adoption store
- exact native ID merge uses foreign metadata plus Orca live metadata
- adopted external row is replaced by one OMP row with provenance badge
- title/CWD/time similarity alone never merges rows

- Exact live Orca row action calls `OrcaClient.switchTerminal(freshHandle)` once.
- Adopted OMP row without an existing live handle uses the quiesced handoff service.
- Unsupported row without a unique live handle renders the reason and disables `O`; it never creates a guessed terminal action.

- [ ] **Step 2: Write failing overlay tests**

Test Sessions/Accounts tab switching, initial tab override, search state isolation, Esc cancellation, and command aliases:

- `/workspace` opens last/default Sessions tab
- `/sessions` opens Sessions tab
- `/account` opens Accounts tab

- [ ] **Step 3: Run tests and verify failure**

Run: `bun test test/catalog/workspace-catalog.test.ts test/ui/workspace-overlay.test.ts test/commands/workspace.test.ts`

Expected: FAIL because workspace catalog/overlay do not exist.

- [ ] **Step 4: Implement catalog orchestration**

```ts
export interface CatalogScan {
  sessions: WorkspaceSession[];
  warnings: Array<{ source: string; reason: string }>;
}

export class WorkspaceCatalogService {
  async scan(signal?: AbortSignal): Promise<CatalogScan>;
}
```

Use `Promise.allSettled`, discard raw Orca content in source layer, merge only stable exact identities, and sort through `rankWorkspaceSessions(rows, "")`.

- [ ] **Step 5: Implement tabbed overlay and shared actions**

`WorkspaceOverlay` composes existing views; it does not duplicate source or account logic. Command modules call one `openWorkspace({ initialTab })` function. Session action dispatch is explicit: existing exact live handle → `switchTerminal`, adopted OMP row → quiesced handoff, unsupported/ambiguous row → disabled action with reason.

- [ ] **Step 6: Run tests**

Run: `bun run typecheck && bun test test/catalog test/ui test/commands`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/catalog/workspace-catalog.ts src/ui/workspace-overlay.ts src/commands src/index.ts test/catalog test/ui test/commands
git commit -m "feat: unify sessions and accounts in workspace UI"
```

---

### Task 11: Integration, Security, and Surface Verification

**Files:**
- Create: `test/integration/omp-global-sessions.test.ts`
- Create: `test/integration/foreign-adoption.test.ts`
- Create: `test/integration/account-resume.test.ts`
- Create: `test/integration/security-persistence.test.ts`
- Create: `test/integration/orca-handoff.test.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: complete extension.
- Produces: release gate; no new runtime abstraction.

- [ ] **Step 1: Write global-session integration fixture**

Create a temporary `PI_CODING_AGENT_DIR` with at least two encoded CWD buckets and durable OMP session fixtures. Assert every session is listed with title, CWD, activity, exact path, and deterministic search order.

- [ ] **Step 2: Write adoption crash/security integration tests**

Cover completed Codex/Claude fixtures, tool call/result pairing, interrupted tail, active/changed source rejection, pending recovery, deleted target broken state, and duplicate concurrent adoption.

Serialize state, temp files, caught errors, and captured logger output; assert none contain fixture tokens, refresh tokens, Orca prompt, last message, or preview.

Before and after every adoption, rollback, recovery, and adopted-session resume, hash the original native transcript bytes and assert the checksum is unchanged.

- [ ] **Step 3: Write account resume integration test**

Build a session branch with Auto/Preferred entries and a Core-style credential pin. Resume and assert last preference wins, Auto releases seeded sticky, Preferred pins exact credential, and failover changes serving only.

- [ ] **Step 4: Write bidirectional handoff integration tests**

Use a fake process/Orca boundary. Assert standalone → Orca waits for source exit and durable leaf validation before terminal creation. Assert Orca → standalone helper waits for source PID exit and durable leaf validation before it spawns or execs target OMP.

- [ ] **Step 5: Run the complete automated gate**

Run: `bun run check`

Expected: all tests PASS and TypeScript emits no errors.

- [ ] **Step 6: Smoke-test actual OMP TUI**

Run from the feature worktree:

```bash
omp -e "$PWD/src/index.ts"
```

Exercise:

1. `/sessions` — search, inspect title/CWD/time, switch to another OMP session.
2. `/account` — inspect provider, select Preferred, verify serving marker, return to Auto.
3. `/workspace` — switch tabs and open the same session.

Expected: no false success notification, switched session restores its visible transcript/model state.

- [ ] **Step 7: Smoke-test actual Orca handoff**

From an adopted OMP session, choose Open in Orca. Verify source OMP exits before Orca target starts. In Orca verify full session ID, last message, model, thinking level, service tier, and completed tool result. Exit gracefully and resume the same full ID in standalone OMP; verify the next provider context includes the prior completed turn.

- [ ] **Step 8: Verify InputLease on actual surfaces**

Open the same OMP session in two extension-loaded terminals. Submit a prompt in the second while the first owns the lease.

Expected: second prompt is handled locally and not appended; after the first exits, retry acquires the lease and proceeds.

- [ ] **Step 9: Run final package gate**

Run:

```bash
bun run typecheck
bun test
```

Expected: both commands exit 0.

- [ ] **Step 10: Commit**

```bash
git add package.json test/integration
git commit -m "test: verify OMP workspace end to end"
```

---

## Completion Gate

Before declaring implementation complete:

- Every named MVP requirement from the approved spec maps to a passing unit/integration test or actual-surface smoke result.
- No unsupported adapter returns a successful import.
- `/resume` remains unchanged.
- `git diff main...HEAD` contains only extension, tests, package metadata, and approved docs.
- Branch is pushed as `sundonghwan/omp-workspace` only after the complete gate passes.
