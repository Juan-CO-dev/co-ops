/**
 * Catering refunds Part B2 — the REAL 0362 SQL under the app's own code: a PGlite database carrying the REAL
 * 0357 -> 0358 -> 0359 -> 0362 (scripts/sql-harness-0362-lib.mjs), the 0362 scenario kit typed for TypeScript, and
 * tests/helpers/refund-pglite.ts's PostgREST-shaped client over it. SYNTHETIC ROWS ONLY; no network, no email.
 */
import type { PGliteInterface as PGlite } from "@electric-sql/pglite";

import * as lib from "../../scripts/sql-harness-0362-lib.mjs";
import * as kit from "../../scripts/sql-harness-0362-kit.mjs";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const notices = {
  base: (lib as any).base0362 as (opts?: { upTo?: "0359" | "0362" }) => Promise<PGlite>,
  M0362: (lib as any).M0362 as string,
  scene2: (kit as any).scene2 as (db: PGlite, opts?: Record<string, unknown>) => Promise<any>,
  mirror: (kit as any).mirror as (db: PGlite, s: any, p: any, refunds: any[]) => Promise<any>,
  refund: (kit as any).refund as (p: any, amount: number, opts?: Record<string, unknown>) => any,
  observe: (kit as any).observe as (db: PGlite, limit?: number) => Promise<any>,
  elapse2: (kit as any).elapse2 as (db: PGlite, interval: string) => Promise<void>,
  noticesSet: (kit as any).noticesSet as (db: PGlite, on: boolean) => Promise<any>,
  read: (kit as any).read as (db: PGlite, p: any, opts?: Record<string, unknown>) => Promise<any>,
  fx: (kit as any).fx as (db: PGlite, sql: string, params?: unknown[]) => Promise<any>,
  rpc: (kit as any).rpc as (db: PGlite, fn: string, args?: unknown[]) => Promise<any>,
  deliveries: (kit as any).deliveries as (db: PGlite, where?: string, params?: unknown[]) => Promise<Array<Record<string, any>>>,
};

/** "The sweep kept claiming on schedule" (F3 stays live while time moves). */
export const keepAlive = (db: PGlite) =>
  notices.fx(db, "update public.catering_refund_observation set last_claim_at = clock_timestamp() - interval '1 minute', lease_until = null");

/**
 * The B1 read the worker makes before a receipt, through 0359's REAL F5 / F6 with the refund objects the test's
 * "Stripe" holds (the worker's `read` seam: the Stripe HTTP leg is B1's own, proven by B1's suites).
 */
export function kitRead(db: PGlite, stripe: Map<string, any[]>, payments: Map<string, any>, { fail = () => false }: { fail?: (paymentId: string) => boolean } = {}) {
  return async (_sb: unknown, paymentId: string) => {
    const p = payments.get(paymentId);
    if (!p || fail(paymentId)) return { result: "not_complete", readToken: null } as any;
    const r = await notices.read(db, p, { refunds: stripe.get(paymentId) ?? [] });
    return { result: r.result, readToken: r.read_token ?? null } as any;
  };
}
