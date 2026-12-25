/** Marks options that read probe rules without running them yet. */
export declare const HOLD_PROBE_RULES: unique symbol;

import type { RuleStore } from './store.js';

export function resolveRules(
  options: Record<string, unknown>,
  store: RuleStore,
  context?: { timeoutMs?: number; pulseAuth?: string | null },
): Promise<{
  firewall: Array<Record<string, unknown>>;
  synchronization?: { buildId: string | null; matched: boolean; mapRules: 'ready' | 'pending' | 'unknown'; etag: string | null };
  source: { ok: boolean; origin: 'api' | 'cache' | 'bundled' | 'empty'; reason?: string };
  /** When the rules service last delivered or confirmed the rules in force (epoch ms), or null when unknown. */
  fetchedAt: number | null;
}>;
export function bundledFetchedAt(rules: unknown): number | null;
