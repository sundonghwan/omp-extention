import { createHash } from "node:crypto";

export interface SourceIdentity {
  readonly digest: string;
  readonly sourceKey: string;
  readonly sessionFormat: string;
  readonly nativeSessionId: string;
}

export function makeSourceIdentity(
  sessionFormat: string,
  nativeSessionId: string,
): SourceIdentity {
  if (sessionFormat.trim().length === 0) throw new Error("Foreign session format cannot be blank");
  if (nativeSessionId.trim().length === 0) {
    throw new Error("Foreign native session ID cannot be blank");
  }
  const digest = createHash("sha256")
    .update(JSON.stringify([sessionFormat, nativeSessionId]))
    .digest("hex");
  return {
    digest,
    sourceKey: `foreign-v1:${digest}`,
    sessionFormat,
    nativeSessionId,
  };
}
