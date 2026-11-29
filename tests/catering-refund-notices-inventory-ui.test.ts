/**
 * Catering refunds Part B2 — the inventory page's "Notices" section [BB-3] [B2-18] on the REAL 0362 (PGlite: the real
 * 0357 -> 0358 -> 0359 -> 0362, synthetic rows only), rendered as tests/catering-refund-inventory.test.ts renders it
 * (session and navigation mocked, the service client = the PGlite-backed client). CATERING_REFUNDS unset = no notice
 * read and no Notices section; set = ONE more read and the section; 0362 missing = B1's page; a failed read is said;
 * every Notices key in en and es. (The panel half of this suite is tests/catering-refund-notices-ui.test.ts, jsdom.)
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("server-only", () => ({}));
let client: SupabaseClient | null = null;
vi.mock("@/lib/supabase-server", () => ({
  getServiceRoleClient: () => {
    if (!client) throw new Error("catering-refund-notices-inventory-ui.test: no client set");
    return client;
  },
}));
let actorRole = "owner";
vi.mock("@/lib/session", () => ({
  requireSessionFromHeaders: async () => ({
    user: { id: "00000000-0000-4000-8000-0000000000f9", role: actorRole, language: "en" },
    session: {},
    role: actorRole,
    level: 9,
    locations: [],
  }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new Error("not found"); },
  redirect: (to: string) => { throw new Error(`redirect ${to}`); },
}));

import CateringRefundsInventoryPage from "@/app/admin/catering/refunds/page";
import en from "@/lib/i18n/en.json";
import es from "@/lib/i18n/es.json";
import { harnessKit as kit, refundClient, type RefundCall } from "./helpers/refund-pglite";
import { notices as N } from "./helpers/refund-notices-pglite";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const EN = en as Record<string, string>;
const ES = es as Record<string, string>;
const NOTICE_RPC = "catering_refund_notice_inventory";
const html = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#x27;");

beforeEach(() => {
  client = null;
  actorRole = "owner";
  vi.stubEnv("CATERING_REFUNDS_OBSERVE", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Observation on and live, one paid payment read complete; 0362 notices recorded ON when installed. */
async function population({ upTo = "0362" }: { upTo?: "0359" | "0362" } = {}) {
  const db = await N.base({ upTo });
  const w = await kit.world(db);
  await kit.observing(db);
  await kit.read(db, await w.pay(await w.quote(), "full", 10_000));
  if (upTo === "0362") await N.noticesSet(db, true);
  const calls: RefundCall[] = [];
  client = refundClient(db, { calls });
  return { db, calls };
}

describe("the inventory page's Notices section [BB-3] [B2-18]", () => {
  it("[BB-3] CATERING_REFUNDS unset: no notice read and no Notices section", async () => {
    vi.stubEnv("CATERING_REFUNDS", "");
    const c = await population();
    const out = renderToStaticMarkup(await CateringRefundsInventoryPage());
    expect(out).toContain('data-testid="refund-inventory"');
    expect(c.calls.map((x) => x.name)).toEqual(["catering_refund_inventory"]);
    expect(out).not.toContain("inventory-notices");
    expect(out).not.toContain(html(EN["admin.cateringRefunds.notices.heading"]!));
  });

  it("[B2-18] CATERING_REFUNDS=1 and 0362 installed: ONE more read and the Notices section", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await population();
    const out = renderToStaticMarkup(await CateringRefundsInventoryPage());
    expect(c.calls.map((x) => x.name)).toEqual(["catering_refund_inventory", NOTICE_RPC]);
    expect(out).toContain('data-testid="inventory-notices"');
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.heading"]!));
    expect(out).toContain('data-testid="inventory-notices-state"');
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.on"]!.split("{when}")[0]!));
    expect(out).not.toContain(html(EN["admin.cateringRefunds.notices.off"]!));
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.installed"]!));
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.reply_to_unset"]!));
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.last_observe"]!));
    expect(out).not.toContain('data-testid="inventory-notices-unavailable"');
    // counts and instants only: no address, no control that mutates
    expect(out).not.toMatch(/@example\.test/);
    for (const tag of ["<button", "<form", "<input", "<textarea", "<select"]) expect(out, tag).not.toContain(tag);
  });

  it("[FX-7] [FX-4] the OFF / maintenance settle counts and the obsoleted-by-recovery count are shown", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await population();
    await c.db.query(`update public.catering_refund_notice_control set off_settled_counts = '{"too_late:-": 2, "delivery_unknown:cutoff_reached": 1}'::jsonb`);
    const out = renderToStaticMarkup(await CateringRefundsInventoryPage());
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.off_settled"]!));
    const list = out.slice(out.indexOf('data-testid="inventory-notices-off-settled"'));
    expect(list).toContain("delivery_unknown:cutoff_reached 1");
    expect(list).toContain("too_late:- 2");
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.recovered"]!));
  });

  it("[B2-18] notices recorded OFF: the section says OFF", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await population();
    await N.noticesSet(c.db, false);
    const out = renderToStaticMarkup(await CateringRefundsInventoryPage());
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.off"]!));
  });

  it("[B2-18] [Juan Q2] the reply-to line says SET when CATERING_REFUND_REPLY_TO is an address, never its value", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    vi.stubEnv("CATERING_REFUND_REPLY_TO", "refund@example.test");
    await population();
    const out = renderToStaticMarkup(await CateringRefundsInventoryPage());
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.reply_to_set"]!));
    expect(out).not.toContain("refund@example.test");
  });

  it("[BB-3] CATERING_REFUNDS=1 but 0362 not installed: no Notices section (B1's page)", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await population({ upTo: "0359" });
    const out = renderToStaticMarkup(await CateringRefundsInventoryPage());
    expect(c.calls.map((x) => x.name)).toEqual(["catering_refund_inventory", NOTICE_RPC]);
    expect(out).toContain('data-testid="refund-inventory"');
    expect(out).not.toContain("inventory-notices");
  });

  it("[B2-18] a failed notice read says so (never an empty section)", async () => {
    vi.stubEnv("CATERING_REFUNDS", "1");
    const c = await population();
    client = refundClient(c.db, { rpc: { [NOTICE_RPC]: () => ({ data: null, error: { code: "XX000", message: "synthetic failure" } }) } });
    const out = renderToStaticMarkup(await CateringRefundsInventoryPage());
    expect(out).toContain('data-testid="inventory-notices-unavailable"');
    expect(out).toContain(html(EN["admin.cateringRefunds.notices.unavailable"]!));
    expect(out).not.toContain('data-testid="inventory-notices"');
  });

  it("[B2-18] every Notices text key of the page exists in en and es", () => {
    const page = readFileSync("app/admin/catering/refunds/page.tsx", "utf8");
    const keys = [...new Set([...page.matchAll(/"(admin\.cateringRefunds\.notices\.[a-z_]+)"/g)].map((m) => m[1]!))];
    expect(keys.length).toBeGreaterThanOrEqual(25);
    for (const k of keys) expect([k, typeof EN[k], typeof ES[k]]).toEqual([k, "string", "string"]);
    const enKeys = Object.keys(EN).filter((k) => k.startsWith("admin.cateringRefunds.notices.")).sort();
    expect(Object.keys(ES).filter((k) => k.startsWith("admin.cateringRefunds.notices.")).sort()).toEqual(enKeys);
  });
});
