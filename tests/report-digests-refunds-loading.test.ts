import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));
vi.mock("@/lib/supabase-server", () => ({ getServiceRoleClient: serviceClient }));
import { buildIO, loadCateringFacts, loadScopedCateringRefunds } from "@/lib/report-digests";
import { renderCateringDigest } from "@/lib/report-digests-compose";
import { formatCents } from "@/lib/i18n/format";
import { serverT } from "@/lib/i18n/server";

// W26/B140 (review r1): the daily catering digest reports every refund EVENT on the day it
// happened, at what THAT refund gave back (catering_payment_refund_events, migration 0333) —
// partial refunds included; never the whole payment on the day it flipped to refunded.
type Row = Record<string, unknown>;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function fakeSb(tables: Record<string, Row[]>, opts: { refundTableMissing?: string } = {}) {
  const calls: unknown[][] = [];
  const selects: Array<{ table: string; columns: string; filters: string[] }> = [];
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    const record = { table, columns: "", filters: [] as string[] };
    let missing = false;
    const q: Record<string, unknown> = {
      select: (c: string) => { record.columns = c; selects.push(record); if (opts.refundTableMissing && table === "catering_payment_refund_events") missing = true; return q; },
      order: () => q,
      eq: (k: string, v: unknown) => { record.filters.push(`eq:${k}`); rows = rows.filter(r => r[k] === v); return q; },
      neq: (k: string, v: unknown) => { rows = rows.filter(r => r[k] !== v); return q; },
      is: (k: string, v: unknown) => { rows = rows.filter(r => (r[k] ?? null) === v); return q; },
      in: (k: string, vs: unknown[]) => { rows = rows.filter(r => vs.includes(r[k])); return q; },
      gte: (k: string, v: string) => { record.filters.push(`gte:${k}`); rows = rows.filter(r => r[k] != null && String(r[k]) >= v); return q; },
      lte: (k: string, v: string) => { rows = rows.filter(r => r[k] != null && String(r[k]) <= v); return q; },
      lt: (k: string, v: string) => { rows = rows.filter(r => r[k] != null && String(r[k]) < v); return q; },
      not: () => q, or: () => q, limit: () => q,
      range: (a: number, b: number) => { rows = rows.slice(a, b + 1); return q; },
      maybeSingle: () => q,
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(missing ? { data: null, error: { code: opts.refundTableMissing, message: "relation catering_payment_refund_events does not exist" } } : { data: rows, error: null }).then(resolve, reject),
    };
    const traced: Record<string, unknown> = {};
    for (const [name, method] of Object.entries(q)) {
      traced[name] = (...args: unknown[]) => {
        if (name !== "then") calls.push([table, name, ...args]);
        const result = (method as (...params: unknown[]) => unknown)(...args);
        return result === q ? traced : result;
      };
    }
    return traced;
  };
  const rpc = (...args: unknown[]) => { calls.push(["rpc", ...args]); const r = { data: [], error: null }; const b: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => Promise.resolve(r).then(res), range: () => b, order: () => b }; return b; };
  return { calls, selects, sb: { from, rpc } as never };
}
// One $100 payment (p1): $10 refunded Tuesday 11-10, the remaining $90 Wednesday 11-11 (the
// row flipped to refunded Wednesday). A second payment (p2, $50) refunded whole Wednesday.
// A pre-0333 refunded row (p3) has no event and is never reported.
const tables = (eventsOrder: "in_order" | "reversed" = "in_order") => {
  const events = [
    { stripe_event_id: "evt_tue", payment_id: "p1", refunded_at: "2026-11-10T16:00:00Z", cumulative_refunded_cents: 1000 },
    { stripe_event_id: "evt_wed", payment_id: "p1", refunded_at: "2026-11-11T16:00:00Z", cumulative_refunded_cents: 10000 },
    { stripe_event_id: "evt_p2", payment_id: "p2", refunded_at: "2026-11-11T18:00:00Z", cumulative_refunded_cents: 5000 },
  ];
  return {
    locations: [],
    catering_quotes: [{ id: "q1", location_id: A }],
    catering_payment_refund_events: eventsOrder === "in_order" ? events : [...events].reverse(),
    catering_payments: [
      { id: "p1", quote_id: "q1", status: "refunded", amount_cents: 10000, paid_at: "2026-11-09T16:00:00Z" },
      { id: "p2", quote_id: "q1", status: "refunded", amount_cents: 5000, paid_at: "2026-11-11T16:00:00Z" },
      { id: "p3", quote_id: "q1", status: "refunded", amount_cents: 700, paid_at: "2026-11-11T17:00:00Z" },
    ],
  };
};

describe("catering digest refunds (W26/B140)", () => {
  // Snapshot recorded from local main 776c03cb (loader, translations and both renderers).
  it.each([undefined, "42P01"])("OFF matches pinned main for facts, ordered calls and mail (missing table %s)", async (refundTableMissing) => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ops.example.test");
    vi.stubEnv("CATERING_REFUND_DIGEST", "");
    vi.stubEnv("CATERING_REFUNDS", "1");
    try {
      const { sb, calls } = fakeSb({
        ...tables(),
        catering_refund_observed: [{ payment_id: "p1", status: "failed" }],
        catering_refund_notice_occurrences: [{ payment_id: "p1", kind: "staff_reversal" }],
        catering_refund_notices: [{ payment_id: "p2", state: "suppressed" }],
      }, { refundTableMissing });
      // The pinned main snapshot uses the directly invoked loader. The runner
      // also supplies a schedule reader; verify its extra queries separately.
      const facts = await loadCateringFacts(sb, "2026-11-12", new Date("2026-11-12T12:00:00Z"));
      const sha = (s: string) => createHash("sha256").update(s).digest("hex");
      const scope = { locations: [{ id: A, name: "Shop A" }], includeUnassigned: false };
      const mail = (["en", "es"] as const).map((language) => {
        const result = renderCateringDigest(facts, scope, { language, baseUrl: "https://ops.example.test" });
        return { language, html: sha(result.html), text: sha(result.text) };
      });
      expect(calls.some(([table, name]) => table === "rpc" && name === "catering_refund_digest_facts")).toBe(false);
      expect({ facts, calls, mail }).toMatchSnapshot();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("a $10 partial refund Tuesday is reported in Wednesday's digest as $10", async () => {
    const { sb } = fakeSb(tables());
    const facts = await loadCateringFacts(sb, "2026-11-11", new Date("2026-11-11T12:00:00Z"));
    expect(facts.refundsYesterday).toEqual([{ locationId: A, amountCents: 1000 }]);
  });
  it("the remaining $90 Wednesday is reported in Thursday's digest as $90 (not $100), beside a whole $50 refund", async () => {
    const { sb } = fakeSb(tables());
    const facts = await loadCateringFacts(sb, "2026-11-12", new Date("2026-11-12T12:00:00Z"));
    expect(facts.refundsYesterday).toEqual([{ locationId: A, amountCents: 9000 }, { locationId: A, amountCents: 5000 }]);
  });
  it("the per-event amount follows the events' own time, not the order the rows were stored in", async () => {
    const { sb } = fakeSb(tables("reversed"));
    const facts = await loadCateringFacts(sb, "2026-11-12", new Date("2026-11-12T12:00:00Z"));
    expect(facts.refundsYesterday).toEqual([{ locationId: A, amountCents: 9000 }, { locationId: A, amountCents: 5000 }]);
  });
  it.each(["42P01", "PGRST205"])("before 0333 is applied (%s), falls back to the pre-0333 read instead of failing the digest", async (code) => {
    const { sb, selects } = fakeSb(tables(), { refundTableMissing: code });
    const facts = await loadCateringFacts(sb, "2026-11-12", new Date("2026-11-12T12:00:00Z"));
    expect(selects.filter(s => s.table === "catering_payments").at(-1)?.filters).toContain("gte:paid_at");
    expect(facts.refundsYesterday).toEqual([{ locationId: A, amountCents: 5000 }, { locationId: A, amountCents: 700 }]);
  });
  // Review r2: a backfilled partial refund can carry a LATER (approximate, delivery) time than the
  // final refund's own event time. The amount follows the charge's cumulative figure, so the
  // final refund is still $90 — the payment's whole history is read, not only rows stamped
  // before the end of yesterday.
  it("a final refund is $90 even when the earlier $10 partial row is stamped after it (review r2)", async () => {
    const t = tables();
    t.catering_payment_refund_events = [
      { stripe_event_id: "audit:partial", payment_id: "p1", refunded_at: "2026-11-12T16:00:00Z", cumulative_refunded_cents: 1000 },
      { stripe_event_id: "evt_wed", payment_id: "p1", refunded_at: "2026-11-11T16:00:00Z", cumulative_refunded_cents: 10000 },
    ];
    const { sb } = fakeSb(t);
    const facts = await loadCateringFacts(sb, "2026-11-12", new Date("2026-11-12T12:00:00Z"));
    expect(facts.refundsYesterday).toEqual([{ locationId: A, amountCents: 9000 }]);
  });
});

describe("B3 scoped refund reader (transport fixture)", () => {
  const shop = { locationId: A, chargeEventCount: 1, chargeEventCents: 250, approximateDateCount: 0, issues: [] };
  const now = new Date("2026-11-12T12:00:00Z");
  const unavailable = (panelAvailable: boolean) => ({
    refundsYesterday: [], refundDigest: { kind: "unavailable", panelAvailable },
  });
  function client(result: unknown, throws = false) {
    const rpc = vi.fn(async () => {
      if (throws) throw new Error("connection lost");
      return result;
    });
    const fake = fakeSb(tables());
    const sb = { ...fake.sb as object, rpc } as never;
    return { sb, rpc, selects: fake.selects };
  }
  const coverage = { observation: "paused", noticesOn: false };
  const payload = { version: 2, source: "charge_events", checkedAt: now.toISOString(), coverage, shops: [shop] };
  it.each([
    ["2026-03-09", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"],
    ["2026-11-02", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
  ])("reads one snapshot between independent ET midnights on %s", async (today, start, end) => {
    const { sb, rpc, selects } = client({ data: payload, error: null });
    const facts = await loadScopedCateringRefunds(sb, today, now, [A, A]);
    expect(rpc.mock.calls).toEqual([["catering_refund_digest_facts", { p_start: start, p_end: end, p_as_of: now.toISOString(), p_scope: [A] }]]);
    expect(selects).toEqual([]);
    expect(facts).toEqual({ refundsYesterday: [], refundDigest: { kind: "live", shops: [shop], coverage, panelAvailable: process.env.CATERING_REFUNDS === "1" } });
  });
  it.each([
    { setting: "", observation: "paused", pausedCount: 1 },
    { setting: "1", observation: "active", pausedCount: 0 },
  ])("B3F-9a local observation off renders paused despite active database coverage (setting $setting yields $observation)", async ({ setting, observation, pausedCount }) => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ops.example.test");
    vi.stubEnv("CATERING_REFUND_DIGEST", "1");
    vi.stubEnv("CATERING_REFUNDS_OBSERVE", setting);
    try {
      const { sb } = client({ data: { ...payload, coverage: { observation: "active", noticesOn: true } }, error: null });
      serviceClient.mockReturnValue(sb);
      const io = buildIO(now);
      const today = "2026-11-12";
      const base = await io.cateringFacts(today);
      const refund = await io.cateringRefunds!(today, [A]);
      expect(refund.refundDigest).toMatchObject({ kind: "live", coverage: { observation, noticesOn: true } });
      const scope = { locations: [{ id: A, name: "Shop A" }], includeUnassigned: false };
      for (const language of ["en", "es"] as const) {
        const { html, text } = renderCateringDigest({ ...base, ...refund }, scope, { language, baseUrl: "https://ops.example.test" });
        const paused = serverT(language, "digest.catering.refund.observation_paused");
        for (const body of [html.replace(/&#0*39;|&#x27;|&apos;/gi, "'"), text]) {
          expect(body.split(paused)).toHaveLength(pausedCount + 1);
          expect(body).toContain(serverT(language, "digest.catering.refund.money_label"));
          expect(body.split(formatCents(250, language))).toHaveLength(2);
        }
      }
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([
    { ...payload, version: 1 }, { ...payload, source: "recovering" }, { ...payload, checkedAt: "bad" },
    { ...payload, shops: [] }, { ...payload, shops: [shop, shop] }, { ...payload, shops: [{ ...shop, locationId: null }] },
    { ...payload, shops: [{ ...shop, issues: [{ kind: "future_issue", count: 1 }] }] },
    { ...payload, shops: [{ ...shop, chargeEventCents: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...payload, shops: [{ ...shop, chargeEventCents: 0 }] },
    { ...payload, shops: [{ ...shop, approximateDateCount: 2 }] },
    { ...payload, shops: [{ ...shop, issues: [{ kind: "failed", count: 1, earlierSuccessDay: "2026-02-29" }] }] },
    { result: "refund_digest_not_installed" },
  ])("discards the whole refund section on contract drift with the panel off %#", async (data) => {
    vi.stubEnv("CATERING_REFUNDS", "");
    try {
      const { sb, selects } = client({ data, error: null });
      expect(await loadScopedCateringRefunds(sb, "2026-11-12", now, [A])).toEqual(unavailable(false));
      expect(selects).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });
  it("the runner uses legacy refund facts with the digest OFF even when creates and observation are ON", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ops.example.test");
    vi.stubEnv("CATERING_REFUNDS", "1");
    vi.stubEnv("CATERING_REFUNDS_OBSERVE", "1");
    vi.stubEnv("CATERING_REFUND_DIGEST", "");
    try {
      const { sb, calls } = fakeSb(tables());
      serviceClient.mockReturnValue(sb);
      const io = buildIO(now);
      expect(io.cateringRefunds).toBeUndefined();
      expect((await io.cateringFacts("2026-11-12")).refundsYesterday).toEqual([
        { locationId: A, amountCents: 9000 }, { locationId: A, amountCents: 5000 },
      ]);
      expect(calls.flat()).not.toContain("catering_refund_digest_facts");
    } finally { vi.unstubAllEnvs(); }
  });
  it.each(["", "1"])("supplies the quotes page's panel availability with digest ON and CATERING_REFUNDS=%j", async (setting) => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ops.example.test");
    vi.stubEnv("CATERING_REFUND_DIGEST", "1");
    vi.stubEnv("CATERING_REFUNDS", setting);
    try {
      const { sb } = client({ data: payload, error: null });
      serviceClient.mockReturnValue(sb);
      const facts = await buildIO(now).cateringRefunds!("2026-11-12", [A]);
      expect(facts.refundDigest).toMatchObject({ kind: "live", panelAvailable: setting === "1" });
    } finally { vi.unstubAllEnvs(); }
  });
  describe.each([
    { failure: "RPC error", reply: { data: null, error: { code: "PGRST202" } }, throws: false },
    { failure: "rejected payload", reply: { data: { ...payload, version: 1 }, error: null }, throws: false },
    { failure: "thrown transport error", reply: undefined, throws: true },
  ])("$failure", ({ reply, throws }) => {
    it.each([false, true])("B3O-4/B3F-2 unavailable figures give one verification route for yesterday (panel %s)", async (panelAvailable) => {
      vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ops.example.test");
      vi.stubEnv("CATERING_REFUND_DIGEST", "1");
      vi.stubEnv("CATERING_REFUNDS", panelAvailable ? "1" : "");
      try {
        const { sb, rpc, selects } = client(reply, throws);
        serviceClient.mockReturnValue(sb);
        const io = buildIO(now);
        const today = "2026-11-12";
        const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const scope = { locations: [{ id: A, name: "Shop A" }, { id: B, name: "Shop B" }], includeUnassigned: true };
        const refund = await io.cateringRefunds!(today, [A, B, null]);
        expect(refund).toEqual(unavailable(panelAvailable));
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(selects).toEqual([]);

        const base = await io.cateringFacts(today);
        const legacyRefunds = [{ locationId: A, amountCents: 9911 }, { locationId: B, amountCents: 9822 }, { locationId: null, amountCents: 9733 }];
        const facts = {
          ...base,
          ...refund,
          refundsYesterday: legacyRefunds,
          leads: [{
            id: "unassigned-order", contactName: "Catering order", company: null, eventDate: today, timeWindow: null, headcount: null,
            stage: "confirmed", leadSource: null, locationId: null, createdDay: today, followUpDate: null, externalRef: null,
            isDelivery: false, valueCents: 0, dueCents: 0, prep: null,
          }],
        };
        const copy = [
          {
            language: "en",
            missing: "We couldn't load yesterday's refund figures.",
            panel: "Before reimbursing a customer, open that order's refund panel and check whether any refunds failed or were canceled.",
            issuer: "Before reimbursing a customer, confirm with the person who issued that order's refunds in Stripe whether any failed or were canceled.",
          },
          {
            language: "es",
            missing: "No pudimos cargar las cifras de reembolsos de ayer.",
            panel: "Antes de devolverle dinero a un cliente, abre el panel de reembolsos de ese pedido y revisa si algún reembolso falló o se canceló.",
            issuer: "Antes de devolverle dinero a un cliente, confirma con la persona que emitió los reembolsos de ese pedido en Stripe si alguno falló o se canceló.",
          },
        ] as const;
        for (const { language, missing, panel, issuer } of copy) {
          const { html, text } = renderCateringDigest(facts, scope, { language, baseUrl: "https://ops.example.test" });
          const expected = panelAvailable ? panel : issuer;
          const opposite = panelAvailable ? issuer : panel;
          for (const body of [html.replace(/&#0*39;|&#x27;|&apos;/gi, "'"), text]) {
            expect(body.split(missing)).toHaveLength(2);
            expect(body.split(`${missing} ${expected}`)).toHaveLength(2);
            expect(body).not.toContain(opposite);
            expect(body).not.toContain(serverT(language, "digest.catering.refund.money_label"));
            for (const { amountCents } of legacyRefunds) expect(body).not.toContain(formatCents(amountCents, language));
            expect(body).toContain("Shop A");
            expect(body).toContain("Shop B");
            expect(body).toContain(serverT(language, "digest.catering.no_shop"));
          }
        }
      } finally { vi.unstubAllEnvs(); }
    });
  });
  it("the independent digest switch selects 0364 even with creates OFF; a missing RPC has no legacy fallback", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ops.example.test");
    vi.stubEnv("CATERING_REFUND_DIGEST", "1");
    vi.stubEnv("CATERING_REFUNDS", "");
    try {
      const { sb, rpc, selects } = client({ data: null, error: { code: "PGRST202" } });
      serviceClient.mockReturnValue(sb);
      const io = buildIO(now);
      expect(await io.cateringRefunds!("2026-11-12", [A])).toEqual(unavailable(false));
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(selects).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });
});
