import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-import";
import type { ForeignSessionStore } from "@oh-my-pi/pi-coding-agent/session/foreign-session-store";
import { ForeignStoreAdapter } from "./foreign-store";

export interface ClaudeAdapterOptions {
  readonly root?: string;
  readonly store?: ForeignSessionStore;
  readonly maxBytes?: number;
  readonly getUid?: () => number | undefined;
}

export class ClaudeAdapter extends ForeignStoreAdapter {
  constructor(options: ClaudeAdapterOptions = {}) {
    const configuredRoot = process.env.CLAUDE_CONFIG_DIR?.trim();
    super("claude", "claude", {
      root: resolve(options.root ?? configuredRoot ?? join(homedir(), ".claude")),
      store: options.store ?? createForeignSessionStore("claude"),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.getUid === undefined ? {} : { getUid: options.getUid }),
    });
  }
}
