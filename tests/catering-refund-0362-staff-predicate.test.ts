/**
 * Catering refunds Part B2 — 0362's staff predicate `catering_refund_notice_staff_ok` is 0358's
 * `catering_refund_actor_ok` (0358:113-125) WITHOUT `for share` (B2 takes no users lock) [B2-6] [Y4]: a text twin of
 * the two bodies, then the rule executed on PGlite carrying the real 0357 -> 0358 -> 0359 -> 0362 (synthetic rows).
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PGliteInterface as PGlite } from "@electric-sql/pglite";

import { notices } from "./helpers/refund-notices-pglite";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const read = (f: string) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
/** The body between `as $$` and `$$;` of the named function's definition in a migration file. */
function body(file: string, header: RegExp): string {
  const sql = read(file);
  const m = header.exec(sql);
  expect(m, `${file}: ${header}`).not.toBeNull();
  const open = sql.indexOf("as $$", m!.index);
  const close = sql.indexOf("$$;", open + 5);
  expect(open).toBeGreaterThan(m!.index);
  expect(close).toBeGreaterThan(open);
  return sql.slice(open + "as $$".length, close);
}
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

const B0358 = body("supabase/migrations/0358_catering_refund_roles.sql", /create or replace function public\.catering_refund_actor_ok\(p_actor_id uuid, p_shop_id uuid\)/);
const B0362 = body("supabase/migrations/0362_catering_refund_notices.sql", /create function public\.catering_refund_notice_staff_ok\(p_actor_id uuid, p_shop_id uuid\)/);

describe("the text twin [B2-6] [Y4]", () => {
  it("[B2-6] 0358's body without exactly ` for share` equals 0362's body", () => {
    expect(B0358.split(" for share").length - 1).toBe(1);
    expect(norm(B0358.replace(" for share", ""))).toBe(norm(B0362));
  });
  it("[Y4] 0362's body takes no lock", () => {
    expect(B0362).not.toMatch(/for share|for update|for key share|for no key update/i);
  });
});

describe("the predicate on PGlite [B2-6] [Y4]", () => {
  let db: PGlite;
  let shop: string;
  let other: string;
  beforeAll(async () => {
    db = await notices.base();
    shop = (await db.query<{ id: string }>("insert into public.locations (code, name) values ('S1', 'Shop S1') returning id")).rows[0]!.id;
    other = (await db.query<{ id: string }>("insert into public.locations (code, name) values ('S2', 'Shop S2') returning id")).rows[0]!.id;
  });
  afterAll(async () => {
    await db?.close();
  });

  let n = 0;
  async function user(role: string, { active = true, member = null as string | null, memberActive = true } = {}): Promise<string> {
    const id = (await db.query<{ id: string }>("insert into public.users (role, active, email, name) values ($1, $2, $3, $4) returning id",
      [role, active, `staff${++n}@example.test`, `Staff ${n}`])).rows[0]!.id;
    if (member) await db.query("insert into public.user_locations (user_id, location_id, active) values ($1, $2, $3)", [id, member, memberActive]);
    return id;
  }
  /** 0362's answer, and 0358's (the same rule with the lock) for the same row. */
  async function ok(actor: string | null, at: string | null): Promise<{ b2: boolean; b1: boolean }> {
    const r = await db.query<{ b2: boolean; b1: boolean }>(
      "select public.catering_refund_notice_staff_ok($1, $2) as b2, public.catering_refund_actor_ok($1, $2) as b1", [actor, at]);
    return r.rows[0]!;
  }

  it("[B2-6] an active owner / cgs -> true at any shop, with or without a membership, and with no shop", async () => {
    for (const role of ["owner", "cgs"]) {
      const u = await user(role);
      for (const at of [shop, other, null]) expect([role, await ok(u, at)]).toEqual([role, { b2: true, b1: true }]);
    }
  });

  it("[B2-6] moo / catering_mgr / gm / agm: an active membership at the shop -> true; another shop, none, or an inactive one -> false", async () => {
    for (const role of ["moo", "catering_mgr", "gm", "agm"]) {
      const member = await user(role, { member: shop });
      expect([role, "member", await ok(member, shop)]).toEqual([role, "member", { b2: true, b1: true }]);
      expect([role, "other shop", await ok(member, other)]).toEqual([role, "other shop", { b2: false, b1: false }]);
      expect([role, "no shop", await ok(member, null)]).toEqual([role, "no shop", { b2: false, b1: false }]);
      const none = await user(role);
      expect([role, "no membership", await ok(none, shop)]).toEqual([role, "no membership", { b2: false, b1: false }]);
      const lapsed = await user(role, { member: shop, memberActive: false });
      expect([role, "inactive membership", await ok(lapsed, shop)]).toEqual([role, "inactive membership", { b2: false, b1: false }]);
    }
  });

  it("[Y4] an inactive user -> false, whatever the role and membership", async () => {
    for (const role of ["owner", "cgs", "moo", "catering_mgr", "gm", "agm"]) {
      const u = await user(role, { active: false, member: shop });
      expect([role, await ok(u, shop)]).toEqual([role, { b2: false, b1: false }]);
    }
  });

  it("[B2-6] a shift_lead (or any other role) with a membership -> false; an unknown user or a null actor -> false", async () => {
    for (const role of ["shift_lead", "key_holder", "employee", "prep_mgr", "social_media_mgr"]) {
      const u = await user(role, { member: shop });
      expect([role, await ok(u, shop)]).toEqual([role, { b2: false, b1: false }]);
    }
    expect(await ok("00000000-0000-4000-8000-00000000dead", shop)).toEqual({ b2: false, b1: false });
    expect(await ok(null, shop)).toEqual({ b2: false, b1: false });
  });

  it("[Y4] the deployed 0362 function is stable and takes no lock (its live source)", async () => {
    const r = await db.query<{ src: string; vol: string }>(
      "select prosrc as src, provolatile as vol from pg_proc where oid = 'public.catering_refund_notice_staff_ok(uuid, uuid)'::regprocedure");
    expect(r.rows[0]!.vol).toBe("s");
    expect(r.rows[0]!.src).not.toMatch(/for share/i);
    expect(norm(r.rows[0]!.src)).toBe(norm(B0362));
  });
});
