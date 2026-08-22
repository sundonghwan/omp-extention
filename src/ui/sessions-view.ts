import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { Theme } from "@oh-my-pi/pi-coding-agent/modes/theme/theme-class";
import {
  type Component,
  extractPrintableText,
  matchesKey,
  truncateToWidth,
} from "@oh-my-pi/pi-tui";
import { rankWorkspaceSessions } from "../catalog/search";
import {
  type CanonicalizeProjectCwd,
  canonicalizeProjectCwd,
  groupSessionsByProject,
  type SessionProjectGroup,
} from "../catalog/session-groups";
import {
  OMP_HANDOFF_UNAVAILABLE_REASON,
  verifiedOmpSessionPath,
  type WorkspaceSession,
} from "../catalog/types";

const DEFAULT_TERMINAL_ROWS = 24;
const FIXED_RENDER_ROWS = 5;
const SESSION_RENDER_ROWS = 2;
const WIDE_TERMINAL_COLUMNS = 100;
const MEDIUM_TERMINAL_COLUMNS = 70;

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
  readonly currentSessionId?: string;
  readonly theme?: Pick<Theme, "bold" | "fg">;
  readonly homeDir?: string;
  readonly canonicalizeCwd?: CanonicalizeProjectCwd;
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
  return (
    session.adoption.state === "native" || session.adoption.state === "adopted"
  );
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
    const orcaAction = hasUniqueLiveHandle(session)
      ? "O Orca"
      : "O unavailable";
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

type ThemeRole = Parameters<Theme["fg"]>[0];

function styled(
  theme: Pick<Theme, "fg"> | undefined,
  role: ThemeRole,
  text: string,
): string {
  return theme?.fg(role, text) ?? text;
}

function sourceBadge(session: WorkspaceSession): string {
  if (session.catalogSource === "omp") return "OMP";
  if (session.catalogSource === "orca") return "ORCA";
  return singleLine(session.sessionFormat).toUpperCase();
}

function projectDisplayPath(
  cwd: string,
  homeDir: string,
  width: number,
): string | undefined {
  if (width < MEDIUM_TERMINAL_COLUMNS) return undefined;
  const fromHome = relative(homeDir, cwd);
  const insideHome =
    fromHome === "" ||
    (!isAbsolute(fromHome) &&
      fromHome !== ".." &&
      !fromHome.startsWith(`..${sep}`));
  const display = insideHome
    ? fromHome === ""
      ? "~"
      : `~/${fromHome.split(sep).join("/")}`
    : cwd;
  if (width >= WIDE_TERMINAL_COLUMNS) return display;
  const name = cwd.slice(cwd.lastIndexOf(sep) + 1) || cwd;
  return display === name || display === `~/${name}`
    ? display
    : `${insideHome ? "~" : ""}/…/${name}`;
}

function lifecycleRole(lifecycle: WorkspaceSession["lifecycle"]): ThemeRole {
  switch (lifecycle) {
    case "working":
      return "success";
    case "interrupted":
      return "warning";
    case "complete":
      return "dim";
    case "idle":
    case "unknown":
      return "muted";
  }
}

function adoptionRole(session: WorkspaceSession): ThemeRole {
  switch (session.adoption.state) {
    case "broken":
      return "error";
    case "unsupported":
      return session.adoption.code === "source_active" ? "warning" : "error";
    case "importable":
      return "accent";
    case "native":
    case "adopted":
      return "dim";
  }
}

export class SessionsView implements Component {
  readonly #sessions: readonly WorkspaceSession[];
  readonly #onAction: (action: SessionsAction) => void;
  readonly #now: () => number;
  readonly #requestRender: () => void;
  readonly #getTerminalRows: () => number;
  readonly #currentSessionId: string | undefined;
  readonly #theme: Pick<Theme, "bold" | "fg"> | undefined;
  readonly #homeDir: string;
  readonly #canonicalizeCwd: CanonicalizeProjectCwd;
  #query = "";
  #groups: SessionProjectGroup[];
  #groupBySessionKey = new Map<string, SessionProjectGroup>();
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
    this.#getTerminalRows =
      options.getTerminalRows ?? (() => DEFAULT_TERMINAL_ROWS);
    this.#currentSessionId = options.currentSessionId;
    this.#theme = options.theme;
    this.#homeDir = options.homeDir ?? homedir();
    const canonicalize = options.canonicalizeCwd ?? canonicalizeProjectCwd;
    const canonicalByCwd = new Map<string, string>();
    this.#canonicalizeCwd = (cwd) => {
      const cached = canonicalByCwd.get(cwd);
      if (cached !== undefined) return cached;
      const canonical = canonicalize(cwd);
      canonicalByCwd.set(cwd, canonical);
      return canonical;
    };
    this.#groups = [];
    this.#filtered = [];
    this.#applyFilter("");
  }

  get query(): string {
    return this.#query;
  }

  get selectedSession(): WorkspaceSession | undefined {
    return this.#filtered[this.#selectedIndex];
  }

  #applyFilter(query: string): void {
    const matches = rankWorkspaceSessions(this.#sessions, query);
    this.#groups = groupSessionsByProject(matches, this.#canonicalizeCwd);
    this.#filtered = this.#groups.flatMap((group) => group.sessions);
    this.#groupBySessionKey = new Map(
      this.#groups.flatMap((group) =>
        group.sessions.map((session) => [session.key, group] as const),
      ),
    );
  }

  #refreshQuery(query: string): void {
    if (query === this.#query) return;
    this.#query = query;
    this.#applyFilter(query);
    this.#selectedIndex = 0;
    this.#viewportStart = 0;
    this.#requestRender();
  }

  #moveSelection(delta: -1 | 1): void {
    const next = Math.max(
      0,
      Math.min(this.#filtered.length - 1, this.#selectedIndex + delta),
    );
    if (next === this.#selectedIndex) return;
    this.#selectedIndex = next;
    this.#requestRender();
  }

  #terminalRows(): number {
    const rows = Math.trunc(this.#getTerminalRows());
    return Number.isFinite(rows) ? Math.max(1, rows) : DEFAULT_TERMINAL_ROWS;
  }

  #groupForSession(session: WorkspaceSession): SessionProjectGroup {
    const group = this.#groupBySessionKey.get(session.key);
    if (group === undefined) {
      throw new Error(`Session project group is missing for ${session.key}`);
    }
    return group;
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
      matchesKey(data, "enter") ||
      matchesKey(data, "return") ||
      data === "\n"
    ) {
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
        ((data === "O" &&
          (hasUniqueLiveHandle(session) || canHandoffOmp(session))) ||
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

  #projectHeaderRows(
    group: SessionProjectGroup,
    width: number,
    now: number,
  ): string[] {
    const count = `${group.sessions.length} session${group.sessions.length === 1 ? "" : "s"}`;
    const latest = `latest ${relativeActivity(group.latestActivity, now)}`;
    const heading =
      this.#theme?.bold(
        `▼ ${singleLine(group.displayName)} · ${count} · ${latest}`,
      ) ?? `▼ ${singleLine(group.displayName)} · ${count} · ${latest}`;
    const rows = [
      truncateToWidth(styled(this.#theme, "accent", heading), width),
    ];
    const path = projectDisplayPath(group.cwd, this.#homeDir, width);
    if (path !== undefined) {
      rows.push(
        truncateToWidth(styled(this.#theme, "dim", `  ${path}`), width),
      );
    }
    return rows;
  }

  #sessionRows(
    session: WorkspaceSession,
    index: number,
    width: number,
    now: number,
  ): [string, string] {
    const selected = index === this.#selectedIndex;
    const cursor = selected ? styled(this.#theme, "accent", ">") : " ";
    const current =
      session.ompSessionId === this.#currentSessionId
        ? `${styled(this.#theme, "success", "●")} `
        : "";
    const badge = styled(this.#theme, "accent", `[${sourceBadge(session)}]`);
    const rawTitle = singleLine(session.title);
    const title =
      selected && this.#theme !== undefined
        ? this.#theme.bold(rawTitle)
        : rawTitle;
    const titleLine = truncateToWidth(
      `${cursor} ${current}${badge} ${title}`,
      width,
    );

    const time = styled(
      this.#theme,
      "dim",
      relativeActivity(session.updatedAt, now),
    );
    const lifecycle = styled(
      this.#theme,
      lifecycleRole(session.lifecycle),
      session.lifecycle,
    );
    const metadata = [time, lifecycle];
    if (width >= MEDIUM_TERMINAL_COLUMNS) {
      metadata.push(
        styled(this.#theme, adoptionRole(session), adoptionLabel(session)),
      );
    }
    if (width >= WIDE_TERMINAL_COLUMNS) {
      metadata.push(styled(this.#theme, "dim", singleLine(session.ownerAgent)));
    }
    return [titleLine, truncateToWidth(`  ${metadata.join(" · ")}`, width)];
  }

  #renderWindow(
    width: number,
    availableRows: number,
    startIndex: number,
    now: number,
  ): { lines: string[]; included: Set<number> } {
    const lines: string[] = [];
    const included = new Set<number>();
    const showProjectHeaders = availableRows >= 3;
    let previousGroupKey: string | undefined;

    for (let index = startIndex; index < this.#filtered.length; index += 1) {
      const session = this.#filtered[index];
      if (session === undefined) break;
      const group = this.#groupForSession(session);
      const projectRows =
        showProjectHeaders && group.key !== previousGroupKey
          ? [
              ...(lines.length === 0 ? [] : [""]),
              ...this.#projectHeaderRows(group, width, now),
            ]
          : [];
      const sessionRows = this.#sessionRows(session, index, width, now);
      if (
        lines.length + projectRows.length + SESSION_RENDER_ROWS >
        availableRows
      ) {
        if (lines.length > 0) break;
        lines.push(...sessionRows.slice(0, availableRows));
        included.add(index);
        break;
      }
      lines.push(...projectRows, ...sessionRows);
      included.add(index);
      previousGroupKey = group.key;
    }
    return { lines, included };
  }

  render(width: number): readonly string[] {
    if (width <= 0) return [];
    const terminalRows = this.#terminalRows();
    const lines = [
      truncateToWidth("Sessions", width),
      truncateToWidth(
        this.#query.length === 0
          ? "Search: type to search"
          : `Search: ${singleLine(this.#query)}`,
        width,
      ),
      "",
    ];
    if (this.#filtered.length === 0) {
      lines.push(truncateToWidth("No sessions found", width));
      lines.push("", truncateToWidth(actionHelp(undefined), width));
      return lines.slice(0, terminalRows);
    }

    const now = this.#now();
    const availableRows = Math.max(1, terminalRows - FIXED_RENDER_ROWS);
    if (this.#selectedIndex < this.#viewportStart) {
      this.#viewportStart = this.#selectedIndex;
    }
    let window = this.#renderWindow(
      width,
      availableRows,
      this.#viewportStart,
      now,
    );
    while (
      !window.included.has(this.#selectedIndex) &&
      this.#viewportStart < this.#selectedIndex
    ) {
      this.#viewportStart += 1;
      window = this.#renderWindow(
        width,
        availableRows,
        this.#viewportStart,
        now,
      );
    }
    lines.push(
      ...window.lines,
      "",
      truncateToWidth(actionHelp(this.selectedSession), width),
    );
    return lines.slice(0, terminalRows);
  }
}
