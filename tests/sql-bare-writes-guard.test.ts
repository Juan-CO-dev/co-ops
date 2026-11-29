/**
 * THE GUARD (hotfix 0363): no migration leaves a function whose body holds an UPDATE or a DELETE with no WHERE clause.
 *
 * Supabase loads pg-safeupdate for API (PostgREST) requests: inside one, such a statement raises 21000 ("UPDATE requires
 * a WHERE clause"), also inside a SECURITY DEFINER function or a trigger the request reached. The SQL editor, direct
 * connections and PGlite do not load it, so no harness sees it. 0359's F13 failed every sweep in prod this way
 * (2026-11-29); 0363 re-emits it (and F17) with `where true`. A statement that must touch every row says `where true`.
 *
 * Offline and pure: scripts/sql-bare-writes.mjs reads the migration files (comments stripped, literals blanked, WHERE at
 * the statement's own parenthesis depth) and replays them in order, so a body a later file replaces or drops no longer
 * counts. Dynamic SQL (`execute '...'`) is a literal and is not scanned: the bodies that execute one are pinned below so a
 * new one is read by a person.
 *
 * ALLOWLIST: empty. An entry may only name a function that a person runs in SQL and no API role can reach (no EXECUTE
 * for anon / authenticated / service_role, not a trigger on a table the API writes), with that reason.
 */
import { describe, expect, it } from "vitest";
// Plain ESM module (typed by the cast below).
import * as scanner from "../scripts/sql-bare-writes.mjs";

type Write = { kind: "update" | "delete"; table: string; where: boolean; offset: number; text: string };
type Def = { op: "create"; name: string; args: string | null; file: string; line: number; trigger: boolean; definer: boolean; writes: (Write & { line: number })[]; dynamic: boolean };
type Hit = { fn: string; file: string; line: number; kind: string; table: string; trigger: boolean; definer: boolean; text: string };
const S = scanner as unknown as {
  writesOf(body: string): Write[];
  definitionsOf(text: string, file?: string): (Def | { op: "drop"; name: string; args: string | null })[];
  scanMigrations(files: { file: string; text: string }[]): { live: Map<string, Def>; all: Def[] };
  bare(defs: Def[]): Hit[];
  migrationFiles(): { file: string; text: string }[];
  argTypes(list: string): string;
};

/** fn(args) -> why a person runs it only in SQL. EMPTY. */
const ALLOWLIST: Record<string, string> = {};

const files = S.migrationFiles();
const { live, all } = S.scanMigrations(files);

describe("the guard: no function the migrations leave holds an UPDATE / DELETE without WHERE", () => {
  it("reads every migration's functions (the parser found every line-start CREATE FUNCTION)", () => {
    for (const f of files) {
      const raw = (f.text.match(/^\s*create\s+(or\s+replace\s+)?function/gim) ?? []).length;
      const parsed = S.definitionsOf(f.text, f.file).filter((d) => d.op === "create").length;
      expect(parsed, f.file).toBe(raw);
    }
    expect(all.length).toBeGreaterThan(600);
    const writes = all.flatMap((d) => d.writes);
    expect(writes.filter((w) => w.kind === "update").length).toBeGreaterThan(400);
  });

  it("the live set has no bare write outside the allowlist (the allowlist is empty)", () => {
    const hits = S.bare([...live.values()]).filter((h) => !(h.fn in ALLOWLIST));
    expect(hits.map((h) => `${h.file}:${h.line} ${h.fn}: ${h.text}`)).toEqual([]);
    expect(Object.keys(ALLOWLIST)).toEqual([]);
  });

  it("every allowlist entry (none today) names a live function and a reason", () => {
    for (const [fn, why] of Object.entries(ALLOWLIST)) {
      expect(live.has(fn), fn).toBe(true);
      expect(why.length, fn).toBeGreaterThan(20);
    }
  });

  it("0359 left exactly the two bare stamps 0363 replaces, and 0363 replaces both", () => {
    const m0359 = all.filter((d) => d.file === "0359_catering_refund_mirror.sql");
    expect(S.bare(m0359).map((h) => `${h.fn}@${h.line}`)).toEqual([
      "public.catering_refund_observe_set(boolean)@874",
      "public.catering_refund_sweep_begin(integer)@1884",
    ]);
    for (const k of ["public.catering_refund_observe_set(boolean)", "public.catering_refund_sweep_begin(integer)"]) {
      expect(live.get(k)?.file, k).toBe("0363_catering_refund_sweep_safeupdate.sql");
    }
  });

  it("the bodies that run dynamic SQL are the three read by hand (each dynamic UPDATE carries a WHERE)", () => {
    expect([...live.values()].filter((d) => d.dynamic).map((d) => `${d.name}(${d.args})`).sort()).toEqual([
      "public.apply_sku_pack_change(uuid, uuid, jsonb, uuid, uuid, text, uuid, boolean, jsonb, uuid, jsonb)",
      "public.catering_refund_parts_ready()",
      "public.sku_pack_apply_par_changes(uuid, uuid, jsonb, uuid)",
    ].sort());
  });
});

describe("the scanner: what is a statement and what is bare", () => {
  const one = (body: string) => S.writesOf(body).map((w) => `${w.kind}:${w.table}:${w.where ? "where" : "BARE"}`);

  it("an UPDATE / DELETE without WHERE is bare; with WHERE (`where true` included) it is not", () => {
    expect(one("begin update public.t x set a = 1; end")).toEqual(["update:public.t:BARE"]);
    expect(one("begin update public.t x set a = 1 where x.id = p; end")).toEqual(["update:public.t:where"]);
    expect(one("begin update public.t x set a = greatest(x.a, v) where true; end")).toEqual(["update:public.t:where"]);
    expect(one("begin update only t set a = 1; delete from public.t; delete from t where id = 1; end")).toEqual([
      "update:t:BARE", "delete:public.t:BARE", "delete:t:where"]);
    expect(one("begin UPDATE Public.T AS q SET a = 1; end")).toEqual(["update:public.t:BARE"]);
    expect(one("begin update public.t set a = 1 from public.u; end")).toEqual(["update:public.t:BARE"]);
  });

  it("a WHERE inside a sub-select does not count; a statement inside a CTE ends at its parenthesis", () => {
    expect(one("begin update t set a = (select max(b) from u where u.id = 1); end")).toEqual(["update:t:BARE"]);
    expect(one("begin with d as (delete from t returning id) select count(*) from d where true; end")).toEqual(["delete:t:BARE"]);
    expect(one("begin with d as (update t set a = 1 where t.id = 2 returning id) select 1; end")).toEqual(["update:t:where"]);
    expect(one("begin update t set a = case when b then 1 else 2 end where id = 3; end")).toEqual(["update:t:where"]);
  });

  it("row locks, ON CONFLICT DO UPDATE, comments and literals are never statements", () => {
    expect(one("begin select * into o from t x where x.id for update; perform 1 from p for no key update; end")).toEqual([]);
    expect(one("begin insert into t (id) values (1) on conflict (id) do update set a = excluded.a; end")).toEqual([]);
    expect(one("begin -- update t set a = 1;\n /* delete from t; */ perform 1; end")).toEqual([]);
    expect(one("begin raise exception 'update t set a = 1'; v := E'delete from t\\';'; execute $q$update t set a = 1$q$; end")).toEqual([]);
    expect(one("begin if tg_op = 'UPDATE' then return new; end if; end")).toEqual([]);
  });

  it("a later CREATE OR REPLACE replaces a body, and DROP FUNCTION removes it", () => {
    const a = "create function public.f(p_on boolean) returns void language plpgsql as $$ begin update t set a = 1; end $$;";
    const b = "create or replace function public.f(p boolean) returns void language plpgsql as $$ begin update t set a = 1 where true; end $$;";
    const c = "drop function public.f(boolean);";
    expect(S.bare([...S.scanMigrations([{ file: "1", text: a }]).live.values()])).toHaveLength(1);
    expect(S.bare([...S.scanMigrations([{ file: "1", text: a }, { file: "2", text: b }]).live.values()])).toHaveLength(0);
    expect(S.scanMigrations([{ file: "1", text: a }, { file: "2", text: c }]).live.size).toBe(0);
    expect(S.argTypes("p_a uuid, p_b timestamptz default now(), integer, p_c timestamp with time zone")).toBe(
      "uuid, timestamp with time zone, integer, timestamp with time zone");
  });
});
