/**
 * Migration 0363 (hotfix: the refund sweep under pg-safeupdate) pinned BY NAME. CC applies sim then prod on Juan's word;
 * nothing here touches a real database.
 *
 * THE CLAIM: 0363 re-emits 0359's F17 `catering_refund_observe_set` and F13 `catering_refund_sweep_begin`, each body
 * 0359's BYTE FOR BYTE except ` where true` on the one stamp statement, with 0359's signature, mode, search_path and
 * privileges, and changes nothing else.
 *   STATIC: the house header; one transaction; the two bodies diffed against 0359's TEXT (one substitution each); the
 *     definition header lines; the file's top-level statements; the revokes / grant = what 0359's privileges loop
 *     executes for the two; every fingerprint literal recomputed here.
 *   PGLITE (the REAL 0357 -> 0358 -> 0359 -> 0363, scripts/sql-harness-0359-lib.mjs): the bodies written, ACLs, owner;
 *     every pre-flight refusal by name; the behaviour (turn-on stamp, a resumed claim stamping every state row, busy,
 *     observe_not_recorded, sweep_end); the 0359 harness re-run on 0363's bodies (stage 0363).
 * WHAT PGLITE CANNOT PROVE: pg-safeupdate is not loadable here. The REST proof is the sim's (READY-refund-safeupdate.md):
 *   21000 before 0363 through the sim's PostgREST as service_role, a claim after it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PGliteInterface as PGlite } from "@electric-sql/pglite";
import * as libModule from "../scripts/sql-harness-0359-lib.mjs";
import * as kitModule from "../scripts/sql-harness-0359-kit.mjs";

const lib = libModule as unknown as {
  base(opts?: { upTo?: "base" | "0357" | "0358" | "0359" | "0363" }): Promise<PGlite>;
  one(db: PGlite, sql: string, params?: unknown[]): Promise<Record<string, unknown>>;
  rows(db: PGlite, sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>>;
  M0363: string;
};
type Pay = { id: string; pi: string; charge: string; amount: number };
const kit = kitModule as unknown as {
  rpc(db: PGlite, fn: string, args?: unknown[]): Promise<Record<string, unknown>>;
  asService<T>(db: PGlite, fn: () => Promise<T>): Promise<T>;
  world(db: PGlite): Promise<{ shop: string; quote(loc?: string): Promise<string>; pay(q: string, kind: string, amount: number): Promise<Pay> }>;
  begin(db: PGlite, paymentId: string): Promise<Record<string, unknown>>;
  elapse(db: PGlite, interval: string): Promise<void>;
};

const NAME = "0363_catering_refund_sweep_safeupdate";
const read = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8").replace(/\r\n/g, "\n");
const sql = read(NAME);
const m0359 = read("0359_catering_refund_mirror");
const code = sql.replace(/--[^\n]*/g, "");

const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");
const house = (b: string) => md5(b.replace(/[^\x21-\x7E]+/g, ""));
const exact = (b: string) => md5(b.replace(/\s*[\r\n]+\s*/g, "\n").replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""));

/** [header line(s) up to and including `$$`, body] of `<lead> public.<name>(` in a file; exactly one such definition. */
function def(text: string, lead: string, name: string): [string, string] {
  const head = `${lead} public.${name}(`;
  const at = text.indexOf(head);
  expect(at, `${name} in ${lead}`).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(head, at + 1), `${name} defined once`).toBe(-1);
  const open = text.indexOf("$$", at);
  const close = text.indexOf("$$", open + 2);
  expect(text.slice(close, close + 3)).toBe("$$;");
  return [text.slice(at, open + 2), text.slice(open + 2, close)];
}
const STMT = "update public.catering_refund_payment_state x set dirty_since = greatest(x.dirty_since, v_now);";
const FIXED = "update public.catering_refund_payment_state x set dirty_since = greatest(x.dirty_since, v_now) where true;";
const FNS = ["catering_refund_observe_set", "catering_refund_sweep_begin"] as const;

describe("0363 header and shape", () => {
  it("the house header and gate line, one transaction, the only 0363", () => {
    const lines = sql.split("\n");
    expect(lines[0]).toBe(`-- Migration ${NAME}`);
    expect(lines[1]).toBe("-- AUTHORED 2026-11-29 (hotfix 0363, CO CC Opus lead, for CC). NOT YET APPLIED -- GATE CC/JUAN: sim first, then prod on Juan's word.");
    const stamps = lines.slice(2, 6).filter((l) => /^-- APPLIED /.test(l));
    expect(stamps.every((l) => new RegExp(`^-- APPLIED TO (PROD|SIM) \\d{4}-\\d{2}-\\d{2}( UTC)? \\(schema_migrations version \\d{14}, name '${NAME}'\\)$`).test(l))).toBe(true);
    expect(code.match(/^begin;$/gm)).toHaveLength(1);
    expect(code.match(/^commit;$/gm)).toHaveLength(1);
    expect(sql.trimEnd().split("\n").filter((l) => l.trim() && !l.startsWith("--")).pop()).toBe("commit;");
    expect(readdirSync("supabase/migrations").filter((f) => f.startsWith("0363_"))).toEqual([`${NAME}.sql`]);
    expect(sql).not.toMatch(/\r/);
  });

  it("the header says why (pg-safeupdate on API requests, not the SQL editor) and that nothing else changes", () => {
    const header = sql.slice(0, sql.indexOf("\nbegin;\n"));
    expect(header).toMatch(/pg-safeupdate for API\s*\n?--\s*\(PostgREST\) requests/);
    expect(header).toMatch(/The SQL editor and direct connections[\s\S]*do not load\s*\n?--\s*pg-safeupdate/);
    expect(header).toMatch(/NOTHING ELSE CHANGES/);
  });

  it("top level: begin, the pre-flight, the two re-emissions, 0359's revokes / grant, the assertions, commit; nothing else", () => {
    // Statements at the top level (dollar bodies collapsed).
    const flat = code.replace(/\$\$[\s\S]*?\$\$/g, () => "$$BODY$$").split(";").map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
    expect(flat).toEqual([
      "begin",
      "do $$BODY$$",
      "create or replace function public.catering_refund_observe_set(p_on boolean) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$BODY$$",
      "create or replace function public.catering_refund_sweep_begin(p_limit integer) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$BODY$$",
      "revoke all on function public.catering_refund_observe_set(boolean) from public, anon, authenticated, service_role",
      "revoke all on function public.catering_refund_sweep_begin(integer) from public, anon, authenticated, service_role",
      "grant execute on function public.catering_refund_sweep_begin(integer) to service_role",
      "do $$BODY$$",
      "commit",
    ]);
  });
});

describe("the two bodies are 0359's, byte for byte, plus one ` where true`", () => {
  for (const name of FNS) {
    it(`${name}: body = 0359's body with exactly one substitution; header = 0359's with CREATE OR REPLACE`, () => {
      const [h59, b59] = def(m0359, "create function", name);
      const [h63, b63] = def(sql, "create or replace function", name);
      expect(b59.split(STMT)).toHaveLength(2);
      expect(b63).toBe(b59.replace(STMT, FIXED));
      expect(b63.split(" where true;")).toHaveLength(2);
      expect(h63).toBe(h59.replace(/^create function /, "create or replace function "));
      // The ONLY character-level difference.
      let i = 0;
      while (b59[i] === b63[i]) i++;
      expect(b63.slice(i, i + " where true".length)).toBe(" where true");
      expect(b63.slice(0, i) + b63.slice(i + " where true".length)).toBe(b59);
    });
  }

  it("0359's privileges loop puts observe_set in PRIVATE and sweep_begin in WORKER, the classes 0363 re-states", () => {
    const priv = m0359.slice(m0359.indexOf("-- PRIVATE: the owner only."), m0359.indexOf("-- WORKER: service_role only."));
    const work = m0359.slice(m0359.indexOf("-- WORKER: service_role only."), m0359.indexOf("end loop;\nend $$;", m0359.indexOf("-- WORKER: service_role only.")));
    expect(priv).toContain("'catering_refund_observe_set(boolean)'");
    expect(priv).not.toContain("sweep_begin");
    expect(work).toContain("'catering_refund_sweep_begin(integer)'");
    expect(work).not.toContain("observe_set");
    expect(priv).toContain("execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);");
    expect(work).toContain("execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);");
    expect(work).toContain("execute format('grant execute on function public.%s to service_role', f);");
  });

  it("every fingerprint literal is recomputed here: 0359's in the pre-flight, this file's in both blocks", () => {
    const [, o59] = def(m0359, "create function", "catering_refund_observe_set");
    const [, s59] = def(m0359, "create function", "catering_refund_sweep_begin");
    const [, o63] = def(sql, "create or replace function", "catering_refund_observe_set");
    const [, s63] = def(sql, "create or replace function", "catering_refund_sweep_begin");
    expect(sql).toContain(`('catering_refund_observe_set(boolean)', '${house(o59)}', '${exact(o59)}', '${house(o63)}', '${exact(o63)}', 'private')`);
    expect(sql).toContain(`('catering_refund_sweep_begin(integer)', '${house(s59)}', '${exact(s59)}', '${house(s63)}', '${exact(s63)}', 'worker')`);
    expect(sql).toContain(`('catering_refund_observe_set(boolean)', '${exact(o59)}', '${house(o63)}', '${exact(o63)}', 'private')`);
    expect(sql).toContain(`('catering_refund_sweep_begin(integer)', '${exact(s59)}', '${house(s63)}', '${exact(s63)}', 'worker')`);
    // The assertion's "take the where true out" check gives 0359's exact fingerprint back.
    expect(exact(o63.replace("v_now) where true;", "v_now);"))).toBe(exact(o59));
    expect(exact(s63.replace("v_now) where true;", "v_now);"))).toBe(exact(s59));
  });
});

// ── PGlite: the REAL chain ─────────────────────────────────────────────────────────────────────────────
const prosrc = async (db: PGlite, sig: string) => (await lib.one(db, "select prosrc from pg_proc where oid = $1::regprocedure", [`public.${sig}`])).prosrc as string;
const acl = async (db: PGlite, sig: string) => (await lib.one(db, "select proacl::text as a, proowner::regrole::text as o, prosecdef as d, proconfig::text as c from pg_proc where oid = $1::regprocedure", [`public.${sig}`]));
async function refused(db: PGlite, text: string): Promise<string> {
  try {
    await db.exec(text);
  } catch (e) {
    await db.exec("rollback");
    return String((e as Error).message);
  }
  throw new Error("0363 was not refused");
}

describe("PGlite: the REAL 0357 -> 0358 -> 0359 -> 0363", () => {
  it("writes the file's two bodies, keeps owner, mode, search_path and 0359's ACLs", async () => {
    const db = await lib.base({ upTo: "0359" });
    const before = { o: await acl(db, "catering_refund_observe_set(boolean)"), s: await acl(db, "catering_refund_sweep_begin(integer)") };
    await db.exec(lib.M0363);
    expect(await prosrc(db, "catering_refund_observe_set(boolean)")).toBe(def(sql, "create or replace function", "catering_refund_observe_set")[1]);
    expect(await prosrc(db, "catering_refund_sweep_begin(integer)")).toBe(def(sql, "create or replace function", "catering_refund_sweep_begin")[1]);
    expect(await acl(db, "catering_refund_observe_set(boolean)")).toEqual(before.o);
    expect(await acl(db, "catering_refund_sweep_begin(integer)")).toEqual(before.s);
    expect(before.o.d).toBe(true);
    expect(before.s.a).toMatch(/service_role=X\//);
    expect(before.o.a).not.toMatch(/service_role|anon|authenticated|=X\/[^,]*,/);
    const may = await lib.rows(db, `select r, has_function_privilege(r, 'public.catering_refund_sweep_begin(integer)', 'EXECUTE') as s,
      has_function_privilege(r, 'public.catering_refund_observe_set(boolean)', 'EXECUTE') as o from unnest(array['anon', 'authenticated', 'service_role']) r order by r`);
    expect(may).toEqual([{ r: "anon", s: false, o: false }, { r: "authenticated", s: false, o: false }, { r: "service_role", s: true, o: false }]);
    await db.close();
  }, 180_000);

  it("refuses by name: already applied, a later definer, a privilege drift, 0359 missing, an overload", async () => {
    const db = await lib.base({ upTo: "0363" });
    expect(await refused(db, lib.M0363)).toMatch(/0363: already applied/);
    await db.close();

    const d2 = await lib.base({ upTo: "0359" });
    const [h, b] = def(m0359, "create function", "catering_refund_sweep_begin");
    await d2.exec(`${h.replace(/^create function /, "create or replace function ")}${b.replace("'busy'", "'busy_'")}$$;`); // another definer's body
    expect(await refused(d2, lib.M0363)).toMatch(/0363: the live body of public\.catering_refund_sweep_begin\(integer\) .* is not 0359's -- a later definer exists/);
    await d2.close();

    const d3 = await lib.base({ upTo: "0359" });
    await d3.exec("grant execute on function public.catering_refund_observe_set(boolean) to service_role");
    expect(await refused(d3, lib.M0363)).toMatch(/0363: public\.catering_refund_observe_set\(boolean\) is no longer private/);
    await d3.close();

    const d4 = await lib.base({ upTo: "0359" });
    await d4.exec("grant execute on function public.catering_refund_sweep_begin(integer) to authenticated");
    expect(await refused(d4, lib.M0363)).toMatch(/0363: the privileges of public\.catering_refund_sweep_begin\(integer\) are not 0359's/);
    await d4.close();

    const d5 = await lib.base({ upTo: "0358" });
    expect(await refused(d5, lib.M0363)).toMatch(/0363: 0359 is not applied/);
    await d5.close();

    const d6 = await lib.base({ upTo: "0359" });
    await d6.exec("create function public.catering_refund_sweep_begin(p_limit integer, p_x integer) returns jsonb language sql as $$ select '{}'::jsonb $$");
    expect(await refused(d6, lib.M0363)).toMatch(/0363: catering_refund_observe_set \/ catering_refund_sweep_begin has more than one overload/);
    // A refusal leaves 0359's bodies in place.
    expect(await prosrc(d6, "catering_refund_sweep_begin(integer)")).toBe(def(m0359, "create function", "catering_refund_sweep_begin")[1]);
    await d6.close();
  }, 180_000);

  it("JJ2: refuses a declared attribute that is not 0359's (F17 STRICT, F13 STABLE, F13 PARALLEL SAFE, F17 config) and leaves it in place", async () => {
    for (const [alter, sig, attr] of [
      ["alter function public.catering_refund_observe_set(boolean) strict", "catering_refund_observe_set(boolean)", /STRICT true/],
      ["alter function public.catering_refund_sweep_begin(integer) stable", "catering_refund_sweep_begin(integer)", /volatility s/],
      ["alter function public.catering_refund_sweep_begin(integer) parallel safe", "catering_refund_sweep_begin(integer)", /parallel s/],
      ["alter function public.catering_refund_observe_set(boolean) set statement_timeout = '5s'", "catering_refund_observe_set(boolean)", /config/],
    ] as const) {
      const db = await lib.base({ upTo: "0359" });
      await db.exec(alter);
      const msg = await refused(db, lib.M0363);
      const esc = sig.replace(/[()]/g, "\\$&");
      // The search_path / mode check names a config drift first; every other drift is named by the attribute check.
      expect(msg, alter).toMatch(new RegExp(`0363: public\\.${esc} (is not declared as 0359 declared it|is not 0359's SECURITY DEFINER)`));
      if (!/set statement_timeout/.test(alter)) expect(msg, alter).toMatch(attr);
      // Refused: the attribute 0359's body would otherwise lose is still there, and the body is still 0359's.
      const a = await lib.one(db, "select proisstrict as s, provolatile as v, proparallel as p, proconfig::text as c from pg_proc where oid = $1::regprocedure", [`public.${sig}`]);
      if (/strict$/.test(alter)) expect(a.s).toBe(true);
      if (/stable$/.test(alter)) expect(a.v).toBe("s");
      if (/parallel safe$/.test(alter)) expect(a.p).toBe("s");
      expect(await prosrc(db, sig)).toBe(def(m0359, "create function", sig.split("(")[0]!)[1]);
      await db.close();
    }
  }, 300_000);

  it("behaves as 0359: the turn-on stamps every state row; a resumed claim stamps every state row; busy; not recorded; sweep_end", async () => {
    const db = await lib.base({ upTo: "0363" });
    const w = await kit.world(db);
    const pays: Pay[] = [];
    for (let i = 0; i < 3; i++) pays.push(await w.pay(await w.quote(), "deposit", 30000));
    for (const p of pays) await kit.begin(db, p.id); // one state row per payment
    expect((await lib.one(db, "select count(*)::int as n from public.catering_refund_payment_state")).n).toBe(3);

    expect(await kit.asService(db, () => kit.rpc(db, "catering_refund_sweep_begin", [50]))).toEqual({ claimed: false, reason: "observe_not_recorded" });
    const on = await kit.rpc(db, "catering_refund_observe_set", [true]);
    expect(on).toMatchObject({ transitions: 1, observe_on: true, stamped: 3 });
    const claim = await kit.asService(db, () => kit.rpc(db, "catering_refund_sweep_begin", [50]));
    expect(claim).toMatchObject({ claimed: true, resumed: true, resumed_rows: 3, transitions: 1 });
    const stamped = await lib.one(db, "select count(*) filter (where dirty_since >= $1::timestamptz)::int as n from public.catering_refund_payment_state", [claim.claimed_at]);
    expect(stamped.n).toBe(3);
    expect(await kit.asService(db, () => kit.rpc(db, "catering_refund_sweep_begin", [50]))).toEqual({ claimed: false, reason: "busy" });
    expect(await kit.asService(db, () => kit.rpc(db, "catering_refund_sweep_end", [claim.claim_id, 3, 0]))).toMatchObject({ result: "ended" });
    // Lease over, last claim recent and no transition since: NOT resumed, no stamp.
    await kit.elapse(db, "6 minutes");
    const next = await kit.asService(db, () => kit.rpc(db, "catering_refund_sweep_begin", [50]));
    expect(next).toMatchObject({ claimed: true, resumed: false, resumed_rows: 0 });
    const off = await kit.rpc(db, "catering_refund_observe_set", [false]);
    expect(off).toMatchObject({ observe_on: false, stamped: 0 });
    await db.close();
  }, 180_000);

  it("the 0359 harness base at stage 0363 carries 0363's bodies (REFUND_HARNESS_STAGE=0363)", async () => {
    const prev = process.env.REFUND_HARNESS_STAGE;
    process.env.REFUND_HARNESS_STAGE = "0363";
    try {
      const db = await lib.base();
      expect(await prosrc(db, "catering_refund_sweep_begin(integer)")).toContain("greatest(x.dirty_since, v_now) where true;");
      expect(await prosrc(db, "catering_refund_observe_set(boolean)")).toContain("greatest(x.dirty_since, v_now) where true;");
      await db.close();
    } finally {
      if (prev === undefined) delete process.env.REFUND_HARNESS_STAGE; else process.env.REFUND_HARNESS_STAGE = prev;
    }
    const plain = await lib.base();
    expect(await prosrc(plain, "catering_refund_sweep_begin(integer)")).not.toContain("where true");
    await plain.close();
  }, 180_000);

  it("scripts/sql-harness-0359.mjs runs green on 0363's bodies (every 0359 group, stage 0363)", () => {
    const out = execFileSync(process.execPath, ["scripts/sql-harness-0359.mjs"], {
      encoding: "utf8", timeout: 1_500_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, REFUND_HARNESS_STAGE: "0363" },
    });
    expect(out).toMatch(/0359 harness: \d+ groups, \d+ checks run, 0 failed/);
    expect(out).not.toMatch(/^(FAIL|not ok)/m);
  }, 1_600_000);
});
