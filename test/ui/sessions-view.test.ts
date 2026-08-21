import { describe, expect, test } from "bun:test";
import type { WorkspaceSession } from "../../src/catalog/types";
import { type SessionsAction, SessionsView } from "../../src/ui/sessions-view";

const NOW = Date.UTC(2026, 7, 21, 12, 0, 0);

function session(
  key: string,
  title: string,
  cwd: string,
  updatedAt: number | undefined,
): WorkspaceSession {
  return {
    key,
    catalogSource: "omp",
    sessionFormat: "omp",
    ownerAgent: "omp",
    nativeSessionId: key,
    ompSessionId: key,
    sessionPath: `/omp/${key}.jsonl`,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    title,
    cwd,
    lifecycle: "complete",
    adoption: { state: "native" },
  };
}
function withoutSessionPath(session: WorkspaceSession): WorkspaceSession {
  const copy = { ...session };
  Reflect.deleteProperty(copy, "sessionPath");
  return copy;
}


const runtime = session("runtime", "Runtime", "/work/korail", NOW - 5 * 60_000);
const signals = session("signals", "Signals", "/work/signals", undefined);

describe("SessionsView", () => {
  test("typing updates the query and filters through workspace-session ranking", () => {
    const view = new SessionsView([signals, runtime], () => undefined, { now: () => NOW });

    for (const character of "korail") {
      view.handleInput(character);
    }

    expect(view.query).toBe("korail");
    expect(view.selectedSession).toBe(runtime);
    expect(view.render(100).join("\n")).not.toContain("Signals");
  });

  test("Down changes selection and Enter opens the selected session", () => {
    const actions: SessionsAction[] = [];
    const view = new SessionsView([runtime, signals], action => actions.push(action), {
      now: () => NOW,
    });

    view.handleInput("\x1b[B");
    expect(view.selectedSession).toBe(signals);
    view.handleInput("\r");

    expect(actions).toEqual([{ type: "open", session: signals }]);
  });

  test("Escape returns cancel", () => {
    const actions: SessionsAction[] = [];
    const view = new SessionsView([runtime], action => actions.push(action), { now: () => NOW });

    view.handleInput("\x1b");

    expect(actions).toEqual([{ type: "cancel" }]);
  });

  test("O and S emit stable handoff actions for native and adopted OMP rows", () => {
    const actions: SessionsAction[] = [];
    const adopted: WorkspaceSession = {
      ...runtime,
      key: "adopted",
      adoption: { state: "adopted", ompSessionId: "adopted" },
    };
    const nativeView = new SessionsView([runtime], action => actions.push(action));
    const adoptedView = new SessionsView([adopted], action => actions.push(action));

    nativeView.handleInput("O");
    nativeView.handleInput("S");
    adoptedView.handleInput("O");
    adoptedView.handleInput("S");

    expect(actions).toEqual([
      { type: "orca", session: runtime },
      { type: "standalone", session: runtime },
      { type: "orca", session: adopted },
      { type: "standalone", session: adopted },
    ]);
  });

  test("unresolved adopted rows show OMP source unavailability and emit no handoff actions", () => {
    const actions: SessionsAction[] = [];
    const unresolved = withoutSessionPath({
      ...runtime,
      key: "adopted-unresolved",
      adoption: {
        state: "adopted",
        ompSessionId: "adopted-unresolved",
        sourceFormat: "codex",
      },
    });
    const view = new SessionsView([unresolved], action => actions.push(action));

    view.handleInput("O");
    view.handleInput("S");

    expect(actions).toEqual([]);
    expect(view.render(160).join("\n")).toContain(
      "OMP source unavailable: selected session path is unverified",
    );
  });

  test("handoff keys ignore unsupported external rows", () => {
    const actions: SessionsAction[] = [];
    const external: WorkspaceSession = {
      ...runtime,
      key: "external",
      catalogSource: "foreign-store",
      adoption: { state: "importable", adapterId: "codex" },
    };
    const view = new SessionsView([external], action => actions.push(action));

    view.handleInput("O");
    view.handleInput("S");

    expect(actions).toEqual([]);
  });

  test("Enter adopts importable rows and ignores broken or unsupported rows", () => {
    const actions: SessionsAction[] = [];
    const importable: WorkspaceSession = {
      ...runtime,
      key: "foreign",
      catalogSource: "foreign-store",
      sessionFormat: "codex",
      sourcePath: "/foreign/native.jsonl",
      adoption: { state: "importable", adapterId: "codex" },
    };
    const broken: WorkspaceSession = {
      ...withoutSessionPath(runtime),
      key: "broken",
      adoption: { state: "broken", reason: "Duplicate OMP session ID" },
    };
    const unsupported: WorkspaceSession = {
      ...withoutSessionPath(runtime),
      key: "unsupported",
      adoption: {
        state: "unsupported",
        code: "source_unreadable",
        reason: "Source is unreadable",
      },
    };

    new SessionsView([importable], action => actions.push(action)).handleInput("\r");
    new SessionsView([broken], action => actions.push(action)).handleInput("\r");
    new SessionsView([unsupported], action => actions.push(action)).handleInput("\r");

    expect(actions).toEqual([{ type: "adopt", session: importable }]);
  });

  test("renders every visible session title, CWD, and relative activity", () => {
    const view = new SessionsView([runtime, signals], () => undefined, { now: () => NOW });

    const rendered = view.render(120).join("\n");

    expect(rendered).toContain("Runtime");
    expect(rendered).toContain("/work/korail");
    expect(rendered).toContain("5 minutes ago");
    expect(rendered).toContain("Signals");
    expect(rendered).toContain("/work/signals");
    expect(rendered).toContain("time unknown");
  });

  test("bounds large lists to terminal rows and keeps the selection visible", () => {
    const sessions = Array.from({ length: 8 }, (_, index) =>
      session(
        `session-${index}`,
        `Session ${index}`,
        `/work/${index}`,
        NOW - index * 1_000,
      ),
    );
    const view = new SessionsView(sessions, () => undefined, {
      now: () => NOW,
      getTerminalRows: () => 7,
    });

    const initial = view.render(100);
    expect(initial).toHaveLength(7);
    expect(initial.join("\n")).toContain("> [omp] Session 0");
    expect(initial.join("\n")).not.toContain("Session 1");

    view.handleInput("\x1b[B");

    const afterDown = view.render(100);
    expect(view.selectedSession).toBe(sessions[1]);
    expect(afterDown).toHaveLength(7);
    expect(afterDown.join("\n")).toContain("> [omp] Session 1");
    expect(afterDown.join("\n")).not.toContain("Session 0");
  });
});
