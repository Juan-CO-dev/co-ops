/**
 * GET /api/cron/catering-refund-notices (refund Part B2, plan 2.7 / 2.10; BB-3, B2-1, B2-11, B2-14, Y1, AA1, A-6, A-13):
 * THE REAL ROUTE through THE REAL WORKER (lib/catering/refund-notices.ts) and THE REAL SQL (PGlite, 0357 -> 0358 ->
 * 0359 -> 0362). The service-client factory hands the route the PGlite-backed client; the provider is a KEY-AWARE fake
 * (separate counters for calls and accepted messages); the heartbeat is captured. No email, no network, fake keys.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGliteInterface as PGlite } from "@electric-sql/pglite";

const h = vi.hoisted(() => ({
  sb: null as unknown,
  factory: vi.fn(),
  audit: vi.fn<(input: { action: string; metadata?: Record<string, unknown> }) => Promise<void>>(async () => {}),
  send: vi.fn(),
  read: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase-server", () => ({ getServiceRoleClient: h.factory, createAuthedClient: h.factory }));
vi.mock("@/lib/audit", () => ({ audit: h.audit, auditChecked: async () => ({ ok: true }) }));
vi.mock("@/lib/email", () => ({ sendEmail: (...a: unknown[]) => h.send(...a), teamFrom: () => undefined }));
vi.mock("@/lib/catering/refund-observe", async (orig) => {
  const real = await orig<typeof import("@/lib/catering/refund-observe")>();
  return { ...real, runRefundRead: (...a: unknown[]) => h.read(...a) };
});

import { GET, maxDuration } from "@/app/api/cron/catering-refund-notices/route";
import { runRefundNotices, providerFingerprint } from "@/lib/catering/refund-notices";
import { refundClient } from "./helpers/refund-pglite";
import { keepAlive, kitRead, notices as N } from "./helpers/refund-notices-pglite";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const SECRET = "test-only-refund-notices-cron-secret";
const tick = () => GET(new NextRequest("http://localhost/api/cron/catering-refund-notices", { headers: { authorization: `Bearer ${SECRET}` } }));
const ID_SHAPED = /\b(pi|re|pyr|ch|py)_[A-Za-z0-9_]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMAILISH = /[^\s@"]+@[^\s@"]+\.[a-z]{2,}/i;

/** A key-aware fake provider (Resend's shape). */
function provider(answer: (n: number) => "accept" | "server" | "refuse" | "hang" = () => "accept") {
  const accepted = new Map<string, string>();
  const calls: Array<{ to: unknown; from: unknown; replyTo: unknown; key: unknown }> = [];
  const fn = async (input: { to: string; from?: string; replyTo?: string; idempotencyKey?: string }) => {
    calls.push({ to: input.to, from: input.from, replyTo: input.replyTo, key: input.idempotencyKey });
    const k = String(input.idempotencyKey);
    if (accepted.has(k)) return { id: accepted.get(k)! };
    const a = answer(calls.length);
    if (a === "hang") return new Promise(() => {});
    if (a === "refuse") return { error: "bad", code: "validation_error" };
    if (a === "server") return { error: "server", code: "application_error" };
    const id = `msg_${calls.length}`;
    accepted.set(k, id);
    return { id };
  };
  return { fn, calls, accepted };
}

/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- the .mjs kit's scene is untyped */
interface Ctx { db: PGlite; s: any }
async function setup({ on = true }: { on?: boolean } = {}): Promise<Ctx> {
  const db = await N.base();
  const s = await N.scene2(db, { on });
  h.sb = refundClient(db);
  h.read.mockImplementation(kitRead(db, s.stripe, s.payments));
  return { db, s };
}
const ENV = { CATERING_REFUND_EMAIL_ALLOWLIST: "*", PORTAL_MAGIC_LINK_ALLOWLIST: "*", CATERING_REFUND_STAFF_EMAIL: "1", RESEND_API_KEY: "re_fake_key_1",
  EMAIL_FROM: "Shop <noreply@example.test>" };

beforeEach(() => {
  h.factory.mockReset();
  h.factory.mockImplementation(() => h.sb);
  h.audit.mockClear();
  h.send.mockReset();
  h.read.mockReset();
  h.sb = null;
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("CATERING_SCAN_SECRET", "");
  vi.stubEnv("CATERING_REFUNDS", "1");
  vi.stubEnv("CATERING_REFUNDS_OBSERVE", "1");
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("notices_route_off (BB-3): the switches before anything else", () => {
  it("CATERING_REFUNDS unset: { skipped: refunds_off }, NO client created, no heartbeat", async () => {
    vi.stubEnv("CATERING_REFUNDS", "");
    const r = await tick();
    expect(await r.json()).toEqual({ skipped: "refunds_off" });
    expect(h.factory).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });
  it("maxDuration is 120 (the AA1 bound)", () => {
    expect(maxDuration).toBe(120);
  });
  it("0362 missing: 503 notices_unavailable + cron.failure", async () => {
    const db = await N.base({ upTo: "0359" });
    h.sb = refundClient(db);
    const r = await tick();
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: "notices_unavailable" });
    expect(h.audit.mock.calls.map(([a]) => a.action)).toEqual(["cron.failure"]);
  });
});

describe("a pass through the real SQL", () => {
  it("notices recorded OFF: { skipped: notices_not_recorded }, nothing sent", async () => {
    await setup({ on: false });
    const r = await tick();
    expect(await r.json()).toMatchObject({ skipped: "notices_not_recorded" });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("CATERING_REFUNDS_OBSERVE unset: MAINTENANCE, the dated ends only, nothing decided or sent [BB7]", async () => {
    const c = await setup();
    await N.mirror(c.db, c.s, c.s.p, [N.refund(c.s.p, 500)]);
    await N.observe(c.db);
    vi.stubEnv("CATERING_REFUNDS_OBSERVE", "");
    const r = await tick();
    expect(await r.json()).toMatchObject({ skipped: "maintenance" });
    expect(h.send).not.toHaveBeenCalled();
    expect((await N.deliveries(c.db)).map((d) => d.state).sort()).toEqual(["new", "new"]);
  });

  it("one acceptance per row whatever the retries; explicit from / to / key on every call; the heartbeat carries counts only", async () => {
    const c = await setup();
    const p = provider((n) => (n === 2 ? "server" : "accept"));
    h.send.mockImplementation(p.fn);
    await N.mirror(c.db, c.s, c.s.p, [N.refund(c.s.p, 500)]);
    await N.observe(c.db);
    await tick(); // decide both, send the staff notice
    await N.elapse2(c.db, "32 minutes"); await keepAlive(c.db);
    await tick(); // the receipt: read, begin_io, an uncertain answer
    await N.elapse2(c.db, "1 minute"); await keepAlive(c.db);
    await tick(); // the retry: the same key, accepted
    expect(p.accepted.size).toBe(2);
    expect(new Set(p.calls.map((x) => x.key)).size).toBe(2);
    expect(p.calls.every((x) => typeof x.from === "string" && x.from !== "" && typeof x.to === "string")).toBe(true);
    const states = (await N.deliveries(c.db)).map((d) => `${d.kind}:${d.state}:${d.attempts}`).sort();
    expect(states).toEqual(["customer_receipt:accepted:2", "staff_dashboard_refund:accepted:1"]);
    const beats = h.audit.mock.calls.map(([a]) => a).filter((a) => a.action === "cron.success" || a.action === "cron.failure");
    expect(beats.length).toBeGreaterThan(0);
    for (const b of beats) {
      expect(JSON.stringify(b.metadata)).not.toMatch(ID_SHAPED);
      expect(JSON.stringify(b.metadata)).not.toMatch(EMAILISH);
      expect(b.metadata?.job).toBe("catering-refund-notices");
    }
    const mails = h.audit.mock.calls.map(([a]) => a).filter((a) => a.action === "catering.refund.customer_email" || a.action === "catering.refund.staff_email");
    expect(mails.length).toBe(3);
    for (const m of mails) expect(JSON.stringify(m.metadata)).not.toMatch(EMAILISH);
  });

  it("a hung provider past the wait limit: uncertain, the row stays possibly_sent, no second call in that run [AA1]", async () => {
    const c = await setup();
    const p = provider(() => "hang");
    await N.mirror(c.db, c.s, c.s.p, [N.refund(c.s.p, 500)]);
    await N.observe(c.db);
    h.send.mockImplementation(provider().fn);
    await tick();
    await N.elapse2(c.db, "32 minutes"); await keepAlive(c.db);
    h.send.mockImplementation(p.fn);
    const counts = await runRefundNotices(h.sb as never, { deadlineMs: Date.now() + 100_000, env: ENV, waitMs: 50, read: h.read as never });
    expect(counts.uncertain).toBe(1);
    expect(p.calls.length).toBe(1);
    expect((await N.deliveries(c.db, "kind = 'customer_receipt'"))[0]!.state).toBe("possibly_sent");
  });

  it("the provider paused between begin_io's commit and the call while OFF commits: at most that one call; an old deployment with the env still set admits nothing after OFF [Y1] [A-6]", async () => {
    const c = await setup();
    await N.mirror(c.db, c.s, c.s.p, [N.refund(c.s.p, 500), N.refund(c.s.p, 400)]);
    await N.observe(c.db);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const calls: unknown[] = [];
    h.send.mockImplementation(async (input: unknown) => {
      calls.push(input);
      if (calls.length === 1) { await N.noticesSet(c.db, false); release(); } // OFF commits while the first call is in flight
      await gate;
      return { id: `msg_${calls.length}` };
    });
    await runRefundNotices(h.sb as never, { deadlineMs: Date.now() + 100_000, env: ENV, read: h.read as never });
    expect(calls.length).toBe(1);
    // "an old deployment": a second worker with every env switch still set, after OFF
    const again = await runRefundNotices(h.sb as never, { deadlineMs: Date.now() + 100_000, env: ENV, read: h.read as never });
    expect(again.claimed).toBe(false);
    expect(again.reason).toBe("notices_not_recorded");
    expect(calls.length).toBe(1);
  });

  it("a changed provider key across a restart: the retry makes NO call (provider_context_changed) [A-13]", async () => {
    const c = await setup();
    await N.mirror(c.db, c.s, c.s.p, [N.refund(c.s.p, 500)]);
    await N.observe(c.db);
    h.send.mockImplementation(provider().fn);
    await tick();
    await N.elapse2(c.db, "32 minutes"); await keepAlive(c.db);
    h.send.mockImplementation(provider(() => "server").fn);
    await tick();
    await N.elapse2(c.db, "1 minute"); await keepAlive(c.db);
    const p = provider();
    h.send.mockImplementation(p.fn);
    vi.stubEnv("RESEND_API_KEY", "re_rotated_key_2");
    await tick();
    expect(p.calls.length).toBe(0);
    const d = (await N.deliveries(c.db, "kind = 'customer_receipt'"))[0]!;
    expect([d.state, d.reason]).toEqual(["delivery_unknown", "provider_context_changed"]);
    expect(providerFingerprint("re_fake_key_1")).not.toBe(providerFingerprint("re_rotated_key_2"));
  });

  it("a definite refusal on the first attempt: send_failed; the tell follows at the next pass", async () => {
    const c = await setup();
    await N.mirror(c.db, c.s, c.s.p, [N.refund(c.s.p, 500)]);
    await N.observe(c.db);
    h.send.mockImplementation(provider().fn);
    await tick();
    await N.elapse2(c.db, "32 minutes"); await keepAlive(c.db);
    h.send.mockImplementation(provider(() => "refuse").fn);
    await tick();
    expect((await N.deliveries(c.db, "kind = 'customer_receipt'"))[0]!.state).toBe("send_failed");
    h.send.mockImplementation(provider().fn);
    await tick();
    expect((await N.deliveries(c.db, "kind = 'staff_tell_customer'")).map((d) => d.state)).toEqual(["accepted"]);
  });
});

describe("static: the route's laws (B2-14)", () => {
  const code = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const src = code("app/api/cron/catering-refund-notices/route.ts");
  const worker = code("lib/catering/refund-notices.ts");
  it("checks CATERING_REFUNDS before any client; never claimCronRoute, the jobs registry, the job watch or watchSiblings", () => {
    expect(src.indexOf("cateringRefundsOn(process.env)")).toBeLessThan(src.indexOf("getServiceRoleClient()"));
    for (const banned of ["claimCronRoute", "jobs-registry", "job-watch", "watchSiblings", "createRefund"]) {
      expect(src).not.toContain(banned);
      expect(worker).not.toContain(banned);
    }
  });
  it("lib/email.ts is untouched by B2 (no transport change) [AA1]", () => {
    expect(readFileSync("lib/email.ts", "utf8")).not.toMatch(/refund/i);
  });
});
