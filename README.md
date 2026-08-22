# OMP Workspace Extension

OMP 17.4.x에 전역 세션 탐색, 세션별 OAuth 계정 선택, Orca 세션 조회·채택·handoff를 추가하는 extension이다.

## 제공 기능

- `/sessions`: 모든 로컬 OMP 세션과 채택 가능한 외부 세션 조회
- `/account`: 현재 provider의 OAuth 계정을 `Auto` 또는 `Preferred`로 선택
- `/workspace`: Sessions와 Accounts를 하나의 UI에서 관리
- Orca activity/live terminal 조회
- Codex·Claude transcript를 검증한 뒤 OMP 세션으로 한 번 채택
- 같은 OMP 세션을 standalone OMP와 Orca에서 순차적으로 재개
- 두 extension-loaded OMP 프로세스가 같은 세션에 동시에 prompt를 쓰는 실수 방지

채택 이후에는 OMP 세션이 단일 원본이다. 원래 Codex·Claude transcript에는 다시 쓰지 않는다.

## 요구사항

- macOS
- [Bun](https://bun.sh/) 1.3 이상
- OMP `>=17.4.0 <18`
- Orca 연동을 사용할 경우 Orca 1.4.164 이상과 `orca` CLI

OMP 자체의 `/sessions`, `/account`, `/workspace` 기능은 Orca가 꺼져 있어도 사용할 수 있다. Orca 관련 source만 warning으로 격리된다.

## 설치

### 0. OMP CLI 먼저 설치

`omp: command not found`가 나오면 extension을 연결하기 전에 OMP CLI를 설치해야 한다.

macOS·Linux 공식 installer:

```bash
curl -fsSL https://omp.sh/install | sh
```

Homebrew:

```bash
brew install can1357/tap/omp
```

Bun:

```bash
bun install -g @oh-my-pi/pi-coding-agent
```

설치 후 새 terminal을 열거나 shell command cache를 갱신하고 확인한다.

```bash
hash -r
command -v omp
omp --version
```

이 extension은 OMP `17.4.x`를 요구한다. `omp --version`이 `omp/17.4.x` 형태로 출력된 뒤 다음 단계로 진행한다.

### 1. 저장소 clone

```bash
git clone https://github.com/sundonghwan/omp-extention.git
cd omp-extention
bun install
```

### 2. OMP plugin으로 연결

OMP의 공식 local plugin link를 사용한다.

```bash
omp plugin link . --json
```

확인:

```bash
omp plugin list --json
```

출력의 `npm[]`에 `@sundonghwan/omp-workspace`와 현재 저장소 절대 경로가 표시되어야 한다. Local link이므로 저장소 source 변경 사항은 OMP 재시작 후 반영된다.

### 3. Handoff helper 등록

```bash
bun link
which omp-workspace-handoff
```

`omp-workspace-handoff`는 Orca에서 standalone OMP로 돌아올 때 source process 종료와 durable session 검증을 마친 뒤 `omp --resume <full-id>`를 실행한다.

## OMP에 연결

### 일회성 개발 실행

저장소 root에서:

```bash
omp -e "$PWD/src/index.ts"
```

다른 디렉터리에서 실행한다면 절대 경로를 사용한다.

```bash
omp -e /absolute/path/to/omp-extention/src/index.ts
```

### 수동 config 연결

`omp plugin link .` 대신 config에 package directory를 직접 등록할 때만 사용한다.

OMP 사용자 설정 파일을 연다.

```text
~/.omp/agent/config.yml
```

기존 설정을 지우지 말고 `extensions`에 저장소 절대 경로를 추가한다.

```yaml
extensions:
  - /absolute/path/to/omp-extention
```

OMP는 package directory의 `package.json#omp.extensions`를 읽어 `src/index.ts`를 로드한다.

Profile을 사용한다면 해당 profile 설정에 추가한다.

```text
~/.omp/profiles/<profile-name>/agent/config.yml
```

연결 후 평소처럼 실행한다.

```bash
omp
```

## 연결 확인

OMP 안에서 다음 명령을 순서대로 실행한다.

```text
/sessions
/account
/workspace
```

정상 상태:

- `/sessions`에 title, CWD, 최근 활동 시간이 표시된다.
- `/account`에 현재 provider와 `Auto`가 표시된다.
- OAuth 계정이 여러 개면 각 계정과 `preferred`·`serving` marker가 구분된다.
- `/workspace`에서 `Tab` 또는 `Shift+Tab`으로 Sessions와 Accounts를 전환할 수 있다.

Repository 자체 검증:

```bash
bun run check
```

이 명령은 TypeScript typecheck와 전체 Bun test suite를 실행한다.

## `/sessions` 사용법

```text
/sessions
```

주요 키:

| 키 | 동작 |
|---|---|
| 문자 입력 | title, CWD, source, agent 검색 |
| `↑` / `↓` | 세션 선택 이동 |
| `Enter` | OMP native/adopted 세션 열기; importable 세션은 검증·채택 확인 |
| `A` | importable Codex·Claude 세션을 검증·채택 |
| `O` | 선택한 OMP 세션을 Orca에서 계속하기 |
| `S` | Orca OMP 세션을 standalone에서 계속할 command 준비 |
| `Esc` | 닫기 |

외부 Codex·Claude JSONL은 `Enter`로 직접 열지 않는다. `Enter` 또는 `A`는 동일한 검증·채택 transaction을 사용한다. 따라서 OMP가 native transcript에 header를 덮어쓰지 않는다.

### Adoption 상태

- `native`: 원래 OMP 세션
- `importable`: 검증 adapter가 있어 채택 가능
- `adopted`: 이미 OMP 세션으로 채택됨
- `unsupported`: 표시만 가능하며 채택 불가
- `broken`: 기존 adoption target이 사라졌거나 ID 충돌이 있어 fail-closed

Unsupported reason 예:

- `adapter_missing`: 구조화 adapter 없음
- `native_id_missing`: Orca activity를 native transcript와 연결할 안정 ID 없음
- `source_active`: native agent가 아직 working
- `source_unreadable`: path, symlink, owner, size 또는 JSONL 검증 실패
- `format_unsupported`: adapter가 transcript schema를 지원하지 않음
- `orca_terminal_unavailable`: adapter도 live terminal도 없음

## `/account` 사용법

```text
/account
```

- `Auto`: OMP의 기존 usage ranking, sticky routing, failover 사용
- `Preferred`: 현재 세션에서 선택 계정을 우선
- `serving`: 실제 현재 요청에 사용 중인 계정

Preferred 계정이 quota/auth 문제로 사용할 수 없으면 OMP가 다른 계정으로 failover한다. 이때 preferred 설정은 유지되고 serving marker만 바뀐다.

Runtime/config API key가 OAuth보다 우선하는 provider는 selector가 inactive로 표시된다. Credential token, refresh token, API key는 extension state에 저장하지 않는다.

## `/workspace` 사용법

```text
/workspace
```

- `Tab`, `Shift+Tab`: Sessions/Accounts 탭 전환
- Sessions 검색어와 선택 상태는 Accounts 탭과 분리된다.
- 기존 live Orca terminal이 정확히 하나면 해당 terminal로 전환한다.
- Adopted OMP session은 quiesced handoff를 사용한다.
- Unsupported 또는 ambiguous row에서는 handoff action이 비활성화된다.

## Orca 연결 확인

```bash
orca status --json
orca worktree ps --json
orca terminal list --json
```

정상 상태:

- `orca status --json`의 `result.runtime.reachable`이 `true`
- `worktree ps`에 대상 CWD 또는 ancestor worktree가 존재
- `omp-workspace-handoff`가 `PATH`에서 확인됨

## Orca handoff

### Standalone OMP → Orca

1. `/sessions` 또는 `/workspace`에서 OMP native/adopted 세션 선택
2. `O`
3. 표시되는 recovery command와 result path 확인
4. 확인 dialog 승인
5. Source OMP가 idle·flush·exit
6. Helper가 source PID 종료, lease 제거, exact session ID/leaf를 검증
7. Orca worktree에서 `omp --resume <full-id>` 실행

Target OMP는 source OMP가 종료되기 전에 시작되지 않는다.

### Orca → standalone OMP

1. Orca 안의 OMP에서 세션 선택
2. `S`
3. 표시된 명령을 외부 terminal에 복사
4. Source OMP 종료 승인
5. 외부 terminal에서 명령 실행

```bash
omp-workspace-handoff --mode standalone --request <request-path>
```

Helper가 source 종료와 durable leaf를 검증한 뒤 standalone `omp --resume <full-id>`로 교체된다.

### 실패한 handoff 복구

실패 결과는 protected workspace state에 남고 다음 `/workspace` scan에서 Recovery로 표시된다.

| 키 | 동작 |
|---|---|
| `[` / `]` | 여러 recovery result 순환 |
| `C` | 선택 recovery의 정확한 `omp --resume <full-id>` command를 editor에 넣기 |
| `P` | 선택 recovery result의 정확한 path를 editor에 넣기 |

화면 폭이 좁아 warning text가 줄어들어도 `C`와 `P`는 원본 값을 byte-for-byte 유지한다.

## 상태 저장 위치

기본:

```text
~/.omp/agent/workspace/
```

우선순위:

1. `OMP_WORKSPACE_STATE_DIR`
2. `PI_CODING_AGENT_DIR/workspace`
3. 현재 OMP session directory에서 검증한 `<agent-dir>/workspace`

저장 항목:

- Adoption final/pending records
- Input lease files
- Handoff request/result records

Directory는 `0700`, file은 `0600`으로 관리한다. Symlink, 다른 owner, 알 수 없는 schema는 자동 초기화하지 않고 fail-closed한다.

Imported transcript 자체에는 원래 session에 있던 secret이 포함될 수 있다. OMP session directory를 민감 데이터로 취급해야 한다.

## 업데이트

```bash
cd /absolute/path/to/omp-extention
git pull
bun install
omp plugin link . --json
bun link
bun run check
```

OMP를 재시작하면 변경된 extension source를 다시 읽는다.

## 제거

1. OMP plugin link 제거

```bash
omp plugin uninstall @sundonghwan/omp-workspace --json
```

2. 수동 config 연결을 사용했다면 `~/.omp/agent/config.yml` 또는 profile config에서 extension 경로 제거
3. Handoff helper link 해제

```bash
cd /absolute/path/to/omp-extention
bun unlink
```

4. 실행 중인 OMP/Orca terminal이 없는 것을 확인한 뒤 저장소 제거

기존 OMP session과 채택된 OMP session은 자동 삭제되지 않는다.

## 문제 해결

### `Missing OMP ... capability`

OMP 버전을 확인한다.

```bash
omp --version
```

지원 범위는 `>=17.4.0 <18`이다.

### `omp-workspace-handoff: command not found`

저장소 root에서 다시 등록한다.

```bash
bun link
which omp-workspace-handoff
```

### Orca source warning

```bash
orca status --json
```

Orca가 꺼져 있으면 시작한 뒤 OMP에서 `/workspace`를 다시 연다. OMP native sessions와 Accounts 기능은 계속 사용할 수 있다.

### `source_active`

원래 Codex·Claude agent의 작업을 끝내고 terminal이 idle인지 확인한 뒤 다시 채택한다.

### `source_unreadable`

외부 transcript가 adapter store root 아래 regular file인지, symlink가 아닌지, 현재 사용자 소유인지 확인한다. Malformed interior JSONL record는 partial import하지 않는다.

### 세션이 `broken`으로 표시됨

Duplicate full session ID, 삭제된 adopted target, 손상된 pending/final record를 자동으로 추측 복구하지 않는다. Recovery result의 `C`/`P` 기능으로 exact resume command와 result path를 확인한 뒤 원본 파일을 보존한 상태에서 진단한다.
