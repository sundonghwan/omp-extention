# OMP Workspace와 Orca 세션 연속성 설계

## 대상 독자

- `sundonghwan/omp-extention` 구현 및 리뷰 담당자
- OMP extension API와 세션 수명주기를 유지보수하는 개발자
- Orca와 standalone OMP 사이에서 작업을 이어가려는 사용자

## 목적

OMP를 현재 작업 디렉터리의 대화 도구에서 로컬 AI 개발 워크스페이스로 확장한다. 사용자는 한 UI에서 다음 작업을 수행한다.

1. 모든 로컬 OMP 세션 조회·검색·전환
2. Orca public CLI가 노출하는 agent 활동과 live terminal 조회
3. 구조화 변환이 검증된 외부 세션을 OMP 세션으로 한 번 채택
4. 채택된 동일 OMP 세션을 Orca와 standalone OMP에서 순차적으로 재개
5. 현재 세션에서 OAuth 계정을 `Auto` 또는 특정 preferred account로 선택

핵심 결정은 **채택 이후 OMP 세션을 단일 원본으로 사용한다**는 것이다. Codex·Claude 등 native agent transcript와 OMP JSONL을 계속 서로 수정하지 않는다.

## 확인된 기반 기능

이 설계는 로컬에서 확인한 OMP 17.4.0과 Orca 1.4.164의 공개 계약을 기준으로 한다.

### OMP

- 세션은 기본적으로 `~/.omp/agent/sessions/<encoded-cwd>/*.jsonl`에 저장된다.
- `SessionManager.listAll()`은 모든 project bucket의 세션 metadata를 조회한다.
- 기존 `/resume` picker는 `Tab`으로 current-folder와 all-projects 범위를 전환한다.
- `/resume <full-id>`는 current scope를 먼저 찾고 all-projects scope로 fallback한다.
- extension command의 `ExtensionCommandContext.switchSession(sessionPath)`는 내부 `AgentSession.switchSession()` 경로로 전환한다.
- `@oh-my-pi/pi-coding-agent/session/*`는 package subpath export다.
- foreign-session 공개 API는 `claude`와 `codex`를 지원한다.
  - `createForeignSessionStore(source)`
  - `persistForeignSession(store, info, options)`
  - `ForeignSessionStore.load(info)`
- `SessionManager`는 `appendCustomEntry()`, `appendEntriesAtomically()`, `persistCopy()`, `flush()`, `dropSession()`을 제공한다.
- `ReadonlySessionManager`는 `getSessionId()`, `getSessionFile()`, `getLeafId()`, `getBranch()`를 제공한다.
- `SessionManager.open(path)`은 handoff helper의 durable session 검증에 사용한다.
- Extension command context는 `waitForIdle()`, `switchSession()`, `shutdown()`을 제공한다.
- `session_start`, `session_switch`, `session_shutdown` hook은 built-in `/resume` 전환에도 발생한다.
- Extension API의 `appendEntry(customType, data)`는 context에 포함되지 않는 custom state를 현재 session에 기록한다.
- `ExtensionContext.modelRegistry.authStorage`는 현재 공개된 `readonly AuthStorage`다.
- `AuthStorage`에는 다음 API가 있다.
  - `getCredentialOrigin(provider)`
  - `listOAuthAccounts(provider, sessionId)`
  - `getOAuthAccountIdentity(provider, sessionId)`
  - `pinSessionOAuthAccount(provider, sessionId, credentialId)`
  - `releaseSessionCredentialForReselection(provider, sessionId)`
- `listOAuthAccounts()`의 `active`는 실제 session-sticky serving account를 표시한다.
- preferred pin은 unavailable account를 strict하게 강제하지 않는다. 기존 auth retry와 usage-limit handling이 다른 account로 우회할 수 있다.
- OMP는 실제 serving account를 `credential_pin` entry로 기록하고 resume 시 sticky state에 복원한다.

### Orca

- `orca status --json`은 app/runtime readiness를 반환한다.
- `orca worktree ps --json`은 Orca가 보유한 worktree와 현재·durable agent activity record를 반환한다.
- `orca terminal list --json`은 live terminal과 runtime-scoped handle을 반환한다.
- `orca terminal switch --terminal <handle>`은 live terminal을 foreground로 전환한다.
- `orca terminal create --worktree <selector> --command <command>`은 matching worktree에서 OMP를 실행한다.
- `orca terminal wait --terminal <handle> --for tui-idle`은 agent TUI readiness를 기다린다.
- public CLI에는 모든 agent의 historical transcript를 공통 포맷으로 export하는 명령이 없다.
- terminal handle과 pane key는 native transcript ID가 아니며 adoption identity로 저장하지 않는다.

### 저장소

`https://github.com/sundonghwan/omp-extention`은 이 설계 시점에 빈 공개 저장소다. OMP 전역 설치물의 `dist`를 직접 수정하지 않고 extension-first로 구현한다.

## 범위

### MVP 포함

- `/workspace`, `/sessions`, `/account`
- OMP 전체 세션 listing, deterministic fuzzy search, 선택, 전환
- Orca public CLI가 반환하는 모든 worktree agent activity와 live terminal 표시
- OMP native, Codex, Claude 세션 채택
- adapter 없는 agent의 unsupported reason과 가능한 live-terminal 전환
- idempotent adoption, provenance, crash recovery
- Orca와 standalone OMP 간 동일 OMP session ID handoff
- 세션별 `Auto` 또는 preferred OAuth account 선택
- preferred account 실패 시 기존 OMP failover
- extension이 로드된 interactive process 사이의 accidental concurrent input 차단

### MVP 제외

- Orca public CLI가 노출하지 않는 삭제·archive된 historical activity 발굴
- native transcript와 OMP JSONL의 지속적인 상호 수정
- 두 process의 동시 입력 또는 transcript merge
- terminal scrollback을 transcript로 사용하는 fallback
- background indexing daemon
- message 본문 전체 검색
- remote Orca runtime 간 복제
- API key credential 수동 선택
- adapter가 검증되지 않은 agent의 강제 채택
- extension이 로드되지 않은 process까지 막는 Core-level writer lock

## 결정과 대안

### 선택: Extension + 기존 공개 API

`omp-extention`이 Workspace UI, catalog, adapter registry, adoption transaction, account preference, Orca CLI bridge를 소유한다. 현재 공개 API만으로 MVP를 구현한다.

`SafeAccountService`만 `AuthStorage`를 받는다. 다른 extension 모듈에는 credential store를 전달하지 않는다. 이는 runtime sandbox가 아니라 코드 구조상의 least-authority 경계다. OMP가 향후 token-free account capability를 제공하면 이 service의 backend만 교체한다.

### 기각: OMP 전체 fork

기존 selector/controller에 직접 통합하기는 쉽지만 upstream 재베이스 부담이 크고 extension 저장소의 목적과 맞지 않는다.

### 기각: 상시 sync daemon

지속 색인에는 유리하지만 로컬·순차 handoff 요구에 불필요한 lifecycle, DB migration, 장애 복구 부담을 추가한다.

### 기각: transcript 양방향 복제

Agent마다 message schema, tool-call ID, checkpoint, compaction, provider-native block이 다르다. 상대 원본에 변환 entry를 append하면 resume 실패나 문맥 분기가 발생할 수 있다. 외부 세션은 한 번 OMP로 채택하고 이후 OMP만 쓴다.

## 아키텍처

```mermaid
flowchart LR
    Commands["/workspace · /sessions · /account"]
    UI["Workspace Overlay"]
    Catalog["WorkspaceCatalogService"]
    OMP["OmpSessionSource"]
    Orca["OrcaRuntimeSource"]
    Adapters["ForeignSessionAdapterRegistry"]
    Adoption["AdoptionStore"]
    Accounts["SafeAccountService"]
    Lease["InputLease"]
    Switch["ExtensionCommandContext.switchSession"]

    Commands --> UI
    UI --> Catalog
    Catalog --> OMP
    Catalog --> Orca
    Catalog --> Adapters
    Catalog --> Adoption
    UI --> Accounts
    UI --> Lease
    UI --> Switch
    Adapters --> Adoption
```

## 데이터 계약

### 통합 세션

`catalogSource`는 어디에서 row를 발견했는지, `sessionFormat`은 transcript 소유 포맷, `ownerAgent`는 실행 agent를 뜻한다. 세 필드를 하나의 `source`로 합치지 않는다.

```ts
type WorkspaceSession = {
  key: string;
  catalogSource: "omp" | "orca" | "foreign-store";
  sessionFormat: string;          // omp, codex, claude, pi, grok...
  ownerAgent: string;

  nativeSessionId?: string;
  ompSessionId?: string;
  sessionPath?: string;

  title: string;
  cwd: string;
  createdAt?: number;             // Unix epoch milliseconds, UTC
  updatedAt?: number;             // 없으면 unknown으로 정렬

  lifecycle:
    | "working"
    | "idle"
    | "complete"
    | "interrupted"
    | "unknown";

  adoption:
    | { state: "native" }
    | { state: "importable"; adapterId: string }
    | { state: "adopted"; ompSessionId: string }
    | { state: "unsupported"; code: UnsupportedCode; reason: string }
    | { state: "broken"; reason: string };

  orca?: {
    worktreeId: string;
    worktreePath: string;
    terminalHandle?: string;      // 현재 scan에서만 사용
    live: boolean;
  };
};

type UnsupportedCode =
  | "adapter_missing"
  | "native_id_missing"
  | "source_active"
  | "source_unreadable"
  | "format_unsupported"
  | "orca_terminal_unavailable";
```

### Stable key

- OMP: `omp:<full-session-id>`
- Importable external: `digest = sha256(JSON.stringify([sessionFormat, nativeSessionId]))`, logical key `foreign-v1:<digest>`
- Unsupported Orca runtime row: `orca-runtime:<worktreeId>:<paneKey>`; 현재 scan 전용이며 영속화하지 않는다.

Title, CWD, timestamp 유사성만으로 병합하지 않는다. Adoption record가 external key를 OMP ID에 연결하면 UI는 OMP row 하나를 표시하고 `adopted from <format>` badge를 붙인다.

### Lifecycle mapping

- Lifecycle precedence는 `interrupted > working > complete > idle > unknown`이다.
- OMP `complete|interrupted|aborted|error|pending|unknown`은 각각 `complete|interrupted|interrupted|interrupted|working|unknown`으로 정규화한 뒤 precedence를 적용한다.
- Orca agent `interrupted=true`는 `interrupted`, `state=working`은 `working`, `state=done`은 `complete`다.
- Agent가 없고 live terminal만 있으면 `idle`, 정보가 부족하면 `unknown`이다.

### Search contract

- 입력과 검색 필드를 Unicode NFKC normalize 후 locale-independent lowercase한다.
- `\`와 `/`를 `/`로 normalize하고 공백 token은 AND 조건으로 평가한다.
- Token이 field의 substring이면 `1000 - min(startIndex, 200) - min(fieldLength-tokenLength, 200)`다.
- Substring이 아니면 token 문자 전체가 field에 순서대로 나타나는 subsequence만 fuzzy candidate다. `gaps = Σ(position[i]-position[i-1]-1)`, score는 `500 - 4*gaps - 2*firstPosition - min(fieldLength-tokenLength, 200)`이며 300 이상만 통과한다.
- 각 token은 title, cwd, source, agent field 중 최고 score를 사용하고 모든 token score를 합한다. Normalized title이 normalized 전체 query와 같으면 100을 더한다.
- Literal substring candidate는 fuzzy-only candidate보다 앞선다.
- Tie-break는 `score desc`, `updatedAt desc`, normalized title의 JavaScript UTF-16 code-unit lexicographic order, `key asc`다. `localeCompare`는 사용하지 않는다.
- `updatedAt`이 없으면 timestamp가 있는 항목 뒤에 정렬하고 `time unknown`으로 표시한다.

## 구성 요소

### `WorkspaceCatalogService`

- OMP, Orca, foreign store를 명령 실행 시 병렬 조회한다.
- source별 결과를 `WorkspaceSession`으로 정규화한다.
- stable key가 있는 항목만 deduplicate한다.
- source 하나가 실패해도 다른 결과를 유지하고 source warning을 표시한다.
- transcript, credential, background timer, terminal output을 저장하지 않는다.

### `OmpSessionSource`

- `SessionManager.listAll()`을 호출한다.
- exact full session ID를 path에 매핑한다.
- ID가 없으면 broken, 같은 ID가 둘 이상이면 conflict로 처리하고 자동 선택하지 않는다.
- 기존 bounded prefix/tail listing과 cache를 사용하며 전체 JSONL을 scan하지 않는다.
- `/resume`을 대체하지 않는다. `/resume`은 OMP-only 빠른 전환으로 유지한다.

### `OrcaClient`와 `OrcaRuntimeSource`

Typed child process로 다음 명령만 호출한다.

```text
orca status --json
orca worktree ps --json
orca terminal list --json
orca terminal switch --terminal <handle> --json
orca terminal create --worktree <selector> --command <command> --json
orca terminal wait --terminal <handle> --for tui-idle --timeout-ms 60000 --json
orca terminal close --terminal <handle> --json
```

필수 응답 schema:

- 모든 command: top-level `{ ok: boolean, result?: object, error?: { code, message } }`
- `status`: `result.runtime.reachable`
- `worktree ps`: `result.worktrees[]`와 각 `worktreeId`, `path`, `agents[]`
- `terminal list`: `result.terminals[]`와 각 `handle`, `worktreeId`, `worktreePath`
- `terminal create`: `result.terminal.handle`, `worktreeId`, `ptyId`
- `terminal wait`: `result.wait.handle`, `condition`, `satisfied`, `status`, `exitCode`

Startup에서는 `status`, `worktree ps`, `terminal list`만 실제 호출해 read-only schema를 검증한다. `create/wait/switch/close`는 `orca --help`에서 command 존재만 확인하고, 실제 사용자 action의 첫 호출에서 성공 또는 typed error envelope을 schema-validate한다. Probe를 위해 terminal을 만들거나 전환·종료하지 않는다.

실행 규칙:

- discovery timeout 15초, readiness timeout 60초
- caller AbortSignal 전달
- stdout 최대 16 MiB; 초과 시 source failure
- timeout/abort 시 child process tree 종료
- JSON runtime schema 검증
- 오류에는 command name, exit code, redacted reason만 남기고 raw stdout/stderr를 로그·UI에 넣지 않음
- parse 후 prompt, last assistant message, preview를 즉시 폐기

Native session ID가 없는 Orca record는 표시만 한다. `worktreeId + paneKey`는 current-scan key이며 adoption store에 기록하지 않는다.

Orca 1.4.164 row projection:

- Worktree: `worktreeId`, `path`, `lastActivityAt`, `status`
- Agent: `paneKey`, `state`, `agentType`, `interrupted`, `updatedAt`
- Terminal: `handle`, `worktreeId`, `worktreePath`, `tabId`, `leafId`, `lastOutputAt`
- `sessionFormat`과 `ownerAgent`는 `agentType`에서 가져온다.
- Agent와 terminal은 `agent.paneKey === terminal.tabId + \":\" + terminal.leafId`일 때만 연결한다. Match가 0개면 live action이 없고, 2개 이상이면 ambiguous로 action을 비활성화한다.
- Current Orca schema는 native transcript ID를 제공하지 않으므로 activity row와 foreign-store row를 title/CWD/time으로 추정 병합하지 않는다.
- 향후 exact native ID가 제공될 때만 같은 `foreign-v1` key로 병합한다. Foreign store가 title/CWD/timestamp/adoption을, Orca가 worktree/live handle/lifecycle을 제공한다.
- Native ID가 있지만 adapter가 없으면 stable foreign key와 `adapter_missing`을 사용한다. Native ID가 없으면 ephemeral `orca-runtime` key를 사용한다.
- Adoption record가 있으면 OMP row가 external row를 대체하고 provenance badge만 유지한다.

### `ForeignSessionAdapterRegistry`

```ts
interface ForeignSessionAdapter {
  readonly id: string;
  readonly sessionFormat: string;
  readonly version: number;

  discover(signal?: AbortSignal): Promise<ExternalSession[]>;
  load(ref: ExternalSessionRef, signal?: AbortSignal): Promise<SessionManager>;
  fingerprint(ref: ExternalSessionRef): Promise<SourceFingerprint>;
}
```

초기 adapter:

- `omp`: import 불필요; native session으로 연결
- `codex`: `createForeignSessionStore("codex")`와 store `list/load` 재사용
- `claude`: `createForeignSessionStore("claude")`와 store `list/load` 재사용

검증 규칙:

- source path는 adapter가 선언한 store root 아래의 canonical realpath여야 한다.
- final target은 현재 사용자 소유 regular file이어야 한다. Root 밖 symlink는 거부한다.
- 기본 최대 파일 크기는 1 GiB다. 초과 세션은 `source_unreadable`로 표시한다.
- load 전후 `realpath`, size, mtime, file identity fingerprint가 같아야 한다.
- Orca lifecycle이 `working`이면 adoption을 비활성화한다.
- live but idle native terminal은 명시 확인 후 먼저 닫고, terminal이 사라진 것을 확인한 다음 fingerprint/load를 수행한다.
- Built-in importer가 요구하는 message ordering, tool-call pairing, interrupted-tail 처리를 그대로 사용한다.
- future adapter는 user/assistant ordering, tool call/result pairing, incomplete tail, compaction, attachment conformance fixture를 통과해야 등록된다.
- malformed source를 partial success로 반환하지 않는다.
- terminal scrollback fallback은 없다.

### Effective state directory

모든 adoption, pending, lease, handoff 파일은 하나의 `STATE_DIR`을 사용한다.

1. `OMP_WORKSPACE_STATE_DIR`이 설정되면 `<value>`를 사용한다.
2. 아니면 `PI_CODING_AGENT_DIR`이 설정되면 `<value>/workspace`를 사용한다.
3. 아니면 `ctx.sessionManager.getSessionDir()`의 canonical path가 `<agent-dir>/sessions/<bucket>` 형태인지 검증하고 `<agent-dir>/workspace`를 사용한다.
4. 위 경계를 증명할 수 없으면 global session listing은 유지하되 adoption, account preference, InputLease, handoff를 비활성화하고 state directory 설정 방법을 표시한다.

Profile과 custom agent directory도 이 resolver를 공유한다. 각 subsystem이 독자적으로 `~/.omp/agent`를 조합하지 않는다.

### `AdoptionStore`

경로:

```text
<STATE_DIR>/
├── adoptions/v1/<digest>.json
├── pending/v1/<digest>.json
└── locks/adopt-<digest>.lock
```

`digest`는 canonical `[sessionFormat, nativeSessionId]` JSON의 SHA-256이다. 논리 `sourceKey`는 `foreign-v1:<digest>`, 파일명은 `<digest>.json`과 `<digest>.lock`이다. Record, provenance, catalog에는 항상 논리 key를 저장하고 delimiter parsing에 의존하지 않는다.

Final record:

```ts
type SourceFingerprint = {
  realpath: string;
  device: string;
  inode: string;
  size: number;
  mtimeMs: number;
};

type AdoptionRecordV1 = {
  schemaVersion: 1;
  sourceKey: string;
  sessionFormat: string;
  nativeSessionId: string;
  ompSessionId: string;
  adapterId: string;
  adapterVersion: number;
  adoptedAt: number;
  sourceFingerprint: SourceFingerprint;
};

type PendingRecordV1 = {
  schemaVersion: 1;
  sourceKey: string;
  sessionFormat: string;
  nativeSessionId: string;
  adapterId: string;
  adapterVersion: number;
  nonce: string;
  startedAt: number;
  stage: "loading" | "persisted";
  sourceFingerprint?: SourceFingerprint;
  ompSessionId?: string;
  ompSessionPath?: string;
};
```

Fingerprint equality는 다섯 필드의 exact equality다. Timestamp는 Unix epoch milliseconds UTC이며, file identity가 없는 storage backend는 adoption을 지원하지 않는다.

동시성과 transaction:

1. `O_CREAT|O_EXCL`로 per-source lock 획득
2. nonce, PID, hostname, processStart 기록
3. stale lock은 같은 host에서 기록된 process가 더 이상 존재하지 않을 때 nonce를 확인하고 회수한다. 다른 host이거나 판정 불가하면 명시 takeover만 허용한다.
4. final record 재조회 후 exact OMP ID/path 존재성을 검증한다. 존재하면 기존 session을 반환하고, 없으면 broken으로 fail closed하여 switch와 재-import를 모두 금지한다.
5. `PendingRecordV1(stage="loading")`을 atomic write
6. source fingerprint A 획득
7. pending에 `sourceFingerprint=A`를 즉시 atomic update
8. adapter `load()`로 non-persistent OMP manager 생성
9. provenance를 manager의 마지막 entry로 append
10. source fingerprint B 확인; A와 다르면 abort
11. `persistCopy()`로 새 OMP session 생성
12. pending을 `stage="persisted"`와 exact OMP ID/path로 atomic update
13. final adoption record를 같은 directory에서 temp-write + atomic rename
14. pending 제거
15. nonce가 일치할 때만 lock 제거

서로 다른 source는 다른 final file을 가지므로 global read-modify-write lost update가 없다. 같은 source는 exclusive lock으로 중복 import를 막는다.

Crash recovery는 per-source lock을 stale 규칙으로 획득한 뒤 수행한다.

- `stage="persisted"`이고 OMP ID가 있으면 `SessionManager.listAll()` exact ID/path lookup으로 final record를 복구한다.
- `stage="persisted"`인데 target session이 없으면 rollback이 끝난 transaction으로 간주해 pending을 제거하고 재시도를 허용한다.
- `stage="loading"`에 fingerprint가 없으면 durable OMP session이 아직 없으므로 pending을 제거한다.
- `stage="loading"`에 fingerprint가 있으면 `startedAt` 이후 생성된 OMP session의 bounded tail에서 exact logical `sourceKey`를 가진 마지막 provenance entry를 찾는다. Provenance와 pending의 fingerprint로 final record를 구성한다.
- Match 1개면 final record 복구, 0개면 pending 제거 후 재시도 가능, 2개 이상이면 conflict로 fail closed한다.
- Final record write 실패 후 `dropSession(path)`가 성공하면 pending을 제거한다. Rollback도 실패하면 pending을 `stage="persisted"`로 유지하고 두 오류와 orphan path를 보고하며 자동 재-import하지 않는다.
- Unknown schema version, malformed JSON, symlink, owner 불일치는 adoption capability를 fail closed한다. 파일을 자동 초기화하지 않는다.

파일 시스템 규칙:

- directory mode `0700`, file mode `0600`
- symlink를 따라 registry/lock 파일을 열지 않음
- 현재 UID ownership 검사
- process crash durability를 목표로 하며 전원 장애 후 directory-entry persistence까지 보장한다고 광고하지 않음

Provenance:

```ts
{
  customType: "com.sundonghwan.omp-workspace.provenance.v1",
  data: {
    sourceKey: "foreign-v1:...",
    sessionFormat: "codex",
    nativeSessionId: "...",
    adapterId: "codex",
    adapterVersion: 1,
    importedAt: 1787277000000
  }
}
```

Transcript와 credential은 adoption metadata에 저장하지 않는다.

### `SafeAccountService`

`AuthStorage`에서 다음 token-free 값만 projection한다.

```ts
type AccountRef = `pin-v1:${string}` | `row-v1:${number}`;

type AccountSummary = {
  accountRef: AccountRef;
  label: string;
  scopeLabel?: string;
  serving: boolean;
};
```

`accountRef` 규칙:

- identity가 있으면 `pin-v1:<credentialPinHash(provider, identity)>`
- `credentialPinHash`는 `@oh-my-pi/pi-coding-agent/session/credential-pin`의 공개 함수를 import한다. Extension이 identity canonicalization이나 hash 알고리즘을 재구현하지 않는다.
- identity hash를 만들 수 없으면 local-only `row-v1:<credentialId>`
- raw email, account ID, token을 preference entry에 저장하지 않음
- resume 시 현재 account list에서 ref를 다시 계산해 exact match
- match가 없으면 사용자에게 알리고 Auto로 복귀

Credential origin:

- `getCredentialOrigin(provider).kind`가 `runtime` 또는 `config`면 OAuth selector를 inactive로 표시한다.
- `oauth`일 때만 preferred account를 선택한다.
- `listOAuthAccounts(...).active`가 실제 serving marker다.

Preference entry:

```ts
{
  customType: "com.sundonghwan.omp-workspace.account-preference.v1",
  data: {
    provider: "openai-codex",
    mode: "auto" | "preferred",
    accountRef?: AccountRef
  }
}
```

복원 규칙:

- `session_start`, `session_switch`, `session_branch`, `session_tree`에서 `ctx.sessionManager.getBranch()`를 순서대로 읽고 provider별 마지막 preference entry를 적용한다.
- `Auto`는 Core가 `credential_pin`으로 seed한 sticky를 `releaseSessionCredentialForReselection()`으로 해제한다.
- `Preferred`는 ref를 current credential ID로 resolve한 뒤 `pinSessionOAuthAccount()`를 호출한다.
- quota/auth failover는 preference를 Preferred로 유지하고 serving marker만 변경한다.
- preferred account가 삭제되어 resolve되지 않을 때만 Auto entry를 append한다.

Selection transaction:

1. 이전 preference와 routing target snapshot
2. pin 또는 release 적용
3. 실패하면 entry를 append하지 않음
4. 성공하면 `pi.appendEntry(\"com.sundonghwan.omp-workspace.account-preference.v1\", data)` 호출
5. append가 동기적으로 실패하면 이전 routing target 복원
6. 성공 알림은 append 호출이 성공한 뒤 표시

후속 persistence failure는 OMP의 session persistence error로 surface되며 성공으로 숨기지 않는다.

### `InputLease`

이 lease는 **extension이 로드된 interactive process의 prompt 입력**만 직렬화한다. Session open 자체나 extension 없는 process의 writes를 막는 Core writer lock이 아니다.

경로:

```text
<STATE_DIR>/locks/session-<omp-session-id>.lock
```

획득/해제:

- `O_CREAT|O_EXCL` atomic create
- owner nonce, PID, hostname, processStart, heartbeatAt 기록
- heartbeat 5초; `ctx.setInterval()` 사용
- 같은 host에서 PID가 존재하지 않을 때만 stale lock 자동 회수
- PID가 살아 있거나 hostname이 다르면 자동 steal 금지; 명시 takeover 필요
- release 전에 파일 nonce 재확인; 이전 owner가 새 owner lock을 지우지 못함
- `session_start`에서 current lease를 획득하고 `session_shutdown`에서 nonce 확인 후 해제한다.
- `session_before_switch`에서는 해제하지 않는다. Switch가 실제 성공한 뒤 `session_switch`에서 previous lease를 해제하고 target은 다음 input 전에 획득한다.
- Built-in `/resume`도 같은 hooks를 통과하므로 동일 순서를 적용한다.
- Input 시 target lease가 없으면 획득을 시도하고 실패하면 `{ handled: true }`로 prompt 차단

수용 기준의 concurrent-input 차단은 양쪽 process가 이 extension을 로드한 경우에 한한다.

## 런타임 흐름

### OMP 세션 전환

1. `/sessions` 또는 `/workspace` 실행
2. catalog scan
3. OMP native/adopted row 선택
4. `waitForIdle()`
5. exact session ID로 path resolve
6. extension command의 `ctx.switchSession(path)` 호출
7. OMP Core가 CWD, model, thinking, service tier, tool state, UI를 복원

### 외부 세션 채택

1. importable row 선택
2. working source면 거부
3. live-idle native terminal이면 종료 확인 후 `orca terminal close`
4. per-source adoption lock 획득
5. load 전후 fingerprint가 동일한 complete snapshot인지 확인
6. non-persistent manager에 provenance append
7. OMP session persist와 adoption final record commit
8. 새 OMP session으로 switch
9. 이후 native 원본은 read-only provenance source로 취급

사용자가 native agent를 다시 열면 두 transcript가 분기될 수 있음을 UI에 명시한다. Extension은 adopted native ID를 catalog에서 read-only로 표시하고 재채택하지 않는다.

### Standalone → Orca handoff

Target OMP는 source process의 flush가 끝난 뒤에만 시작한다. 이를 위해 extension package의 one-shot `handoff-helper`를 사용한다.

1. `waitForIdle()`
2. Current session file이 실제로 존재하는지 확인; lazy session이면 handoff 거부
3. Expected `sessionId`, `leafId`, session path를 handoff request에 기록
4. Current CWD와 Orca worktree path를 canonical realpath로 비교
5. Exact match 우선, 없으면 CWD를 포함하는 longest ancestor 선택, tie면 picker
6. Full session ID 형식 검증
7. Protected handoff request file을 만들고 detached one-shot helper 시작
8. Helper start 실패 시 기존 process 유지
9. 기존 process `ctx.shutdown()`; OMP Core가 session flush/close와 extension lease release 수행
10. Helper는 source PID exit와 old lease 제거를 기다린다.
11. Helper가 session을 다시 열어 expected `sessionId/leafId`가 durable한지 확인한다.
12. 일치할 때만 Orca `terminal create`로 `omp --resume <full-id>` 실행
13. Create response의 terminal handle로 `terminal wait --for tui-idle`
14. 실패하면 redacted result file을 남기고 사용자가 동일 resume command를 수동 실행할 수 있게 한다.

Helper는 상시 daemon이 아니며 handoff 한 번 후 종료한다.

### Orca → standalone handoff

1. Workspace가 validated full ID와 standalone resume command를 표시한다.
2. Orca OMP에서 `waitForIdle()` 후 graceful `ctx.shutdown()`을 실행한다.
3. Process exit로 session flush/close와 lease release가 끝난 뒤 사용자가 standalone command를 실행한다.
4. Standalone OMP에서 동일 session의 model, thinking, service tier, completed tool state, 마지막 message를 확인한다.

두 방향 모두 source process가 quiesce·flush·exit하기 전에 target OMP를 시작하지 않는다.

### Account 전환

1. `/account`
2. current model provider와 credential origin 조회
3. OAuth account summary와 serving marker 표시
4. Auto 또는 preferred 선택
5. routing 변경 성공 후 preference entry append
6. 다음 provider request부터 적용
7. failover 시 preferred는 유지하고 serving marker만 변경

## UX

```text
/workspace   통합 overlay
/sessions    Sessions 탭으로 바로 이동
/account     Accounts 탭으로 바로 이동
```

기존 `/resume`은 OMP-only 빠른 경로로 유지한다.

### Sessions 탭

표시:

- source badge
- title
- cwd
- owner agent
- relative updated time 또는 `time unknown`
- lifecycle
- adoption state

행동:

- `Enter`: OMP native/adopted session 전환
- `A`: importable external session 채택
- `O`: fresh live handle로 Orca terminal 전환 또는 adopted OMP session을 matching worktree에서 실행
- `/`: 검색
- source, agent, lifecycle, adoption filter

Unsupported reason:

- `adapter_missing`: 이 agent의 structured adapter 없음
- `native_id_missing`: Orca activity를 native transcript와 안정적으로 연결할 ID 없음
- `source_active`: native agent가 아직 working
- `source_unreadable`: 파일 경계·권한·크기·fingerprint 검증 실패
- `format_unsupported`: adapter가 schema를 지원하지 않음
- `orca_terminal_unavailable`: adapter도 live terminal도 없어 재개 불가

### Accounts 탭

Provider별로 다음을 표시한다.

- `Auto`
- OAuth display identity
- preferred marker
- serving marker
- runtime/config override 때문에 inactive인 상태

Preferred와 serving을 혼동하지 않는다. Failover가 일어나도 preferred marker는 유지하고 serving marker를 갱신한다.

## 오류 처리

| 실패 | 동작 |
|---|---|
| Orca unavailable/timeout/invalid JSON | OMP sessions/accounts 유지, Orca source warning |
| 한 adapter의 malformed transcript | 해당 row만 import failed, 다른 scan 유지 |
| working foreign source | adoption disabled |
| load 중 source 변경 | fingerprint mismatch로 abort |
| adoption lock 충돌 | 기존 transaction 상태 표시, 중복 import 금지 |
| persist 후 final record 실패 | 새 OMP session rollback; rollback 실패 시 orphan path와 두 오류 보고 |
| pending recovery match 0/1/2+ | 재시도 가능/finalize/conflict fail closed |
| adoption target session 삭제 | broken adoption; 자동 재-import 금지 |
| preferred account 삭제 | 알림 후 Auto 기록 |
| preferred quota/auth 실패 | Core failover, preferred 유지, serving 변경 |
| extension-loaded input lease 충돌 | 두 번째 process prompt 차단 |
| session CWD 삭제 | 기존 OMP move/re-root 정책 재사용 |
| unsupported no live terminal | reason 표시, 재개 action 비활성화 |

## 보안과 개인정보

- Credential bytes는 state, provenance, logger에 기록하지 않는다.
- `SafeAccountService` 외 모듈은 `AuthStorage`를 받지 않는다.
- Orca raw stdout/stderr를 exception과 로그에 포함하지 않는다.
- Prompt, last message, preview는 parse 직후 폐기한다.
- Registry, pending, lock은 `0700/0600`, same-owner, no-symlink 정책을 사용한다.
- 외부 session path는 adapter root 아래 canonical regular file만 허용한다.
- 외부 session store는 read-only다.
- Import는 OMP persistence와 blob externalization을 재사용하지만 foreign transcript의 기존 비밀을 자동 제거한다고 가정하지 않는다. Imported OMP session 파일도 민감 데이터로 취급한다.
- UI email은 로컬 표시용이다. Preference, provenance, registry, debug log에는 email을 저장하지 않는다.
- Temp file은 같은 보호 directory에 만들고 성공·실패 후 제거한다.

## 호환성

초기 package contract:

```json
{
  "peerDependencies": {
    "@oh-my-pi/pi-coding-agent": ">=17.4.0 <18"
  }
}
```

Capability validation은 비파괴적으로 수행한다.

- Module load 시 export 존재 여부만 확인: `SessionManager.listAll/open`, `appendCustomEntry`, `persistCopy`, `dropSession`, foreign store `list/load`, `createForeignSessionStore`, `credentialPinHash`
- 첫 runtime event에서 shape만 확인: `ReadonlySessionManager.getSessionId/getSessionFile/getLeafId/getBranch`, Extension API `appendEntry`
- 첫 command handler에서 function 존재만 확인: `waitForIdle/switchSession/shutdown`; probe 목적으로 호출하지 않음
- Registration 시 `session_start/session_switch/session_shutdown` hook을 실제 lifecycle에 연결
- Accounts 탭 첫 사용에서 authStorage `getCredentialOrigin`, `listOAuthAccounts`, `pinSessionOAuthAccount`, `releaseSessionCredentialForReselection` shape 확인
- Orca startup read-only probe: `status`, `worktree ps`, `terminal list` 실제 `--json` schema
- Orca action lazy probe: `create/wait/switch/close`는 실제 사용자 action에서 응답 schema 검증

하나의 capability가 없으면 extension 전체를 crash시키지 않는다. Sessions, Accounts, Orca 각각을 독립적으로 disable하고 정확한 compatibility error를 표시한다. Orca는 최소 1.4.164를 기준으로 검증하되 상한 버전을 고정하지 않고 runtime schema/capability probe를 사용한다.

## 제안 코드 구조

```text
src/
├── index.ts
├── commands/
│   ├── workspace.ts
│   ├── sessions.ts
│   └── account.ts
├── catalog/
│   ├── workspace-catalog.ts
│   ├── lifecycle.ts
│   └── search.ts
├── sources/
│   ├── omp-session-source.ts
│   └── orca-runtime-source.ts
├── adapters/
│   ├── types.ts
│   ├── registry.ts
│   ├── codex.ts
│   └── claude.ts
├── adoption/
│   ├── adoption-store.ts
│   ├── transaction.ts
│   └── provenance.ts
├── accounts/
│   ├── safe-account-service.ts
│   └── preference-state.ts
├── lease/
│   ├── file-lease.ts
│   └── input-lease.ts
├── orca/
│   ├── client.ts
│   └── handoff.ts
└── ui/
    ├── workspace-overlay.ts
    ├── sessions-view.ts
    └── accounts-view.ts
```

Source adapter는 UI를 import하지 않고 UI는 native storage 형식을 알지 않는다.

## 구현 순서

1. Extension package와 OMP/Orca capability check
2. `WorkspaceSession` 계약, lifecycle mapping, deterministic search
3. OMP global source와 `/sessions` 전환
4. Typed Orca client와 activity/live-terminal catalog
5. Protected file lease와 adoption store
6. Codex·Claude adapter와 transactional adoption
7. SafeAccountService와 account preference restore
8. 통합 `/workspace` overlay
9. InputLease와 Orca handoff
10. 실제 OMP·Orca surface smoke verification

UI scaffold나 성공하는 척하는 unsupported adapter는 만들지 않는다. 각 단계는 observable contract가 끝까지 동작한 뒤 다음 단계로 진행한다.

## 검증 계획

### 단위 검증

- Stable key namespace와 adopted-row deduplication
- Lifecycle mapping
- NFKC/path normalization, token AND, score tie-break
- Orca timeout, cancellation, stdout cap, schema rejection, raw-output redaction
- Adapter root confinement, symlink rejection, size cap, fingerprint mismatch
- Per-source adoption lock, nonce-safe release, duplicate adoption
- Pending recovery의 0/1/2+ match
- Final record failure rollback
- AccountRef 생성·resume resolve·missing fallback
- `Auto → Preferred → failover(serving만 변경) → Auto` 전이
- InputLease atomic acquire, conflict, dead-PID recovery, nonce-safe release

### 통합 검증

임시 `PI_CODING_AGENT_DIR` fixture를 사용한다.

- 여러 CWD bucket의 OMP listing
- title, CWD, updated time 정렬
- Codex·Claude fixture import
- tool call/result와 interrupted tail 보존
- active/changed foreign source adoption 거부
- crash point별 pending recovery
- deleted adopted session의 broken 상태
- preference resume restore와 Core-seeded sticky 해제
- state, exception, temp file, log에 credential와 Orca raw content가 없는지 검사

### 실제 surface 검증

- 실제 OMP TUI에서 `/sessions` 검색·선택·switch
- 실제 OMP TUI에서 `/account` Auto/preferred 선택과 serving marker 확인
- 실제 Orca terminal에서 adopted OMP session resume
- standalone → Orca → standalone 순차 handoff
- 각 handoff 후 full session ID, 마지막 message, model, thinking, service tier, completed tool result 확인
- 다음 prompt의 provider context가 직전 completed turn을 포함하는지 확인
- 두 extension-loaded process에서 두 번째 prompt 차단 확인

## 수용 기준

### Global Sessions

- `SessionManager.listAll()`의 모든 로컬 OMP session을 표시한다.
- Title, CWD, recent activity 또는 unknown을 표시한다.
- 정의된 normalization/ranking으로 deterministic search한다.
- 선택한 exact session path를 extension command `ctx.switchSession(path)`로 전환한다.

### Account Selection

- Current model provider와 credential origin을 표시한다.
- OAuth account를 credential bytes 없이 조회한다.
- Preferred와 actual serving account를 구분한다.
- Auto 또는 preferred account를 선택한다.
- Provider별 마지막 preference를 active branch에서 복원한다.
- Auto resume은 Core-seeded sticky를 release한다.
- Unavailable preferred account의 failover는 preferred를 유지하고 serving만 바꾼다.

### Orca Integration

- `orca worktree ps`와 `terminal list`가 노출하는 모든 activity/live terminal을 표시한다.
- Native ID가 없으면 표시만 하고 채택하지 않는다.
- 검증된 Codex·Claude source만 OMP로 채택한다.
- 같은 external source의 concurrent/repeated adoption은 OMP session 하나로 귀결된다.
- 채택된 세션은 Orca와 standalone에서 같은 full OMP session ID로 순차 재개된다.
- Extension이 로드된 두 interactive process에서는 두 번째 prompt가 차단된다.

### Security

- Token, refresh token, API key가 state, provenance, temp file, exception, debug log에 없다.
- Orca prompt, last message, preview가 registry, cache, exception, temp file, debug log에 없다.
- 외부 원본 session 파일을 수정하지 않는다.
- Registry/lock path의 symlink·owner·permission 검증이 실패하면 fail closed한다.

## 위험과 완화

### OMP package API 변화

Subpath export와 `modelRegistry.authStorage`가 다음 major에서 바뀔 수 있다. Peer range와 startup capability check로 기능별 fail closed하고 local interface 뒤에 격리한다.

### Orca JSON 계약 변화

Runtime schema 검증과 redacted source failure로 OMP native 기능과 격리한다. Version 상한 추측 대신 command capability를 probe한다.

### 외부 format 변화

OMP built-in foreign store를 우선 재사용하고 adapter version과 source fingerprint를 기록한다. Malformed·active·changed source는 partial import하지 않는다.

### Advisory InputLease 한계

Extension이 없는 process와 startup metadata write는 막지 못한다. MVP 보장은 extension-loaded interactive prompt 직렬화로 제한한다. 강제 single writer가 필요하면 OMP Core session-open lock을 별도 제안한다.

### Foreign transcript의 기존 비밀

Import가 과거 transcript를 자동 정화한다고 가정하지 않는다. Local session storage를 민감 데이터로 취급하고 extension metadata/log에 추가 복제하지 않는다.

## 후속 확장

MVP 안정화 후에만 다음을 검토한다.

- Pi, Grok 등 추가 structured adapter
- Message full-text index
- Remote Orca environment catalog
- OMP Core token-free account capability
- Core-level single-writer session lock
- Project·model·account 통합 dashboard

이 항목들은 현재 MVP 완료 조건이 아니다.
