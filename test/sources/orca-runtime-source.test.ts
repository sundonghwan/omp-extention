import { describe, expect, test } from "bun:test";
import { OrcaClient, OrcaClientError, type OrcaRunner } from "../../src/orca/client";
import { CapabilityRegistry } from "../../src/runtime/capabilities";
import { OrcaRuntimeSource } from "../../src/sources/orca-runtime-source";

const fixture = async (name: string): Promise<unknown> =>
  Bun.file(new URL(`../fixtures/orca/${name}`, import.meta.url)).json();

async function fixtureClient(): Promise<{ client: OrcaClient; calls: string[] }> {
  const responses: Record<string, unknown> = {
    status: await fixture("status.json"),
    "worktree ps": await fixture("worktree-ps.json"),
    "terminal list": await fixture("terminal-list.json"),
  };
  const calls: string[] = [];
  const runner: OrcaRunner = async args => {
    const command = args.slice(0, -1).join(" ");
    calls.push(command);
    return {
      exitCode: 0,
      stdout: JSON.stringify(responses[command]),
      stderr: "SECRET STDERR MUST NOT ESCAPE",
    };
  };
  return { client: new OrcaClient(runner), calls };
}

const forbiddenKeys: Record<string, true> = {
  prompt: true,
  lastMessage: true,
  lastAssistantMessage: true,
  preview: true,
  stdout: true,
  stderr: true,
};

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      keys.push(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

describe("OrcaRuntimeSource", () => {
  test("projects agents with exact worktree and pane-key terminal attachment only", async () => {
    const { client } = await fixtureClient();
    const registry = new CapabilityRegistry();
    const rows = await new OrcaRuntimeSource(client, registry).list();

    const exact = rows.find(row => row.key === "orca-runtime:repo-1::/work/project:tab-exact:leaf-exact");
    const samePaneOtherWorktree = rows.find(
      row => row.key === "orca-runtime:repo-2::/work/other:tab-exact:leaf-exact",
    );
    const nearMatch = rows.find(
      row => row.key === "orca-runtime:repo-1::/work/project:tab-working:leaf-working",
    );

    expect(exact?.orca).toEqual({
      worktreeId: "repo-1::/work/project",
      worktreePath: "/work/project",
      terminalHandle: "term-exact",
      live: true,
    });
    expect(samePaneOtherWorktree?.orca).toEqual({
      worktreeId: "repo-2::/work/other",
      worktreePath: "/work/other",
      live: false,
    });
    expect(nearMatch?.orca).toEqual({
      worktreeId: "repo-1::/work/project",
      worktreePath: "/work/project",
      live: false,
    });
  });

  test("normalizes interrupted precedence and live-idle lifecycle", async () => {
    const { client } = await fixtureClient();
    const rows = await new OrcaRuntimeSource(client, new CapabilityRegistry()).list();

    expect(
      rows.find(row => row.key.endsWith(":tab-exact:leaf-exact"))?.lifecycle,
    ).toBe("interrupted");
    expect(rows.find(row => row.key.endsWith(":tab-idle:leaf-idle"))?.lifecycle).toBe("idle");
    expect(
      rows.find(row => row.key.endsWith(":tab-working:leaf-working"))?.lifecycle,
    ).toBe("working");
  });

  test("disables live actions when multiple terminals match one pane", async () => {
    const { client } = await fixtureClient();
    const rows = await new OrcaRuntimeSource(client, new CapabilityRegistry()).list();
    const duplicate = rows.find(row => row.key.endsWith(":tab-duplicate:leaf-duplicate"));

    expect(duplicate?.orca).toEqual({
      worktreeId: "repo-1::/work/project",
      worktreePath: "/work/project",
      live: false,
    });
    expect(duplicate?.lifecycle).toBe("idle");
  });

  test("emits ephemeral native-id-missing rows, including unmatched live terminals", async () => {
    const { client } = await fixtureClient();
    const rows = await new OrcaRuntimeSource(client, new CapabilityRegistry()).list();

    expect(rows).toHaveLength(6);
    expect(rows.every(row => row.key.startsWith("orca-runtime:"))).toBe(true);
    expect(rows.every(row => row.nativeSessionId === undefined)).toBe(true);
    expect(
      rows.every(
        row =>
          row.adoption.state === "unsupported" && row.adoption.code === "native_id_missing",
      ),
    ).toBe(true);

    const unmatchedTerminal = rows.find(row => row.key.endsWith(":tab-working:leaf-other"));
    expect(unmatchedTerminal).toMatchObject({
      catalogSource: "orca",
      sessionFormat: "orca-terminal",
      ownerAgent: "orca",
      cwd: "/work/project",
      lifecycle: "idle",
      orca: {
        worktreeId: "repo-1::/work/project",
        worktreePath: "/work/project",
        terminalHandle: "term-near-match",
        live: true,
      },
    });
  });

  test("drops all raw sensitive fields from returned rows", async () => {
    const { client } = await fixtureClient();
    const rows = await new OrcaRuntimeSource(client, new CapabilityRegistry()).list();
    const serialized = JSON.stringify(rows);

    expect(serialized).not.toContain("SECRET");
    expect(collectKeys(rows).filter(key => forbiddenKeys[key])).toEqual([]);
  });

  test("runs and records the complete read-only probe without invoking actions", async () => {
    const { client, calls } = await fixtureClient();
    const registry = new CapabilityRegistry();

    await new OrcaRuntimeSource(client, registry).list();

    expect(calls.sort()).toEqual(["status", "terminal list", "worktree ps"]);
    expect(registry.require("orca")).toEqual({ available: true });
  });

  test("records a redacted failed probe and rethrows a typed client error", async () => {
    const client = new OrcaClient(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, result: { prompt: "SECRET PROMPT" } }),
      stderr: "SECRET STDERR",
    }));
    const registry = new CapabilityRegistry();
    const source = new OrcaRuntimeSource(client, registry);

    await expect(source.list()).rejects.toBeInstanceOf(OrcaClientError);
    expect(registry.require("orca")).toEqual({
      available: false,
      reason: "Orca read-only probe failed",
    });
    expect(JSON.stringify(registry.snapshot())).not.toContain("SECRET");
  });

  test("marks a schema-valid but unreachable runtime unavailable and returns no rows", async () => {
    const { client } = await fixtureClient();
    const registry = new CapabilityRegistry();
    const source = new OrcaRuntimeSource(
      {
        status: async () => ({ runtime: { reachable: false } }),
        worktreePs: () => client.worktreePs(),
        listTerminals: () => client.listTerminals(),
      },
      registry,
    );

    expect(await source.list()).toEqual([]);
    expect(registry.require("orca")).toEqual({
      available: false,
      reason: "Orca runtime is unreachable",
    });
  });
});
