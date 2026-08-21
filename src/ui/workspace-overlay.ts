import { type Component, matchesKey, truncateToWidth } from "@oh-my-pi/pi-tui";
import type { WorkspaceSession } from "../catalog/types";
import {
  type AccountsAction,
  type AccountsViewModel,
  AccountsView,
} from "./accounts-view";
import { type SessionsAction, SessionsView } from "./sessions-view";

export type WorkspaceTab = "sessions" | "accounts";

type WorkspaceSessionAction = Exclude<SessionsAction, { readonly type: "cancel" }>;
type WorkspaceAccountAction = Exclude<AccountsAction, { readonly type: "cancel" }>;

export type WorkspaceOverlayAction =
  | { readonly type: "session"; readonly action: WorkspaceSessionAction }
  | { readonly type: "account"; readonly action: WorkspaceAccountAction }
  | { readonly type: "cancel" };

export interface WorkspaceOverlayOptions {
  readonly sessions: readonly WorkspaceSession[];
  readonly accounts: AccountsViewModel;
  readonly warnings?: ReadonlyArray<{ readonly source: string; readonly reason: string }>;
  readonly initialTab?: WorkspaceTab;
  readonly onAction: (action: WorkspaceOverlayAction) => void;
  readonly onTabChange?: (tab: WorkspaceTab) => void;
  readonly requestRender?: () => void;
  readonly getTerminalRows?: () => number;
}

const DEFAULT_TERMINAL_ROWS = 24;

function terminalRows(getTerminalRows: (() => number) | undefined): number {
  const rows = Math.trunc(getTerminalRows?.() ?? DEFAULT_TERMINAL_ROWS);
  return Number.isFinite(rows) ? Math.max(1, rows) : DEFAULT_TERMINAL_ROWS;
}

export class WorkspaceOverlay implements Component {
  readonly #sessions: SessionsView;
  readonly #accounts: AccountsView;
  readonly #warnings: ReadonlyArray<{ readonly source: string; readonly reason: string }>;
  readonly #onAction: (action: WorkspaceOverlayAction) => void;
  readonly #onTabChange: (tab: WorkspaceTab) => void;
  readonly #requestRender: () => void;
  readonly #getTerminalRows: (() => number) | undefined;
  #activeTab: WorkspaceTab;

  constructor(options: WorkspaceOverlayOptions) {
    this.#activeTab = options.initialTab ?? "sessions";
    this.#warnings = options.warnings ?? [];
    this.#onAction = options.onAction;
    this.#onTabChange = options.onTabChange ?? (() => undefined);
    this.#requestRender = options.requestRender ?? (() => undefined);
    this.#getTerminalRows = options.getTerminalRows;
    const childRows = () => Math.max(1, terminalRows(this.#getTerminalRows) - this.#headerRows());
    this.#sessions = new SessionsView(
      options.sessions,
      action => {
        if (action.type === "cancel") this.#onAction({ type: "cancel" });
        else this.#onAction({ type: "session", action });
      },
      {
        requestRender: this.#requestRender,
        getTerminalRows: childRows,
      },
    );
    this.#accounts = new AccountsView(
      options.accounts,
      action => {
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
    return 2 + this.#warnings.length;
  }

  #switchTab(): void {
    this.#activeTab = this.#activeTab === "sessions" ? "accounts" : "sessions";
    this.#onTabChange(this.#activeTab);
    this.#requestRender();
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
    for (const warning of this.#warnings) {
      header.push(truncateToWidth(`Warning (${warning.source}): ${warning.reason}`, width));
    }
    header.push("");
    const child =
      this.#activeTab === "sessions" ? this.#sessions.render(width) : this.#accounts.render(width);
    return [...header, ...child].slice(0, rows);
  }
}
