import type { Theme } from "@oh-my-pi/pi-coding-agent/modes/theme/theme-class";
import { type Component, matchesKey, truncateToWidth } from "@oh-my-pi/pi-tui";
import type { WorkspaceSession } from "../catalog/types";
import type { CatalogWarning } from "../catalog/workspace-catalog";
import {
  type AccountsAction,
  AccountsView,
  type AccountsViewModel,
} from "./accounts-view";
import { type SessionsAction, SessionsView } from "./sessions-view";

export type WorkspaceTab = "sessions" | "accounts";

type WorkspaceSessionAction = Exclude<
  SessionsAction,
  { readonly type: "cancel" }
>;
type WorkspaceAccountAction = Exclude<
  AccountsAction,
  { readonly type: "cancel" }
>;

export type WorkspaceOverlayAction =
  | { readonly type: "session"; readonly action: WorkspaceSessionAction }
  | { readonly type: "account"; readonly action: WorkspaceAccountAction }
  | {
      readonly type: "recovery";
      readonly kind: "command" | "resultPath";
      readonly value: string;
    }
  | { readonly type: "cancel" };

export interface WorkspaceOverlayOptions {
  readonly sessions: readonly WorkspaceSession[];
  readonly accounts: AccountsViewModel;
  readonly warnings?: readonly CatalogWarning[];
  readonly initialTab?: WorkspaceTab;
  readonly onAction: (action: WorkspaceOverlayAction) => void;
  readonly onTabChange?: (tab: WorkspaceTab) => void;
  readonly requestRender?: () => void;
  readonly getTerminalRows?: () => number;
  readonly currentSessionId?: string;
  readonly theme?: Pick<Theme, "bold" | "fg">;
}

const DEFAULT_TERMINAL_ROWS = 24;

function terminalRows(getTerminalRows: (() => number) | undefined): number {
  const rows = Math.trunc(getTerminalRows?.() ?? DEFAULT_TERMINAL_ROWS);
  return Number.isFinite(rows) ? Math.max(1, rows) : DEFAULT_TERMINAL_ROWS;
}

export class WorkspaceOverlay implements Component {
  readonly #sessions: SessionsView;
  readonly #accounts: AccountsView;
  readonly #warnings: readonly CatalogWarning[];
  readonly #recoveries: readonly CatalogWarning[];
  readonly #onAction: (action: WorkspaceOverlayAction) => void;
  readonly #onTabChange: (tab: WorkspaceTab) => void;
  readonly #requestRender: () => void;
  readonly #getTerminalRows: (() => number) | undefined;
  #activeTab: WorkspaceTab;
  #selectedRecoveryIndex = 0;

  constructor(options: WorkspaceOverlayOptions) {
    this.#activeTab = options.initialTab ?? "sessions";
    this.#warnings = options.warnings ?? [];
    this.#recoveries = this.#warnings.filter(
      (warning) =>
        warning.recoveryCommand !== undefined ||
        warning.resultPath !== undefined,
    );
    this.#onAction = options.onAction;
    this.#onTabChange = options.onTabChange ?? (() => undefined);
    this.#requestRender = options.requestRender ?? (() => undefined);
    this.#getTerminalRows = options.getTerminalRows;
    const childRows = () =>
      Math.max(1, terminalRows(this.#getTerminalRows) - this.#headerRows());
    this.#sessions = new SessionsView(
      options.sessions,
      (action) => {
        if (action.type === "cancel") this.#onAction({ type: "cancel" });
        else this.#onAction({ type: "session", action });
      },
      {
        requestRender: this.#requestRender,
        getTerminalRows: childRows,
        ...(options.currentSessionId === undefined
          ? {}
          : { currentSessionId: options.currentSessionId }),
        ...(options.theme === undefined ? {} : { theme: options.theme }),
      },
    );
    this.#accounts = new AccountsView(
      options.accounts,
      (action) => {
        if (action.type === "cancel") this.#onAction({ type: "cancel" });
        else this.#onAction({ type: "account", action });
      },
      {
        requestRender: this.#requestRender,
        getTerminalRows: childRows,
      },
    );
  }

  get activeTab(): WorkspaceTab {
    return this.#activeTab;
  }

  #headerRows(): number {
    return 2 + this.#warnings.length + (this.#recoveries.length === 0 ? 0 : 2);
  }

  #switchTab(): void {
    this.#activeTab = this.#activeTab === "sessions" ? "accounts" : "sessions";
    this.#onTabChange(this.#activeTab);
    this.#requestRender();
  }

  #moveRecovery(delta: -1 | 1): void {
    if (this.#recoveries.length < 2) return;
    this.#selectedRecoveryIndex =
      (this.#selectedRecoveryIndex + delta + this.#recoveries.length) %
      this.#recoveries.length;
    this.#requestRender();
  }

  #dispatchRecovery(kind: "command" | "resultPath"): void {
    const recovery = this.#recoveries[this.#selectedRecoveryIndex];
    const value =
      kind === "command" ? recovery?.recoveryCommand : recovery?.resultPath;
    if (value !== undefined) this.#onAction({ type: "recovery", kind, value });
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.#onAction({ type: "cancel" });
      return;
    }
    if (
      matchesKey(data, "tab") ||
      matchesKey(data, "shift+tab") ||
      matchesKey(data, "left") ||
      matchesKey(data, "right")
    ) {
      this.#switchTab();
      return;
    }
    if (data === "C") {
      this.#dispatchRecovery("command");
      return;
    }
    if (data === "P") {
      this.#dispatchRecovery("resultPath");
      return;
    }
    if (data === "[") {
      this.#moveRecovery(-1);
      return;
    }
    if (data === "]") {
      this.#moveRecovery(1);
      return;
    }
    if (this.#activeTab === "sessions") this.#sessions.handleInput(data);
    else this.#accounts.handleInput(data);
  }

  render(width: number): readonly string[] {
    if (width <= 0) return [];
    const rows = terminalRows(this.#getTerminalRows);
    const tabs =
      this.#activeTab === "sessions"
        ? "Workspace · [Sessions]  Accounts · Tab switch"
        : "Workspace · Sessions  [Accounts] · Tab switch";
    const header = [truncateToWidth(tabs, width)];
    if (this.#recoveries.length > 0) {
      header.push(
        truncateToWidth(
          `Recovery ${this.#selectedRecoveryIndex + 1}/${this.#recoveries.length}${
            this.#recoveries.length > 1 ? " · [ / ]" : ""
          }`,
          width,
        ),
      );
      const recovery = this.#recoveries[this.#selectedRecoveryIndex];
      if (recovery !== undefined) {
        const actions = [
          ...(recovery.recoveryCommand === undefined ? [] : ["C: command"]),
          ...(recovery.resultPath === undefined ? [] : ["P: path"]),
        ];
        header.push(truncateToWidth(actions.join("  "), width));
      }
    }
    for (const warning of this.#warnings) {
      header.push(
        truncateToWidth(
          `Warning (${warning.source}): ${warning.reason}`,
          width,
        ),
      );
    }
    header.push("");
    const child =
      this.#activeTab === "sessions"
        ? this.#sessions.render(width)
        : this.#accounts.render(width);
    return [...header, ...child].slice(0, rows);
  }
}
