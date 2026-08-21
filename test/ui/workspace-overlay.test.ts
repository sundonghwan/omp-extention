import { describe, expect, test } from "bun:test";
import type { AccountSummary } from "../../src/accounts/safe-account-service";
import type { WorkspaceSession } from "../../src/catalog/types";
import {
  type WorkspaceOverlayAction,
  WorkspaceOverlay,
} from "../../src/ui/workspace-overlay";

const session: WorkspaceSession = {
  key: "omp:session-1",
  catalogSource: "omp",
  sessionFormat: "omp",
  ownerAgent: "omp",
  nativeSessionId: "session-1",
  ompSessionId: "session-1",
  sessionPath: "/omp/session-1.jsonl",
  title: "Runtime session",
  cwd: "/work/runtime",
  lifecycle: "complete",
  adoption: { state: "native" },
};

const account: AccountSummary = {
  accountRef: "row-v1:31",
  label: "one@example.com",
  serving: true,
};

function overlay(
  actions: WorkspaceOverlayAction[],
  initialTab: "sessions" | "accounts" = "sessions",
): WorkspaceOverlay {
  return new WorkspaceOverlay({
    sessions: [session],
    accounts: {
      provider: "openai-codex",
      origin: "oauth",
      selectable: true,
      accounts: [account],
      preference: { provider: "openai-codex", mode: "auto" },
    },
    initialTab,
    onAction: action => actions.push(action),
  });
}

describe("WorkspaceOverlay", () => {
  test("uses the requested initial tab and switches tabs with Tab", () => {
    const view = overlay([], "accounts");

    expect(view.activeTab).toBe("accounts");
    expect(view.render(100).join("\n")).toContain("Accounts · openai-codex");

    view.handleInput("\t");

    expect(view.activeTab).toBe("sessions");
    expect(view.render(100).join("\n")).toContain("Runtime session");
  });

  test("switches tabs for normalized Kitty Tab and Shift-Tab sequences", () => {
    const view = overlay([]);

    view.handleInput("\x1b[9u");
    expect(view.activeTab).toBe("accounts");

    view.handleInput("\x1b[9;2u");
    expect(view.activeTab).toBe("sessions");
  });

  test("keeps Sessions search state isolated while visiting Accounts", () => {
    const view = overlay([]);
    for (const character of "runtime") view.handleInput(character);
    expect(view.render(100).join("\n")).toContain("Search: runtime");

    view.handleInput("\t");
    expect(view.render(100).join("\n")).not.toContain("Search: runtime");

    view.handleInput("\t");
    expect(view.render(100).join("\n")).toContain("Search: runtime");
  });

  test("Escape cancels the whole overlay from either tab", () => {
    const actions: WorkspaceOverlayAction[] = [];
    const view = overlay(actions, "accounts");

    view.handleInput("\x1b");

    expect(actions).toEqual([{ type: "cancel" }]);
  });

  test("shows unsupported reason codes and does not dispatch O without a unique handle", () => {
    const actions: WorkspaceOverlayAction[] = [];
    const unsupported: WorkspaceSession = {
      ...session,
      key: "orca-runtime:worktree:pane",
      catalogSource: "orca",
      sessionFormat: "unknown-agent",
      ownerAgent: "unknown-agent",
      adoption: {
        state: "unsupported",
        code: "native_id_missing",
        reason: "No stable native transcript ID",
      },
      orca: {
        worktreeId: "worktree",
        worktreePath: "/work/runtime",
        live: false,
      },
    };
    const view = new WorkspaceOverlay({
      sessions: [unsupported],
      accounts: {
        provider: "unavailable",
        origin: undefined,
        selectable: false,
        accounts: [],
        preference: undefined,
      },
      onAction: action => actions.push(action),
    });

    expect(view.render(120).join("\n")).toContain("native_id_missing");
    view.handleInput("O");

    expect(actions).toEqual([]);
  });

  test("keeps every recovery command and result path byte-exact behind narrow-width actions", () => {
    const actions: WorkspaceOverlayAction[] = [];
    const firstCommand = "omp --resume 0198cf0e-9d66-7000-8000-000000000001";
    const firstPath =
      "/very/long/state/directory/handoffs/11111111-1111-4111-8111-111111111111.request.json.result";
    const secondCommand = "omp --resume 0198cf0e-9d66-7000-8000-000000000002";
    const secondPath =
      "/very/long/state/directory/handoffs/22222222-2222-4222-8222-222222222222.request.json.result";
    const view = new WorkspaceOverlay({
      sessions: [session],
      accounts: {
        provider: "unavailable",
        origin: undefined,
        selectable: false,
        accounts: [],
        preference: undefined,
      },
      warnings: [
        {
          source: "handoff:first",
          reason: "Handoff target_not_ready",
          recoveryCommand: firstCommand,
          resultPath: firstPath,
        },
        {
          source: "handoff:second",
          reason: "Handoff target_start_failed",
          recoveryCommand: secondCommand,
          resultPath: secondPath,
        },
        ...Array.from({ length: 30 }, (_, index) => ({
          source: `source:${index}`,
          reason: "Source scan failed",
        })),
      ] as never,
      onAction: action => actions.push(action),
    });

    const rendered = view.render(24);
    expect(rendered).toContain("Recovery 1/2 · [ / ]");
    expect(rendered).toContain("C: command  P: path");
    expect(rendered.join("\n")).not.toContain(firstCommand);
    expect(rendered.join("\n")).not.toContain(firstPath);

    view.handleInput("C");
    view.handleInput("P");
    view.handleInput("]");
    view.handleInput("C");
    view.handleInput("P");

    expect(actions).toEqual([
      { type: "recovery", kind: "command", value: firstCommand },
      { type: "recovery", kind: "resultPath", value: firstPath },
      { type: "recovery", kind: "command", value: secondCommand },
      { type: "recovery", kind: "resultPath", value: secondPath },
    ]);
  });

});
