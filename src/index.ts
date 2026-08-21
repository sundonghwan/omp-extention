import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { createForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-import";
import { registerSessionsCommand } from "./commands/sessions";
import {
  CapabilityRegistry,
  probeStaticCapabilities,
  type StaticCapabilitySurface,
} from "./runtime/capabilities";

export const capabilityRegistry = new CapabilityRegistry();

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
  registerSessionsCommand(pi, capabilityRegistry);
};

export default extension;
