import type { SessionManager } from "@oh-my-pi/pi-coding-agent";

export interface SourceFingerprint {
  readonly realpath: string;
  readonly device: string;
  readonly inode: string;
  readonly size: number;
  readonly mtimeMs: number;
}

export class ForeignSourceChangedError extends Error {
  constructor(options?: ErrorOptions) {
    super("Foreign session source changed while loading", options);
    this.name = "ForeignSourceChangedError";
  }
}

export interface ExternalSessionRef {
  readonly sessionFormat: string;
  readonly nativeSessionId: string;
  readonly path: string;
  readonly cwd: string;
  readonly title?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly messageCount?: number;
  readonly firstMessage?: string;
}

export type ExternalSession = ExternalSessionRef;

export interface ForeignSessionAdapter {
  readonly id: string;
  readonly sessionFormat: string;
  readonly version: number;
  discover(signal?: AbortSignal): Promise<ExternalSession[]>;
  load(ref: ExternalSessionRef, signal?: AbortSignal): Promise<SessionManager>;
  fingerprint(ref: ExternalSessionRef): Promise<SourceFingerprint>;
}

export function fingerprintsEqual(
  left: SourceFingerprint,
  right: SourceFingerprint,
): boolean {
  return (
    left.realpath === right.realpath &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs
  );
}
