import type { SessionManager } from "@oh-my-pi/pi-coding-agent";

export const PROVENANCE_CUSTOM_TYPE =
  "com.sundonghwan.omp-workspace.provenance.v1";

export interface AdoptionProvenanceData {
  readonly sourceKey: string;
  readonly sessionFormat: string;
  readonly nativeSessionId: string;
  readonly adapterId: string;
  readonly adapterVersion: number;
  readonly importedAt: number;
}

export function appendAdoptionProvenance(
  manager: Pick<SessionManager, "appendCustomEntry">,
  data: AdoptionProvenanceData,
): void {
  manager.appendCustomEntry(PROVENANCE_CUSTOM_TYPE, data);
}

export function adoptionProvenanceFromLastEntry(
  entries: readonly unknown[],
): AdoptionProvenanceData | null {
  const last = entries.at(-1);
  if (typeof last !== "object" || last === null) return null;
  const entry = last as { type?: unknown; customType?: unknown; data?: unknown };
  if (entry.type !== "custom" || entry.customType !== PROVENANCE_CUSTOM_TYPE) return null;
  if (typeof entry.data !== "object" || entry.data === null) return null;
  const data = entry.data as Partial<AdoptionProvenanceData>;
  if (
    typeof data.sourceKey !== "string" ||
    !/^foreign-v1:[a-f0-9]{64}$/.test(data.sourceKey) ||
    typeof data.sessionFormat !== "string" ||
    data.sessionFormat.length === 0 ||
    typeof data.nativeSessionId !== "string" ||
    data.nativeSessionId.length === 0 ||
    typeof data.adapterId !== "string" ||
    data.adapterId.length === 0 ||
    !Number.isInteger(data.adapterVersion) ||
    (data.adapterVersion ?? 0) < 1 ||
    typeof data.importedAt !== "number" ||
    !Number.isFinite(data.importedAt)
  ) {
    return null;
  }
  return data as AdoptionProvenanceData;
}
