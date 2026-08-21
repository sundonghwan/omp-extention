import {
  type Component,
  extractPrintableText,
  matchesKey,
  truncateToWidth,
} from "@oh-my-pi/pi-tui";
import { rankWorkspaceSessions } from "../catalog/search";
import {
  OMP_HANDOFF_UNAVAILABLE_REASON,
  type WorkspaceSession,
  verifiedOmpSessionPath,
} from "../catalog/types";

const DEFAULT_TERMINAL_ROWS = 24;
const FIXED_RENDER_ROWS = 5;
const SESSION_RENDER_ROWS = 2;

export type SessionsAction =
  | { type: "open"; session: WorkspaceSession }
  | { type: "adopt"; session: WorkspaceSession }
  | { type: "orca"; session: WorkspaceSession }
  | { type: "standalone"; session: WorkspaceSession }
  | { type: "cancel" };

export interface SessionsViewOptions {
  readonly now?: () => number;
  readonly requestRender?: () => void;
  readonly getTerminalRows?: () => number;
}

function singleLine(value: string): string {
  return value.replace(/[\t\r\n]+/g, " ").trim();
}

function plural(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"} ago`;
}

function relativeActivity(updatedAt: number | undefined, now: number): string {
  if (updatedAt === undefined || !Number.isFinite(updatedAt)) {
    return "time unknown";
  }

  const elapsedSeconds = Math.max(0, Math.floor((now - updatedAt) / 1_000));
  if (elapsedSeconds < 60) {
    return "just now";
  }
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    return plural(elapsedMinutes, "minute");
  }
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) {
    return plural(elapsedHours, "hour");
  }
  return plural(Math.floor(elapsedHours / 24), "day");
}

function isOmpHandoffTarget(session: WorkspaceSession): boolean {
  return session.adoption.state === "native" || session.adoption.state === "adopted";
}

function hasVerifiedSessionPath(session: WorkspaceSession): boolean {
  return verifiedOmpSessionPath(session) !== undefined;
}

function adoptionLabel(session: WorkspaceSession): string {
  const unavailable =
    isOmpHandoffTarget(session) && !hasVerifiedSessionPath(session)
      ? ` · ${OMP_HANDOFF_UNAVAILABLE_REASON}`
      : "";
  switch (session.adoption.state) {
    case "native":
      return `native${unavailable}`;
    case "importable":
      return "importable";
    case "adopted": {
      const provenance =
        session.adoption.sourceFormat === undefined
          ? "adopted"
          : `adopted from ${singleLine(session.adoption.sourceFormat)}`;
      return `${provenance}${unavailable}`;
    }
    case "unsupported":
      return `unsupported [${session.adoption.code}]: ${singleLine(session.adoption.reason)}`;
    case "broken":
      return `broken: ${singleLine(session.adoption.reason)}`;
  }
}

function hasUniqueLiveHandle(session: WorkspaceSession): boolean {
  return (
    session.orca?.live === true &&
    session.orca.terminalHandle !== undefined &&
    session.orca.terminalHandle.trim().length > 0
  );
}

function canHandoffOmp(session: WorkspaceSession): boolean {
  return isOmpHandoffTarget(session) && hasVerifiedSessionPath(session);
}

function actionHelp(session: WorkspaceSession | undefined): string {
  if (session === undefined) {
    return "[Enter unavailable · A adopt · O unavailable · S unavailable · Esc cancel]";
  }
  if (session.adoption.state === "importable") {
    const orcaAction = hasUniqueLiveHandle(session) ? "O Orca" : "O unavailable";
    return `[Enter adopt · A adopt · ${orcaAction} · S unavailable · Esc cancel]`;
  }
  if (!hasVerifiedSessionPath(session)) {
    const orcaAction = hasUniqueLiveHandle(session)
      ? "O Orca"
      : session.adoption.state === "unsupported"
        ? `O unavailable (${session.adoption.code})`
        : "O unavailable";
    return `[Enter unavailable · A unavailable · ${orcaAction} · S unavailable · Esc cancel]`;
  }
  return "[Enter open · A unavailable · O Orca · S standalone · Esc cancel]";
}

export class SessionsView implements Component {
  readonly #sessions: readonly WorkspaceSession[];
  readonly #onAction: (action: SessionsAction) => void;
  readonly #now: () => number;
  readonly #requestRender: () => void;
  readonly #getTerminalRows: () => number;
  #query = "";
  #filtered: WorkspaceSession[];
  #selectedIndex = 0;
  #viewportStart = 0;

  constructor(
    sessions: readonly WorkspaceSession[],
    onAction: (action: SessionsAction) => void,
    options: SessionsViewOptions = {},
  ) {
    this.#sessions = sessions;
    this.#onAction = onAction;
    this.#now = options.now ?? Date.now;
    this.#requestRender = options.requestRender ?? (() => undefined);
    this.#getTerminalRows = options.getTerminalRows ?? (() => DEFAULT_TERMINAL_ROWS);
    this.#filtered = rankWorkspaceSessions(sessions, "");
  }

  get query(): string {
    return this.#query;
  }

  get selectedSession(): WorkspaceSession | undefined {
    return this.#filtered[this.#selectedIndex];
  }

  #refreshQuery(query: string): void {
    if (query === this.#query) {
      return;
    }
    this.#query = query;
    this.#filtered = rankWorkspaceSessions(this.#sessions, query);
    this.#selectedIndex = 0;
    this.#viewportStart = 0;
    this.#requestRender();
  }

  #moveSelection(delta: -1 | 1): void {
    const next = Math.max(
      0,
      Math.min(this.#filtered.length - 1, this.#selectedIndex + delta),
    );
    if (next === this.#selectedIndex) {
      return;
    }
    this.#selectedIndex = next;
    this.#keepSelectionVisible(this.#visibleSessionCount(this.#terminalRows()));
    this.#requestRender();
  }

  #terminalRows(): number {
    const rows = Math.trunc(this.#getTerminalRows());
    return Number.isFinite(rows) ? Math.max(1, rows) : DEFAULT_TERMINAL_ROWS;
  }

  #visibleSessionCount(terminalRows: number): number {
    return Math.max(1, Math.floor((terminalRows - FIXED_RENDER_ROWS) / SESSION_RENDER_ROWS));
  }

  #keepSelectionVisible(visibleCount: number): void {
    const maxStart = Math.max(0, this.#filtered.length - visibleCount);
    if (this.#selectedIndex < this.#viewportStart) {
      this.#viewportStart = this.#selectedIndex;
    } else if (this.#selectedIndex >= this.#viewportStart + visibleCount) {
      this.#viewportStart = this.#selectedIndex - visibleCount + 1;
    }
    this.#viewportStart = Math.max(0, Math.min(maxStart, this.#viewportStart));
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
    if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\n") {
      const session = this.selectedSession;
      if (session?.adoption.state === "importable") {
        this.#onAction({ type: "adopt", session });
      } else if (session !== undefined && hasVerifiedSessionPath(session)) {
        this.#onAction({ type: "open", session });
      }
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.#refreshQuery(this.#query.slice(0, -1));
      return;
    }
    if (data === "A") {
      const session = this.selectedSession;
      if (session?.adoption.state === "importable") {
        this.#onAction({ type: "adopt", session });
      }
      return;
    }
    if (data === "O" || data === "S") {
      const session = this.selectedSession;
      if (
        session !== undefined &&
        ((data === "O" && (hasUniqueLiveHandle(session) || canHandoffOmp(session))) ||
          (data === "S" && canHandoffOmp(session)))
      ) {
        this.#onAction({
          type: data === "O" ? "orca" : "standalone",
          session,
        });
      }
      return;
    }

    const printable = extractPrintableText(data);
    if (printable !== undefined) {
      this.#refreshQuery(this.#query + printable);
    }
  }

  render(width: number): readonly string[] {
    if (width <= 0) {
      return [];
    }
    const terminalRows = this.#terminalRows();

    const lines = [
      truncateToWidth("Sessions", width),
      truncateToWidth(
        this.#query.length === 0 ? "Search: type to search" : `Search: ${singleLine(this.#query)}`,
        width,
      ),
      "",
    ];
    if (this.#filtered.length === 0) {
      lines.push(truncateToWidth("No sessions found", width));
      lines.push(
        "",
        truncateToWidth(actionHelp(undefined), width),
      );
      return lines.slice(0, terminalRows);
    }

    const now = this.#now();
    const visibleCount = this.#visibleSessionCount(terminalRows);
    this.#keepSelectionVisible(visibleCount);
    const viewportEnd = Math.min(this.#filtered.length, this.#viewportStart + visibleCount);
    for (let index = this.#viewportStart; index < viewportEnd; index += 1) {
      const session = this.#filtered[index]!;
      const prefix = index === this.#selectedIndex ? "> " : "  ";
      lines.push(
        truncateToWidth(
          `${prefix}[${session.catalogSource}] ${singleLine(session.title)}`,
          width,
        ),
      );
      lines.push(
        truncateToWidth(
          `  ${singleLine(session.cwd)} · ${singleLine(session.ownerAgent)} · ${relativeActivity(session.updatedAt, now)} · ${session.lifecycle} · ${adoptionLabel(session)}`,
          width,
        ),
      );
    }
    lines.push(
      "",
      truncateToWidth(actionHelp(this.selectedSession), width),
    );
    return lines.slice(0, terminalRows);
  }
}
