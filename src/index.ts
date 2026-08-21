import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { createForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-import";
import { ClaudeAdapter } from "./adapters/claude";
import { CodexAdapter } from "./adapters/codex";
import { AdapterRegistry } from "./adapters/registry";
import { AdoptionStore } from "./adoption/adoption-store";
import { adoptSession } from "./adoption/transaction";
import {
  resolveStateDir,
  type StateDirEnvironment,
} from "./adoption/state-dir";
import {
  registerAccountCommand,
  registerAccountLifecycle,
} from "./commands/account";
import {
  createSessionsAdoptHandler,
  createSessionsOrcaHandoffHandler,
  createSessionsStandaloneHandoffHandler,
  registerSessionsCommand,
} from "./commands/sessions";
import {
  createOpenWorkspace,
  registerWorkspaceCommand,
  type WorkspaceCatalogScanner,
} from "./commands/workspace";
import {
  CapabilityRegistry,
  probeStaticCapabilities,
  type StaticCapabilitySurface,
} from "./runtime/capabilities";
import { OrcaClient } from "./orca/client";
import {
  InputLeaseController,
  type InputLeaseManagedTimers,
} from "./lease/input-lease";
import { WorkspaceCatalogService } from "./catalog/workspace-catalog";
import type { WorkspaceSession } from "./catalog/types";
import {
  handoffResultPath,
  listHandoffResultWarnings,
  prepareOrcaHandoff,
  type HandoffInputLease,
  type HandoffPreparationInput,
  type HandoffSessionManager,
} from "./orca/handoff";
import { prepareStandaloneHandoff } from "./orca/standalone-handoff";
import { OrcaRuntimeSource } from "./sources/orca-runtime-source";
import { OmpSessionSource } from "./sources/omp-session-source";

export const capabilityRegistry = new CapabilityRegistry();
export const foreignAdapterRegistry = new AdapterRegistry([
  new CodexAdapter(),
  new ClaudeAdapter(),
]);

const orcaClient = new OrcaClient();
const sessionsAdoptHandler = createSessionsAdoptHandler({
  orca: orcaClient,
  service: {
    async adopt(session, stateDir) {
      if (
        session.adoption.state !== "importable" ||
        session.nativeSessionId === undefined ||
        session.sourcePath === undefined
      ) {
        throw new Error("Selected session is not a validated foreign source");
      }
      return adoptSession(
        {
          adapterId: session.adoption.adapterId,
          lifecycle: session.lifecycle,
          ref: {
            sessionFormat: session.sessionFormat,
            nativeSessionId: session.nativeSessionId,
            path: session.sourcePath,
            cwd: session.cwd,
            title: session.title,
            ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
            ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
          },
        },
        {
          registry: foreignAdapterRegistry,
          store: new AdoptionStore(stateDir),
        },
      );
    },
  },
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function staticSurface(pi: ExtensionAPI): StaticCapabilitySurface {
  const exported = pi.pi as unknown as Record<string, unknown>;
  const sessionManagerConstructor = asRecord(exported.SessionManager);

  return {
    sessionManagerConstructor,
    sessionManagerPrototype: asRecord(sessionManagerConstructor?.prototype),
    createForeignSessionStore,
    credentialPinHash,
  };
}
export interface InputLeaseLifecycleOptions {
  readonly env?: StateDirEnvironment;
}
export type InputLeaseLifecycleBinding = HandoffInputLease;

function inputLeaseEnvironment(): StateDirEnvironment {
  const explicit = process.env.OMP_WORKSPACE_STATE_DIR;
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  return {
    ...(explicit === undefined ? {} : { OMP_WORKSPACE_STATE_DIR: explicit }),
    ...(agentDir === undefined ? {} : { PI_CODING_AGENT_DIR: agentDir }),
  };
}

function managedInputLeaseTimers(ctx: ExtensionContext): InputLeaseManagedTimers {
  return {
    setInterval: (callback, intervalMs) => ctx.setInterval(callback, intervalMs),
    clearTimer: (timer) =>
      ctx.clearTimer(timer as Parameters<ExtensionContext["clearTimer"]>[0]),
  };
}


export function registerInputLeaseLifecycle(
  pi: ExtensionAPI,
  options: InputLeaseLifecycleOptions = {},
): InputLeaseLifecycleBinding {
  let controller: InputLeaseController | undefined;
  let currentSessionId: string | undefined;

  pi.on("session_start", async (_event, ctx) => {
    await controller?.shutdown();
    if (ctx.mode !== "tui") {
      controller = undefined;
      currentSessionId = undefined;
      return;
    }

    const stateDir = await resolveStateDir({
      env: options.env ?? inputLeaseEnvironment(),
      sessionDir: ctx.sessionManager.getSessionDir(),
    });
    if (!stateDir.available) {
      controller = undefined;
      currentSessionId = ctx.sessionManager.getSessionId();
      return;
    }

    controller = new InputLeaseController({
      stateDir: stateDir.path,
      timers: managedInputLeaseTimers(ctx),
    });
    currentSessionId = ctx.sessionManager.getSessionId();
    await controller.start(currentSessionId);
  });

  pi.on("session_switch", async (_event, ctx) => {
    const nextSessionId = ctx.sessionManager.getSessionId();
    if (controller && currentSessionId !== undefined) {
      await controller.switch(currentSessionId, nextSessionId);
    }
    currentSessionId = nextSessionId;
  });

  pi.on("session_shutdown", async () => {
    const active = controller;
    controller = undefined;
    currentSessionId = undefined;
    await active?.shutdown();
  });

  pi.on("input", async (event, ctx) => {
    if (
      event.source !== "interactive" ||
      /^\/resume(?:[\s:]|$)/.test(event.text.trim())
    ) {
      return;
    }
    return controller?.beforeInput(ctx.sessionManager.getSessionId());
  });
  return {
    getLeasePath(sessionId) {
      if (controller === undefined) {
        throw new Error("Input lease is unavailable for handoff");
      }
      return controller.getLeasePath(sessionId);
    },
  };
}

async function workspaceCatalog(ctx: ExtensionCommandContext): Promise<WorkspaceCatalogScanner> {
  const stateDir = await resolveStateDir({
    env: inputLeaseEnvironment(),
    sessionDir: ctx.sessionManager.getSessionDir(),
  });
  const service = new WorkspaceCatalogService({
    ompSource: new OmpSessionSource(),
    orcaSource: new OrcaRuntimeSource(orcaClient, capabilityRegistry),
    adapters: foreignAdapterRegistry,
    ...(stateDir.available
      ? {
          adoptionStore: new AdoptionStore(stateDir.path),
          handoffResults: {
            list: () => listHandoffResultWarnings(stateDir.path),
          },
        }
      : {}),
  });
  if (stateDir.available) return service;
  return {
    async scan(signal) {
      const result = await service.scan(signal);
      return {
        sessions: result.sessions,
        warnings: [
          ...result.warnings,
          { source: "state", reason: stateDir.reason },
        ],
      };
    },
  };
}

async function selectedHandoffInput(
  session: WorkspaceSession,
  ctx: ExtensionCommandContext,
  inputLease: HandoffInputLease,
): Promise<HandoffPreparationInput> {
  const selectedId = session.ompSessionId;
  if (selectedId === undefined || selectedId.trim().length === 0) {
    throw new Error("Selected row has no exact OMP session ID");
  }
  if (ctx.sessionManager.getSessionId() !== selectedId) {
    const path = session.sessionPath;
    if (path === undefined || path.trim().length === 0) {
      throw new Error("Selected row has no exact OMP session path");
    }
    const switched = await ctx.switchSession(path);
    if (switched.cancelled || ctx.sessionManager.getSessionId() !== selectedId) {
      throw new Error("Selected OMP session could not be activated exactly");
    }
  }
  return {
    orca: orcaClient,
    inputLease,
    sessionManager: ctx.sessionManager as unknown as HandoffSessionManager,
  };
}

const extension: ExtensionFactory = (pi) => {
  capabilityRegistry.recordStatic(probeStaticCapabilities(staticSurface(pi)));
  registerAccountLifecycle(pi, capabilityRegistry);
  const inputLease = registerInputLeaseLifecycle(pi);
  const sessionHandlers = {
    adopt: sessionsAdoptHandler,
    orca: createSessionsOrcaHandoffHandler({
      async prepare(session, ctx) {
        const prepared = await prepareOrcaHandoff(
          await selectedHandoffInput(session, ctx, inputLease),
        );
        return {
          requestPath: prepared.requestPath,
          resultPath: handoffResultPath(prepared.requestPath),
          recoveryCommand: `omp --resume ${prepared.request.sessionId}`,
        };
      },
    }),
    standalone: createSessionsStandaloneHandoffHandler({
      async prepare(session, ctx) {
        return prepareStandaloneHandoff(await selectedHandoffInput(session, ctx, inputLease));
      },
    }),
  };
  const openWorkspace = createOpenWorkspace(pi, {
    capabilities: capabilityRegistry,
    catalog: workspaceCatalog,
    orca: orcaClient,
    sessionHandlers,
  });
  registerWorkspaceCommand(pi, openWorkspace);
  registerSessionsCommand(pi, openWorkspace);
  registerAccountCommand(pi, openWorkspace);
};

export default extension;
