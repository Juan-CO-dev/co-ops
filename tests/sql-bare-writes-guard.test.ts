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
 * counts. Quoted identifiers are identifier tokens, procedures are read, and a body the scanner cannot read (not
 * dollar-quoted) fails the guard by name (fix round 1). Dynamic SQL (`execute '...'`) is a literal and is not scanned:
 * the bodies that execute one are pinned below by body md5 and `execute` count, so any change is read again by a person.
 *
 * ALLOWLIST: empty. An entry may only name a function that a person runs in SQL and no API role can reach (no EXECUTE
 * for anon / authenticated / service_role, not a trigger on a table the API writes), with that reason.
 */
import { describe, expect, it } from "vitest";
// Plain ESM module (typed by the cast below).
import * as scanner from "../scripts/sql-bare-writes.mjs";

type Write = { kind: "update" | "delete"; table: string; where: boolean; offset: number; text: string };
type Def = { op: "create"; name: string; args: string | null; file: string; line: number; trigger: boolean; definer: boolean; writes: (Write & { line: number })[];
  dynamic: boolean; bodyMd5: string | null; executes: number; unparsed?: string };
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

/**
 * THE DYNAMIC-SQL REVIEW, pinned by CONTENT (fix round 1, JJ5): every live body that executes a string, with the file
 * that defines it, the md5 of its body text and the number of `execute <string>` statements in it, as a person read
 * them on 2026-11-29 (hotfix 0363). Each dynamic UPDATE among them carries a WHERE (`... where id = $2`);
 * `catering_refund_parts_ready` executes a select. ANY change (a re-emission, an edit, a second `execute`) fails the guard
 * naming the function: read the new `execute` statements, then update the entry.
 * 0351's two census readers (read 2026-12-03, #612): each `return query execute`s a UNION of SELECTs it builds from
 * information_schema (`... where <col> is not null` / a regexp over jsonb), plus the registry; no UPDATE / DELETE.
 */
const DYNAMIC_REVIEWED: Record<string, { reviewedIn: string; bodyMd5: string; executes: number }> = {
  "public.apply_sku_pack_change(uuid, uuid, jsonb, uuid, uuid, text, uuid, boolean, jsonb, uuid, jsonb)":
    { reviewedIn: "0261_sku_pack_change_requests.sql", bodyMd5: "88b12caae7c3507c9ab2650e3420a94a", executes: 3 },
  "public.sku_pack_apply_par_changes(uuid, uuid, jsonb, uuid)":
    { reviewedIn: "0324_sku_pack_back_to_default.sql", bodyMd5: "29c52a3016a6d51a949653589038f52e", executes: 3 },
  "public.catering_refund_parts_ready()":
    { reviewedIn: "0359_catering_refund_mirror.sql", bodyMd5: "5c042757dd95c21d8d8475d43bbf650b", executes: 1 },
  "public.toast_snapshot_reference_ids()":
    { reviewedIn: "0351_toast_snapshot_dedup.sql", bodyMd5: "19444ca942157937a69ec60c02f6929c", executes: 1 },
  "public.toast_snapshot_evidence_ids()":
    { reviewedIn: "0351_toast_snapshot_dedup.sql", bodyMd5: "f2af4062b2ffaa749289a50851c459e6", executes: 1 },
};
/** Each live dynamic body vs its reviewed pin: [] = every one is the reviewed text. */
const dynamicDrift = (defs: Iterable<Def>) => [...defs].filter((d) => d.dynamic).flatMap((d) => {
  const k = `${d.name}(${d.args})`;
  const pin = DYNAMIC_REVIEWED[k];
  if (!pin) return [`${k} (${d.file}:${d.line}): executes dynamic SQL and was never reviewed: read its execute statements, then pin it`];
  if (d.bodyMd5 !== pin.bodyMd5 || d.executes !== pin.executes) {
    return [`${k} (${d.file}:${d.line}): its dynamic SQL changed since review (body md5 ${d.bodyMd5}, ${d.executes} execute) : read its execute statements again, then update the pin`];
  }
  return [];
});

const files = S.migrationFiles();
const { live, all } = S.scanMigrations(files);
/** The replay of the migrations up to and including 0363 (JJ8: what 0363 itself left). */
const upTo0363 = (fs: { file: string; text: string }[]) => S.scanMigrations(fs.filter((f) => f.file.slice(0, 4) <= "0363"));

describe("the guard: no function the migrations leave holds an UPDATE / DELETE without WHERE", () => {
  it("reads every migration's functions and procedures (the parser found every line-start CREATE FUNCTION / PROCEDURE)", () => {
    for (const f of files) {
      const raw = (f.text.match(/^\s*create\s+(or\s+replace\s+)?(function|procedure)/gim) ?? []).length;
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

  it("0359 left exactly the two bare stamps 0363 replaces, and 0363 replaces both (JJ8: judged on the migrations up to 0363)", () => {
    const m0359 = all.filter((d) => d.file === "0359_catering_refund_mirror.sql");
    expect(S.bare(m0359).map((h) => `${h.fn}@${h.line}`)).toEqual([
      "public.catering_refund_observe_set(boolean)@874",
      "public.catering_refund_sweep_begin(integer)@1884",
    ]);
    // Historical: replay the prefix ending at 0363, so a later re-emission FROM 0363 (AGENTS.md) does not fail this; the
    // bare-write check above stays on the FULL live set, so that later definer is still scanned.
    expect(upTo0363(files).live.get("public.catering_refund_sweep_begin(integer)")?.file).toBe("0363_catering_refund_sweep_safeupdate.sql");
    expect(upTo0363(files).live.get("public.catering_refund_observe_set(boolean)")?.file).toBe("0363_catering_refund_sweep_safeupdate.sql");
  });

  it("JJ8: a valid later re-emission (0364) neither fails the historical check nor escapes the bare-write check", () => {
    const later = (body: string) => ({ file: "0364_later_definer.sql", text:
      `create or replace function public.catering_refund_sweep_begin(p_limit integer) returns jsonb language plpgsql security definer as $$ begin ${body} end $$;` });
    const fine = [...files, later("update public.catering_refund_payment_state x set dirty_since = now() where true; return '{}';")];
    expect(upTo0363(fine).live.get("public.catering_refund_sweep_begin(integer)")?.file).toBe("0363_catering_refund_sweep_safeupdate.sql");
    expect(S.scanMigrations(fine).live.get("public.catering_refund_sweep_begin(integer)")?.file).toBe("0364_later_definer.sql");
    expect(S.bare([...S.scanMigrations(fine).live.values()])).toEqual([]);
    const broken = [...files, later("update public.catering_refund_payment_state x set dirty_since = now(); return '{}';")];
    expect(S.bare([...S.scanMigrations(broken).live.values()]).map((h) => `${h.file} ${h.fn}`)).toEqual([
      "0364_later_definer.sql public.catering_refund_sweep_begin(integer)"]);
  });

  it("JJ5: every body that runs dynamic SQL is the reviewed text (file, body md5, execute count)", () => {
    expect(dynamicDrift(live.values())).toEqual([]);
    expect(Object.keys(DYNAMIC_REVIEWED).sort()).toEqual([...live.values()].filter((d) => d.dynamic).map((d) => `${d.name}(${d.args})`).sort());
  });

  it("JJ5: an edited dynamic statement, a second execute, or a new dynamic body fails naming the function", () => {
    const k = "public.sku_pack_apply_par_changes(uuid, uuid, jsonb, uuid)";
    const src = files.find((f) => f.file === "0324_sku_pack_back_to_default.sql")!;
    const reemit = (text: string) => [...files, { file: "0364_reemit.sql", text }];
    const start = src.text.search(/create\s+(or\s+replace\s+)?function\s+public\.sku_pack_apply_par_changes\(/i);
    const end = src.text.indexOf("$$;", src.text.indexOf("$$", start) + 2) + 3;
    const def0 = src.text.slice(start, end).replace(/^create\s+function/i, "create or replace function");
    // The same text re-emitted by a later file is the reviewed text: no drift.
    expect(S.scanMigrations(reemit(def0)).live.get(k)?.file).toBe("0364_reemit.sql");
    expect(dynamicDrift(S.scanMigrations(reemit(def0)).live.values())).toEqual([]);
    // An edited execute: the WHERE removed from the dynamic UPDATE (the scanner cannot see inside the string).
    const noWhere = def0.replace("set %I = $1 where id = $2', v_slot", "set %I = $1', v_slot");
    expect(noWhere).not.toBe(def0);
    expect(S.bare([...S.scanMigrations(reemit(noWhere)).live.values()])).toEqual([]); // invisible to the scanner ...
    expect(dynamicDrift(S.scanMigrations(reemit(noWhere)).live.values())).toEqual([expect.stringContaining(`${k} (0364_reemit.sql:`)]); // ... caught here
    // A second execute in a pinned function.
    const twice = def0.replace("get diagnostics v_n = row_count;", "get diagnostics v_n = row_count; execute 'select 1';");
    const d2 = S.definitionsOf(twice, "x").find((d) => d.op === "create") as Def;
    expect(d2.executes).toBe(DYNAMIC_REVIEWED[k]!.executes + 1);
    // A new dynamic body.
    const fresh = "create function public.f_new() returns void language plpgsql as $$ begin execute 'update t set a = 1'; end $$;";
    expect(dynamicDrift(S.scanMigrations([...files, { file: "0364_new.sql", text: fresh }]).live.values())).toEqual([
      expect.stringContaining("public.f_new() (0364_new.sql:1): executes dynamic SQL and was never reviewed")]);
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

  it("JJ3: a quoted identifier is an identifier token: `\"where\"` is no WHERE, a quoted string-like name is no statement", () => {
    expect(one('begin update t set "where" = 1; end')).toEqual(["update:t:BARE"]);
    expect(one('begin update t set "where" = 1 where t.id = 2; end')).toEqual(["update:t:where"]);
    expect(one('begin select "delete from t" from u; end')).toEqual([]);
    expect(one('begin perform 1 from "update t set a = 1;" x; delete from t; end')).toEqual(["delete:t:BARE"]);
    expect(one('begin update t set "a""; where" = 1; end')).toEqual(["update:t:BARE"]); // a doubled quote inside the name
  });

  it("JJ3: `update [only] t [*]` and `delete from [only] t` are statements", () => {
    expect(one("begin update t * set a = 1; end")).toEqual(["update:t:BARE"]);
    expect(one("begin update only t * set a = 1 where t.id = 1; end")).toEqual(["update:t:where"]);
    expect(one("begin update only public.t* as q set a = 1; end")).toEqual(["update:public.t:BARE"]);
    expect(one("begin delete from only t; end")).toEqual(["delete:t:BARE"]);
  });

  it("JJ3: schema-qualified and quoted targets are read (and named as written)", () => {
    expect(one('begin update "Public"."My T" set a = 1; end')).toEqual(['update:"Public"."My T":BARE']);
    expect(one('begin update public."My T" q set a = 1 where q.id = 1; end')).toEqual(['update:public."My T":where']);
    expect(one('begin delete from "public" . "t"; end')).toEqual(['delete:"public"."t":BARE']);
  });

  it("JJ3: `for r in update/delete ... loop` is scored on the statement itself, never on a WHERE in the loop body", () => {
    expect(one("begin for r in update t set a = 1 returning * loop perform 1 from u where u.id = r.id; end loop; end")).toEqual(["update:t:BARE"]);
    expect(one("begin for r in delete from t returning id loop update u set b = 1 where u.id = r.id; end loop; end")).toEqual([
      "delete:t:BARE", "update:u:where"]);
    expect(one("begin for r in delete from t where t.id = 1 returning * loop perform 1; end loop; end")).toEqual(["delete:t:where"]);
    expect(one("begin for a, b in update t set x = 1 where t.y returning t.id, t.x loop null; end loop; end")).toEqual(["update:t:where"]);
  });

  it("JJ3: a CREATE PROCEDURE body is scanned like a function's", () => {
    const d = S.definitionsOf("create or replace procedure public.p(p_x integer) language plpgsql as $$ begin update t set a = p_x; end $$;", "x");
    expect(S.bare(d as Def[]).map((h) => `${h.fn}:${h.kind}`)).toEqual(["public.p(integer):update"]);
  });

  it("JJ3: a body that is not dollar-quoted fails the guard by name (fail closed), it does not throw", () => {
    for (const [text, why] of [
      ["create function public.g() returns int language sql as 'select 1';", "its body is a quoted string"],
      ["create function public.g() returns int language sql as E'delete from t';", "its body is a quoted string"],
      ["create function public.g() returns int language sql begin atomic update t set a = 1; end;", "SQL-standard body"],
      ["create function public.g() returns int language sql return 1;", "SQL-standard body"],
    ] as const) {
      const hits = S.bare(S.definitionsOf(text, "0999_x.sql") as Def[]);
      expect(hits.map((h) => `${h.fn}:${h.kind}`), text).toEqual(["public.g():unparsed"]);
      expect(hits[0]!.text, text).toContain(why);
      expect(hits[0]!.text, text).toContain("dollar-quoted body");
    }
    // A later file that writes a body the guard cannot read fails the live set (the guard's own test reads `bare`).
    const live2 = S.scanMigrations([...files, { file: "0999_x.sql", text: "create function public.g2() returns int language sql as 'select 1';" }]).live;
    expect(S.bare([...live2.values()]).map((h) => `${h.file} ${h.fn} ${h.kind}`)).toEqual(["0999_x.sql public.g2() unparsed"]);
  });

  it("JJ4: a dollar tag inside a comment before AS cannot hide the body", () => {
    const text = "create function public.f() returns void\n-- $tip$note$tip$\nlanguage plpgsql as $$ begin delete from t; end $$;";
    const d = S.definitionsOf(text, "x");
    expect(d).toHaveLength(1);
    expect(S.bare(d as Def[]).map((h) => `${h.fn}:${h.kind}:${h.table}`)).toEqual(["public.f():delete:t"]);
    // The same in a block comment, in a string before AS, and with the comment right before the delimiter.
    for (const t of [
      "create function public.f() returns void /* $tip$ x $tip$ */ language plpgsql as $$ begin delete from t; end $$;",
      "create function public.f() returns void language plpgsql set app.x = '$tip$' as $$ begin delete from t; end $$;",
      "create function public.f() returns void language plpgsql as -- $tip$x$tip$\n $$ begin delete from t; end $$;",
    ]) expect(S.bare(S.definitionsOf(t, "x") as Def[]).map((h) => `${h.fn}:${h.kind}`), t).toEqual(["public.f():delete"]);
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
