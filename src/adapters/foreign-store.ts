import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent";
import type {
  ForeignSessionInfo,
  ForeignSessionSource,
  ForeignSessionStore,
} from "@oh-my-pi/pi-coding-agent/session/foreign-session-store";
import {
  ForeignSourceChangedError,
  fingerprintsEqual,
  type ExternalSession,
  type ExternalSessionRef,
  type ForeignSessionAdapter,
  type SourceFingerprint,
} from "./types";

export const MAX_FOREIGN_SESSION_BYTES = 1024 ** 3;

export interface ForeignStoreAdapterOptions {
  readonly root: string;
  readonly store: ForeignSessionStore;
  readonly maxBytes?: number;
  readonly getUid?: () => number | undefined;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

function foreignInfo(source: ForeignSessionSource, ref: ExternalSessionRef): ForeignSessionInfo {
  if (ref.sessionFormat !== source) {
    throw new Error(`Cannot load ${ref.sessionFormat} with the ${source} adapter`);
  }
  return {
    source,
    id: ref.nativeSessionId,
    path: ref.path,
    cwd: ref.cwd,
    ...(ref.title === undefined ? {} : { title: ref.title }),
    created: new Date(ref.createdAt ?? 0),
    modified: new Date(ref.updatedAt ?? ref.createdAt ?? 0),
    ...(ref.messageCount === undefined ? {} : { messageCount: ref.messageCount }),
    ...(ref.firstMessage === undefined ? {} : { firstMessage: ref.firstMessage }),
  };
}

function externalSession(info: ForeignSessionInfo): ExternalSession {
  return {
    sessionFormat: info.source,
    nativeSessionId: info.id,
    path: info.path,
    cwd: info.cwd,
    ...(info.title === undefined ? {} : { title: info.title }),
    createdAt: info.created.getTime(),
    updatedAt: info.modified.getTime(),
    ...(info.messageCount === undefined ? {} : { messageCount: info.messageCount }),
    ...(info.firstMessage === undefined ? {} : { firstMessage: info.firstMessage }),
  };
}

function validateJsonRecord(record: string, line: number, complete: boolean): void {
  let value: unknown;
  try {
    value = JSON.parse(record);
  } catch (error) {
    if (!complete) return;
    throw new Error(`Foreign session has a malformed complete JSONL record at line ${line}`, {
      cause: error,
    });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Foreign session JSONL record at line ${line} is not an object`);
  }
}

async function validateForeignJsonl(canonicalPath: string): Promise<void> {
  const handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const decoder = new TextDecoder();
  const fragments: string[] = [];
  let line = 1;

  const consume = (text: string): void => {
    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      if (newline < 0) {
        if (start < text.length) fragments.push(text.slice(start));
        return;
      }
      fragments.push(text.slice(start, newline));
      validateJsonRecord(fragments.join(""), line, true);
      fragments.length = 0;
      line += 1;
      start = newline + 1;
    }
  };

  try {
    const stream = handle.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      consume(decoder.decode(chunk as Uint8Array, { stream: true }));
    }
    consume(decoder.decode());
    if (fragments.length > 0) {
      validateJsonRecord(fragments.join(""), line, false);
    }
  } finally {
    await handle.close();
  }
}

export class ForeignStoreAdapter implements ForeignSessionAdapter {
  readonly version = 1;
  readonly #root: string;
  readonly #store: ForeignSessionStore;
  readonly #maxBytes: number;
  readonly #getUid: () => number | undefined;

  constructor(
    readonly id: ForeignSessionSource,
    readonly sessionFormat: ForeignSessionSource,
    options: ForeignStoreAdapterOptions,
  ) {
    if (options.store.source !== sessionFormat) {
      throw new Error(`Foreign store ${options.store.source} does not match ${sessionFormat}`);
    }
    this.#root = resolve(options.root);
    this.#store = options.store;
    this.#maxBytes = options.maxBytes ?? MAX_FOREIGN_SESSION_BYTES;
    this.#getUid = options.getUid ?? (() => process.getuid?.());
  }

  async discover(signal?: AbortSignal): Promise<ExternalSession[]> {
    throwIfAborted(signal);
    const sessions = await this.#store.list();
    throwIfAborted(signal);
    return sessions.map(externalSession);
  }

  async load(ref: ExternalSessionRef, signal?: AbortSignal): Promise<SessionManager> {
    throwIfAborted(signal);
    const before = await this.fingerprint(ref);
    const canonicalRef: ExternalSessionRef = { ...ref, path: before.realpath };
    throwIfAborted(signal);
    await validateForeignJsonl(canonicalRef.path);
    throwIfAborted(signal);
    const manager = await this.#store.load(foreignInfo(this.sessionFormat, canonicalRef));
    throwIfAborted(signal);
    const after = await this.fingerprint(canonicalRef);
    if (!fingerprintsEqual(before, after)) {
      throw new ForeignSourceChangedError();
    }
    return manager;
  }

  async fingerprint(ref: ExternalSessionRef): Promise<SourceFingerprint> {
    if (ref.sessionFormat !== this.sessionFormat) {
      throw new Error(`Cannot fingerprint ${ref.sessionFormat} with the ${this.sessionFormat} adapter`);
    }

    const uid = this.#getUid();
    if (uid === undefined) throw new Error("Current source file owner cannot be determined");

    let canonicalRoot: string;
    let pathMetadata;
    let canonicalPath: string;
    try {
      [canonicalRoot, pathMetadata, canonicalPath] = await Promise.all([
        realpath(this.#root),
        lstat(ref.path),
        realpath(ref.path),
      ]);
    } catch (error) {
      throw new Error("Foreign session source cannot be inspected", { cause: error });
    }

    if (pathMetadata.isSymbolicLink() || !pathMetadata.isFile()) {
      throw new Error("Foreign session source must be a regular file, not a symlink");
    }
    const relativePath = relative(canonicalRoot, canonicalPath);
    if (relativePath === "" || relativePath === ".") {
      throw new Error("Foreign session source must be a file below the canonical store root");
    }
    if (relativePath === ".." || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(relativePath)) {
      throw new Error("Foreign session source escapes the canonical store root");
    }

    let canonicalMetadata;
    try {
      canonicalMetadata = await lstat(canonicalPath);
    } catch (error) {
      throw new Error("Canonical foreign session source cannot be inspected", { cause: error });
    }

    let handle;
    try {
      handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = await handle.stat();
      if (!opened.isFile() || canonicalMetadata.isSymbolicLink() || !canonicalMetadata.isFile()) {
        throw new Error("Foreign session source must be a regular file");
      }
      if (opened.uid !== uid) throw new Error("Foreign session source owner mismatch");
      if (opened.dev !== canonicalMetadata.dev || opened.ino !== canonicalMetadata.ino) {
        throw new Error("Canonical foreign session source changed while it was opened");
      }
      if (opened.size > this.#maxBytes) {
        throw new Error("Foreign session source exceeds the one GiB size limit");
      }
      return {
        realpath: canonicalPath,
        device: String(opened.dev),
        inode: String(opened.ino),
        size: opened.size,
        mtimeMs: opened.mtimeMs,
      };
    } finally {
      await handle?.close();
    }
  }
}
