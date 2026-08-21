import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { createForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-import";
import { ClaudeAdapter } from "./adapters/claude";
import { CodexAdapter } from "./adapters/codex";
import { AdapterRegistry } from "./adapters/registry";
import { AdoptionStore } from "./adoption/adoption-store";
import { adoptSession } from "./adoption/transaction";
import {
  registerAccountCommand,
  registerAccountLifecycle,
} from "./commands/account";
import {
  createSessionsAdoptHandler,
  registerSessionsCommand,
} from "./commands/sessions";
import {
  CapabilityRegistry,
  probeStaticCapabilities,
  type StaticCapabilitySurface,
} from "./runtime/capabilities";
import { OrcaClient } from "./orca/client";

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
        session.sessionPath === undefined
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
            path: session.sessionPath,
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

const extension: ExtensionFactory = (pi) => {
  capabilityRegistry.recordStatic(probeStaticCapabilities(staticSurface(pi)));
  registerSessionsCommand(pi, capabilityRegistry, undefined, {
    adopt: sessionsAdoptHandler,
  });
  registerAccountCommand(pi, capabilityRegistry);
  registerAccountLifecycle(pi, capabilityRegistry);
};

export default extension;
