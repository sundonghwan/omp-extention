import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-import";
import type { ForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-store";
import { ForeignStoreAdapter } from "./foreign-store";

export interface CodexAdapterOptions {
  readonly root?: string;
  readonly store?: ForeignSessionStore;
  readonly maxBytes?: number;
  readonly getUid?: () => number | undefined;
}

export class CodexAdapter extends ForeignStoreAdapter {
  constructor(options: CodexAdapterOptions = {}) {
    super("codex", "codex", {
      root: resolve(options.root ?? join(homedir(), ".codex")),
      store: options.store ?? createForeignSessionStore("codex"),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.getUid === undefined ? {} : { getUid: options.getUid }),
    });
  }
}
