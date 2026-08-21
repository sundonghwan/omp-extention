import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { makeSourceIdentity } from "../../src/adoption/source-key";

describe("makeSourceIdentity", () => {
  test("hashes the canonical format and native ID tuple", () => {
    const identity = makeSourceIdentity("codex", "abc");
    const expectedDigest = createHash("sha256")
      .update(JSON.stringify(["codex", "abc"]))
      .digest("hex");

    expect(identity).toEqual({
      digest: expectedDigest,
      sourceKey: `foreign-v1:${expectedDigest}`,
      sessionFormat: "codex",
      nativeSessionId: "abc",
    });
  });

  test("rejects blank identity components", () => {
    expect(() => makeSourceIdentity("", "abc")).toThrow("session format");
    expect(() => makeSourceIdentity("codex", "  ")).toThrow("native session ID");
  });
});
