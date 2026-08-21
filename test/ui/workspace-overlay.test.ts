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
});
