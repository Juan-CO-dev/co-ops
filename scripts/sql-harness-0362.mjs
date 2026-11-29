/**
 * Local Postgres proof of migration 0362 (catering refund Part B2: customer + staff email). SYNTHETIC ROWS ONLY:
 * PGlite, in memory; no network, no key, no email (the provider is a counting fake).
 *
 *   node scripts/sql-harness-0362.mjs [--only <text>]
 *
 * The base is scripts/sql-harness-0362-lib.mjs (the REAL 0357 -> 0358 -> 0359 -> 0362); the toolkit is
 * scripts/sql-harness-0362-kit.mjs (time moves with elapse2(); `pass` drives the REAL _begin -> decide / a real B1
 * read -> begin_io -> settle -> _end sequence). Every group is named after the plan's test (PLAN-refundB23.md 2.12) or
 * the build ruling it proves (RULINGS-refundB23-build.md BB1-BB11), runs on a FRESH database, and prints
 * `ok   <group> :: <check>` / `FAIL ...`; the last line has the totals. Exit code non-zero on any failure.
 *
 * Single session: PGlite is ONE connection. Every row of the lock table (2.9) is proven with two or three real
 * sessions on the sim by scripts/sim/refund-0362-lock-check.mjs; here the ORDER is proven statically
 * (tests/catering-refund-0362-migration.test.ts) and each pair's outcome by commit order.
 */
import { PGlite } from "@electric-sql/pglite";
import { base0362, M0362, literals, fileLiterals } from "./sql-harness-0362-lib.mjs";
import { base as base0359, one, rows, count, fingerprints } from "./sql-harness-0359-lib.mjs";
import {
  rpc, fx, elapse2, world2, noticesSet, setMode, occurrences, deliveries, control, fakeProvider, providerFp, envOutcome,
  envelopeFor, pass, refund, scene2, mirror, observe, read,
} from "./sql-harness-0362-kit.mjs";

// ── The runner ──────────────────────────────────────────────────────────────────────────────────────────────────
let checks = 0;
let failures = 0;
let groupName = "";
const lines = [];
const emit = (l, err = false) => { lines.push(l); (err ? console.error : console.log)(l); };
const check = (ok, what) => {
  checks++;
  if (ok) emit(`ok   ${groupName} :: ${what}`);
  else { failures++; emit(`FAIL ${groupName} :: ${what}`, true); }
  return !!ok;
};
const js = (v) => JSON.stringify(v, (_, x) => {
  if (typeof x === "bigint") return x.toString();
  if (x && typeof x === "object" && !Array.isArray(x) && !(x instanceof Date)) return Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]]));
  return x;
});
const eq = (got, want, what) => check(js(got) === js(want), js(got) === js(want) ? what : `${what} (got ${js(got)}, expected ${js(want)})`);
async function refuses(fn, needle, what) {
  try { await fn(); return check(false, `${what} -> ${needle} (no error)`); }
  catch (e) {
    const s = `${e.code ?? ""} ${e.message} ${e.detail ?? ""}`;
    return check(s.includes(needle), s.includes(needle) ? `${what} -> ${needle}` : `${what} -> ${needle} (got: ${s})`);
  }
}
let SNAP = null;
const open = [];
async function fresh() {
  if (!SNAP) { const db = await base0362(); SNAP = await db.dumpDataDir("none"); await db.close(); }
  const db = new PGlite({ loadDataDir: SNAP });
  await db.waitReady;
  open.push(db);
  return db;
}
const GROUPS = [];
const group = (name, fn) => GROUPS.push({ name, fn });

// ── Shared helpers ──────────────────────────────────────────────────────────────────────────────────────────────
const keepAlive = (db) => fx(db, "update public.catering_refund_observation set last_claim_at = clock_timestamp() - interval '1 minute', lease_until = null");
const ENV_OPEN = { CATERING_REFUND_EMAIL_ALLOWLIST: "*", CATERING_REFUND_STAFF_EMAIL: "1" };
const states = async (db, where = "true", params = []) =>
  (await deliveries(db, where, params)).map((d) => `${d.kind}:${d.state}${d.reason ? "/" + d.reason : ""}`).sort();
const kinds = async (db, where = "true", params = []) =>
  (await occurrences(db, where, params)).map((o) => `${o.kind}:${o.decision}`).sort();
const receipt = (db, refundId) => one(db, "select * from public.catering_refund_notices where kind = 'customer_receipt' and refund_id = $1", [refundId]);
const step = async (db, s, opts = {}) => pass(db, { env: ENV_OPEN, stripe: s.stripe, payments: s.payments, ...opts });
/** Time passes and the sweep kept claiming on schedule (F3 stays live). */
const later = async (db, interval) => { await elapse2(db, interval); await keepAlive(db); };
/** A mirrored refund on the scene's payment, seen by B2's sweep-side observe. */
async function seen(db, s, refunds, p = s.p) {
  const r = await mirror(db, s, p, refunds);
  if (r.result !== "complete") throw new Error(`fixture read: ${js(r)}`);
  return observe(db);
}
/** A receipt brought to `scheduled` and past its hold (the pass that sends is the caller's). */
async function scheduledReceipt(db, s, { amount = 2500, opts = {} } = {}) {
  const r = refund(s.p, amount, opts);
  await seen(db, s, [r]);
  await step(db, s); // decide: scheduled, staff Dashboard notice sent
  await later(db, "32 minutes");
  return r;
}
/** Leases the due rows through a real _begin and returns its answer (the caller ends it). */
const beginRaw = (db, limit = 50, maint = false) => rpc(db, "catering_refund_notice_begin", [limit, maint]);
const endRaw = (db, claim) => rpc(db, "catering_refund_notice_end", [claim, "{}"]);
const rowOf = (b, pred) => b.rows.find(pred);
const beginIo = (db, b, row, { token = null, outcome = "open", to = row.address, envelope = envelopeFor(row), from = envelope.from,
  replyTo = envelope.reply_to, pfp = providerFp(), sentence = row.sentence_key ?? null } = {}) =>
  rpc(db, "catering_refund_notice_begin_io", [row.notice_id, b.claim_id, token, outcome, to, JSON.stringify(envelope), from, replyTo, pfp, sentence]);

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// H2 install / ACL / OFF
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
group("b2_install_shape", async (db) => {
  eq((await rows(db, "select table_name from information_schema.tables where table_schema = 'public' and table_name like 'catering_refund_notice%' order by 1")).map((r) => r.table_name),
    ["catering_refund_notice_control", "catering_refund_notice_occurrences", "catering_refund_notices"], "three tables");
  const c = await control(db);
  eq([c.notices_on, Number(c.transitions), c.on_since], [false, 0, null], "one control row: OFF, no transition, no on_since");
  eq((await one(db, "select public.catering_refund_notices_installed() a, public.catering_refund_b2_ready() b, public.catering_refund_parts_ready() c")),
    { a: true, b: false, c: false }, "installed() true, b2_ready() false, parts_ready() false at install");
  eq((await rows(db, "select tgname from pg_trigger where tgrelid in ('public.catering_refund_notices'::regclass, 'public.catering_refund_notice_occurrences'::regclass) and not tgisinternal order by 1")).map((r) => r.tgname),
    ["catering_refund_notice_occurrences_guard_ins", "catering_refund_notice_occurrences_guard_upd", "catering_refund_notices_guard_ins", "catering_refund_notices_guard_upd"], "the four guard triggers");
  eq((await rows(db, "select conname from pg_constraint where contype in ('f','u') and conrelid in ('public.catering_refund_notices'::regclass, 'public.catering_refund_notice_occurrences'::regclass) order by 1")).map((r) => r.conname),
    ["catering_refund_notice_occurrences_once", "catering_refund_notice_occurrences_payment_fk", "catering_refund_notices_occurrence_fk", "catering_refund_notices_once",
     "catering_refund_notices_payment_fk", "catering_refund_notices_user_fk"], "the two UNIQUE keys and the four named foreign keys");
  const lit = await literals(db);
  eq(lit, fileLiterals(M0362), "installed()'s literals are exactly what the file's objects produce (scripts/sql-0362-literals.mjs)");
  eq((await count(db, "select count(*) as n from public.audit_log")), 0, "applying the file writes no audit row and no business row");
});

group("b2_preflight_refusals", async (db) => {
  await refuses(() => db.exec(M0362), "0362: already applied", "a second apply");
  await db.exec("rollback").catch(() => {});
  const variants = [
    ["0359 absent", async () => { const { base } = await import("./sql-harness-0359-lib.mjs"); const d = await base({ upTo: "0358" }); const { B2_DEPENDENCIES } = await import("./sql-harness-0362-lib.mjs"); await d.exec(B2_DEPENDENCIES); return d; }, "0362: public.catering_refund_observed is missing"],
    ["F3 drifted", "create or replace function public.catering_refund_payment_figures(p_payment_id uuid, out o_eligible boolean, out o_state text, out o_known boolean, out o_captured bigint, out o_counted bigint, out o_in_flight bigint, out o_refundable bigint, out o_blocked boolean, out o_stripe_whole boolean, out o_disagrees boolean, out o_checked_at timestamptz) language plpgsql stable security definer set search_path = pg_catalog, public as $$ begin o_eligible := true; end $$",
      "0362: the live body of public.catering_refund_payment_figures(uuid)"],
    ["F4 drifted", "create or replace function public.catering_refund_parts_ready() returns boolean language plpgsql stable security definer set search_path = pg_catalog, public as $$ begin return true; end $$",
      "0362: the live body of public.catering_refund_parts_ready()"],
    ["claims drifted", null, "0362: the live body of public.catering_refund_claims(uuid)"],
    ["0358 actor rule drifted", "create or replace function public.catering_refund_actor_ok(p_actor_id uuid, p_shop_id uuid) returns boolean language plpgsql security definer set search_path = pg_catalog, public as $$ begin return true; end $$",
      "0362: the live body of public.catering_refund_actor_ok(uuid, uuid)"],
    ["assigned_to missing", "alter table public.catering_pipeline drop column assigned_to", "0362: public.catering_pipeline.assigned_to is missing"],
    ["users.language missing", "alter table public.users drop column language", "0362: public.users.language is missing"],
    ["report_settings value not jsonb", "alter table public.report_settings alter column value type text using value::text", "0362: public.report_settings.value is not jsonb"],
    ["report_settings key check without the mode", "alter table public.report_settings drop constraint report_settings_key_check", "0362: public.report_settings has no CHECK admitting the key digest_delivery_mode"],
    ["a b2_ready already present", "create function public.catering_refund_b2_ready() returns boolean language sql as $$ select true $$", "0362: functions of B2's names already exist"],
  ];
  for (const [what, mutate, needle] of variants) {
    let d;
    if (typeof mutate === "function") d = await mutate();
    else {
      d = await base0362({ upTo: "0359" });
      if (mutate) await d.exec(mutate);
      else {
        const src = (await one(d, "select prosrc from pg_proc where oid = 'public.catering_refund_claims(uuid)'::regprocedure")).prosrc;
        await d.exec(`create or replace function public.catering_refund_claims(p_payment_id uuid) returns table (refund_id text, kind text, attachable_to uuid) language sql stable security definer set search_path = pg_catalog, public as $q$${src.replace("'bound'", "'BOUND'")}$q$`);
      }
    }
    open.push(d);
    await refuses(() => d.exec(M0362), needle, what);
    await d.exec("rollback").catch(() => {});
    eq(await count(d, "select count(*) as n from pg_class where relname like 'catering_refund_notice%'"), 0, `${what}: nothing of 0362 exists afterwards`);
  }
});

group("b2_installed_false_on_each_drift", async (db) => {
  const drifts = [
    ["drop a UNIQUE constraint", "alter table public.catering_refund_notices drop constraint catering_refund_notices_once"],
    ["a same-name constraint with another body", "alter table public.catering_refund_notices drop constraint catering_refund_notices_once, add constraint catering_refund_notices_once unique (occurrence_id)"],
    ["drop a column", "alter table public.catering_refund_notices drop column sentence_key"],
    ["disable a guard", "alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_upd"],
    ["a same-name guard with other events", "drop trigger catering_refund_notices_guard_upd on public.catering_refund_notices; create trigger catering_refund_notices_guard_upd before update on public.catering_refund_notices for each row execute function public.catering_refund_notices_guard_upd()"],
    ["a same-name guard calling another function", "drop trigger catering_refund_notices_guard_ins on public.catering_refund_notices; create trigger catering_refund_notices_guard_ins before insert on public.catering_refund_notices for each row execute function public.catering_refund_notice_occurrences_guard_ins()"],
    ["an extra trigger", "create trigger zz_extra before insert on public.catering_refund_notice_control for each row execute function public.catering_refund_notice_occurrences_guard_ins()"],
    ["SELECT granted to service_role", "grant select on public.catering_refund_notices to service_role"],
    ["RLS off", "alter table public.catering_refund_notice_occurrences disable row level security"],
    ["a function's owner changed", "create role stranger; alter function public.catering_refund_notice_mode() owner to stranger"],
    ["a function made invoker", "alter function public.catering_refund_notice_customer(uuid) security invoker"],
    ["a function's search_path changed", "alter function public.catering_refund_notice_staff_ok(uuid, uuid) set search_path = public"],
    ["a function's body changed", "create or replace function public.catering_refund_notice_hold() returns interval language sql immutable set search_path = pg_catalog, public as $$ select interval '1 minute' $$"],
    ["a worker made executable by anon", "grant execute on function public.catering_refund_notice_inventory() to anon"],
    ["a private made executable by service_role", "grant execute on function public.catering_refund_notices_set(boolean) to service_role"],
    ["the control row gone", "delete from public.catering_refund_notice_control"],
  ];
  for (const [what, sql] of drifts) {
    const d = await fresh();
    const s = await scene2(d);
    await fx(d, "select 1"); // the scene exists; now the drift (as the owner)
    await d.exec(`set session_replication_role = replica; ${sql}; set session_replication_role = origin;`);
    eq((await one(d, "select public.catering_refund_notices_installed() a, public.catering_refund_b2_ready() b")), { a: false, b: false }, `${what}: installed() and b2_ready() false`);
    const before = await count(d, "select count(*) as n from public.catering_refund_notice_occurrences");
    const ob = await observe(d).catch((e) => ({ result: e.message }));
    const bg = await beginRaw(d).catch((e) => ({ reason: e.message }));
    check(ob.result === "install_drift", `${what}: observe answers install_drift (${js(ob)})`);
    check(bg.reason === "install_drift", `${what}: _begin answers install_drift (${js(bg)})`);
    eq(await count(d, "select count(*) as n from public.catering_refund_notice_occurrences"), before, `${what}: nothing written`);
    void s;
  }
});

group("reversal_mail_reemit_keeps_installed_true", async (db) => {
  await db.exec("create or replace function public.catering_refund_notice_reversal_mail() returns boolean language sql immutable set search_path = pg_catalog, public as $$ select true $$");
  eq((await one(db, "select public.catering_refund_notices_installed() a")).a, true, "re-emitting reversal_mail() as true keeps installed() true (its body is the one switchable point) [O2-15]");
  await db.exec("alter function public.catering_refund_notice_reversal_mail() security definer");
  eq((await one(db, "select public.catering_refund_notices_installed() a")).a, false, "…but its MODE is checked");
});

group("guard_refuses_invalid_inserts", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 1000);
  await mirror(db, s, s.p, [r]);
  await observe(db);
  const base = await one(db, "select * from public.catering_refund_notice_occurrences where kind = 'refund_sighting'");
  const ins = (sql, params) => db.query(sql, params);
  await refuses(() => ins("insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, payment_id, refund_id, language, policy_mode, policy_decided_at, state) values ($1, 'customer_receipt', 'customer', $2, $3, 'en+es', 'live', now(), 'new')",
    [base.id, s.p.id, r.id]), "refund_notice_bad_insert", "a delivery under a refund_sighting");
  // a baseline occurrence
  const bo = (await one(db, "insert into public.catering_refund_notice_occurrences (kind, occurrence_key, decision, refund_id, payment_id, trigger_at) values ('staff_dashboard_refund', $1, 'baseline', $1, $2, now()) on conflict do nothing returning id", ["re_baselinex1", s.p.id]))?.id;
  await refuses(() => ins("insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, recipient_user_id, payment_id, refund_id, language, policy_mode, policy_decided_at, state) values ($1, 'staff_dashboard_refund', $2, $3, $4, 're_baselinex1', 'en', 'live', now(), 'new')",
    [bo, String(s.mgr), s.mgr, s.p.id]), "refund_notice_bad_insert", "a delivery under a baseline occurrence");
  const lo = (await one(db, "insert into public.catering_refund_notice_occurrences (kind, occurrence_key, decision, refund_id, payment_id, trigger_at) values ('staff_dashboard_refund', 're_livex1', 'live', 're_livex1', $1, now()) returning id", [s.p.id])).id;
  await refuses(() => ins("insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, recipient_user_id, payment_id, refund_id, language, policy_mode, policy_decided_at, state) values ($1, 'staff_reversal', $2, $3, $4, 're_livex1', 'en', 'live', now(), 'new')",
    [lo, String(s.mgr), s.mgr, s.p.id]), "refund_notice_bad_insert", "a delivery with another kind than its occurrence");
  await refuses(() => ins("insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, recipient_user_id, payment_id, refund_id, language, policy_mode, policy_decided_at, state) values ($1, 'staff_dashboard_refund', $2, $3, $4, 're_livex1', 'en', 'live', now(), 'scheduled')",
    [lo, String(s.mgr), s.mgr, s.p.id]), "refund_notice_bad_insert", "a delivery born scheduled");
  await refuses(() => ins("insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, recipient_user_id, payment_id, refund_id, language, policy_mode, policy_decided_at, state, reason) values ($1, 'staff_dashboard_refund', $2, $3, $4, 're_livex1', 'en', 'preview', now(), 'suppressed', 'allowlist_closed')",
    [lo, String(s.mgr), s.mgr, s.p.id]), "refund_notice_bad_insert", "a delivery born suppressed with a reason other than email_off");
  await refuses(() => ins("insert into public.catering_refund_notices (occurrence_id, kind, recipient_key, recipient_user_id, payment_id, refund_id, language, policy_mode, policy_decided_at, state) values ($1, 'staff_dashboard_refund', $2, $3, $4, 're_livex1', 'en', 'preview', now(), 'new')",
    [lo, String(s.mgr), s.mgr, s.p.id]), "refund_notice_bad_insert", "a delivery born new under a non-live policy (I1 needs live)");
  await refuses(() => ins("insert into public.catering_refund_notice_occurrences (kind, occurrence_key, decision, refund_id, payment_id, trigger_at) values ('staff_tell_customer', 're_tellx1', 'baseline', 're_tellx1', $1, now())", [s.p.id]),
    "refund_notice_tell_never_baseline", "a baseline tell-customer occurrence [O2-13]");
  await refuses(() => ins("insert into public.catering_refund_notice_occurrences (kind, occurrence_key, decision, refund_id, payment_id, trigger_at) values ('customer_reversal', 're_revx1', 'live', 're_revx1', $1, now())", [s.p.id]),
    "refund_notice_reversal_mail_off", "a customer_reversal while reversal_mail() is false [Y9]");
  await refuses(() => ins("insert into public.catering_refund_notice_occurrences (kind, occurrence_key, decision, refund_id, payment_id, trigger_at) values ('staff_dashboard_refund', 'not-the-refund', 'live', 're_keyx1', $1, now())", [s.p.id]),
    "catering_refund_notice_occurrences_key", "an occurrence key of the wrong shape");
  await refuses(() => db.query("update public.catering_refund_notice_occurrences set decision = 'live' where id = $1", [base.id]), "refund_notice_occurrence_immutable", "an occurrence UPDATE");
  await refuses(() => db.query("delete from public.catering_refund_notice_occurrences where id = $1", [base.id]), "refund_notice_occurrence_immutable", "an occurrence DELETE");
});

group("b2_worker_rpcs_are_service_role_only / b2_private_are_owner_only", async (db) => {
  const fam = await rows(db, `select p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as sig,
      has_function_privilege('service_role', p.oid, 'EXECUTE') as svc, has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth, has_function_privilege('public', p.oid, 'EXECUTE') as pub, p.prosecdef
    from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like 'catering\\_refund\\_notice%' or p.proname = 'catering_refund_b2_ready') order by 1`);
  const WORKER = ["catering_refund_notice_begin(integer, boolean)", "catering_refund_notice_begin_io(uuid, uuid, uuid, text, text, jsonb, text, text, text, text)",
    "catering_refund_notice_decide(uuid, uuid, text, uuid, text)", "catering_refund_notice_end(uuid, jsonb)", "catering_refund_notice_inventory()",
    "catering_refund_notice_observe(integer)", "catering_refund_notice_settle(uuid, uuid, text, text, text)", "catering_refund_notice_summary(uuid[])"];
  eq(fam.filter((f) => f.svc).map((f) => f.sig).sort(), WORKER.sort(), "service_role executes exactly the eight worker functions");
  check(fam.every((f) => !f.anon && !f.auth && !f.pub), "anon / authenticated / PUBLIC execute nothing of B2");
  eq(fam.length, 42, "the B2 family is 42 functions (34 private + 8 worker)");
  await db.exec("set role service_role");
  await refuses(() => db.query("select public.catering_refund_notices_set(true)"), "permission denied", "service_role cannot run the operator statement");
  await refuses(() => db.query("select * from public.catering_refund_notices"), "permission denied", "service_role cannot read the deliveries table");
  const inv = await one(db, "select public.catering_refund_notice_inventory() as r");
  check(inv.r.installed === true, "service_role reads the inventory read model");
  await db.exec("reset role");
});

group("b2_touches_no_main_and_no_b1_table", async () => {
  const d0 = await base0362({ upTo: "0359" });
  open.push(d0);
  const fps = async (d) => Promise.all(["catering_refund_payment_figures(uuid)", "catering_refund_parts_ready()", "catering_refund_claims(uuid)",
    "catering_refund_record_read(uuid, uuid, text, jsonb, jsonb, jsonb)", "catering_refund_read_begin(uuid)", "catering_refund_requests_guard()",
    "catering_refund_actor_ok(uuid, uuid)"].map((s) => fingerprints(d, s)));
  const digest = (d) => one(d, `select md5(string_agg(x.e, '|' order by x.e)) as v from (
      select 'T:' || tgrelid::regclass::text || ':' || tgname::text || ':' || tgtype::text || ':' || tgenabled::text as e from pg_trigger where not tgisinternal
         and tgrelid::regclass::text not like 'catering_refund_notice%'
      union all select 'C:' || conrelid::regclass::text || ':' || conname::text || ':' || pg_get_constraintdef(oid) from pg_constraint
         where conrelid <> 0 and conrelid::regclass::text not like 'catering_refund_notice%'
      union all select 'P:' || p.proname::text || md5(p.prosrc) from pg_proc p where p.pronamespace = 'public'::regnamespace
         and p.proname not like 'catering\\_refund\\_notice%' and p.proname <> 'catering_refund_b2_ready'
      union all select 'A:' || c.relname::text || ':' || coalesce(c.relacl::text, '') from pg_class c where c.relnamespace = 'public'::regnamespace
         and c.relname not like 'catering_refund_notice%') x`);
  const before = await digest(d0);
  const fb = await fps(d0);
  await d0.exec(M0362);
  eq(await digest(d0), before, "every trigger, constraint, ACL and function body outside B2's own objects is identical before and after 0362");
  eq(await fps(d0), fb, "0359's and 0358's bodies are byte-identical (both fingerprints)");
  const fk = await rows(d0, "select conname, confrelid::regclass::text as t, confdeltype from pg_constraint where contype = 'f' and conrelid::regclass::text like 'catering_refund_notice%' order by 1");
  eq(fk.map((k) => `${k.conname}->${k.t}:${k.confdeltype}`), ["catering_refund_notice_occurrences_payment_fk->catering_payments:a", "catering_refund_notices_occurrence_fk->catering_refund_notice_occurrences:a",
    "catering_refund_notices_payment_fk->catering_payments:a", "catering_refund_notices_user_fk->users:a"], "the only new objects naming main's tables are the THREE named NO ACTION foreign keys [O-10]");
});

group("b2_ready_false_until_recorded_on / parts_ready_follows_b2_and_b3", async (db) => {
  const ready = async () => one(db, "select public.catering_refund_b2_ready() b2, public.catering_refund_parts_ready() parts");
  eq(await ready(), { b2: false, parts: false }, "installed, notices OFF: b2_ready false");
  await noticesSet(db, true);
  eq((await ready()).b2, true, "notices recorded ON: b2_ready true");
  eq((await ready()).parts, false, "…parts_ready still false (no B3)");
  await db.exec("create function public.catering_refund_b3_ready() returns boolean language sql stable as $$ select true $$");
  eq((await ready()).parts, true, "B3 stand-in true: parts_ready true");
  await noticesSet(db, false);
  eq(await ready(), { b2: false, parts: false }, "notices recorded OFF again: both false (creates answer refunds_not_activated)");
  await noticesSet(db, true);
  await db.exec("alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_ins");
  eq(await ready(), { b2: false, parts: false }, "ON but drifted: both false");
});

group("notices_set_same_state_is_idempotent", async (db) => {
  const s = await scene2(db);
  const c1 = await control(db);
  const audits = await count(db, "select count(*) as n from public.audit_log where action = 'catering.refund.notices_switch'");
  const r = refund(s.p, 1000);
  await mirror(db, s, s.p, [r]);
  const again = await noticesSet(db, true);
  eq([again.unchanged, again.notices_on], [true, true], "ON while ON: unchanged");
  const c2 = await control(db);
  eq([String(c2.on_since), Number(c2.transitions)], [String(c1.on_since), Number(c1.transitions)], "…no new on_since, no transition");
  eq(await count(db, "select count(*) as n from public.audit_log where action = 'catering.refund.notices_switch'"), audits, "…no audit row");
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences"), 0, "…no baseline written for the new refund");
  await observe(db);
  eq((await occurrences(db, "kind = 'customer_receipt'"))[0]?.decision, "live", "the new refund is decided live by the next observe");
  await noticesSet(db, false);
  const off = await noticesSet(db, false);
  eq(off.unchanged, true, "OFF while OFF: unchanged");
  eq(Number((await control(db)).transitions), Number(c1.transitions) + 1, "exactly one transition for ON, ON, OFF, OFF after the first ON");
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// H2 the state machine (each through the REAL _begin -> decide / begin_io -> settle -> _end sequence)
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
group("every_edge_of_table_E: I1 I2 I3", async (db) => {
  const s = await scene2(db, { contactUser: false });
  await db.query("update public.users set active = false where id = $1", [s.mgr]); // nobody at the shop qualifies
  await seen(db, s, [refund(s.p, 1000)]);
  eq(await states(db), ["customer_receipt:new", "staff_dashboard_refund:no_recipient"], "I1 the receipt born new (live); I3 the Dashboard notice nobody qualifies for: ONE 'none' row no_recipient");
  const none = (await deliveries(db, "state = 'no_recipient'"))[0];
  eq([none.recipient_key, none.policy_mode], ["none", "live"], "I3 records the mode it read [O3-14]");
  await setMode(db, "preview");
  const p2 = await s.w.pay(s.q, "balance", 5000, { customer: s.cust });
  s.payments.set(p2.id, p2);
  await seen(db, s, [refund(p2, 500)], p2);
  eq(await states(db, "payment_id = $1", [p2.id]), ["customer_receipt:suppressed/email_off", "staff_dashboard_refund:no_recipient"],
    "I2 born suppressed/email_off under preview; I3 still wins over I2 when nobody qualifies");
});

group("every_edge_of_table_E: D1 D2 D3 D4 D5 D6 D7 D8", async (db) => {
  const s = await scene2(db);
  // D1: a closed allowlist
  await seen(db, s, [refund(s.p, 1000)]);
  await step(db, s, { env: { CATERING_REFUND_STAFF_EMAIL: "1" } });
  eq(await states(db), ["customer_receipt:suppressed/allowlist_closed", "staff_dashboard_refund:accepted"], "D1 the first closed gate (allowlist unset) is the reason; D5 the staff row scheduled then sent");
  // D4 held (pending), D6 recipient_moved, D2 deferred, D3 timeout, D7 read_incomplete, D8 too_late: one payment each
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  const p1 = await mk();
  await seen(db, s, [refund(p1, 700, { status: "pending" })], p1);
  await step(db, s);
  eq((await deliveries(db, "payment_id = $1 and kind = 'customer_receipt'", [p1.id]))[0].state, "held", "D4 a pending refund: held");
  const p2 = await mk();
  await seen(db, s, [refund(p2, 700)], p2);
  const b = await beginRaw(db);
  const row = rowOf(b, (r) => r.payment_id === p2.id && r.kind === "customer_receipt");
  await db.query("update public.catering_customers set email = 'moved@example.test' where id = $1", [s.cust]);
  eq((await rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, row.address_fp, row.principal, "open"])).result, "recipient_moved",
    "D6 the address changed between _begin and decide: recipient_moved, nothing frozen");
  const d6 = (await deliveries(db, "id = $1", [row.notice_id]))[0];
  eq([d6.state, d6.recipient_address, d6.evaluations], ["new", null, 0], "…the row is untouched and not an evaluation");
  eq((await rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, null, null, "deferred"])).state, "deferred", "D2 a lookup failure: deferred (one evaluation)");
  await endRaw(db, b.claim_id);
  // D3: six distinct claims and 24 hours
  for (let i = 0; i < 6; i++) {
    const bb = await beginRaw(db);
    const rr = rowOf(bb, (r) => r.notice_id === row.notice_id);
    const d = await rpc(db, "catering_refund_notice_decide", [rr.notice_id, bb.claim_id, null, null, "deferred"]);
    await endRaw(db, bb.claim_id);
    if (i === 4) await later(db, "24 hours");
    if (i === 5) eq(d.state, "timeout", "D3 the sixth distinct evaluation after 24 h: timeout/evaluation_timeout");
  }
  // D7: a scheduled receipt whose pre-send read did not end complete
  await db.query("update public.catering_customers set email = 'customer@example.test' where id = $1", [s.cust]);
  const p3 = await mk();
  await seen(db, s, [refund(p3, 700)], p3);
  await step(db, s);
  await later(db, "32 minutes");
  const p7 = await step(db, s, { readOptions: () => ({ result: "list_failed" }) });
  const d7 = p7.rows.find((r) => r.kind === "customer_receipt")?.steps.find((x) => x[0] === "decide")?.[1];
  eq(d7?.state, "deferred", "D7 the pre-send read did not complete: decided deferred");
  // D8: the row's dated end passed before decide (re-checked under the lock)
  const p4 = await mk();
  await seen(db, s, [refund(p4, 700)], p4);
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '73 hours' where payment_id = $1", [p4.id]);
  const b8 = await beginRaw(db);
  const r8 = rowOf(b8, (r) => r.payment_id === p4.id && r.kind === "customer_receipt");
  // _begin's own S7 ran first: the lease list no longer has it. Re-create the race: decide on a row made overdue after _begin.
  check(!r8, "S7 ended the overdue undecided row in _begin's own scan (it is not leased)");
  await endRaw(db, b8.claim_id);
  const p5 = await mk();
  await seen(db, s, [refund(p5, 700)], p5);
  const b9 = await beginRaw(db);
  const r9 = rowOf(b9, (r) => r.payment_id === p5.id && r.kind === "customer_receipt");
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '73 hours' where id = $1", [r9.notice_id]);
  eq((await rpc(db, "catering_refund_notice_decide", [r9.notice_id, b9.claim_id, r9.address_fp, r9.principal, "open"])).state, "too_late",
    "D8 decide re-checks the dated end under its lock: too_late [A3-8]");
  await endRaw(db, b9.claim_id);
});

group("every_edge_of_table_E: S1 S2 S3 S4 S5 S6 S7 S8", async (db) => {
  const s = await scene2(db);
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  // S1 held -> scheduled (the hold from the first success sight); S2 held -> withheld
  const p1 = await mk(); const r1 = refund(p1, 700, { status: "pending" });
  await seen(db, s, [r1], p1); await step(db, s);
  r1.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, p1, [r1]);
  const b1 = await beginRaw(db); await endRaw(db, b1.claim_id);
  const d1 = await receipt(db, r1.id);
  check(d1.state === "scheduled" && d1.first_success_seen_at && d1.send_not_before, "S1 held -> scheduled when the refund is succeeded; first_success_seen_at / send_not_before stamped");
  const p2 = await mk(); const r2 = refund(p2, 700, { status: "pending" });
  await seen(db, s, [r2], p2); await step(db, s);
  r2.status = "failed"; await later(db, "1 minute"); await mirror(db, s, p2, [r2]);
  const b2 = await beginRaw(db); await endRaw(db, b2.claim_id);
  eq([(await receipt(db, r2.id)).state, (await receipt(db, r2.id)).reason], ["withheld", "refund_failed"], "S2 held -> withheld/refund_failed");
  // S4 scheduled -> held when the status is no longer success (never attempted)
  r1.status = "requires_action"; await later(db, "1 minute"); await mirror(db, s, p1, [r1]);
  const b3 = await beginRaw(db); await endRaw(db, b3.claim_id);
  eq((await receipt(db, r1.id)).state, "held", "S4 scheduled -> held (requires_action: WAIT) [BB8]");
  // S5 a staff row whose occurrence no longer holds (a Dashboard refund attached... here: bound by fixture)
  const p3 = await mk(); const r3 = refund(p3, 700);
  await seen(db, s, [r3], p3);
  await fx(db, "update public.catering_refund_observed set request_id = (select id from public.catering_refund_requests limit 1) where false");
  const occ = (await occurrences(db, "kind = 'staff_dashboard_refund' and refund_id = $1", [r3.id]))[0];
  // make the claim `bound`: a request holds the refund id (fixture: a 0357-shaped request row)
  await fx(db, `insert into public.catering_refund_requests (payment_id, quote_id, location_id, client_token, amount_cents, reason_code, trigger_kind, status, stripe_refund_id, requested_by, requested_at, updated_at, attempts)
               values ($1, $2, $3, gen_random_uuid(), 700, 'customer_cancelled', 'panel', 'submitted', $4, $5, now(), now(), 1)`, [p3.id, s.q, s.w.shop, r3.id, s.owner]);
  const b4 = await beginRaw(db); await endRaw(db, b4.claim_id);
  eq((await deliveries(db, "occurrence_id = $1", [occ.id])).map((d) => d.state), ["obsolete"], "S5 a never-attempted staff row whose occurrence no longer holds: obsolete");
  // S3 held for 50 days -> timeout/held_too_long
  const p4 = await mk(); const r4 = refund(p4, 700, { status: "pending" });
  await seen(db, s, [r4], p4); await step(db, s);
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '50 days' where refund_id = $1", [r4.id]);
  const b5 = await beginRaw(db); await endRaw(db, b5.claim_id);
  eq([(await receipt(db, r4.id)).state, (await receipt(db, r4.id)).reason], ["timeout", "held_too_long"], "S3 held at created + 50 days: timeout/held_too_long");
  // S6 scheduled past send_not_before + 72 h -> too_late
  const p5 = await mk(); const r5 = refund(p5, 700);
  await seen(db, s, [r5], p5); await step(db, s);
  await fx(db, "update public.catering_refund_notices set send_not_before = send_not_before - interval '73 hours' where refund_id = $1 and kind = 'customer_receipt'", [r5.id]);
  const b6 = await beginRaw(db); await endRaw(db, b6.claim_id);
  eq((await receipt(db, r5.id)).state, "too_late", "S6 scheduled at send_not_before + 72 h: too_late");
  // S7 a staff row never attempted at created + 72 h
  const p6 = await mk(); const r6 = refund(p6, 700);
  await seen(db, s, [r6], p6);
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '72 hours' where refund_id = $1 and kind = 'staff_dashboard_refund'", [r6.id]);
  const b7 = await beginRaw(db); await endRaw(db, b7.claim_id);
  eq((await deliveries(db, "refund_id = $1 and kind = 'staff_dashboard_refund'", [r6.id])).map((d) => d.state), ["too_late"], "S7 a never-attempted staff row at created + 72 h (exactly): too_late");
  // S8 possibly_sent past its cutoff: delivery_unknown/cutoff_reached, no I/O
  const p7 = await mk(); const r7 = refund(p7, 700);
  await seen(db, s, [r7], p7); await step(db, s); await later(db, "32 minutes");
  const prov = fakeProvider({ answer: "hang" });
  await step(db, s, { provider: prov });
  eq((await receipt(db, r7.id)).state, "possibly_sent", "a hung provider leaves the row possibly_sent");
  await fx(db, "update public.catering_refund_notices set io_cutoff_at = clock_timestamp() - interval '1 second' where refund_id = $1 and kind = 'customer_receipt'", [r7.id]);
  const calls = prov.calls.length;
  const b8 = await beginRaw(db); await endRaw(db, b8.claim_id);
  eq([(await receipt(db, r7.id)).state, (await receipt(db, r7.id)).reason, prov.calls.length], ["delivery_unknown", "cutoff_reached", calls], "S8 at io_cutoff_at: delivery_unknown/cutoff_reached, zero provider calls");
});

group("every_edge_of_table_E: B1 B2 B3 B4 B5 B6 B7 T1", async (db) => {
  const s = await scene2(db);
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  // B1 + T1 accepted
  const p1 = await mk(); const r1 = refund(p1, 700);
  await seen(db, s, [r1], p1); await step(db, s); await later(db, "32 minutes");
  const ok = await step(db, s);
  eq((await receipt(db, r1.id)).state, "accepted", "B1 admitted (possibly_sent, attempts 1, key frozen) then T1 accepted");
  check(ok.provider.calls.length === 1 && ok.provider.calls[0].key === `catering-refund-notice:${(await receipt(db, r1.id)).id}`, "…ONE provider call with the frozen key catering-refund-notice:<notice id>");
  // B2 a read check fails on a never-attempted row (the token is another read's)
  const p2 = await mk(); const r2 = refund(p2, 700);
  await seen(db, s, [r2], p2); await step(db, s); await later(db, "32 minutes");
  const b = await beginRaw(db);
  const row = rowOf(b, (r) => r.refund_id === r2.id && r.kind === "customer_receipt");
  const rd = await read(db, p2, { refunds: [r2] });
  await read(db, p2, { refunds: [r2] }); // a newer read: the first token is no longer current
  eq((await beginIo(db, b, row, { token: rd.read_token })).result, "deferred", "B2 the token is not the payment's current complete read: deferred (one evaluation)");
  await endRaw(db, b.claim_id);
  // B3 the status is not success any more at begin_io (scheduled -> held)
  const p3 = await mk(); const r3 = refund(p3, 700);
  await seen(db, s, [r3], p3); await step(db, s); await later(db, "32 minutes");
  const bb = await beginRaw(db);
  const row3 = rowOf(bb, (r) => r.refund_id === r3.id && r.kind === "customer_receipt");
  r3.status = "pending";
  const rd3 = await read(db, p3, { refunds: [r3] });
  eq((await beginIo(db, bb, row3, { token: rd3.read_token })).result, "held", "B3 the read says pending: held, no call");
  await endRaw(db, bb.claim_id);
  // B5 a retry (possibly_sent -> possibly_sent, attempts + 1, the frozen key and envelope) then T1 accepted
  const p4 = await mk(); const r4 = refund(p4, 700);
  await seen(db, s, [r4], p4); await step(db, s); await later(db, "32 minutes");
  const prov = fakeProvider({ answer: ({ n }) => (n === 1 ? "server" : "accept") });
  await step(db, s, { provider: prov });
  eq([(await receipt(db, r4.id)).state, (await receipt(db, r4.id)).attempts], ["possibly_sent", 1], "an uncertain first answer: the row stays possibly_sent");
  await later(db, "1 minute");
  await step(db, s, { provider: prov });
  const d4 = await receipt(db, r4.id);
  eq([d4.state, d4.attempts, prov.calls.length, new Set(prov.calls.map((c) => c.key)).size], ["accepted", 2, 2, 1], "B5 the retry carries the SAME key and envelope; T1 accepted; one key");
  check(js(prov.calls[0].envelope) === js(prov.calls[1].envelope), "…the retry's envelope is the frozen one, byte for byte");
  // B6 a retry no longer allowed: the reply-to changed -> delivery_unknown/provider_context_changed, NO call
  const p5 = await mk(); const r5 = refund(p5, 700);
  await seen(db, s, [r5], p5); await step(db, s); await later(db, "32 minutes");
  const prov5 = fakeProvider({ answer: "server" });
  await step(db, s, { provider: prov5 });
  await later(db, "1 minute");
  await step(db, s, { provider: prov5, providerFpOverride: providerFp("re_rotated_key") });
  eq([(await receipt(db, r5.id)).state, (await receipt(db, r5.id)).reason, prov5.calls.length], ["delivery_unknown", "provider_context_changed", 1],
    "B6 the provider key changed between attempts: delivery_unknown/provider_context_changed, no second call [A-13]");
  // B7 the first attempt's dated end re-checked in begin_io
  const p6 = await mk(); const r6 = refund(p6, 700);
  await seen(db, s, [r6], p6); await step(db, s); await later(db, "32 minutes");
  const b7 = await beginRaw(db);
  const row6 = rowOf(b7, (r) => r.refund_id === r6.id && r.kind === "customer_receipt");
  await fx(db, "update public.catering_refund_notices set send_not_before = send_not_before - interval '73 hours' where id = $1", [row6.notice_id]);
  const rd6 = await read(db, p6, { refunds: [r6] });
  eq((await beginIo(db, b7, row6, { token: rd6.read_token })).result, "too_late", "B7 a first attempt past its dated end (leased before it): too_late, no admission [A3-8]");
  await endRaw(db, b7.claim_id);
  // T1 refused on the first attempt -> send_failed; on a later attempt -> stays possibly_sent; conflict -> key_conflict
  const p7 = await mk(); const r7 = refund(p7, 700);
  await seen(db, s, [r7], p7); await step(db, s); await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "refuse" }) });
  eq((await receipt(db, r7.id)).state, "send_failed", "T1 a definite refusal on the FIRST attempt: send_failed");
  const p8 = await mk(); const r8 = refund(p8, 700);
  await seen(db, s, [r8], p8); await step(db, s); await later(db, "32 minutes");
  const prov8 = fakeProvider({ answer: ({ n }) => (n === 1 ? "server" : "refuse") });
  await step(db, s, { provider: prov8 }); await later(db, "1 minute"); await step(db, s, { provider: prov8 });
  eq([(await receipt(db, r8.id)).state, (await receipt(db, r8.id)).attempts], ["possibly_sent", 2], "T1 a refusal on a LATER attempt: the row stays possibly_sent (B2-11)");
  const p9 = await mk(); const r9 = refund(p9, 700);
  await seen(db, s, [r9], p9); await step(db, s); await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "conflict" }) });
  eq([(await receipt(db, r9.id)).state, (await receipt(db, r9.id)).reason], ["delivery_unknown", "key_conflict"], "T1 invalid_idempotent_request: delivery_unknown/key_conflict");
});

group("guard_refuses_every_other_transition_and_deletes", async (db) => {
  const s = await scene2(db);
  await seen(db, s, [refund(s.p, 700)]);
  await step(db, s);
  const d = (await deliveries(db, "kind = 'staff_dashboard_refund'"))[0];
  const r = (await deliveries(db, "kind = 'customer_receipt'"))[0];
  await refuses(() => db.query("update public.catering_refund_notices set state = 'new' where id = $1", [d.id]), "refund_notice_terminal", "an accepted row moving anywhere");
  await refuses(() => db.query("update public.catering_refund_notices set state = 'accepted' where id = $1", [r.id]), "refund_notice_bad_transition", "an undeclared edge (no step)");
  await db.exec("begin");
  await db.query("select set_config('co_ops.refund_notice_step', 'S1', true)");
  await refuses(() => db.query("update public.catering_refund_notices set state = 'possibly_sent' where id = $1", [r.id]), "refund_notice_bad_transition", "a declared step that does not allow this (S1: scheduled -> possibly_sent)");
  await db.exec("rollback");
  await db.exec("begin");
  await db.query("select set_config('co_ops.refund_notice_step', 'S4', true)");
  await refuses(() => db.query("update public.catering_refund_notices set state = 'held', send_not_before = null where id = $1", [r.id]), "refund_notice_immutable", "a write-once column cleared");
  await db.exec("rollback");
  await db.exec("begin");
  await db.query("select set_config('co_ops.refund_notice_step', 'lease', true)");
  await refuses(() => db.query("update public.catering_refund_notices set lease_claim = gen_random_uuid(), evaluations = 3 where id = $1", [r.id]), "refund_notice_bad_update", "a lease update that moves another column");
  await db.exec("rollback");
  await refuses(() => db.query("update public.catering_refund_notices set recipient_address = 'x@example.test' where id = $1", [r.id]), "refund_notice_immutable", "the frozen address rewritten");
  await refuses(() => db.query("update public.catering_refund_notices set policy_mode = 'off' where id = $1", [r.id]), "refund_notice_immutable", "the policy rewritten [AA5]");
  await refuses(() => db.query("delete from public.catering_refund_notices where id = $1", [r.id]), "refund_notice_immutable", "a delivery DELETE");
});

group("status_table_S_every_value", async (db) => {
  const s = await scene2(db);
  const want = { succeeded: "scheduled", pending: "held", null: "held", requires_action: "held", failed: "withheld", canceled: "withheld", weird_new_status: "held" };
  for (const [status, state] of Object.entries(want)) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300, { status: status === "null" ? null : status });
    await seen(db, s, [r], p);
    await step(db, s);
    const d = await receipt(db, r.id);
    eq(d.state, state, `decide on '${status}': ${state} (table S: success / final_failure / waiting) [BB8]`);
    const rev = await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1", [r.id]);
    eq(rev, ["failed", "canceled"].includes(status) ? 1 : 0, `'${status}' at first sight: ${["failed", "canceled"].includes(status) ? "ONE" : "no"} staff_reversal (only failed / canceled; the rest WAIT) [BB8]`);
  }
  eq((await one(db, "select public.catering_refund_notice_status_word('weird<script>') w")).w, "unknown", "an unknown status is worded 'unknown', its raw value is never printed");
});

group("dated_end_of_every_state", async (db) => {
  const s = await scene2(db);
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  // a payment busy for the whole interval (a read always in flight) with successful ticks: the scheduled receipt
  // ends too_late at send_not_before + 72 h, never read, never evaluated
  const p = await mk(); const r = refund(p, 500);
  await seen(db, s, [r], p); await step(db, s);
  for (let i = 0; i < 4; i++) {
    await later(db, "20 hours");
    await rpc(db, "catering_refund_read_begin", [p.id]); // a read in flight: busy (not leased)
    const t = await step(db, s);
    check(!t.begin.rows.some((x) => x.refund_id === r.id), `tick ${i + 1}: the busy payment's receipt is not leased (READ work only)`);
  }
  const d = await receipt(db, r.id);
  eq([d.state, d.evaluations], ["too_late", 0], "busy for the whole interval with successful ticks: too_late at its fixed end, zero evaluations [AA6]");
  // a `new` receipt of a busy payment is still DECIDED (decide needs no Stripe read)
  const p2 = await mk(); const r2 = refund(p2, 500);
  await seen(db, s, [r2], p2);
  await rpc(db, "catering_refund_read_begin", [p2.id]);
  await step(db, s);
  eq((await receipt(db, r2.id)).state, "scheduled", "a busy payment's new receipt is decided in the same pass [O-14]");
  // paused observation: the dated ends still run
  const p3 = await mk(); const r3 = refund(p3, 500, { status: "pending" });
  await seen(db, s, [r3], p3); await step(db, s);
  await fx(db, "update public.catering_refund_observation set last_claim_at = clock_timestamp() - interval '2 hours'");
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '50 days' where refund_id = $1", [r3.id]);
  const b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq((await receipt(db, r3.id)).state, "timeout", "observation paused: a held receipt still ends at created + 50 days [O2-16]");
  // a recipient_moved loop never stops the row's end
  await keepAlive(db);
  const p4 = await mk(); const r4 = refund(p4, 500);
  await seen(db, s, [r4], p4);
  for (let i = 0; i < 3; i++) {
    const bb = await beginRaw(db);
    const row = rowOf(bb, (x) => x.refund_id === r4.id && x.kind === "customer_receipt");
    await db.query("update public.catering_customers set email = $2 where id = $1", [s.cust, `moved${i}@example.test`]);
    await rpc(db, "catering_refund_notice_decide", [row.notice_id, bb.claim_id, row.address_fp, row.principal, "open"]);
    await endRaw(db, bb.claim_id);
    await later(db, "25 hours");
  }
  const bb = await beginRaw(db); await endRaw(db, bb.claim_id);
  eq([(await receipt(db, r4.id)).state, (await receipt(db, r4.id)).evaluations], ["too_late", 0], "a recipient_moved loop: the undecided row ends at created + 72 h, never counted as an evaluation [AA6]");
});

group("rescheduled_receipt_keeps_its_first_stamps / decided_deferred_receipt_reversal_is_withheld", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 500);
  await seen(db, s, [r]); await step(db, s);
  const first = await receipt(db, r.id);
  r.status = "pending"; await later(db, "1 minute"); await mirror(db, s, s.p, [r]);
  let b = await beginRaw(db); await endRaw(db, b.claim_id);
  r.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, s.p, [r]);
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  const again = await receipt(db, r.id);
  const rel = (d) => [(new Date(d.first_success_seen_at) - new Date(d.created_at)), (new Date(d.send_not_before) - new Date(d.created_at))];
  eq([again.state, ...rel(again)], ["scheduled", ...rel(first)],
    "scheduled -> held -> scheduled: S1 keeps the FIRST stamps, the scan statement did not abort [O2-10]");
  // a decided deferred receipt whose refund fails before a first attempt: withheld (S4)
  await later(db, "32 minutes");
  await step(db, s, { readOptions: () => ({ result: "list_failed" }) });
  eq((await receipt(db, r.id)).state, "deferred", "fixture: decided deferred");
  r.status = "failed"; await later(db, "1 minute"); await mirror(db, s, s.p, [r]);
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason], ["withheld", "refund_failed"], "S4 on a decided deferred receipt: withheld [O2-11]");
});

group("off_runs_only_the_dated_ends", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 500);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "hang" }) });
  eq((await receipt(db, r.id)).state, "possibly_sent", "fixture: a possibly_sent receipt");
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  await noticesSet(db, false);
  const r2 = refund(p2, 300);
  await mirror(db, s, p2, [r2]);
  eq((await observe(db)).result, "notices_off", "OFF: observe answers notices_off");
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where refund_id = $1", [r2.id]), 0, "…and writes nothing");
  // settle while OFF records an answer that had already started
  const before = await receipt(db, r.id);
  const bOff = await beginRaw(db);
  eq([bOff.claimed, bOff.reason], [false, "notices_not_recorded"], "_begin while OFF: claims, runs the dated ends only, releases, answers notices_not_recorded");
  const st = await rpc(db, "catering_refund_notice_settle", [before.id, before.lease_claim ?? "00000000-0000-0000-0000-000000000000", "accepted", "msg_late", null]);
  check(st.result === "claim_lost" || st.result === "accepted", `settle while OFF is not refused for being OFF (${st.result})`);
  // the possibly_sent row crosses its cutoff while OFF: ended there
  await fx(db, "update public.catering_refund_notices set io_cutoff_at = clock_timestamp() - interval '1 second' where id = $1", [before.id]);
  const b2 = await beginRaw(db);
  eq(b2.settled?.S8, 1, "while OFF, S8 ends the possibly_sent row at its cutoff (no I/O)");
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason], ["delivery_unknown", "cutoff_reached"], "…delivery_unknown/cutoff_reached");
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_tell_customer'"), 0, "…its tell is not derived while OFF");
  await noticesSet(db, true);
  await later(db, "1 minute");
  await step(db, s);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_tell_customer' and decision = 'live'"), 1, "…the tell is derived (live, never baselined) at the first scan after ON [O2-3] [O2-13]");
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where refund_id = $1 and kind = 'customer_receipt' and decision = 'baseline'", [r2.id]), 1,
    "a refund first mirrored while OFF is baseline at the next ON");
  // maintenance (env OFF: observation off in the app) runs the dated ends only too [BB7] [A3-9]
  const m = await beginRaw(db, 50, true);
  eq([m.claimed, m.reason, Object.keys(m.settled).sort()], [false, "maintenance", ["S3", "S6", "S7", "S8"]], "maintenance mode: only S3 / S6 / S7 / S8, no fan-out, no lease");
});

group("policy_is_written_by_the_insert (BB4: report_settings by key)", async (db) => {
  const s = await scene2(db);
  const cases = [["\"live\"", "live", "new"], ["\"preview\"", "preview", "suppressed"], ["\"off\"", "off", "suppressed"], ["\"LIVE\"", "preview", "suppressed"],
    ["{\"mode\": \"live\"}", "preview", "suppressed"], ["true", "preview", "suppressed"], [null, "preview", "suppressed"]];
  for (const [raw, mode, state] of cases) {
    if (raw === null) await db.query("delete from public.report_settings where key = 'digest_delivery_mode'");
    else await setMode(db, raw, { raw: true });
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300);
    await seen(db, s, [r], p);
    const d = await receipt(db, r.id);
    eq([d.policy_mode, d.state, d.reason], [mode, state, state === "new" ? null : "email_off"], `mode value ${raw ?? "(no row)"}: policy_mode ${mode}, born ${state} [BB4]`);
  }
  // a kill right after the fan-out under preview, then live: the row stays suppressed and is never sent
  await db.query("insert into public.report_settings (key, value) values ('digest_delivery_mode', '\"live\"') on conflict (key) do update set value = excluded.value");
  const t = await step(db, s);
  eq(t.provider.calls.filter((c) => c.envelope.subject.includes("customer_receipt")).length, 0, "the preview-born receipts are never sent after the mode turns live [AA5]");
  eq(await count(db, "select count(*) as n from public.catering_refund_notices where kind = 'customer_receipt' and policy_mode <> 'live' and state <> 'suppressed'"), 0, "…every non-live-born receipt is still suppressed/email_off");
  // more new rows than p_limit under preview, then live: same
  await setMode(db, "preview");
  const many = [];
  for (let i = 0; i < 4; i++) { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); many.push(p); await mirror(db, s, p, [refund(p, 100)]); }
  await rpc(db, "catering_refund_notice_observe", [2]);
  await setMode(db, "live");
  await observe(db);
  eq(await count(db, "select count(*) as n from public.catering_refund_notices where kind = 'customer_receipt' and payment_id = any($1) and policy_mode = 'live'", [many.map((p) => p.id)]), 2,
    "observe(2) under preview took two; the other two, sighted after the mode turned live, are born live (each row's policy is its own INSERT's)");
});

group("kill_after_begin_releases_by_lease_expiry / lease_single_flight", async (db) => {
  const s = await scene2(db);
  await seen(db, s, [refund(s.p, 500)]);
  const b1 = await beginRaw(db);
  check(b1.claimed && b1.rows.length === 2, "a run leases two rows, then dies (no _end)");
  eq((await beginRaw(db)).reason, "busy", "a second _begin inside the 330 s lease: busy (single flight)");
  await later(db, "331 seconds");
  const b2 = await beginRaw(db);
  eq([b2.claimed, b2.rows.length, b2.rows.map((r) => r.state).sort()], [true, 2, ["new", "new"]], "after the lease: the next _begin leases the same rows in the same states");
  eq((await rpc(db, "catering_refund_notice_decide", [b1.rows[0].notice_id, b1.claim_id, b1.rows[0].address_fp, b1.rows[0].principal, "open"])).result, "claim_lost",
    "the dead run's claim acts on nothing (claim_lost)");
  eq((await endRaw(db, b1.claim_id)).result, "superseded", "the dead run's _end is superseded");
  eq((await endRaw(db, b2.claim_id)).result, "ended", "the live run ends and releases its leases");
});

group("possibly_sent_past_cutoff_is_settled_without_io / pending_dashboard_refund_that_later_succeeds_is_scheduled_then_sent", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 500);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes");
  const prov = fakeProvider({ answer: "server" });
  await step(db, s, { provider: prov });
  await later(db, "24 hours"); // a cron outage across the cutoff
  const b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason, prov.calls.length], ["delivery_unknown", "cutoff_reached", 1], "a cron outage across the cutoff: delivery_unknown/cutoff_reached, no second call");
  await later(db, "1 minute");
  await step(db, s);
  eq(await kinds(db, "kind = 'staff_tell_customer'"), ["staff_tell_customer:live"], "…and staff_tell_customer (the refund is succeeded)");
  // a Dashboard refund first seen pending that later succeeds: held -> scheduled by the scan, hold from the success sight
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300, { status: "pending" });
  await seen(db, s, [r2], p2); await step(db, s);
  eq((await receipt(db, r2.id)).state, "held", "pending Dashboard refund: held");
  await later(db, "2 hours");
  r2.status = "succeeded"; await mirror(db, s, p2, [r2]);
  await step(db, s);
  const d = await receipt(db, r2.id);
  const hold = (new Date(d.send_not_before) - new Date(d.first_success_seen_at)) / 1000;
  eq([d.state, hold], ["scheduled", 31 * 60], "…scheduled by the scan; send_not_before = first success sight + 30 min + 60 s");
  await later(db, "32 minutes");
  await step(db, s);
  eq((await receipt(db, r2.id)).state, "accepted", "…then sent");
});

// ── request fixtures (the owner standing in for B1 state: a request row as F8 / F9 / F10 / F11 / F12 / F16 leave it) ──
async function request(db, s, p, { status = "pending", armed = true, armedAgo = "1 hour", fp = "0123456789abcdef", code = null, refundId = null,
  resolvedBy = null, by = s.owner, amount = 700 } = {}) {
  const r = await fx(db, `insert into public.catering_refund_requests (payment_id, quote_id, location_id, client_token, amount_cents, reason_code,
      trigger_kind, status, stripe_refund_id, last_error_code, requested_by, requested_at, updated_at, attempts, first_attempt_at,
      create_armed_at, arm_payment_intent, arm_account_slot, arm_livemode, arm_credential_fp, resolved_by, resolved_at)
    values ($1, $2, $3, gen_random_uuid(), $4, 'customer_cancelled', 'panel', $5, $6, $7, $8, now() - interval '2 hours', now(),
      case when $9 then 1 else 0 end, case when $9 then now() - $10::interval end,
      case when $9 then now() - $10::interval end, case when $9 then $11 end, case when $9 and $12::text is not null then 'default' end,
      case when $9 and $12::text is not null then false end, case when $9 then $12::text end,
      $13::uuid, case when $13::uuid is not null then now() end)
    returning id`, [p.id, s.q, s.w.shop, amount, status, refundId, code, by, armed, armedAgo, p.pi, fp, resolvedBy]);
  return r.rows[0].id;
}

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// H2 decisions and once
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
group("receipt_once_per_refund_id_whoever_read_it / dashboard_and_app_refund_same_recipient_rule", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 500);
  await mirror(db, s, s.p, [r]);
  await observe(db);
  await read(db, s.p, { refunds: [r] }); // a press
  await observe(db);
  await read(db, s.p, { refunds: [r] }); // the pre-send read
  const b = await beginRaw(db); await endRaw(db, b.claim_id); // a notices pass's own scan
  eq(await kinds(db, "kind = 'customer_receipt'"), ["customer_receipt:live"], "observe, a press, observe, another read and a scan: ONE receipt occurrence");
  eq(await count(db, "select count(*) as n from public.catering_refund_notices where kind = 'customer_receipt'"), 1, "…ONE delivery (UNIQUE occurrence, recipient) [B2-3]");
  const prov = fakeProvider();
  await step(db, s, { provider: prov }); await later(db, "32 minutes");
  await step(db, s, { provider: prov }); await step(db, s, { provider: prov });
  eq(prov.accepted.size, 2, "exactly two accepted messages: the Dashboard notice and the ONE receipt");
  // an app refund (bound request) gets the same payer rule: a receipt to the payer
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 400);
  await request(db, s, p2, { status: "submitted", refundId: r2.id });
  await seen(db, s, [r2], p2);
  eq(await kinds(db, "refund_id = $1 and kind <> 'refund_sighting'", [r2.id]), ["customer_receipt:live"], "an app refund (bound): a receipt and NO Dashboard notice");
  await step(db, s);
  eq((await receipt(db, r2.id)).recipient_address, (await one(db, "select email from public.catering_customers where id = $1", [s.cust])).email,
    "…addressed to the payer by the same rule as a Dashboard refund (B2-8)");
});

group("baseline_at_turn_on / off_then_on_keeps_decisions_and_baselines_the_gap", async (db) => {
  const s = await scene2(db, { on: false });
  const old = refund(s.p, 500, { created: Math.floor(Date.now() / 1000) - 86400 });
  await mirror(db, s, s.p, [old]);
  const set = await noticesSet(db, true);
  check(set.baseline && Object.keys(set.baseline).length > 0, `ON prints the baseline counts by kind (${js(set.baseline)})`);
  eq(await kinds(db, "refund_id = $1", [old.id]), ["customer_receipt:baseline", "refund_sighting:baseline", "staff_dashboard_refund:baseline"], "a refund that exists at ON: baseline occurrences, a baseline sighting");
  eq(await count(db, "select count(*) as n from public.catering_refund_notices"), 0, "…no delivery row: never mailed (R-2)");
  const audit = await one(db, "select * from public.audit_log where action = 'catering.refund.notices_switch'");
  eq([audit.destructive, audit.actor_id, audit.metadata.actor_context], [true, null, "operator"], "one destructive audit row, actor null, actor_context operator");
  await later(db, "2 seconds");
  const r1 = refund(s.p, 300);
  await seen(db, s, [old, r1]);
  await step(db, s);
  await noticesSet(db, false);
  const gap = refund(s.p, 200);
  await mirror(db, s, s.p, [old, r1, gap]);
  await noticesSet(db, true);
  eq((await receipt(db, r1.id)).state, "scheduled", "OFF then ON: a decided row keeps its state");
  eq(await kinds(db, "refund_id = $1 and kind = 'customer_receipt'", [gap.id]), ["customer_receipt:baseline"], "a refund first seen while OFF: baseline at the next ON");
});

group("receipt_occurrence_for_every_status_at_first_sight / first_seen_failed_or_canceled_notifies_staff", async (db) => {
  const s = await scene2(db);
  for (const status of ["pending", "requires_action", null, "succeeded", "failed", "canceled"]) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300, { status });
    await seen(db, s, [r], p);
    await read(db, p, { refunds: [r] }); await observe(db); // repeated reads: one occurrence
    eq(await kinds(db, "refund_id = $1 and kind = 'customer_receipt'", [r.id]), ["customer_receipt:live"], `first seen ${status}: ONE receipt occurrence`);
    eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1", [r.id]),
      status === "failed" || status === "canceled" ? 1 : 0, `first seen ${status}: ${status === "failed" || status === "canceled" ? "ONE @1 staff_reversal" : "no reversal (WAIT)"} [Y3] [BB8]`);
  }
  // a bound app refund first seen failed: the reversal goes to the issuer + the contact (row R), deduplicated
  const gm = await s.w.user("gm", { email: "gm@example.test" });
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300, { status: "failed" });
  await request(db, s, p, { status: "submitted", refundId: r.id, by: gm });
  await seen(db, s, [r], p);
  const rev = await deliveries(db, "kind = 'staff_reversal' and refund_id = $1", [r.id]);
  eq(rev.map((d) => d.recipient_user_id).sort(), [gm, s.mgr].sort(), "a bound app refund first seen failed: issuer + contact, one delivery each");
  // before ON: baseline
  const s2db = await fresh();
  const s2 = await scene2(s2db, { on: false });
  const rf = refund(s2.p, 300, { status: "failed" });
  await mirror(s2db, s2, s2.p, [rf]);
  await noticesSet(s2db, true);
  eq(await kinds(s2db, "kind = 'staff_reversal'"), ["staff_reversal:baseline"], "a refund already failed at ON: its reversal is baseline");
});

group("reversal_follows_b2s_own_sighting (BB1 BB2)", async (db) => {
  const s = await scene2(db);
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  const revs = (r) => count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1", [r.id]);
  // (i) several F6 commits before B2's first statement: B2's sighting is what it sees (failed) -> ONE @1 notice
  const p1 = await mk(); const r1 = refund(p1, 300, { status: "pending" });
  await mirror(db, s, p1, [r1]); r1.status = "requires_action"; await mirror(db, s, p1, [r1]); r1.status = "failed"; await mirror(db, s, p1, [r1]);
  await observe(db);
  eq([await revs(r1), (await occurrences(db, "kind = 'staff_reversal' and refund_id = $1", [r1.id]))[0]?.occurrence_key.endsWith("@1")], [1, true], "(i) three F6 commits, first B2 sight failed: ONE notice at sighting 1");
  // (ii) requires_action then succeeded before any B2 statement: the normal receipt path (R-15)
  const p2 = await mk(); const r2 = refund(p2, 300, { status: "requires_action" });
  await mirror(db, s, p2, [r2]); r2.status = "succeeded"; await mirror(db, s, p2, [r2]);
  await observe(db);
  eq(await revs(r2), 0, "(ii) a transient requires_action overwritten before B2 looked: no notice, the receipt path (the narrowed guarantee, BB1)");
  // (iii) seen succeeded, receipt decided, then failed: one notice at the change
  await step(db, s);
  r2.status = "failed"; await later(db, "1 minute"); await mirror(db, s, p2, [r2]); await observe(db);
  eq(await revs(r2), 1, "(iii) seen succeeded, then failed: ONE notice at sighting 2");
  // BB1's re-check: a decided receipt, then requires_action (the bank returned the funds): a notice regardless
  const p3 = await mk(); const r3 = refund(p3, 300);
  await seen(db, s, [r3], p3); await step(db, s);
  r3.status = "requires_action"; await later(db, "1 minute"); await mirror(db, s, p3, [r3]); await observe(db);
  eq(await revs(r3), 1, "BB1: after a decided receipt, a sighting of requires_action raises the staff notice ('needs action')");
  r3.status = "succeeded"; await mirror(db, s, p3, [r3]); await observe(db);
  r3.status = "requires_action"; await mirror(db, s, p3, [r3]); await observe(db);
  eq(await revs(r3), 2, "…and every later OBSERVED change into a non-succeeded status: one more each (sighting 4)");
  // (iv) BB2 no timestamp: a change B1 recorded BEFORE B2's first sighting is what the sighting saw
  const p4 = await mk(); const r4 = refund(p4, 300);
  await mirror(db, s, p4, [r4]); r4.status = "canceled"; await mirror(db, s, p4, [r4]);
  await observe(db);
  eq((await occurrences(db, "kind = 'refund_sighting' and refund_id = $1", [r4.id])).map((o) => o.observed_status), ["canceled"], "(iv) the sighting stores the status B2 saw (canceled), never B1's history");
  // BB2 the F6-in-flight race, as commit order: B2 sees the OLD committed status, F6 commits the new one after:
  // the next B2 statement compares its LAST OBSERVED status with the mirror and fires.
  const p5 = await mk(); const r5 = refund(p5, 300);
  await seen(db, s, [r5], p5); await step(db, s);
  const b5 = await rpc(db, "catering_refund_read_begin", [p5.id]); // F6's read is open (its stamp not committed)
  await observe(db); // B2 sees `succeeded`: nothing new
  r5.status = "failed";
  const { record, listsOf, ownerOf } = await import("./sql-harness-0359-kit.mjs");
  await record(db, p5.id, b5.read_id, { owner: ownerOf(p5), lists: listsOf([r5]), refunds: [r5] }); // F6 commits AFTER B2's statement
  await fx(db, "update public.catering_refund_observed set status_changed_at = clock_timestamp() - interval '1 hour' where refund_id = $1", [r5.id]); // F6's stamp predates B2's sighting
  await observe(db);
  eq(await revs(r5), 1, "BB2: F6's change stamped BEFORE B2's last sighting but committed after it: the next observe still notifies (status compared, never a timestamp) [O3-1]");
  // a null status counts as not succeeded (BB2 / BB8)
  const p6 = await mk(); const r6 = refund(p6, 300);
  await seen(db, s, [r6], p6); await step(db, s);
  r6.status = null; await later(db, "1 minute"); await mirror(db, s, p6, [r6]); await observe(db);
  eq([await revs(r6), (await one(db, "select observed_status from public.catering_refund_notice_occurrences where kind = 'refund_sighting' and refund_id = $1 order by observed_seq desc limit 1", [r6.id])).observed_status], [1, null],
    "a decided receipt whose status turns null: a sighting with a null status and the staff notice ('processing')");
  // (v) observe from the sweep route records the sighting in the SAME pass as the read (no notices pass in between)
  const p7 = await mk(); const r7 = refund(p7, 300, { status: "failed" });
  await mirror(db, s, p7, [r7]);
  const o7 = await observe(db);
  check(o7.sighted >= 1 && (await revs(r7)) === 1, "(v) the sweep-side observe right after the read records the sighting and the notice in that pass");
});

group("tell_waits_for_success (BB3 BB6 BB8)", async (db) => {
  const s = await scene2(db);
  const tells = (r) => count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_tell_customer' and refund_id = $1", [r.id]);
  // a null payer on a refund first seen failed: no tell, one reversal with r_not_sent
  const p1 = await s.w.pay(s.q, "balance", 9000, { customer: null }); s.payments.set(p1.id, p1);
  const r1 = refund(p1, 300, { status: "failed" });
  await seen(db, s, [r1], p1); await step(db, s); await step(db, s);
  eq([(await receipt(db, r1.id)).state, await tells(r1)], ["suppressed", 0], "null payer, first seen failed: the receipt suppressed/no_payer, NO tell (never after failed) [BB6]");
  const rv = (await deliveries(db, "kind = 'staff_reversal' and refund_id = $1", [r1.id]))[0];
  eq([rv.state, rv.sentence_key], ["accepted", "failed:r_not_sent"], "…one reversal saying 'We did not email the customer'");
  // first seen pending with a null payer, later succeeded: the tell once, after success
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: null }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300, { status: "pending" });
  await seen(db, s, [r2], p2); await step(db, s); await step(db, s);
  eq(await tells(r2), 0, "null payer, pending: the tell WAITS [BB8]");
  r2.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, p2, [r2]); await step(db, s); await step(db, s);
  eq(await tells(r2), 1, "…once succeeded: ONE tell");
  // still pending at created + 50 days: the waiting's dated end raises the tell
  const p3 = await s.w.pay(s.q, "balance", 9000, { customer: null }); s.payments.set(p3.id, p3);
  const r3 = refund(p3, 300, { status: "pending" });
  await seen(db, s, [r3], p3); await step(db, s);
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '50 days' where refund_id = $1 and kind = 'customer_receipt'", [r3.id]);
  await step(db, s);
  eq(await tells(r3), 1, "still pending at the dated end (created + 50 d): the cutoff ends it with a staff item [BB8]");
  // [BB3] recipient_changed is terminal and its tell is raised AT ONCE, even while the refund is still pending
  const p4 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p4.id, p4);
  const r4 = refund(p4, 300);
  await seen(db, s, [r4], p4); await step(db, s);
  r4.status = "pending"; await mirror(db, s, p4, [r4]);
  await later(db, "32 minutes");
  r4.status = "succeeded"; await mirror(db, s, p4, [r4]);
  await db.query("update public.catering_customers set email = 'new-mailbox@example.test' where id = $1", [s.cust]);
  await step(db, s);
  eq([(await receipt(db, r4.id)).state, (await receipt(db, r4.id)).reason], ["suppressed", "recipient_changed"], "the payer's address changed after decide: suppressed/recipient_changed (terminal, never re-addressed) [BB3] [DR-14]");
  await step(db, s);
  eq(await tells(r4), 1, "…its staff item at once");
  await db.query("update public.catering_customers set email = 'customer@example.test' where id = $1", [s.cust]);
  // [BB6] a tell derived while succeeded, the refund fails before its first attempt: obsolete, never sent
  const p5 = await s.w.pay(s.q, "balance", 9000, { customer: null }); s.payments.set(p5.id, p5);
  const r5 = refund(p5, 300);
  await seen(db, s, [r5], p5); await step(db, s);
  const b = await beginRaw(db); // the scan derives the tell; leave it undecided
  await endRaw(db, b.claim_id);
  eq(await tells(r5), 1, "fixture: a tell derived while succeeded");
  r5.status = "failed"; await later(db, "1 minute"); await mirror(db, s, p5, [r5]);
  await step(db, s);
  eq((await deliveries(db, "kind = 'staff_tell_customer' and refund_id = $1", [r5.id])).map((d) => d.state), ["obsolete"], "…the refund failed before the tell's first attempt: obsolete, never sent (the reversal covers it) [BB6] [O3-11]");
});

group("reversal_sentence_frozen_at_admission (AA8 BB6)", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "hang" }) }); // the receipt is possibly_sent
  r.status = "failed"; await later(db, "1 minute"); await mirror(db, s, s.p, [r]); await observe(db);
  const b = await beginRaw(db);
  const row = rowOf(b, (x) => x.kind === "staff_reversal");
  eq(row.sentence_key, "failed:r_maybe_sent", "the reversal renders 'we may have sent' while the receipt is possibly_sent");
  const d = await rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, row.address_fp, row.principal, "open"]);
  eq(d.state, "scheduled", "fixture: decided");
  // the receipt settles accepted between the render and the reversal's begin_io
  const rec = await receipt(db, r.id);
  const s2 = await rpc(db, "catering_refund_notice_settle", [rec.id, b.claim_id, "accepted", "msg_late", null]);
  eq(s2.result, "accepted", "the receipt's late answer is settled accepted (the same run leased it for a retry)");
  const io = await beginIo(db, b, row, { sentence: row.sentence_key });
  eq([io.result, io.sentence_key], ["rerender", "failed:r_sent"], "the receipt was accepted in between: begin_io answers rerender with the new key; nothing written");
  const io2 = await beginIo(db, b, row, { sentence: io.sentence_key });
  eq(io2.result, "go", "…rendered again with r_sent: admitted");
  await endRaw(db, b.claim_id);
  eq((await deliveries(db, "kind = 'staff_reversal'"))[0].sentence_key, "failed:r_sent", "the frozen sentence key is the one admitted");
  // a reversal's status wording is bound to its sighting: requires_action, then failed before its first attempt
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2); await step(db, s);
  r2.status = "requires_action"; await later(db, "1 minute"); await mirror(db, s, p2, [r2]); await observe(db);
  r2.status = "failed"; await mirror(db, s, p2, [r2]); await observe(db);
  await step(db, s);
  const revs = await deliveries(db, "kind = 'staff_reversal' and refund_id = $1", [r2.id]);
  eq(revs.map((x) => x.state).sort(), ["accepted", "obsolete"], "the 'needs action' notice no longer current when sent is obsolete; the 'failed' one is sent [BB6] [A3-6]");
});

group("off_then_post_is_baseline / off_on_then_post_is_live", async (db) => {
  const s = await scene2(db);
  await noticesSet(db, false);
  const r1 = refund(s.p, 300);
  await mirror(db, s, s.p, [r1]); // created and seen while OFF
  await later(db, "1 minute");
  await noticesSet(db, true);
  eq(await kinds(db, "refund_id = $1 and kind = 'customer_receipt'", [r1.id]), ["customer_receipt:baseline"], "a refund POSTed while OFF: baseline at the next ON (no receipt)");
  await later(db, "2 seconds");
  const r2 = refund(s.p, 200);
  await seen(db, s, [r1, r2]);
  eq(await kinds(db, "refund_id = $1 and kind = 'customer_receipt'", [r2.id]), ["customer_receipt:live"], "OFF -> ON -> POST: live, emailed normally [A2-15]");
});

group("dashboard_is_claim_kind_none / never_sent_is_not_a_release", async (db) => {
  const s = await scene2(db);
  await later(db, "2 hours"); // request fixtures are stamped after on_since
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  // F10's metadata-free bind before the mirror link = bound: no Dashboard notice
  const p1 = await mk(); const r1 = refund(p1, 300);
  await request(db, s, p1, { status: "submitted", refundId: r1.id });
  await seen(db, s, [r1], p1);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_dashboard_refund' and refund_id = $1", [r1.id]), 0, "a request holds the refund id (F10's bind): claim bound, no Dashboard notice");
  // metadata removed = none: a Dashboard notice
  const p2 = await mk(); const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2);
  eq(await kinds(db, "refund_id = $1 and kind = 'staff_dashboard_refund'", [r2.id]), ["staff_dashboard_refund:live"], "no request, no metadata: claim none, ONE Dashboard notice");
  // F11 never_sent: no staff_released; a refund naming it: unmatched at once
  const p3 = await mk();
  const q3 = await request(db, s, p3, { status: "failed", armed: false, code: "never_sent" });
  const r3 = refund(p3, 700, { request: q3 });
  await seen(db, s, [r3], p3);
  await step(db, s);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_released' and request_id = $1", [q3]), 0, "F11 never_sent is never a release");
  eq(await kinds(db, "refund_id = $1 and kind like 'staff_%'", [r3.id]), ["staff_unmatched_refund:live"], "a refund naming a never_sent request: staff_unmatched_refund AT ONCE");
  eq((await rpc(db, "catering_refund_notice_render", [(await deliveries(db, "refund_id = $1 and kind = 'staff_unmatched_refund'", [r3.id]))[0].id])).unmatched_case, "never_sent",
    "…worded 'It names a request that was never sent'");
  // F12 released_no_refund: staff_released, and a later refund naming it: staff_late_after_release
  const p4 = await mk();
  const q4 = await request(db, s, p4, { status: "failed", code: "released_no_refund", resolvedBy: s.owner });
  await step(db, s);
  eq(await kinds(db, "request_id = $1", [q4]), ["staff_released:live"], "F12 release: staff_released");
  const r4 = refund(p4, 700, { request: q4 });
  await seen(db, s, [r4], p4);
  eq(await kinds(db, "refund_id = $1 and kind like 'staff_%'", [r4.id]), ["staff_late_after_release:live"], "a refund naming a released request: staff_late_after_release");
  const inv = await rpc(db, "catering_refund_notice_inventory");
  eq([inv.requests_released, inv.requests_never_sent], [1, 1], "the inventory counts releases and never_sent closes apart [Y7]");
});

group("unbound_claim_waits_24h_from_first_seen / credential_held_suppresses_unconfirmed", async (db) => {
  const s = await scene2(db);
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const q = await request(db, s, p, { armedAgo: "2 hours" });
  const r = refund(p, 999, { request: q }); // names the request with another amount: mismatch
  await seen(db, s, [r], p);
  eq((await rows(db, "select kind from public.catering_refund_claims($1) where refund_id = $2", [p.id, r.id]))[0].kind, "mismatch", "fixture: claim kind mismatch");
  await later(db, "23 hours 59 minutes");
  let b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_unmatched_refund' and refund_id = $1", [r.id]), 0, "23:59 after first sight: nothing");
  await later(db, "1 minute");
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_unmatched_refund' and refund_id = $1", [r.id]), 1, "24:00: ONE notice [O-5]");
  // credential-held suppresses unconfirmed
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  await read(db, p2, { refunds: [] });
  const q2 = await request(db, s, p2, { armedAgo: "1 hour", fp: "fedcba9876543210" });
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await kinds(db, "request_id = $1", [q2]), ["staff_credential_held:live"], "an armed request whose credential differs: staff_credential_held, NOT staff_unconfirmed [O-7]");
  const p3 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p3.id, p3);
  await read(db, p3, { refunds: [] });
  const q3 = await request(db, s, p3, { armedAgo: "14 minutes" });
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where request_id = $1", [q3]), 0, "armed 14 minutes ago: not yet unconfirmed");
  await later(db, "1 minute");
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await kinds(db, "request_id = $1", [q3]), ["staff_unconfirmed:live"], "armed 15 minutes ago, unbound: staff_unconfirmed");
});

group("recipient_table_2_6a_every_row / duplicate_mails_issuer_and_contact_once_each / staff_recipients", async (db) => {
  const s = await scene2(db);
  await later(db, "2 hours"); // request fixtures armed "1 hour ago" are after on_since
  const gm = await s.w.user("gm", { email: "gm@example.test", language: "es" });
  const moo = await s.w.user("moo", { member: null, email: "moo@example.test" });
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  const recips = async (kind, where, params) => (await deliveries(db, `kind = '${kind}' and ${where}`, params)).map((d) => d.recipient_key).sort();
  // Q: issuer + contact
  const p1 = await mk(); await read(db, p1, { refunds: [] });
  const q1 = await request(db, s, p1, { armedAgo: "1 hour", by: gm });
  let b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await recips("staff_unconfirmed", "request_id = $1", [q1]), [gm, s.mgr].sort(), "row Q: the issuer + the contact");
  eq((await deliveries(db, "kind = 'staff_unconfirmed' and recipient_key = $1", [gm]))[0].language, "es", "B2-7 the recipient's language");
  // D: contact only
  const p2 = await mk(); const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2);
  eq(await recips("staff_dashboard_refund", "refund_id = $1", [r2.id]), [s.mgr], "row D: the contact only (Juan 2026-11-27, 1)");
  // U1: a duplicate naming a request of this payment bound to another refund: named issuer + contact
  const p3 = await mk(); const other = refund(p3, 700);
  const q3 = await request(db, s, p3, { status: "submitted", refundId: other.id, by: gm });
  const dup = refund(p3, 700, { request: q3 });
  await seen(db, s, [other, dup], p3);
  eq(await recips("staff_unmatched_refund", "refund_id = $1", [dup.id]), [gm, s.mgr].sort(), "row U1 (duplicate): the NAMED request's issuer + the contact, two deliveries");
  // a MoO issuer with NO membership at the shop is not mailed [Y4]
  const p4 = await mk(); await read(db, p4, { refunds: [] });
  const q4 = await request(db, s, p4, { armedAgo: "1 hour", by: moo });
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await recips("staff_unconfirmed", "request_id = $1", [q4]), [s.mgr], "a MoO issuer with no membership at the shop is NOT a recipient [Y4] [A-4]");
  // issuer == contact: ONE delivery
  const p5 = await mk(); await read(db, p5, { refunds: [] });
  const q5 = await request(db, s, p5, { armedAgo: "1 hour", by: s.mgr });
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await recips("staff_unconfirmed", "request_id = $1", [q5]), [s.mgr], "issuer and contact the same user: ONE delivery");
  // the assignee not authorized at the shop: the oldest active catering_mgr
  const outsider = await s.w.user("gm", { member: s.w.other, email: "outsider@example.test" });
  await db.query("update public.catering_pipeline set assigned_to = $2 where id = $1", [s.lead, outsider]);
  const p6 = await mk(); const r6 = refund(p6, 300);
  await seen(db, s, [r6], p6);
  eq(await recips("staff_dashboard_refund", "refund_id = $1", [r6.id]), [s.mgr], "the lead's assignee not authorized at the shop: the oldest active catering_mgr with a membership");
  // owner / cgs anywhere: an owner issuer is mailed
  const p7 = await mk(); await read(db, p7, { refunds: [] });
  const q7 = await request(db, s, p7, { armedAgo: "1 hour", by: s.owner });
  b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq(await recips("staff_unconfirmed", "request_id = $1", [q7]), [s.owner, s.mgr].sort(), "an owner issuer (no membership) is a recipient");
  // nobody: one 'none' row
  await db.query("update public.users set active = false where id = $1", [s.mgr]);
  const p8 = await mk(); const r8 = refund(p8, 300);
  await seen(db, s, [r8], p8);
  eq(await recips("staff_dashboard_refund", "refund_id = $1", [r8.id]), ["none"], "nobody qualifies: ONE 'none' row (no_recipient)");
  await db.query("update public.users set active = true where id = $1", [s.mgr]);
  // the SQL table equals the TS twin (row letters per kind)
  const sqlRows = await rows(db, "select k, public.catering_refund_notice_recipient_row(k) as r from unnest(array['customer_receipt','customer_reversal','staff_unconfirmed','staff_credential_held','staff_released','staff_attached','staff_dashboard_refund','staff_unmatched_refund','staff_late_after_release','staff_reversal','staff_tell_customer']) k");
  const { REFUND_NOTICE_RECIPIENT_ROWS } = await import("../lib/catering/refund-notices-rows.mjs").catch(() => ({ REFUND_NOTICE_RECIPIENT_ROWS: null }));
  if (REFUND_NOTICE_RECIPIENT_ROWS) eq(Object.fromEntries(sqlRows.map((x) => [x.k, x.r])), REFUND_NOTICE_RECIPIENT_ROWS, "table 2.6a: the SQL CASE equals the TS data [AA7]");
  else check(sqlRows.length === 11 && sqlRows.every((x) => x.r), "table 2.6a: every kind has a row (the TS twin is pinned by tests/catering-refund-notices-shared.test.ts)");
});

group("contact_reassigned_after_fanout / payer_rule_matrix / customer_active_null_is_inactive", async (db) => {
  const s = await scene2(db);
  const other = await s.w.user("catering_mgr", { email: "mgr2@example.test" });
  const r = refund(s.p, 300);
  await seen(db, s, [r]);
  await db.query("update public.catering_pipeline set assigned_to = $2 where id = $1", [s.lead, other]);
  await step(db, s);
  eq((await deliveries(db, "kind = 'staff_dashboard_refund'")).map((d) => `${d.recipient_key}:${d.state}`), [`${s.mgr}:accepted`], "the lead reassigned after fan-out: the original contact still receives, nobody new [A2-16]");
  // the payer rule (B2-8), one payment per case
  const cases = [
    ["ok", async () => ({})],
    ["no_payer", async () => ({ customer: null })],
    ["payer_mismatch", async () => { const c2 = await s.w.customer(); return { quoteCustomer: c2 }; }],
    ["no_live_revision", async () => ({ superseded: true })],
    ["shop_mismatch", async () => ({ liveShop: s.w.other })],
    ["customer_inactive", async () => { const c3 = await s.w.customer({ active: false }); return { customer: c3 }; }],
    ["no_address", async () => { const c4 = await s.w.customer({ email: "not an address" }); return { customer: c4 }; }],
  ];
  for (const [want, prep] of cases) {
    const o = await prep();
    const cust = o.customer === undefined ? s.cust : o.customer;
    const q = await s.w.quote({ customer: o.quoteCustomer ?? cust, pipeline: s.lead });
    const p = await s.w.pay(q, "full", 9000, { customer: cust }); s.payments.set(p.id, p);
    if (o.superseded) await fx(db, "update public.catering_quotes set superseded_at = now() where id = $1", [q]);
    if (o.liveShop) { await fx(db, "update public.catering_quotes set superseded_at = now() where id = $1", [q]); await s.w.quote({ shop: o.liveShop, root: q, customer: cust }); }
    const rr = refund(p, 300);
    await seen(db, s, [rr], p);
    await step(db, s);
    const d = await receipt(db, rr.id);
    eq(want === "ok" ? d.state : d.reason, want === "ok" ? "scheduled" : want, `payer rule: ${want}`);
    if (want !== "ok") check(d.recipient_address === null, `…${want}: no address frozen, neither address mailed`);
  }
  await db.query("update public.catering_customers set active = null where id = $1", [s.cust]);
  const pn = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(pn.id, pn);
  const rn = refund(pn, 300);
  await seen(db, s, [rn], pn); await step(db, s);
  eq((await receipt(db, rn.id)).reason, "customer_inactive", "catering_customers.active NULL is not active [O2-14] [DR-11]");
});

group("address_change_between_begin_and_decide / _decide_and_begin_io / principal_change (BB3)", async (db) => {
  const s = await scene2(db);
  const env = { CATERING_REFUND_EMAIL_ALLOWLIST: "customer@example.test", CATERING_REFUND_STAFF_EMAIL: "1" };
  await db.query("update public.catering_customers set email = 'customer@example.test' where id = $1", [s.cust]);
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); return p; };
  // between _begin and decide: the address moves -> recipient_moved; the next pass evaluates B (not allowlisted)
  const p1 = await mk(); const r1 = refund(p1, 300);
  await seen(db, s, [r1], p1);
  const prov = fakeProvider();
  await step(db, s, { env, provider: prov, tamper: async (row, stage) => { if (stage === "before_decide" && row.kind === "customer_receipt") await db.query("update public.catering_customers set email = 'b@example.test' where id = $1", [s.cust]); } });
  eq((await receipt(db, r1.id)).state, "new", "address changed between _begin and decide: nothing frozen (recipient_moved)");
  await step(db, s, { env, provider: prov });
  eq([(await receipt(db, r1.id)).state, (await receipt(db, r1.id)).reason], ["suppressed", "not_allowlisted"], "…the next pass evaluates B on B's own address: not allowlisted");
  // a NEW PAYER sharing the same mailbox between _begin and decide (same fingerprint): recipient_moved by the principal [BB3]
  await db.query("update public.catering_customers set email = 'customer@example.test' where id = $1", [s.cust]);
  const twin = await s.w.customer({ email: "customer@example.test" });
  const reassign = async (p, q, to) => { await db.query("update public.catering_quotes set customer_id = $2 where id = $1", [q, to]); await db.query("update public.catering_payments set customer_id = $2 where id = $1", [p.id, to]); };
  const q2 = await s.w.quote({ customer: s.cust, pipeline: s.lead });
  const p2 = await s.w.pay(q2, "full", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2);
  await step(db, s, { env, provider: prov, tamper: async (row, stage) => { if (stage === "before_decide" && row.payment_id === p2.id && row.kind === "customer_receipt") await reassign(p2, q2, twin); } });
  eq((await receipt(db, r2.id)).state, "new", "the payer replaced by another customer with the SAME mailbox before decide: recipient_moved (the principal is carried) [BB3] [A3-3]");
  // between decide and begin_io: address or payer moved -> suppressed/recipient_changed, zero sends to B, the tell at once
  const q3 = await s.w.quote({ customer: s.cust, pipeline: s.lead });
  const p3 = await s.w.pay(q3, "full", 9000, { customer: s.cust }); s.payments.set(p3.id, p3);
  const r3 = refund(p3, 300);
  await seen(db, s, [r3], p3); await step(db, s, { env, provider: prov }); await later(db, "32 minutes");
  const sends = prov.calls.length;
  await step(db, s, { env, provider: prov, tamper: async (row, stage) => { if (stage === "before_begin_io" && row.refund_id === r3.id) await reassign(p3, q3, twin); } });
  eq([(await receipt(db, r3.id)).state, (await receipt(db, r3.id)).reason], ["suppressed", "recipient_changed"], "a same-mailbox payer change between decide and begin_io: recipient_changed (the frozen payer id is checked) [BB3]");
  const k3 = `catering-refund-notice:${(await receipt(db, r3.id)).id}`;
  eq(prov.calls.filter((c) => c.key === k3).length, 0, "…zero provider calls for that receipt");
  void sends;
  await step(db, s, { env, provider: prov });
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_tell_customer' and refund_id = $1", [r3.id]), 1, "…the staff item at once");
  // envelope_to_must_be_the_frozen_address
  const p4 = await mk(); const r4 = refund(p4, 300);
  await seen(db, s, [r4], p4); await step(db, s, { env, provider: prov }); await later(db, "32 minutes");
  const b = await beginRaw(db);
  const row = rowOf(b, (x) => x.refund_id === r4.id && x.kind === "customer_receipt");
  const rd = await read(db, p4, { refunds: [r4] });
  const off = row.address.replace("customer", "customes");
  eq((await beginIo(db, b, row, { token: rd.read_token, to: off, envelope: envelopeFor(row, { to: off }) })).result, "rerender", "p_to one character off the frozen address: rerender, no admission [AA4]");
  eq((await beginIo(db, b, row, { token: rd.read_token, envelope: { ...envelopeFor(row), cc: "x@example.test" } })).result, "rerender", "an envelope with a cc: rerender");
  await endRaw(db, b.claim_id);
});

// @@GROUPS-END@@

// ── the dispatch ────────────────────────────────────────────────────────────────────────────────────────────
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt > -1 ? process.argv[onlyAt + 1] : null;
const picked = GROUPS.filter((g) => !only || g.name.includes(only));
const failedGroups = [];
for (const g of picked) {
  groupName = g.name;
  const c0 = checks;
  const f0 = failures;
  const t0 = Date.now();
  emit(`== ${g.name}`);
  try {
    const db = await fresh();
    await g.fn(db);
  } catch (e) {
    check(false, `threw: ${e.code ?? ""} ${e.message} ${e.detail ?? ""} ${e.where ?? ""}
${e.stack}`);
  } finally {
    while (open.length) await open.pop().close().catch(() => {});
  }
  if (checks === c0) check(false, "ran no check");
  const f = failures - f0;
  if (f) { failedGroups.push(g.name); emit(`FAIL GROUP ${g.name} (${checks - c0} checks, ${f} failed, ${Date.now() - t0} ms)`, true); }
  else emit(`ok   GROUP ${g.name} (${checks - c0} checks, ${Date.now() - t0} ms)`);
}
console.log(`0362 harness: ${picked.length} groups, ${checks} checks run, ${failures} failed${failedGroups.length ? ` (groups: ${failedGroups.join(", ")})` : ""}`);
if (failures || picked.length === 0) process.exitCode = 1;
else console.log(`PASS 0362: ${checks} checks in ${picked.length} groups (PGlite, one fresh database per group, the REAL 0357 -> 0358 -> 0359 -> 0362)`);
