import { describe, expect, test } from "bun:test";
import type { AccountSummary } from "../../src/accounts/safe-account-service";
import {
  type AccountsAction,
  AccountsView,
} from "../../src/ui/accounts-view";

const accounts: AccountSummary[] = [
  {
    accountRef: "pin-v1:preferred",
    label: "preferred@example.com",
    scopeLabel: "Primary workspace",
    serving: false,
  },
  {
    accountRef: "pin-v1:serving",
    label: "serving@example.com",
    serving: true,
  },
];

describe("AccountsView", () => {
  test("renders Preferred separately from the actual serving account", () => {
    const view = new AccountsView(
      {
        provider: "openai-codex",
        origin: "oauth",
        selectable: true,
        accounts,
        preference: {
          provider: "openai-codex",
          mode: "preferred",
          accountRef: "pin-v1:preferred",
        },
      },
      () => undefined,
    );

    const output = view.render(100).join("\n");
    expect(output).toContain("preferred@example.com · Primary workspace [preferred]");
    expect(output).toContain("serving@example.com [serving]");
    expect(output).not.toContain("preferred@example.com · Primary workspace [serving]");
  });

  test("selects Auto and an account with keyboard navigation", () => {
    const actions: AccountsAction[] = [];
    const view = new AccountsView(
      {
        provider: "anthropic",
        origin: "oauth",
        selectable: true,
        accounts,
        preference: { provider: "anthropic", mode: "auto" },
      },
      action => actions.push(action),
    );

    view.handleInput("\n");
    view.handleInput("\x1b[B");
    view.handleInput("\n");

    expect(actions).toEqual([
      { type: "auto" },
      { type: "preferred", accountRef: "pin-v1:preferred" },
    ]);
  });

  test("shows runtime/config overrides as inactive and blocks selection", () => {
    const actions: AccountsAction[] = [];
    const view = new AccountsView(
      {
        provider: "anthropic",
        origin: "config",
        selectable: false,
        accounts,
        preference: undefined,
      },
      action => actions.push(action),
    );

    expect(view.render(100).join("\n")).toContain("Selection inactive (credential origin: config)");
    view.handleInput("\n");
    view.handleInput("\x1b[B");
    view.handleInput("\n");
    view.handleInput("\x1b");
    expect(actions).toEqual([{ type: "cancel" }]);
  });
});
