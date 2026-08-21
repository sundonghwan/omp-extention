import {
  type Component,
  extractPrintableText,
  matchesKey,
  truncateToWidth,
} from "@oh-my-pi/pi-tui";
import { rankWorkspaceSessions } from "../catalog/search";
import type { WorkspaceSession } from "../catalog/types";

export type SessionsAction =
  | { type: "open"; session: WorkspaceSession }
  | { type: "adopt"; session: WorkspaceSession }
  | { type: "orca"; session: WorkspaceSession }
  | { type: "cancel" };

export interface SessionsViewOptions {
  readonly now?: () => number;
  readonly requestRender?: () => void;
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

function adoptionLabel(session: WorkspaceSession): string {
  switch (session.adoption.state) {
    case "native":
      return "native";
    case "importable":
      return "importable";
    case "adopted":
      return "adopted";
    case "unsupported":
      return `unsupported: ${singleLine(session.adoption.reason)}`;
    case "broken":
      return `broken: ${singleLine(session.adoption.reason)}`;
  }
}

export class SessionsView implements Component {
  readonly #sessions: readonly WorkspaceSession[];
  readonly #onAction: (action: SessionsAction) => void;
  readonly #now: () => number;
  readonly #requestRender: () => void;
  #query = "";
  #filtered: WorkspaceSession[];
  #selectedIndex = 0;

  constructor(
    sessions: readonly WorkspaceSession[],
    onAction: (action: SessionsAction) => void,
    options: SessionsViewOptions = {},
  ) {
    this.#sessions = sessions;
    this.#onAction = onAction;
    this.#now = options.now ?? Date.now;
    this.#requestRender = options.requestRender ?? (() => undefined);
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
    if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\n") {
      const session = this.selectedSession;
      if (session) {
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
    if (data === "O") {
      const session = this.selectedSession;
      if (session?.orca?.live === true) {
        this.#onAction({ type: "orca", session });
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
      lines.push("", truncateToWidth("[Enter open · A adopt · O Orca · Esc cancel]", width));
      return lines;
    }

    const now = this.#now();
    for (let index = 0; index < this.#filtered.length; index += 1) {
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
    lines.push("", truncateToWidth("[Enter open · A adopt · O Orca · Esc cancel]", width));
    return lines;
  }
}
