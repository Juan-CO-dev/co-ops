/**
 * B1's sweep route WITH 0362 installed (refund Part B2) [B2-24] [BB9] [O3-6] [AA2]: THE REAL ROUTE through THE REAL
 * WORKER and THE REAL SQL (PGlite, 0357 -> 0358 -> 0359 -> 0362), the Stripe HTTP fake, the heartbeat captured.
 *
 *   CATERING_REFUNDS unset: NO `catering_refund_notice_observe` call; the heartbeat has exactly B1's keys
 *   CATERING_REFUNDS=1 and a claimed run: exactly ONE observe call, after the sweep's reads and its pass end, before the
 *     heartbeat; `notices_observed` (a number) and every other field as the run without it
 *   an observe error, a missing 0362, a hung observe (the route's 5 s wait limit): one `notices_observe` reason and
 *     NOTHING else changes (HTTP status, heartbeat action, every other field = the no-observe golden)
 *   not claimed (busy, observation not recorded) or the sweep throwing: no observe call
 * SYNTHETIC rows, fake keys, no network, no email.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGliteInterface as PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";

const h = vi.hoisted(() => ({
  sb: null as unknown,
  factory: vi.fn(),
  events: [] as string[],
  audit: vi.fn<(input: { action: string; metadata?: Record<string, unknown> }) => Promise<void>>(async () => {}),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({ getServiceRoleClient: h.factory, createAuthedClient: h.factory }));
vi.mock("@/lib/audit", () => ({ audit: h.audit, auditChecked: async () => ({ ok: true }) }));

import { GET } from "@/app/api/cron/catering-refund-sweep/route";
import { harnessKit as kit, refundClient, type RefundCall, type RefundClientOpts } from "./helpers/refund-pglite";
import { notices as N } from "./helpers/refund-notices-pglite";
import { stripeHttpFake, type StripeHttpFake } from "./stripe-http-fake";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const SECRET = "test-only-refund-sweep-observe-secret";
const KEY = "sk_test_fake_refund_sweep_observe_S1";
const OBSERVE = "catering_refund_notice_observe";
const B1_KEYS = [
  "begin_failed", "bound", "cancelled_unarmed", "complete", "dirty", "gets", "ineligible", "job", "ledger_rows_read", "left_a", "left_c",
  "left_stale_unarmed", "never_read", "not_complete", "oldest_unchecked_at", "pass_end_stamped", "passes", "record_failed", "replaced",
  "resumed", "resumed_rows", "transitions", "unconfirmed"];
/** The fields a run's own clock writes: present in both runs, compared by shape (two databases, two clocks). */
const INSTANTS = ["oldest_unchecked_at"];

type Answer = { data: unknown; error: { code?: string; message: string; name?: string } | null };
interface Ctx { db: PGlite; sb: SupabaseClient; calls: RefundCall[]; stripe: StripeHttpFake }
interface WorldOpts {
  upTo?: "0359" | "0362";
  observe?: boolean;
  noticesOn?: boolean;
  rpc?: RefundClientOpts["rpc"];
  /** Wrap the client the route gets (e.g. a hung observe). */
  wrap?: (sb: SupabaseClient, calls: RefundCall[]) => SupabaseClient;
}

/** One paid payment with one Stripe refund, observation on and live; 0362 notices recorded ON unless told. */
async function world({ upTo = "0362", observe = true, noticesOn = true, rpc, wrap }: WorldOpts = {}): Promise<Ctx> {
  const db = await N.base({ upTo });
  const w = await kit.world(db);
  if (observe) await (kit as unknown as { observing: (db: PGlite) => Promise<unknown> }).observing(db);
  if (upTo === "0362" && noticesOn) await N.noticesSet(db, true);
  const calls: RefundCall[] = [];
  const base = refundClient(db, { calls, rpc, onCall: (c) => { if (c.phase === "before") h.events.push(`${c.kind}:${c.name}`); } });
  const sb = wrap ? wrap(base, calls) : base;
  const stripe = stripeHttpFake();
  stripe.account(KEY);
  vi.stubGlobal("fetch", stripe.fetch);
  const p = await w.pay(await w.quote(), "full", 8_000);
  stripe.world.addPaymentIntent({ id: p.pi, account: KEY, chargeId: p.charge, amountCaptured: 8_000 });
  stripe.world.addRefund({ paymentIntentId: p.pi, amount: 1_500 });
  h.sb = sb;
  return { db, sb, calls, stripe };
}

const tick = () => GET(new NextRequest("http://localhost/api/cron/catering-refund-sweep", { headers: { authorization: `Bearer ${SECRET}` } }));
const observes = (c: Ctx) => c.calls.filter((x) => x.kind === "rpc" && x.name === OBSERVE);
const heartbeats = () => h.audit.mock.calls.map(([a]) => a).filter((a) => a.action === "cron.success" || a.action === "cron.failure");

interface Run { status: number; body: Record<string, unknown>; action: string | null; meta: Record<string, unknown> | null }
async function run(): Promise<Run> {
  const res = await tick();
  const body = (await res.json()) as Record<string, unknown>;
  const beats = heartbeats();
  expect(beats.length).toBeLessThanOrEqual(1);
  return { status: res.status, body, action: beats[0]?.action ?? null, meta: (beats[0]?.metadata as Record<string, unknown> | undefined) ?? null };
}
/** The run without CATERING_REFUNDS on a fresh, identical world: the golden. */
async function golden(opts: WorldOpts = {}): Promise<Run> {
  vi.stubEnv("CATERING_REFUNDS", "");
  await world({ ...opts, rpc: undefined, wrap: undefined });
  const g = await run();
  h.audit.mockClear();
  h.events.length = 0;
  vi.stubEnv("CATERING_REFUNDS", "1");
  expect(g.meta).not.toBeNull();
  // a real pass: one payment read complete, its refund fetched, the pass end stamped
  expect([g.status, g.action, g.meta]).toMatchObject([200, "cron.success", { passes: 1, complete: 1, pass_end_stamped: true }]);
  expect(g.meta!.gets).toEqual(expect.any(Number));
  expect(g.meta!.gets as number).toBeGreaterThan(0);
  return g;
}
/** `r` equals the golden in everything but the one notices field, which must be `extra`. */
function sameAsGolden(r: Run, g: Run, extra: Record<string, unknown>) {
  expect(r.status).toBe(g.status);
  expect(r.action).toBe(g.action);
  const meta = { ...r.meta! };
  for (const [k, v] of Object.entries(extra)) {
    if (typeof v === "function") expect((v as (x: unknown) => boolean)(meta[k]), k).toBe(true);
    else expect(meta[k], k).toEqual(v);
    delete meta[k];
  }
  expect(Object.keys(meta).sort()).toEqual(Object.keys(g.meta!).sort());
  const strip = (m: Record<string, unknown>) => Object.fromEntries(Object.entries(m).filter(([k]) => !INSTANTS.includes(k)));
  expect(strip(meta)).toEqual(strip(g.meta!));
  for (const k of INSTANTS) expect([k, meta[k] === null, typeof meta[k]]).toEqual([k, g.meta![k] === null, typeof g.meta![k]]);
  // the answer carries the same counts as the heartbeat
  expect((r.body as { counts?: unknown }).counts).toEqual(r.meta);
  expect(r.body.ok).toBe(g.body.ok);
}

beforeEach(() => {
  h.factory.mockReset();
  h.factory.mockImplementation(() => h.sb);
  h.audit.mockReset();
  h.audit.mockImplementation(async (a) => { h.events.push(`audit:${a.action}`); });
  h.events.length = 0;
  h.sb = null;
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("CATERING_SCAN_SECRET", "");
  vi.stubEnv("CATERING_REFUNDS_OBSERVE", "1");
  vi.stubEnv("CATERING_REFUNDS", "");
  vi.stubEnv("STRIPE_SECRET_KEY__S1", KEY);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET__S1", "whsec_fake_sweep_observe_s1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("sweep_route_off_parity [B2-24] [O3-6]", () => {
  it("[B2-24] [O3-6] CATERING_REFUNDS unset: no observe call, the heartbeat has exactly B1's keys", async () => {
    const c = await world();
    const r = await run();
    expect(r.status).toBe(200);
    expect(r.action).toBe("cron.success");
    expect(observes(c)).toHaveLength(0);
    expect(Object.keys(r.meta!).sort()).toEqual(B1_KEYS);
    expect(r.meta).not.toHaveProperty("notices_observed");
    expect(r.meta).not.toHaveProperty("notices_observe");
    // nothing of B2 was sighted (the control row never saw an observe)
    const ctl = (await c.db.query<{ last_observe_at: Date | null }>("select last_observe_at from public.catering_refund_notice_control")).rows[0]!;
    expect(ctl.last_observe_at).toBeNull();
  });
  it("[O3-6] any value but exactly \"1\" is off", async () => {
    for (const v of ["0", "true", " 1"]) {
      vi.stubEnv("CATERING_REFUNDS", v);
      const c = await world();
      const r = await run();
      expect([v, observes(c).length, Object.keys(r.meta!).sort()]).toEqual([v, 0, B1_KEYS]);
      h.audit.mockClear();
    }
  });
});

describe("CATERING_REFUNDS=1 on a claimed run [AA2] [BB9]", () => {
  it("[AA2] [BB9] ONE observe call after the reads and the pass end, before the heartbeat; notices_observed; the rest = the golden", async () => {
    const g = await golden();
    const c = await world();
    const r = await run();
    expect(observes(c)).toHaveLength(1);
    expect(observes(c)[0]!.args).toEqual({ p_limit: 500 });
    const iObserve = h.events.indexOf(`rpc:${OBSERVE}`);
    const iRead = h.events.lastIndexOf("rpc:catering_refund_record_read");
    const iEnd = h.events.lastIndexOf("rpc:catering_refund_sweep_end");
    const iBeat = h.events.indexOf("audit:cron.success");
    expect(iRead).toBeGreaterThanOrEqual(0);
    expect(iRead).toBeLessThan(iObserve);
    expect(iEnd).toBeLessThan(iObserve);
    expect(iObserve).toBeLessThan(iBeat);
    expect(h.events.slice(iObserve + 1, iBeat)).toEqual([]); // nothing between the sighting and the heartbeat
    sameAsGolden(r, g, { notices_observed: (v: unknown) => typeof v === "number" && v >= 1 });
    expect(r.meta).not.toHaveProperty("notices_observe");
    // B2 recorded the sighting in the same pass
    const ctl = (await c.db.query<{ last_observe_at: Date | null }>("select last_observe_at from public.catering_refund_notice_control")).rows[0]!;
    expect(ctl.last_observe_at).not.toBeNull();
  });

  it("[BB9] notices recorded OFF: the observe answers `notices_off`, a reason, and nothing else changes", async () => {
    const g = await golden({ noticesOn: false });
    const c = await world({ noticesOn: false });
    const r = await run();
    expect(observes(c)).toHaveLength(1);
    sameAsGolden(r, g, { notices_observe: "notices_off" });
  });
});

describe("failure modes never change the sweep's outcome [AA2] [BB9]", () => {
  it("[AA2] the observe rpc returns an error -> notices_observe: error", async () => {
    const g = await golden();
    const c = await world({ rpc: { [OBSERVE]: () => ({ data: null, error: { code: "XX000", message: "synthetic failure" } }) } });
    const r = await run();
    expect(observes(c)).toHaveLength(1);
    sameAsGolden(r, g, { notices_observe: "error" });
  });

  it("[AA2] the observe rpc throws -> notices_observe: error", async () => {
    const g = await golden();
    const c = await world({ rpc: { [OBSERVE]: () => { throw new Error("synthetic transport failure"); } } });
    const r = await run();
    expect(observes(c)).toHaveLength(1);
    sameAsGolden(r, g, { notices_observe: "error" });
  });

  it("[AA2] 0362 not installed (the 0359 base) -> notices_observe: not_installed", async () => {
    const g = await golden({ upTo: "0359" });
    const c = await world({ upTo: "0359" });
    const r = await run();
    expect(observes(c)).toHaveLength(1);
    sameAsGolden(r, g, { notices_observe: "not_installed" });
  });

  it("[AA2] the observe hangs: the route's 5 s wait limit -> notices_observe: wait_limit", async () => {
    const g = await golden();
    const seen: { signal: AbortSignal | null } = { signal: null };
    const hung = (sb: SupabaseClient, calls: RefundCall[]): SupabaseClient => {
      const real = sb as unknown as { from: (t: string) => unknown; rpc: (fn: string, args?: Record<string, unknown>) => unknown };
      return {
        from: (t: string) => real.from(t),
        rpc: (fn: string, args: Record<string, unknown> = {}) => {
          if (fn !== OBSERVE) return real.rpc(fn, args);
          calls.push({ kind: "rpc", name: fn, args });
          h.events.push(`rpc:${fn}`);
          return {
            abortSignal: (sig: AbortSignal) => {
              seen.signal = sig;
              return new Promise<Answer>((resolve) => {
                sig.addEventListener("abort", () => resolve({ data: null, error: { name: "AbortError", message: "aborted" } }), { once: true });
              });
            },
          };
        },
      } as unknown as SupabaseClient;
    };
    const c = await world({ wrap: hung });
    const t0 = Date.now();
    const r = await run();
    const waited = Date.now() - t0;
    expect(observes(c)).toHaveLength(1);
    expect(seen.signal).not.toBeNull();
    expect(seen.signal!.aborted).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(4_900);
    sameAsGolden(r, g, { notices_observe: "wait_limit" });
  }, 60_000);
});

describe("no observe when the sweep did not run a claimed pass [AA2]", () => {
  it("[AA2] busy (a live claim): { skipped: busy }, no observe, no heartbeat", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await world();
    await kit.rpc(c.db, "catering_refund_sweep_begin", [50]); // another run holds the lease
    const r = await run();
    expect([r.status, r.body]).toEqual([200, { skipped: "busy" }]);
    expect(observes(c)).toHaveLength(0);
    expect(r.action).toBeNull();
  });

  it("[AA2] observation not recorded: { skipped: observe_not_recorded }, no observe", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await world({ observe: false, noticesOn: false });
    const r = await run();
    expect([r.status, r.body]).toEqual([200, { skipped: "observe_not_recorded" }]);
    expect(observes(c)).toHaveLength(0);
    expect(r.action).toBeNull();
  });

  it("[AA2] the sweep throws (catering_refund_sweep_begin errors): 500 sweep_failed, no observe", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await world({ rpc: { catering_refund_sweep_begin: () => ({ data: null, error: { code: "XX000", message: "synthetic failure" } }) } });
    const res = await tick();
    expect([res.status, ((await res.json()) as { code?: string }).code]).toEqual([500, "sweep_failed"]);
    expect(observes(c)).toHaveLength(0);
    expect(heartbeats().map((b) => [b.action, b.metadata])).toEqual([["cron.failure", { job: "catering-refund-sweep", error: "sweep_failed" }]]);
  });

  for (const refunds of ["", "1"]) {
    it(`[FX-11] the service-client factory throws (CATERING_REFUNDS=${JSON.stringify(refunds)}): 500 sweep_failed + ONE cron.failure, exactly as main`, async () => {
      vi.stubEnv("CATERING_REFUNDS", refunds);
      h.factory.mockImplementation(() => { throw new Error("synthetic: SUPABASE_SERVICE_ROLE_KEY missing"); });
      const res = await tick();
      expect([res.status, ((await res.json()) as { code?: string }).code]).toEqual([500, "sweep_failed"]);
      expect(heartbeats().map((b) => [b.action, b.metadata])).toEqual([["cron.failure", { job: "catering-refund-sweep", error: "sweep_failed" }]]);
      expect(h.factory).toHaveBeenCalledTimes(1);
    });
  }
});

describe("the route still imports no mail module [B2-24]", () => {
  it("[B2-24] no @/lib/email, resend or watchSiblings in the route's text", () => {
    const src = readFileSync("app/api/cron/catering-refund-sweep/route.ts", "utf8");
    for (const banned of ["@/lib/email", "resend", "watchSiblings"]) expect([banned, src.toLowerCase().includes(banned.toLowerCase())]).toEqual([banned, false]);
    const imports = [...src.matchAll(/^import [^;]*? from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["@/lib/api-helpers", "@/lib/audit", "@/lib/catering/refund-observe", "@/lib/catering/refunds-shared", "@/lib/cron-auth", "@/lib/supabase-server", "next/server"]);
  });
});
