export interface RuleStore {
  read(): Promise<Record<string, unknown> | null>;
  write(envelope: Record<string, unknown>, how?: { revalidated?: boolean }): Promise<void>;
  refused(): { etag: string; variant: string | null; buildId: string | null } | null;
  keepProbeState(delivered: Record<string, unknown> | null): Promise<void>;
  noteRefused(marker: { etag: string | null; variant: string | null; buildId: string | null } | null): void;
}
export const REVALIDATION_PERSIST_MS: number;
export function makeStore(options?: Record<string, unknown>): RuleStore;
