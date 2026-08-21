export type UnsupportedCode =
  | "adapter_missing"
  | "native_id_missing"
  | "source_active"
  | "source_unreadable"
  | "format_unsupported"
  | "orca_terminal_unavailable";

export const OMP_HANDOFF_UNAVAILABLE_REASON =
  "OMP source unavailable: selected session path is unverified";

export type WorkspaceLifecycle =
  | "working"
  | "idle"
  | "complete"
  | "interrupted"
  | "unknown";

export type WorkspaceAdoption =
  | { readonly state: "native" }
  | { readonly state: "importable"; readonly adapterId: string }
  | {
      readonly state: "adopted";
      readonly ompSessionId: string;
      readonly sourceFormat?: string;
    }
  | {
      readonly state: "unsupported";
      readonly code: UnsupportedCode;
      readonly reason: string;
    }
  | { readonly state: "broken"; readonly reason: string };

export interface WorkspaceSession {
  readonly key: string;
  readonly catalogSource: "omp" | "orca" | "foreign-store";
  readonly sessionFormat: string;
  readonly ownerAgent: string;

  readonly nativeSessionId?: string;
  readonly ompSessionId?: string;
  readonly sessionPath?: string;

  readonly title: string;
  readonly cwd: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;

  readonly lifecycle: WorkspaceLifecycle;
  readonly adoption: WorkspaceAdoption;

  readonly orca?: {
    readonly worktreeId: string;
    readonly worktreePath: string;
    readonly terminalHandle?: string;
    readonly live: boolean;
  };
}
