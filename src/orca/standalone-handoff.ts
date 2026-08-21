import {
  defaultDurableSessionDependencies,
  defaultSourceQuiescenceDependencies,
  type DurableSessionDependencies,
  type HandoffPreparationDependencies,
  type HandoffPreparationInput,
  type HandoffPreparedRequest,
  type HandoffRequestV1,
  type HandoffResultV1,
  prepareHandoffRequest,
  redactedHandoffResult,
  type SourceQuiescenceDependencies,
  validateDurableSession,
  waitForSourceQuiescence,
} from "./handoff";

export interface PreparedStandaloneHandoff extends HandoffPreparedRequest {
  readonly command: string;
}

export interface StandaloneHandoffExecutionDependencies
  extends SourceQuiescenceDependencies,
    DurableSessionDependencies {
  execOmp: (fullSessionId: string) => Promise<number> | never;
}

export type BeforeStandaloneExec = () => Promise<void>;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export async function prepareStandaloneHandoff(
  input: HandoffPreparationInput,
  dependencies: HandoffPreparationDependencies = {},
): Promise<PreparedStandaloneHandoff> {
  const prepared = await prepareHandoffRequest(input, dependencies);
  return {
    ...prepared,
    command: `omp-workspace-handoff --mode standalone --request ${shellQuote(prepared.requestPath)}`,
  };
}

export async function executeStandaloneHandoff(
  request: HandoffRequestV1,
  dependencies: StandaloneHandoffExecutionDependencies = defaultStandaloneDependencies(),
  beforeExec: BeforeStandaloneExec = async () => undefined,
): Promise<HandoffResultV1> {
  const quiescence = await waitForSourceQuiescence(request, dependencies);
  if (quiescence !== "ready") {
    return redactedHandoffResult(request, false, quiescence, dependencies.now());
  }
  if (!(await validateDurableSession(request, dependencies))) {
    return redactedHandoffResult(
      request,
      false,
      "session_mismatch",
      dependencies.now(),
    );
  }

  try {
    await beforeExec();
    const exitCode = await dependencies.execOmp(request.sessionId);
    return redactedHandoffResult(
      request,
      exitCode === 0,
      exitCode === 0 ? "complete" : "target_start_failed",
      dependencies.now(),
    );
  } catch {
    return redactedHandoffResult(
      request,
      false,
      "target_start_failed",
      dependencies.now(),
    );
  }
}

function defaultStandaloneDependencies(): StandaloneHandoffExecutionDependencies {
  const source = defaultSourceQuiescenceDependencies();
  const durable = defaultDurableSessionDependencies();
  return {
    ...source,
    ...durable,
    execOmp: fullSessionId => {
      const executable = Bun.which("omp");
      const execve = (
        process as typeof process & {
          execve?: (
            file: string,
            args: readonly string[],
            env: Readonly<Record<string, string>>,
          ) => never;
        }
      ).execve;
      if (executable === null || execve === undefined) {
        throw new Error("standalone OMP executable is unavailable");
      }
      const environment = Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      );
      return execve(executable, [executable, "--resume", fullSessionId], environment);
    },
  };
}
