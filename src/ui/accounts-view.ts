import {
  type Component,
  matchesKey,
  truncateToWidth,
} from "@oh-my-pi/pi-tui";
import type { AccountPreference } from "../accounts/preference-state";
import type {
  AccountRef,
  AccountSummary,
} from "../accounts/safe-account-service";

const DEFAULT_TERMINAL_ROWS = 24;
const FIXED_RENDER_ROWS = 5;

export type AccountsAction =
  | { readonly type: "auto" }
  | { readonly type: "preferred"; readonly accountRef: AccountRef }
  | { readonly type: "cancel" };

export interface AccountsViewModel {
  readonly provider: string;
  readonly origin: string | undefined;
  readonly selectable: boolean;
  readonly accounts: readonly AccountSummary[];
  readonly preference: AccountPreference | undefined;
}

export interface AccountsViewOptions {
  readonly requestRender?: () => void;
  readonly getTerminalRows?: () => number;
}

export class AccountsView implements Component {
  readonly #model: AccountsViewModel;
  readonly #onAction: (action: AccountsAction) => void;
  readonly #requestRender: () => void;
  readonly #getTerminalRows: () => number;
  #selectedIndex = 0;
  #viewportStart = 0;

  constructor(
    model: AccountsViewModel,
    onAction: (action: AccountsAction) => void,
    options: AccountsViewOptions = {},
  ) {
    this.#model = model;
    this.#onAction = onAction;
    this.#requestRender = options.requestRender ?? (() => undefined);
    this.#getTerminalRows = options.getTerminalRows ?? (() => DEFAULT_TERMINAL_ROWS);
  }

  get selectedIndex(): number {
    return this.#selectedIndex;
  }

  #terminalRows(): number {
    const rows = Math.trunc(this.#getTerminalRows());
    return Number.isFinite(rows) ? Math.max(1, rows) : DEFAULT_TERMINAL_ROWS;
  }

  #visibleChoiceCount(terminalRows: number): number {
    return Math.max(1, terminalRows - FIXED_RENDER_ROWS);
  }

  #keepSelectionVisible(visibleCount: number): void {
    const choiceCount = this.#model.accounts.length + 1;
    const maxStart = Math.max(0, choiceCount - visibleCount);
    if (this.#selectedIndex < this.#viewportStart) {
      this.#viewportStart = this.#selectedIndex;
    } else if (this.#selectedIndex >= this.#viewportStart + visibleCount) {
      this.#viewportStart = this.#selectedIndex - visibleCount + 1;
    }
    this.#viewportStart = Math.max(0, Math.min(maxStart, this.#viewportStart));
  }

  #moveSelection(delta: -1 | 1): void {
    const next = Math.max(
      0,
      Math.min(this.#model.accounts.length, this.#selectedIndex + delta),
    );
    if (next === this.#selectedIndex) {
      return;
    }
    this.#selectedIndex = next;
    this.#keepSelectionVisible(this.#visibleChoiceCount(this.#terminalRows()));
    this.#requestRender();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.#onAction({ type: "cancel" });
      return;
    }
    if (matchesKey(data, "up")) {
      this.#moveSelection(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.#moveSelection(1);
      return;
    }
    if (
      this.#model.selectable &&
      (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\n")
    ) {
      if (this.#selectedIndex === 0) {
        this.#onAction({ type: "auto" });
        return;
      }
      const account = this.#model.accounts[this.#selectedIndex - 1];
      if (account !== undefined) {
        this.#onAction({ type: "preferred", accountRef: account.accountRef });
      }
    }
  }

  render(width: number): readonly string[] {
    if (width <= 0) {
      return [];
    }
    const terminalRows = this.#terminalRows();
    const lines = [
      truncateToWidth(`Accounts · ${this.#model.provider}`, width),
      truncateToWidth(`Credential origin: ${this.#model.origin ?? "unknown"}`, width),
    ];
    if (!this.#model.selectable) {
      lines.push(
        truncateToWidth(
          `Selection inactive (credential origin: ${this.#model.origin ?? "unknown"})`,
          width,
        ),
      );
    }
    lines.push("");

    const visibleCount = this.#visibleChoiceCount(terminalRows);
    this.#keepSelectionVisible(visibleCount);
    const choices: Array<{ readonly text: string; readonly account?: AccountSummary }> = [
      { text: "Auto" },
      ...this.#model.accounts.map(account => ({ text: account.label, account })),
    ];
    const viewportEnd = Math.min(choices.length, this.#viewportStart + visibleCount);
    for (let index = this.#viewportStart; index < viewportEnd; index += 1) {
      const choice = choices[index]!;
      const prefix = index === this.#selectedIndex ? "> " : "  ";
      if (choice.account === undefined) {
        const preferred = this.#model.preference?.mode === "auto" ? " [preferred]" : "";
        lines.push(truncateToWidth(`${prefix}${choice.text}${preferred}`, width));
        continue;
      }
      const markers: string[] = [];
      if (
        this.#model.preference?.mode === "preferred" &&
        this.#model.preference.accountRef === choice.account.accountRef
      ) {
        markers.push("preferred");
      }
      if (choice.account.serving) {
        markers.push("serving");
      }
      const scope = choice.account.scopeLabel ? ` · ${choice.account.scopeLabel}` : "";
      const marker = markers.length === 0 ? "" : ` [${markers.join(", ")}]`;
      lines.push(truncateToWidth(`${prefix}${choice.text}${scope}${marker}`, width));
    }

    lines.push("", truncateToWidth("[Enter select · Esc cancel]", width));
    return lines.slice(0, terminalRows);
  }
}
