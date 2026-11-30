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
    ["[FX-15] a B1 column the bodies read (catering_refund_observed.status_changed_at) missing",
      "alter table public.catering_refund_observed drop column status_changed_at", "0362: public.catering_refund_observed.status_changed_at is missing"],
    ["[FX-15] a main column the bodies read (user_locations.location_id) missing",
      "alter table public.user_locations drop column location_id cascade", "0362: public.user_locations.location_id is missing"],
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
    ["[FX-14] a COLUMN-only SELECT granted to service_role", "grant select (envelope) on public.catering_refund_notices to service_role"],
    ["[FX-14] a COLUMN-only UPDATE granted to authenticated", "grant update (state) on public.catering_refund_notices to authenticated"],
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

group("kk3_obligation_catalog_drift", async (db) => {
  const index = await one(db, `select pg_get_indexdef(i.indexrelid) as definition,
      pg_get_expr(i.indpred, i.indrelid) as predicate from pg_index i
      where i.indexrelid = to_regclass('public.catering_refund_notice_occurrences_recovery')`);
  check(index?.definition.includes("(refund_id, observed_seq)") && index.predicate.includes("'recovery_owed'")
    && index.predicate.includes("'staff_reversal'"), "KK3: partial index covers recovery horizons and staff reversals");
  const notice = "public.catering_refund_notices";
  const occ = "public.catering_refund_notice_occurrences";
  const drifts = [
    ["delivery_owed", `alter table ${notice} drop column delivery_owed`],
    ["first_offered_at", `alter table ${notice} drop column first_offered_at`],
    ["delivery origin CHECK", `alter table ${notice} drop constraint catering_refund_notices_delivery_owed`],
    ["recovery occurrence kind", `alter table ${occ} add check (kind <> 'recovery_owed')`],
  ];
  for (const [guard, marker] of [
    ["catering_refund_notice_occurrences_guard_ins", "recovery_owed"],
    ["catering_refund_notices_guard_ins", "delivery_owed"],
    ["catering_refund_notices_guard_upd", "first_offered_at"],
  ]) {
    const { body } = await one(db, "select pg_get_functiondef($1::regprocedure) as body", [`public.${guard}()`]);
    check(body.includes(marker), `KK3: ${guard} enforces ${marker} before drift`);
    drifts.push([guard, `create or replace function public.${guard}() returns trigger language plpgsql
      set search_path = pg_catalog, public as $$ begin return new; end $$`]);
  }
  const { acceptsOwed } = await one(db, `select position('recovery_owed' in pg_get_constraintdef(oid)) > 0 as "acceptsOwed"
    from pg_constraint where conrelid = '${occ}'::regclass and conname = 'catering_refund_notice_occurrences_kind'`);
  check(acceptsOwed, "KK3: occurrence kind CHECK admits recovery_owed before drift");
  for (const [what, ddl] of drifts) {
    await db.exec("begin");
    try {
      await db.exec(ddl);
      const installed = await one(db, "select public.catering_refund_notices_installed() as ok");
      eq(installed.ok, false, `KK3: installed() detects drift of ${what}`);
    } catch (e) {
      check(false, `KK3: ${what} drift fixture: ${e.code} ${e.message}`);
    } finally {
      await db.exec("rollback");
    }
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
  eq(fam.length, 43, "the B2 family is 43 functions (35 private + 8 worker; FX-12 added the baseline batch constant)");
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
  if (process.env.REFUND_HARNESS_STAGE === "0364") {
    eq((await ready()).parts, true, "both real parts ready");
  } else {
    eq((await ready()).parts, false, "…parts_ready still false (no B3)");
    await db.exec("create function public.catering_refund_b3_ready() returns boolean language sql stable as $$ select true $$");
    eq((await ready()).parts, true, "B3 stand-in true: parts_ready true");
  }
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
  eq(await tells(r4), 1, "…its staff item at once: in the SAME pass, before any other scan (`_end`'s tells) [FX-6]");
  await step(db, s);
  eq(await tells(r4), 1, "…and once only");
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

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// H2 the pre-send check, every attempt
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
group("begin_io_requires_a_fresh_complete_read_of_the_current_pi", async (db) => {
  const s = await scene2(db);
  const cases = [
    ["another read's token", async (p, r, row) => { const a = await read(db, p, { refunds: [r] }); await read(db, p, { refunds: [r] }); return a.read_token; }, "deferred"],
    ["a read begun before send_not_before", async (p, r, row) => { const a = await read(db, p, { refunds: [r] }); await fx(db, "update public.catering_refund_notices set send_not_before = clock_timestamp() + interval '1 minute' where id = $1", [row.notice_id]); return a.read_token; }, "deferred"],
    ["a read older than 5 minutes", async (p, r) => { const a = await read(db, p, { refunds: [r] }); await fx(db, "update public.catering_refund_payment_state set last_complete_read_started_at = last_complete_read_started_at - interval '6 minutes' where payment_id = $1", [p.id]); return a.read_token; }, "deferred"],
    ["a newer read in flight", async (p, r) => { const a = await read(db, p, { refunds: [r] }); await rpc(db, "catering_refund_read_begin", [p.id]); return a.read_token; }, "deferred"],
    ["the refund not retrieved by that read", async (p, r) => { const a = await read(db, p, { refunds: [r] }); await fx(db, "update public.catering_refund_observed set read_started_at = read_started_at - interval '1 second' where refund_id = $1", [r.id]); return a.read_token; }, "deferred"],
    ["status pending at the read", async (p, r) => { r.status = "pending"; return (await read(db, p, { refunds: [r] })).read_token; }, "held"],
    ["status failed at the read", async (p, r) => { r.status = "failed"; return (await read(db, p, { refunds: [r] })).read_token; }, "withheld"],
    ["status canceled at the read", async (p, r) => { r.status = "canceled"; return (await read(db, p, { refunds: [r] })).read_token; }, "withheld"],
    ["status requires_action at the read", async (p, r) => { r.status = "requires_action"; return (await read(db, p, { refunds: [r] })).read_token; }, "held"],
    ["the amount changed", async (p, r) => { r.amount = r.amount + 1; return (await read(db, p, { refunds: [r] })).read_token; }, "suppressed"],
    ["the payment no longer eligible", async (p, r) => { const a = await read(db, p, { refunds: [r] }); await fx(db, "update public.catering_payments set status = 'void' where id = $1", [p.id]); return a.read_token; }, "suppressed"],
    ["observation paused", async (p, r) => { const a = await read(db, p, { refunds: [r] }); await fx(db, "update public.catering_refund_observation set last_claim_at = clock_timestamp() - interval '2 hours'"); return a.read_token; }, "deferred"],
    ["dirty (main's ledger moved after the read)", async (p, r) => { const a = await read(db, p, { refunds: [r] }); const { ledger } = await import("./sql-harness-0359-kit.mjs"); await ledger(db, { pi: p.pi }); return a.read_token; }, "deferred"],
    ["the PaymentIntent changed after F6", async (p, r) => { const a = await read(db, p, { refunds: [r] }); await fx(db, "update public.catering_payments set provider_ref = 'pi_changed_x1' where id = $1", [p.id]); return a.read_token; }, "deferred"],
  ];
  for (const [what, prep, want] of cases) {
    await keepAlive(db);
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300);
    await seen(db, s, [r], p); await step(db, s); await later(db, "32 minutes");
    const b = await beginRaw(db);
    const row = rowOf(b, (x) => x.refund_id === r.id && x.kind === "customer_receipt");
    if (!row) { check(false, `${what}: the receipt was not leased (${js(b.reason ?? b.counts)})`); continue; }
    const token = await prep(p, r, row);
    const io = await beginIo(db, b, row, { token });
    eq(io.result, want, `${what}: ${want}, no call`);
    await endRaw(db, b.claim_id);
  }
});

group("retry_rechecks_everything / retry_withheld_after_reversal", async (db) => {
  const s = await scene2(db);
  const cases = [
    ["the refund canceled", async (p, r) => { r.status = "canceled"; }, "withdrawn_after_attempt"],
    ["the payer changed (another customer on the quote and the payment)", async (p, r, q) => { const c = await s.w.customer({ email: "other@example.test" }); await db.query("update public.catering_quotes set customer_id = $2 where id = $1", [q, c]); await db.query("update public.catering_payments set customer_id = $2 where id = $1", [p.id, c]); }, "withdrawn_after_attempt"],
    ["a new live revision with another customer", async (p, r, q) => { const c = await s.w.customer(); await fx(db, "update public.catering_quotes set superseded_at = now() where id = $1", [q]); await s.w.quote({ root: q, customer: c }); }, "withdrawn_after_attempt"],
    ["a new payer sharing the old mailbox", async (p, r, q) => { const email = (await one(db, "select email from public.catering_customers where id = $1", [s.cust])).email; const c = await s.w.customer({ email }); await db.query("update public.catering_quotes set customer_id = $2 where id = $1", [q, c]); await db.query("update public.catering_payments set customer_id = $2 where id = $1", [p.id, c]); }, "withdrawn_after_attempt"],
    ["EMAIL_FROM changed", null, "provider_context_changed", { from: "Other <other@example.test>" }],
    ["the reply-to changed", null, "provider_context_changed", { replyTo: "refund@example.test" }],
    ["the Resend key changed", null, "provider_context_changed", { providerFpOverride: providerFp("re_other") }],
  ];
  for (const [what, mutate, reason, opts = {}] of cases) {
    await keepAlive(db);
    const q = await s.w.quote({ customer: s.cust, pipeline: s.lead });
    const p = await s.w.pay(q, "full", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300);
    await seen(db, s, [r], p); await step(db, s); await later(db, "32 minutes");
    const prov = fakeProvider({ answer: ({ n }) => (n === 1 ? "server" : "accept") });
    await step(db, s, { provider: prov }); // ambiguous first answer: possibly_sent
    if (mutate) await mutate(p, r, q);
    await later(db, "1 minute");
    await step(db, s, { provider: prov, ...opts });
    const d = await receipt(db, r.id);
    eq([d.state, d.reason, prov.calls.filter((c) => c.key === `catering-refund-notice:${d.id}`).length], ["delivery_unknown", reason, 1], `${what}: the retry makes no call (only the first one was made), delivery_unknown/${reason} [A-1] [A-13]`);
  }
  // SEPARATELY [O2-3]: the mode to preview, or notices OFF -> no call, NO write, the row stays possibly_sent; S8 ends it
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300);
  await keepAlive(db);
  await seen(db, s, [r], p); await step(db, s); await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "server" }) });
  await setMode(db, "preview"); await later(db, "1 minute");
  const prov = fakeProvider();
  await step(db, s, { provider: prov });
  const rk = `catering-refund-notice:${(await receipt(db, r.id)).id}`;
  eq([(await receipt(db, r.id)).state, prov.calls.filter((c) => c.key === rk).length], ["possibly_sent", 0], "the mode turned preview: the retry makes no call and writes nothing (still possibly_sent)");
  await fx(db, "update public.catering_refund_notices set io_cutoff_at = clock_timestamp() where kind = 'customer_receipt' and refund_id = $1", [r.id]);
  const b = await beginRaw(db); await endRaw(db, b.claim_id);
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason], ["delivery_unknown", "cutoff_reached"], "…and S8 ends it at its cutoff");
  await setMode(db, "live");
  // O-1: an ambiguous first answer, a sweep read records failed, the retry makes no call
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await keepAlive(db);
  await seen(db, s, [r2], p2); await step(db, s); await later(db, "32 minutes");
  const prov2 = fakeProvider({ answer: ({ n }) => (n === 1 ? "server" : "accept") });
  await step(db, s, { provider: prov2 });
  r2.status = "failed"; await mirror(db, s, p2, [r2]); await later(db, "1 minute");
  await step(db, s, { provider: prov2 });
  const k2 = `catering-refund-notice:${(await receipt(db, r2.id)).id}`;
  eq([(await receipt(db, r2.id)).state, (await receipt(db, r2.id)).reason, prov2.calls.filter((c) => c.key === k2).length], ["delivery_unknown", "withdrawn_after_attempt", 1], "retry_withheld_after_reversal: no second call after the sweep saw failed [O-1]");
});

group("presend_read_binding_another_request / busy_payment_is_not_read_but_is_decided", async (db) => {
  const s = await scene2(db);
  await later(db, "2 hours");
  // B2's pre-send read binds another pending request's unique candidate (F6, Y2): its unconfirmed notice not yet
  // attempted -> obsolete; the bound refund routes as bound
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  await read(db, p, { refunds: [] });
  const q = await request(db, s, p, { armedAgo: "20 minutes" });
  const own = refund(p, 300);
  await seen(db, s, [own], p);
  await step(db, s, { env: { CATERING_REFUND_EMAIL_ALLOWLIST: "*" } }); // staff switch off: the unconfirmed notice stays undecided? (decided suppressed)
  const unconf = (await deliveries(db, "kind = 'staff_unconfirmed' and request_id = $1", [q]));
  check(unconf.length >= 1, "fixture: an unconfirmed notice exists for the armed request");
  await later(db, "32 minutes");
  const cand = refund(p, 700, { request: q });
  s.stripe.set(p.id, [own, cand]);
  const t = await step(db, s);
  eq((await one(db, "select status, stripe_refund_id from public.catering_refund_requests where id = $1", [q])), { status: "submitted", stripe_refund_id: cand.id }, "the pre-send read (F6) bound the other request's unique candidate, as a press would");
  eq((await rows(db, "select kind from public.catering_refund_claims($1) where refund_id = $2", [p.id, cand.id]))[0].kind, "bound", "…the candidate routes as bound");
  void t;
  // busy: a reserved UNARMED request on the payment: the read work is skipped, not counted; a new row is still decided
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2); await step(db, s); await later(db, "32 minutes");
  await request(db, s, p2, { armed: false });
  const r3 = refund(p2, 200);
  s.stripe.set(p2.id, [r2, r3]);
  await mirror(db, s, p2, [r2, r3]); await observe(db);
  const t2 = await step(db, s);
  check(!t2.begin.rows.some((x) => x.refund_id === r2.id && x.kind === "customer_receipt"), "a reserve waiting for its arm: the receipt's pre-send read is NOT made (busy)");
  eq([(await receipt(db, r2.id)).state, (await receipt(db, r2.id)).evaluations], ["scheduled", 0], "…not evaluated, not counted");
  eq((await receipt(db, r3.id)).state, "scheduled", "…while the payment's NEW receipt was decided in the same pass [O-14] [O2-12]");
});

group("begin_io_waits_for_f6_and_sees_its_result / notices_off_is_a_fence_for_begin_io", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes");
  const b = await beginRaw(db);
  const row = rowOf(b, (x) => x.kind === "customer_receipt");
  const rd = await read(db, s.p, { refunds: [r] });
  // F6 committed a change (canceled) after the token's read: begin_io, serialized after it, sees it
  r.status = "canceled";
  const rd2 = await read(db, s.p, { refunds: [r] });
  eq((await beginIo(db, b, row, { token: rd.read_token })).result, "deferred", "F6's newer complete read committed first: the older token is no longer current (deferred)");
  eq((await beginIo(db, b, row, { token: rd2.read_token })).result, "withheld", "…with the current token begin_io sees F6's result: canceled -> withheld");
  await endRaw(db, b.claim_id);
  // the fence: OFF commits, then begin_io writes nothing
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await keepAlive(db);
  await seen(db, s, [r2], p2); await step(db, s); await later(db, "32 minutes");
  const b2 = await beginRaw(db);
  const row2 = rowOf(b2, (x) => x.refund_id === r2.id && x.kind === "customer_receipt");
  const rd3 = await read(db, p2, { refunds: [r2] });
  await noticesSet(db, false);
  eq((await beginIo(db, b2, row2, { token: rd3.read_token })).result, "notices_off", "OFF committed: begin_io answers notices_off");
  eq((await receipt(db, r2.id)).state, "scheduled", "…and writes nothing (no new send starts once the OFF row commits) [Y1] [AA1]");
});

group("holds_predicate_every_kind / hold_is_30_minutes_from_first_success_sight / each_staff_kind_fires_once", async (db) => {
  const s = await scene2(db);
  await later(db, "2 hours");
  const holds = async (id) => (await one(db, "select public.catering_refund_notice_holds($1) h", [id])).h;
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  await read(db, p, { refunds: [] });
  const q = await request(db, s, p, { armedAgo: "30 minutes" });
  let b = await beginRaw(db); await endRaw(db, b.claim_id);
  const uo = (await occurrences(db, "kind = 'staff_unconfirmed' and request_id = $1", [q]))[0];
  eq(await holds(uo.id), true, "unconfirmed holds while pending, armed, unbound");
  const rr = refund(p, 700, { request: q });
  await seen(db, s, [rr], p); // F6 binds it (the unique candidate)
  eq(await holds(uo.id), false, "…not once bound");
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2);
  const dash = (await occurrences(db, "kind = 'staff_dashboard_refund' and refund_id = $1", [r2.id]))[0];
  eq(await holds(dash.id), true, "Dashboard holds while the claim is not bound");
  // reversal holds while its observed status is current; tell holds while not failed / canceled
  r2.status = "failed"; await mirror(db, s, p2, [r2]); await observe(db);
  const rev = (await occurrences(db, "kind = 'staff_reversal' and refund_id = $1", [r2.id]))[0];
  eq(await holds(rev.id), true, "reversal holds while the mirror still says failed");
  r2.status = "succeeded"; await mirror(db, s, p2, [r2]);
  eq(await holds(rev.id), false, "…not once the status moved");
  // the 30-minute hold: not sent at 30:59, sent at 31:00 after the first success sight
  const p3 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p3.id, p3);
  const r3 = refund(p3, 300);
  await seen(db, s, [r3], p3); await step(db, s);
  await later(db, "30 minutes 59 seconds");
  await step(db, s);
  eq((await receipt(db, r3.id)).state, "scheduled", "30:59 after the first success sight: not yet due");
  await later(db, "1 second");
  await step(db, s);
  eq((await receipt(db, r3.id)).state, "accepted", "31:00 (30 min + 60 s): sent");
  // each staff kind fires once
  const before = await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind like 'staff_%'");
  for (let i = 0; i < 3; i++) { await later(db, "15 minutes"); await step(db, s); await observe(db); }
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind like 'staff_%'"), before, "three more passes and observes: no staff occurrence twice");
  eq(await count(db, "select count(*) as n from (select kind, occurrence_key from public.catering_refund_notice_occurrences group by 1, 2 having count(*) > 1) x"), 0, "UNIQUE (kind, occurrence_key) holds");
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// H2 answers, timeout, the reserved path, BB7, BB5
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
group("idempotency_key_and_envelope_are_write_once / tell_customer_follows_exactly_the_yes_rows_of_2_3b", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "server" }) });
  const d = await receipt(db, r.id);
  await db.exec("begin");
  await db.query("select set_config('co_ops.refund_notice_step', 'B5', true)");
  await refuses(() => db.query("update public.catering_refund_notices set idempotency_key = 'other' where id = $1", [d.id]), "refund_notice_immutable", "the frozen key rewritten");
  await db.exec("rollback");
  await db.exec("begin");
  await db.query("select set_config('co_ops.refund_notice_step', 'B5', true)");
  await refuses(() => db.query("update public.catering_refund_notices set envelope = '{}'::jsonb where id = $1", [d.id]), "refund_notice_immutable", "the frozen envelope rewritten");
  await db.exec("rollback");
  const yes = await rows(db, `select st, rs, public.catering_refund_notice_tells(st, rs) t from (values
     ('accepted', null), ('suppressed', 'email_off'), ('suppressed', 'allowlist_closed'), ('suppressed', 'not_allowlisted'), ('suppressed', 'portal_allowlist'),
     ('suppressed', 'no_payer'), ('suppressed', 'payer_mismatch'), ('suppressed', 'shop_mismatch'), ('suppressed', 'no_live_revision'), ('suppressed', 'no_address'),
     ('suppressed', 'customer_inactive'), ('suppressed', 'recipient_changed'), ('suppressed', 'refund_changed'), ('suppressed', 'payment_ineligible'),
     ('withheld', 'refund_failed'), ('withheld', 'refund_canceled'), ('timeout', 'evaluation_timeout'), ('timeout', 'held_too_long'), ('too_late', null),
     ('send_failed', null), ('delivery_unknown', 'cutoff_reached'), ('delivery_unknown', 'key_conflict')) v(st, rs)`);
  eq(yes.filter((x) => x.t).map((x) => `${x.st}/${x.rs ?? "-"}`), ["suppressed/no_payer", "suppressed/payer_mismatch", "suppressed/shop_mismatch", "suppressed/no_live_revision",
    "suppressed/no_address", "suppressed/customer_inactive", "suppressed/recipient_changed", "suppressed/refund_changed", "suppressed/payment_ineligible",
    "timeout/evaluation_timeout", "timeout/held_too_long", "too_late/-", "send_failed/-", "delivery_unknown/cutoff_reached", "delivery_unknown/key_conflict"],
    "the tell follows EXACTLY the YES rows of the closed table 2.3b [B2-21]");
});

group("timeout_needs_six_distinct_claims_and_24_hours", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes");
  // five failed reads in five DISTINCT claims, then the sixth at 24 h
  for (let i = 0; i < 6; i++) {
    const t = await step(db, s, { readOptions: () => ({ result: "list_failed" }) });
    const d = await receipt(db, r.id);
    if (i < 5) check(d.state === "deferred" && d.evaluations === i + 1, `claim ${i + 1}: deferred, ${i + 1} evaluation(s)`);
    else eq([d.state, d.reason, d.evaluations], ["timeout", "evaluation_timeout", 6], "the sixth distinct claim after 24 h: timeout/evaluation_timeout");
    void t;
    await later(db, i === 4 ? "24 hours" : "15 minutes");
  }
  // the same claim twice is ONE evaluation
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2); await step(db, s); await later(db, "32 minutes");
  const b = await beginRaw(db);
  const row = rowOf(b, (x) => x.refund_id === r2.id && x.kind === "customer_receipt");
  await rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, null, null, "read_incomplete"]);
  await rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, null, null, "read_incomplete"]);
  eq((await receipt(db, r2.id)).evaluations, 1, "two failures in ONE claim: one evaluation");
  await endRaw(db, b.claim_id);
});

group("customer_reversal_never_produced_while_false / reserved_reversal_path_when_enabled", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes"); await step(db, s);
  eq((await receipt(db, r.id)).state, "accepted", "fixture: an accepted receipt");
  r.status = "failed"; await mirror(db, s, s.p, [r]); await observe(db);
  await step(db, s); await step(db, s);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'customer_reversal'"), 0, "with the shipped constant (false): no customer_reversal, ever [Y9]");
  // a disposable database: re-create the constant as true and walk the whole path through the ordinary entry points
  const d2 = await fresh();
  const s2 = await scene2(d2);
  await d2.exec("create or replace function public.catering_refund_notice_reversal_mail() returns boolean language sql immutable set search_path = pg_catalog, public as $$ select true $$");
  eq((await one(d2, "select public.catering_refund_notices_installed() i")).i, true, "the ONE re-emit keeps installed() true");
  const r2 = refund(s2.p, 300);
  await seen(d2, s2, [r2]); await pass(d2, { env: ENV_OPEN, stripe: s2.stripe, payments: s2.payments });
  await elapse2(d2, "32 minutes"); await keepAlive(d2);
  await pass(d2, { env: ENV_OPEN, stripe: s2.stripe, payments: s2.payments });
  r2.status = "canceled"; await mirror(d2, s2, s2.p, [r2]); await rpc(d2, "catering_refund_notice_observe", [500]);
  const prov = fakeProvider();
  await pass(d2, { env: ENV_OPEN, stripe: s2.stripe, payments: s2.payments, provider: prov }); // derives + decides (no hold)
  await pass(d2, { env: ENV_OPEN, stripe: s2.stripe, payments: s2.payments, provider: prov }); // sends
  const cr = (await deliveries(d2, "kind = 'customer_reversal'"))[0];
  eq([cr?.state, cr?.recipient_key], ["accepted", "customer"], "enabled: after an ACCEPTED receipt and a cancellation, ONE customer_reversal to the payer, sent through decide -> begin_io (status inverted) -> settle");
  check(cr && String(cr.send_not_before) === String(cr.recipient_decided_at), "…no hold (send_not_before = the decision instant) [O3-4]");
});

group("bb7_observe_newest_first_and_overflow_counted", async (db) => {
  const s = await scene2(db, { on: false });
  // a backlog older than the limit, mirrored before ON (baseline), then newer refunds while ON
  const backlog = [];
  for (let i = 0; i < 6; i++) { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); backlog.push(p); await mirror(db, s, p, [refund(p, 100)]); }
  await fx(db, "update public.catering_refund_observed set first_seen_at = first_seen_at - interval '3 days'");
  // ON without a baseline of them (simulate overflow at turn-on): drop their baseline sightings
  await noticesSet(db, true);
  await db.exec("alter table public.catering_refund_notice_occurrences disable trigger catering_refund_notice_occurrences_guard_upd; delete from public.catering_refund_notice_occurrences; alter table public.catering_refund_notice_occurrences enable trigger catering_refund_notice_occurrences_guard_upd");
  await later(db, "2 seconds");
  const fresh1 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(fresh1.id, fresh1);
  const fr = refund(fresh1, 100, { status: "failed" });
  await mirror(db, s, fresh1, [fr]);
  const o = await observe(db, 3);
  eq([o.sighted, o.overflow], [3, 4], "observe(3) over 7 unsighted: 3 sighted, the overflow (4) counted [BB7] [A3-10]");
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1", [fr.id]), 1,
    "the refund mirrored in THIS pass is sighted first (newest first): its failure noticed in the same pass despite the backlog");
});

group("bb7_reversal_during_off_after_accepted_receipt (O3-5)", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s); await later(db, "32 minutes"); await step(db, s);
  eq((await receipt(db, r.id)).state, "accepted", "fixture: accepted");
  await noticesSet(db, false);
  r.status = "failed"; await mirror(db, s, s.p, [r]);
  await later(db, "1 hour");
  await noticesSet(db, true);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1", [r.id]), 0, "the turn-on does NOT baseline the change (the receipt was attempted)");
  await observe(db);
  eq(await kinds(db, "kind = 'staff_reversal' and refund_id = $1", [r.id]), ["staff_reversal:live"], "…the first live pass after ON raises the staff notice [O3-5] [BB7]");
  // a refund with NO attempted receipt that changed while OFF: baselined at ON
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: null }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 300);
  await seen(db, s, [r2], p2);
  await noticesSet(db, false);
  r2.status = "failed"; await mirror(db, s, p2, [r2]);
  await noticesSet(db, true);
  await observe(db);
  eq(await kinds(db, "kind = 'staff_reversal' and refund_id = $1", [r2.id]), ["staff_reversal:baseline"], "…no customer was told: the change made while OFF is baseline at ON");
});

group("bb5_cleanup_procedure_is_executable", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s);
  const n0 = await count(db, "select count(*) as n from public.catering_refund_notices");
  check(n0 > 0, "fixture: B2 rows exist for the payment");
  await refuses(() => db.query("delete from public.catering_payments where id = $1", [s.p.id]), "violates foreign key", "a payment B2 holds a row for cannot be deleted (NO ACTION)");
  // THE procedure (2.8, BB5): control row first, guards off, deliveries then occurrences, guards on, installed() true
  await db.exec(`begin;
    select 1 from public.catering_refund_notice_control where id for update;
    alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences disable trigger catering_refund_notice_occurrences_guard_upd;
    delete from public.catering_refund_notices where payment_id = '${s.p.id}';
    delete from public.catering_refund_notice_occurrences where payment_id = '${s.p.id}';
    alter table public.catering_refund_notices enable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences enable trigger catering_refund_notice_occurrences_guard_upd;
    do $$ begin if not public.catering_refund_notices_installed() then raise exception 'cleanup: installed() false'; end if; end $$;
    commit;`);
  eq(await count(db, "select count(*) as n from public.catering_refund_notices"), 0, "the cleanup deleted the fixture's B2 rows");
  eq((await one(db, "select public.catering_refund_notices_installed() i")).i, true, "…and installed() is true after it");
  // a cleanup that forgets to re-enable a guard rolls back
  await seen(db, s, [r, refund(s.p, 100)]);
  const n1 = await count(db, "select count(*) as n from public.catering_refund_notice_occurrences");
  await refuses(() => db.exec(`begin;
    select 1 from public.catering_refund_notice_control where id for update;
    alter table public.catering_refund_notice_occurrences disable trigger catering_refund_notice_occurrences_guard_upd;
    delete from public.catering_refund_notice_occurrences where kind = 'refund_sighting';
    do $$ begin if not public.catering_refund_notices_installed() then raise exception 'cleanup: installed() false'; end if; end $$;
    commit;`), "cleanup: installed() false", "a cleanup that leaves a guard disabled");
  await db.exec("rollback").catch(() => {});
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences"), n1, "…rolls back: nothing deleted");
});

group("no_row_is_stuck (property: seeded random interleavings)", async (db) => {
  const s = await scene2(db);
  let seed = 0x5eed;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const live = [];
  const statuses = ["succeeded", "pending", "requires_action", "failed", "canceled", null];
  const answers = ["accept", "server", "refuse", "hang", "conflict"];
  for (let step_ = 0; step_ < 60; step_++) {
    const a = rnd(9);
    if (a === 0 || live.length === 0) {
      const p = await s.w.pay(s.q, "balance", 9000, { customer: rnd(4) === 0 ? null : s.cust }); s.payments.set(p.id, p);
      const r = refund(p, 100 + rnd(50), { status: statuses[rnd(statuses.length)] });
      live.push([p, r]); await mirror(db, s, p, [r]); if (rnd(2)) await observe(db);
    } else if (a === 1) {
      const [p, r] = live[rnd(live.length)]; r.status = statuses[rnd(statuses.length)]; await mirror(db, s, p, [r]);
    } else if (a === 2) { await setMode(db, rnd(3) ? "live" : "preview"); }
    else if (a === 3) { await noticesSet(db, rnd(3) !== 0); }
    else if (a === 4) { await later(db, ["5 minutes", "40 minutes", "3 hours", "26 hours"][rnd(4)]); }
    else { await step(db, s, { provider: fakeProvider({ answer: answers[rnd(answers.length)] }), readOptions: () => (rnd(5) === 0 ? { result: "list_failed" } : {}) }); }
  }
  // then enough time and passes, notices ON, everything answering: every row must be terminal
  await noticesSet(db, true); await setMode(db, "live");
  for (let i = 0; i < 12; i++) { await later(db, "5 days"); await step(db, s); }
  const open_ = await rows(db, "select kind, state from public.catering_refund_notices where state in ('new', 'held', 'scheduled', 'deferred', 'possibly_sent')");
  eq(open_, [], "after enough passes every delivery row is terminal (nothing is stuck) [Y5] [B2-20]");
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// H2 the fix round (RULINGS-refundB2-fix.md FX-1 .. FX-17): one named group per ruling
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const custCalls = (prov) => prov.calls.filter((c) => /^customer/.test(c.envelope.to ?? "")).length;
const inventory = async (db) => (await one(db, "select public.catering_refund_notice_inventory() as r")).r;

group("fx1_full_fixture_cleanup_locks_parents_first (FX-1)", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  await seen(db, s, [r]); await step(db, s);
  check((await count(db, "select count(*) as n from public.catering_refund_observed where payment_id = $1", [s.p.id])) === 1, "fixture: a mirror row, a state row and B2 rows on the payment");
  // THE full procedure (0362 header, FX-1): control -> users -> quotes -> payments FOR UPDATE (ascending, one statement
  // each) BEFORE any delete; then B2's rows (guards off / on, installed() true), then B1's rows, then main's rows.
  await db.exec(`begin;
    select 1 from public.catering_refund_notice_control where id for update;
    select 1 from public.users where id in ('${s.owner}', '${s.mgr}') order by id for update;
    select 1 from public.catering_quotes where id = '${s.q}' order by id for update;
    select 1 from public.catering_payments where id = '${s.p.id}' order by id for update;
    alter table public.catering_refund_notices disable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences disable trigger catering_refund_notice_occurrences_guard_upd;
    delete from public.catering_refund_notices where payment_id = '${s.p.id}';
    delete from public.catering_refund_notice_occurrences where payment_id = '${s.p.id}';
    alter table public.catering_refund_notices enable trigger catering_refund_notices_guard_upd;
    alter table public.catering_refund_notice_occurrences enable trigger catering_refund_notice_occurrences_guard_upd;
    do $$ begin if not public.catering_refund_notices_installed() then raise exception 'cleanup: installed() false'; end if; end $$;
    delete from public.catering_refund_observed where payment_id = '${s.p.id}';
    delete from public.catering_refund_payment_state where payment_id = '${s.p.id}';
    delete from public.catering_refund_requests where payment_id = '${s.p.id}';
    delete from public.catering_payments where id = '${s.p.id}';
    commit;`);
  eq([await count(db, "select count(*) as n from public.catering_payments where id = $1", [s.p.id]),
      await count(db, "select count(*) as n from public.catering_refund_notice_occurrences"),
      (await one(db, "select public.catering_refund_notices_installed() i")).i], [0, 0, true],
    "the full cleanup (parents locked first, then B2 -> B1 -> main rows child-first) runs to the payment and leaves installed() true");
  // both sim scripts' cleanups take the parents FOR UPDATE before their FIRST delete (the order the sim proves L18-L20)
  const c62 = await import("./sim/refund-0362-lock-check.mjs");
  const c59 = await import("./sim/refund-0359-lock-check.mjs");
  const f62 = c62.fixture();
  const f59 = c59.fixture ? c59.fixture() : null;
  const texts = [["0362 lock check", c62.cleanupSQL({ ...f62, opened: true })]];
  if (f59) texts.push(["0359 lock check --stage 0362", c59.cleanupSQL({ ...f59, created: ["b3"], opened: true }, "0362")],
                      ["0359 lock check --stage 0359", c59.cleanupSQL({ ...f59, created: ["b2", "b3"] }, "0359")]);
  for (const [what, sql] of texts) {
    const at = (re) => { const m = sql.search(re); return m; };
    const users = at(/from public\.users where id in \([^)]*\) order by id for update/);
    const quotes = at(/from public\.catering_quotes where id in \([^)]*\) order by id for update/);
    const pays = at(/from public\.catering_payments where id = any\([^)]*\) order by id for update/);
    const obs = at(/from public\.catering_refund_observation where id for update/);
    const del = at(/\bdelete from /);
    check(users > -1 && quotes > users && pays > quotes && obs > pays && del > obs,
      `${what}: users -> quotes -> payments -> observation FOR UPDATE, all before the first delete (${[users, quotes, pays, obs, del].join(",")})`);
    if (/notice_control/.test(sql)) check(at(/catering_refund_notice_control where id for update/) < users, `${what}: the control row first`);
  }
});

group("fx2_one_mailbox_once_per_occurrence (FX-2)", async (db) => {
  const s = await scene2(db);
  await later(db, "2 hours");
  const gm = await s.w.user("gm", { email: "gm-fx2@example.test" });
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  await read(db, p, { refunds: [] });
  const q = await request(db, s, p, { armedAgo: "1 hour", by: gm });
  const prov = fakeProvider();
  let handed = null;
  // the issuer's (or the contact's) row is sent; then its mailbox is handed to the OTHER, still-undecided recipient
  await step(db, s, { provider: prov, tamper: async (row, stage) => {
    if (stage !== "before_decide" || handed || prov.calls.length !== 1) return;
    handed = prov.calls[0].envelope.to;
    const from = (await one(db, "select id from public.users where email = $1", [handed])).id;
    const to = from === gm ? s.mgr : gm;
    await db.query("update public.users set email = 'moved-away-fx2@example.test' where id = $1", [from]);
    await db.query("update public.users set email = $2 where id = $1", [to, handed]);
  } });
  check(handed !== null, "fixture: one recipient was sent, then its mailbox was handed to the other (the other's decide saw it move)");
  for (let i = 0; i < 3; i++) await step(db, s, { provider: prov });
  const rows = await deliveries(db, "kind = 'staff_unconfirmed' and request_id = $1", [q]);
  eq(rows.map((d) => `${d.state}${d.reason ? "/" + d.reason : ""}`).sort(), ["accepted", "obsolete/duplicate_destination"],
    "the second recipient's decision refuses the mailbox the first already froze: obsolete / duplicate_destination");
  eq(prov.calls.filter((c) => c.envelope.to === handed).length, 1, "exactly ONE provider call to that mailbox for the occurrence");
  eq(rows.find((d) => d.state === "obsolete").recipient_address, null, "…and no address is frozen on the refused row");
});

group("fx3_currency_usd_only (FX-3)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  const { ownerOf } = await import("./sql-harness-0359-kit.mjs");
  for (const [cur, amount] of [["eur", 1500], ["jpy", 1500]]) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = { ...refund(p, amount), currency: cur };
    s.stripe.set(p.id, [r]);
    // B1 mirrors a refund in the payment's own currency (0359 F6 requires refund currency = the owner's)
    const rd = await read(db, p, { refunds: [r], owner: ownerOf(p, { currency: cur }) });
    eq(rd.result, "complete", `fixture: B1 mirrors a ${cur} refund (a complete read)`);
    eq((await one(db, "select currency from public.catering_refund_observed where refund_id = $1", [r.id])).currency, cur, `…in ${cur}`);
    await observe(db);
    await step(db, s, { provider: prov });
    const d = await receipt(db, r.id);
    eq([d.state, d.reason, d.currency], ["suppressed", "currency_unsupported", cur], `${cur}: decide withholds the receipt (suppressed / currency_unsupported), the currency frozen`);
    eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_tell_customer' and refund_id = $1", [r.id]), 1,
      `${cur}: the staff item is raised (the refund is real; staff tell the customer)`);
  }
  eq(custCalls(prov), 0, "no provider call to a customer for either currency");
  // the send gate's own check: a usd receipt whose frozen currency is not usd at begin_io
  const r = await scheduledReceipt(db, s);
  await fx(db, "update public.catering_refund_notices set currency = 'eur' where refund_id = $1 and kind = 'customer_receipt'", [r.id]);
  const before = custCalls(prov);
  // the pre-send read completes in eur (the payment's own currency now), so begin_io reaches its currency check
  await step(db, s, { provider: prov, stripe: new Map([[s.p.id, [{ ...r, currency: "eur" }]]]),
    readOptions: (p) => ({ owner: ownerOf(p, { currency: "eur" }) }) });
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason, custCalls(prov) - before], ["suppressed", "currency_unsupported", 0],
    "begin_io refuses a receipt frozen in another currency (suppressed / currency_unsupported, no call)");
});

group("fx4_observed_reversal_back_to_succeeded_is_counted (FX-4)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300);
  await seen(db, s, [r], p); await step(db, s, { provider: prov }); // the receipt is decided (scheduled)
  r.status = "requires_action"; await later(db, "1 minute"); await mirror(db, s, p, [r]); await observe(db);
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1", [r.id]), 1,
    "fixture: B2 OBSERVED requires_action after the decided receipt (a staff notice is raised, not yet sent)");
  r.status = "succeeded"; await mirror(db, s, p, [r]); await observe(db); // back to succeeded before the notices cron runs
  const before = prov.calls.length;
  await step(db, s, { provider: prov });
  eq((await deliveries(db, "kind = 'staff_reversal' and refund_id = $1", [r.id])).map((d) => d.state), ["obsolete"],
    "the 'needs action' notice is not mailed: its status is no longer the refund's (the receipt was true) [BB1 narrowed]");
  eq(prov.calls.slice(before).filter((c) => /needs action/.test(c.envelope.subject ?? "") || c.envelope.text === "staff_reversal").length, 0, "…no provider call for it");
  eq(Number((await inventory(db)).reversals_obsoleted_by_recovery), 1, "…and the inventory counts it (reversals_obsoleted_by_recovery = 1)");
});

group("fx5_succeeded_after_withheld_or_failure_notice (FX-5)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  const revs = async (r) => (await rows(db, `select o.observed_status, d.state, d.sentence_key from public.catering_refund_notice_occurrences o
      join public.catering_refund_notices d on d.occurrence_id = o.id where o.kind = 'staff_reversal' and o.refund_id = $1 order by o.observed_seq`, [r.id]))
    .map((x) => `${x.observed_status}:${x.state}:${x.sentence_key}`);
  // (a) first seen failed: the receipt withheld, the failure notice sent; later seen succeeded: a staff notice, no customer email
  const p1 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p1.id, p1);
  const r1 = refund(p1, 300, { status: "failed" });
  await seen(db, s, [r1], p1); await step(db, s, { provider: prov });
  eq((await receipt(db, r1.id)).state, "withheld", "fixture (a): first seen failed, the receipt is withheld");
  r1.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, p1, [r1]); await observe(db); await step(db, s, { provider: prov });
  eq(await revs(r1), ["failed:accepted:failed:r_not_sent", "succeeded:accepted:succeeded:r_not_sent"],
    "(a) a sighting of succeeded after a withheld receipt raises a staff notice 'now succeeded; we did not email the customer'");
  // (b) a receipt sent, then failed (notice sent), then succeeded: a staff notice saying the receipt was sent
  const r2 = await scheduledReceipt(db, s, { amount: 400 });
  await step(db, s, { provider: prov });
  eq((await receipt(db, r2.id)).state, "accepted", "fixture (b): the receipt was sent");
  r2.status = "failed"; await later(db, "1 minute"); await mirror(db, s, s.p, [r2]); await observe(db); await step(db, s, { provider: prov });
  r2.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, s.p, [r2]); await observe(db); await step(db, s, { provider: prov });
  eq(await revs(r2), ["failed:accepted:failed:r_sent", "succeeded:accepted:succeeded:r_sent"], "(b) succeeded after a sent failure notice: a staff notice (the receipt sentence stays true)");
  eq(custCalls(prov), 1, "never a second customer email: only (b)'s one receipt reached the customer by then (Juan Q1)");
  // (c) a plain succeeded refund (nothing withheld, no failure notice): no extra notice
  const p3 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p3.id, p3);
  const r3 = refund(p3, 500);
  await seen(db, s, [r3], p3); await step(db, s, { provider: prov }); await later(db, "32 minutes"); await step(db, s, { provider: prov });
  await mirror(db, s, p3, [r3]); await observe(db); await step(db, s, { provider: prov });
  eq(await revs(r3), [], "(c) a refund only ever succeeded raises no staff_reversal");
});

group("fx6_tell_in_the_same_pass (FX-6)", async (db) => {
  const s = await scene2(db);
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300);
  await seen(db, s, [r], p); await step(db, s); await later(db, "32 minutes");
  await db.query("update public.catering_customers set email = 'moved-fx6@example.test' where id = $1", [s.cust]);
  const out = await step(db, s); // begin_io: recipient_changed AND the tell, in ONE transaction [GG6]
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason], ["suppressed", "recipient_changed"], "fixture: the payer's address changed: suppressed / recipient_changed");
  eq([await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_tell_customer' and refund_id = $1", [r.id]),
      await count(db, "select count(*) as n from public.catering_refund_notices where kind = 'staff_tell_customer' and refund_id = $1", [r.id])], [1, 1],
    "the tell occurrence AND its delivery exist when that pass ends: no further scan needed [BB3] [FX-6]");
  eq(Number(out.end?.tells ?? -1), 0, `…recorded by _begin_io itself [GG6]: _end had none left to raise (${js(out.end)})`);
  await db.query("update public.catering_customers set email = 'customer-restored@example.test' where id = $1", [s.cust]);
});

group("fx7_off_settled_counts_cumulative (FX-7)", async (db) => {
  const s = await scene2(db);
  const mk = async () => { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); const r = refund(p, 300); await seen(db, s, [r], p); return r; };
  const age = (r) => fx(db, "update public.catering_refund_notices set created_at = created_at - interval '72 hours' where refund_id = $1 and kind = 'staff_dashboard_refund'", [r.id]);
  const rOn = await mk(), rOff = await mk(), rMaint = await mk();
  await age(rOn);
  let b = await beginRaw(db); await endRaw(db, b.claim_id); // ON: settled by the scan's dated ends
  eq((await deliveries(db, "refund_id = $1 and kind = 'staff_dashboard_refund'", [rOn.id])).map((d) => d.state), ["too_late"], "fixture: one staff row too_late while ON");
  await noticesSet(db, false);
  await age(rOff);
  b = await beginRaw(db);
  eq([b.claimed, b.reason], [false, "notices_not_recorded"], "OFF: _begin runs the dated ends only");
  eq((await control(db)).off_settled_counts, { "too_late:-": 1 }, "the OFF settlement is counted on the control row, by state:reason; the ON one is not");
  await noticesSet(db, true);
  await age(rMaint);
  b = await beginRaw(db, 50, true);
  eq([b.claimed, b.reason], [false, "maintenance"], "maintenance: the dated ends only");
  eq((await control(db)).off_settled_counts, { "too_late:-": 2 }, "…counted too, cumulatively");
  const inv = await inventory(db);
  eq([inv.control.off_settled_counts, inv.by_kind_state["staff_dashboard_refund:too_late:-"]], [{ "too_late:-": 2 }, 3],
    "the inventory shows the OFF / maintenance count (2) beside the all-time terminal count of the same reason (3)");
});

group("fx9_guard_checks_kind_decision_attempts (FX-9)", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 700);
  await seen(db, s, [r]);
  // a decided receipt (scheduled), an UNDECIDED deferred staff row, a decided scheduled staff row
  let b = await beginRaw(db);
  const rc = rowOf(b, (x) => x.kind === "customer_receipt");
  await rpc(db, "catering_refund_notice_decide", [rc.notice_id, b.claim_id, rc.address_fp, rc.principal, "open"]);
  const st = rowOf(b, (x) => x.kind === "staff_dashboard_refund");
  await rpc(db, "catering_refund_notice_decide", [st.notice_id, b.claim_id, st.address_fp, st.principal, "deferred"]);
  await endRaw(db, b.claim_id);
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  await seen(db, s, [refund(p2, 300)], p2);
  b = await beginRaw(db);
  const st2 = rowOf(b, (x) => x.kind === "staff_dashboard_refund" && x.payment_id === p2.id);
  await rpc(db, "catering_refund_notice_decide", [st2.notice_id, b.claim_id, st2.address_fp, st2.principal, "open"]);
  await endRaw(db, b.claim_id);
  eq([(await one(db, "select state from public.catering_refund_notices where id = $1", [rc.notice_id])).state,
      (await one(db, "select state, recipient_decided_at is null as und from public.catering_refund_notices where id = $1", [st.notice_id])),
      (await one(db, "select state from public.catering_refund_notices where id = $1", [st2.notice_id])).state],
    ["scheduled", { state: "deferred", und: true }, "scheduled"], "fixture: a scheduled receipt, an undecided deferred staff row, a scheduled staff row");
  const tryEdge = async (stepName, sql, params, needle, what) => {
    await db.exec("begin");
    await db.query("select set_config('co_ops.refund_notice_step', $1, true)", [stepName]);
    await refuses(() => db.query(sql, params), needle, what);
    await db.exec("rollback");
  };
  await tryEdge("S5", "update public.catering_refund_notices set state = 'obsolete', settled_at = now() where id = $1", [rc.notice_id],
    "(staff_only)", "S5 (scheduled -> obsolete, a valid pair) on a RECEIPT");
  await tryEdge("B1", `update public.catering_refund_notices set state = 'possibly_sent', attempts = 1, idempotency_key = 'k', envelope = '{}'::jsonb,
      envelope_fp = repeat('a', 64), sent_to = 'x@example.test', sent_from = 'f', provider_fp = '0123456789abcdef', first_io_at = now(), io_cutoff_at = now() where id = $1`,
    [st.notice_id], "(decided_only)", "B1 (deferred -> possibly_sent, a valid pair) on an UNDECIDED row");
  await tryEdge("D4", "update public.catering_refund_notices set state = 'scheduled', recipient_decided_at = now(), recipient_address = 'x@example.test' where id = $1",
    [st.notice_id], "(customer_only)", "D4 (deferred -> scheduled, a valid pair) on a STAFF row");
  await tryEdge("D7", "update public.catering_refund_notices set state = 'deferred', evaluations = 1 where id = $1", [st2.notice_id],
    "(customer_only)", "D7 (scheduled -> deferred, a valid pair) on a STAFF row");
  await tryEdge("S1", "update public.catering_refund_notices set state = 'scheduled' where id = $1", [rc.notice_id],
    "refund_notice_bad_transition", "S1 from a state it does not leave (control: the pair check still runs first)");
  // B5 / T1 on an attempted receipt
  await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "hang" }) });
  eq((await receipt(db, r.id)).state, "possibly_sent", "fixture: the receipt is possibly_sent (attempt 1)");
  await tryEdge("B5", "update public.catering_refund_notices set state = 'possibly_sent' where id = $1", [rc.notice_id],
    "(attempted_only)", "B5 (possibly_sent -> possibly_sent) without counting the attempt");
  await db.exec("begin");
  await db.query("select set_config('co_ops.refund_notice_step', 'B5', true)");
  await db.query("update public.catering_refund_notices set attempts = attempts + 1 where id = $1", [rc.notice_id]);
  await db.query("select set_config('co_ops.refund_notice_step', 'T1', true)");
  await refuses(() => db.query("update public.catering_refund_notices set state = 'send_failed', settled_at = now() where id = $1", [rc.notice_id]),
    "(first_attempt_only)", "T1 send_failed on a SECOND attempt (a refusal there is not definite)");
  await db.exec("rollback");
});

group("fx12_baseline_completes_in_batches (FX-12)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  // refunds sighted while ON, receipts never attempted; then OFF, and every status changes; plus first sights while OFF
  const changed = [];
  for (let i = 0; i < 5; i++) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300 + i); await seen(db, s, [r], p); changed.push([p, r]);
  }
  await noticesSet(db, false);
  for (const [p, r] of changed) { r.status = "failed"; await mirror(db, s, p, [r]); }
  for (let i = 0; i < 3; i++) { const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p); await mirror(db, s, p, [refund(p, 200 + i)]); }
  // a batch of 2 (the constant re-emitted in this disposable database only), so the baseline needs several batches
  await db.exec("create or replace function public.catering_refund_notice_baseline_batch() returns integer language sql immutable set search_path = pg_catalog, public as $$ select 2 $$");
  const set = await noticesSet(db, true);
  check(Number(set.baseline_overflow) === 0 && Number(set.baseline_batches) >= 4, `notices_set(true) baselined EVERYTHING in ${set.baseline_batches} batches; overflow ${set.baseline_overflow}`);
  await db.exec("create or replace function public.catering_refund_notice_baseline_batch() returns integer language sql immutable set search_path = pg_catalog, public as $$ select 5000 $$");
  eq((await one(db, "select public.catering_refund_notices_installed() i")).i, true, "fixture: the constant restored, installed() true");
  for (let i = 0; i < 2; i++) await step(db, s, { provider: prov });
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and decision = 'live'"), 0,
    "no LIVE change notice from the OFF period: every changed status was baselined at the turn-on (no unbaselined remainder) [B2-4]");
  eq(await count(db, `select count(*) as n from public.catering_refund_notice_occurrences o where o.kind = 'refund_sighting' and o.decision = 'baseline'
                        and o.observed_status = 'failed'`), 5, "…the five OFF-period changes are baseline sightings");
  eq(custCalls(prov), 0, "…and no customer email for any of them");
});

group("fx13_summary_tell_only_while_the_refund_stands (FX-13)", async (db) => {
  const s = await scene2(db);
  const p = await s.w.pay(s.q, "balance", 9000, { customer: null }); s.payments.set(p.id, p);
  const r = refund(p, 300);
  await seen(db, s, [r], p); await step(db, s); await step(db, s);
  const tellOf = async () => (await one(db, "select public.catering_refund_notice_summary(array[$1]::uuid[]) as r", [s.q])).r.quotes[0].refunds.find((x) => x.refund_id === r.id).tell;
  eq(await tellOf(), true, "fixture: a no-payer receipt, succeeded: the tell was raised and the summary says so");
  r.status = "failed"; await later(db, "1 minute"); await mirror(db, s, p, [r]); await observe(db);
  eq(await tellOf(), false, "the refund failed afterwards: the summary no longer says 'tell the customer' (the reversal notice covers it) [BB6]");
});

group("fx14_every_function_listed_and_private_closed (FX-14)", async (db) => {
  const created = [...M0362.matchAll(/^create function public\.(\w+)\(/gm)].map((m) => m[1]).sort();
  const live = (await rows(db, `select p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as sig, p.proname as name,
      has_function_privilege('public', p.oid, 'EXECUTE') as pub, has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth, has_function_privilege('service_role', p.oid, 'EXECUTE') as svc
    from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like 'catering\\_refund\\_notice%' or p.proname = 'catering_refund_b2_ready')`));
  eq(live.map((f) => f.name).sort(), created, "pg_proc census: the family is EXACTLY the functions the file creates");
  const priv = M0362.slice(M0362.indexOf("-- ── Privileges"), M0362.indexOf("-- ── Assertions"));
  const [revokeOnly, workers] = priv.split("loop;").slice(0, 2).map((part) => [...part.matchAll(/'(catering_refund_[a-z_0-9]+\([^']*\))'/g)].map((m) => m[1]));
  eq([...revokeOnly, ...workers].sort(), live.map((f) => f.sig).sort(), "every function the file creates is named in its privilege block (none inherits a default)");
  for (const f of live) {
    const isWorker = workers.includes(f.sig);
    eq([f.sig, f.pub, f.anon, f.auth, f.svc], [f.sig, false, false, false, isWorker], `${f.sig}: no EXECUTE for PUBLIC / anon / authenticated${isWorker ? "; service_role only" : "; private (owner only)"}`);
  }
});

group("fx15_preflight_lists_every_dependency_column (FX-15)", async (db) => {
  // the pre-flight's own list
  const pre = M0362.slice(M0362.indexOf("-- Dependency columns"), M0362.indexOf("as x(tbl, col) loop"));
  const listed = new Set([...pre.matchAll(/\('(\w+)', '(\w+)'\)/g)].map((m) => `${m[1]}.${m[2]}`));
  const tables = new Set([...M0362.slice(0, M0362.indexOf("-- Dependency columns")).matchAll(/'(\w+)'/g)].map((m) => m[1]));
  const B2 = new Set(["catering_refund_notice_control", "catering_refund_notice_occurrences", "catering_refund_notices"]);
  const cols = new Map();
  for (const r of await rows(db, "select table_name, column_name from information_schema.columns where table_schema = 'public'")) {
    if (!cols.has(r.table_name)) cols.set(r.table_name, new Set());
    cols.get(r.table_name).add(r.column_name);
  }
  const KW = new Set(["where", "on", "join", "left", "inner", "cross", "order", "group", "limit", "for", "set", "values", "using", "returning", "select", "and", "or", "union", "as", "lateral"]);
  const need = new Set();
  const bodies = [...M0362.matchAll(/create function public\.(\w+)\([\s\S]*?\$\$([\s\S]*?)\$\$;/g)];
  check(bodies.length >= 40, `the census reads every body (${bodies.length})`);
  for (const [, , body] of bodies) {
    const bind = new Map();
    const add = (a, t) => { if (KW.has(a) || B2.has(t) || !cols.has(t)) return; if (!bind.has(a)) bind.set(a, new Set()); bind.get(a).add(t); };
    for (const m of body.matchAll(/public\.(\w+)\s+([a-z]\w*)\b(?!\s*\()/g)) add(m[2], m[1]);
    for (const m of body.matchAll(/\b([a-z]\w*)\s+public\.(\w+)%rowtype/g)) add(m[1], m[2]);
    for (const m of body.matchAll(/\b([a-z]\w*)\.([a-z_]\w*)\b/g)) {
      const ts = bind.get(m[1]);
      if (!ts) continue;
      for (const t of ts) if (cols.get(t).has(m[2])) need.add(`${t}.${m[2]}`);
    }
    for (const m of body.matchAll(/insert into public\.(\w+) \(([^)]*)\)/g)) {
      if (B2.has(m[1])) continue;
      for (const c of m[2].split(",").map((x) => x.trim())) need.add(`${m[1]}.${c}`);
    }
    for (const m of body.matchAll(/\bpublic\.(\w+)\b(?!\s*\()/g)) if (!B2.has(m[1]) && cols.has(m[1])) check(tables.has(m[1]), `table ${m[1]} is in the pre-flight's relation list`);
  }
  const missing = [...need].filter((x) => !listed.has(x)).sort();
  eq(missing, [], `every main / B1 column a 0362 body names is in the pre-flight list (${need.size} found)`);
  // and the list holds nothing that does not exist
  const unknown = [...listed].filter((x) => { const [t, c] = x.split("."); return !cols.get(t)?.has(c); });
  eq(unknown, [], "every listed column exists in the real schema");
});

group("fx16_first_sight_non_success_receipt_never_sends (FX-16)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  const made = [];
  for (const status of ["failed", "canceled", "pending", "requires_action", null]) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300, { status });
    await seen(db, s, [r], p);
    eq((await receipt(db, r.id))?.state, "new", `first sight ${status}: a LIVE receipt is born new (GLM p2 F1's premise)`);
    made.push([status, r]);
  }
  for (let i = 0; i < 3; i++) { await later(db, "40 minutes"); await step(db, s, { provider: prov }); }
  for (const [status, r] of made) {
    const d = await receipt(db, r.id);
    const want = status === "failed" ? "withheld/refund_failed" : status === "canceled" ? "withheld/refund_canceled" : "held/-";
    eq(`${d.state}/${d.reason ?? "-"}`, want, `first sight ${status}: decide D4 classifies it under the payment lock (${want}), never scheduled`);
  }
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '50 days' where kind = 'customer_receipt'");
  await step(db, s, { provider: prov });
  for (const [status, r] of made.filter(([st]) => st !== "failed" && st !== "canceled")) {
    eq(`${(await receipt(db, r.id)).state}/${(await receipt(db, r.id)).reason}`, "timeout/held_too_long", `first sight ${status}: reaches its dated end (S3, 50 days)`);
  }
  eq(custCalls(prov), 0, "not one provider call to the customer for any of the five [disproves GLM p2 F1]");
});

group("fx17_transient_env_outcome_at_begin_io_is_not_terminal (FX-17)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  for (const transient of ["deferred", "read_incomplete"]) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    const r = refund(p, 300);
    await seen(db, s, [r], p); await step(db, s, { provider: prov }); await later(db, "32 minutes");
    const out = await step(db, s, { provider: prov, ioOutcome: (row) => (row.kind === "customer_receipt" && row.refund_id === r.id ? transient : null) });
    const io = out.rows.flatMap((x) => x.steps).find(([n, v]) => n === "begin_io" && v.result !== "go");
    const d = await receipt(db, r.id);
    eq([io?.[1]?.result, d.state, d.reason, d.evaluations], ["deferred", "deferred", null, 1],
      `${transient} at begin_io: back to the retry ladder (deferred, one evaluation), NOT suppressed / allowlist_closed`);
    await later(db, "1 minute");
    await step(db, s, { provider: prov });
    eq((await receipt(db, r.id)).state, "accepted", `${transient}: the next pass with the gate open sends it`);
  }
  // a DEFINITE outcome stays terminal
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300);
  await seen(db, s, [r], p); await step(db, s, { provider: prov }); await later(db, "32 minutes");
  await step(db, s, { provider: prov, ioOutcome: (row) => (row.kind === "customer_receipt" ? "not_allowlisted" : null) });
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason], ["suppressed", "not_allowlisted"], "a definite outcome (not_allowlisted) is terminal, as before");
  const any = (await deliveries(db))[0];
  await refuses(() => rpc(db, "catering_refund_notice_begin_io", [any.id, any.id, null, "bogus", "x@example.test", "{}", "f", null, providerFp(), null]),
    "invalid_request", "an env outcome outside the closed list is refused before any lock");
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Fix round 2 (RULINGS-refundB2-fix2.md GG1-GG8): one named group per ruling
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const fnBody = (name) => {
  const at = M0362.indexOf(`create function public.${name}(`);
  return M0362.slice(at, M0362.indexOf("\nend $$;", at));
};
const tryEdge = async (db, stepName, sql, params, needle, what) => {
  await db.exec("begin");
  await db.query("select set_config('co_ops.refund_notice_step', $1, true)", [stepName]);
  await refuses(() => db.query(sql, params), needle, what);
  await db.exec("rollback");
};

group("gg1_baseline_locks_the_whole_payment_set_once (GG1)", async (db) => {
  // the statement order: the control row, then ONE ascending payment lock over the whole set, then the batches (each held to it)
  const b = fnBody("catering_refund_notices_set");
  const ctl = b.indexOf("for update"), pre = b.indexOf("perform 1 from public.catering_payments p where p.id = any(v_pays) order by p.id for key share");
  const loop = b.indexOf("catering_refund_notice_fanout('set', public.catering_refund_notice_baseline_batch(), v_pays)");
  check(ctl > -1 && pre > ctl && loop > pre && b.indexOf("loop") > pre,
    `notices_set(true): control row -> the WHOLE baseline payment set FOR KEY SHARE (one ascending statement) -> every batch, each given that set (${[ctl, pre, loop].join(",")})`);
  const s = await scene2(db);
  // two payments on ONE quote: A < B by id; B's refund is the NEWER sighting (a batch of 1 takes B first, then A)
  const two = [await s.w.pay(s.q, "balance", 9000, { customer: s.cust }), await s.w.pay(s.q, "balance", 9000, { customer: s.cust })];
  const [A, B] = two.sort((x, y) => (x.id < y.id ? -1 : 1));
  s.payments.set(A.id, A); s.payments.set(B.id, B);
  await noticesSet(db, false);
  const rA = refund(A, 300); await mirror(db, s, A, [rA]); await later(db, "1 minute");
  const rB = refund(B, 400); await mirror(db, s, B, [rB]);
  // the set-mode filter and the refusals, on the real fan-out (owner, rolled back)
  await db.exec("begin");
  const only = (await one(db, "select public.catering_refund_notice_fanout('set', 5000, array[$1]::uuid[]) as r", [A.id])).r;
  eq([Number(only.sighted), Number(only.overflow), await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'refund_sighting' and refund_id = $1", [rB.id])],
    [1, 0, 0], "a baseline batch considers ONLY the payments it was given (B, outside the set, is neither sighted nor counted as overflow)");
  await db.exec("rollback");
  await refuses(() => db.query("select public.catering_refund_notice_fanout('set', 5000, null)"), "invalid_request", "a baseline batch without the locked set");
  await refuses(() => db.query("select public.catering_refund_notice_fanout('scan', 5000, array[$1]::uuid[])", [A.id]), "invalid_request", "a live mode given a set");
  // a batch of ONE (re-emitted in this disposable database only): the baseline needs more than one batch
  await db.exec("create or replace function public.catering_refund_notice_baseline_batch() returns integer language sql immutable set search_path = pg_catalog, public as $$ select 1 $$");
  const set = await noticesSet(db, true);
  eq([Number(set.baseline_batches), Number(set.baseline_overflow)], [2, 0], "the turn-on baselines A and B in TWO batches (B first, then A) with nothing left over");
  await db.exec("create or replace function public.catering_refund_notice_baseline_batch() returns integer language sql immutable set search_path = pg_catalog, public as $$ select 5000 $$");
  eq((await one(db, "select public.catering_refund_notices_installed() i")).i, true, "fixture: the constant restored, installed() true");
  eq(await kinds(db, "refund_id = any($1)", [[rA.id, rB.id]]), ["customer_receipt:baseline", "customer_receipt:baseline", "refund_sighting:baseline", "refund_sighting:baseline",
    "staff_dashboard_refund:baseline", "staff_dashboard_refund:baseline"], "both payments' sightings and what they raise are BASELINE (nothing mailed)");
});

group("gg3_duplicate_destination_first_whatever_the_switches (GG3)", async (db) => {
  const s = await scene2(db);
  await later(db, "2 hours");
  for (const closed of ["house", "staff"]) {
    const gm = await s.w.user("gm", { email: `gm-gg3-${closed}@example.test` });
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    await read(db, p, { refunds: [] });
    const q = await request(db, s, p, { armedAgo: "1 hour", by: gm });
    const prov = fakeProvider();
    let handed = null;
    const ctx = {
      provider: prov,
      // the staff switch, as the worker evaluates it: closed for every decision after the handover
      decideOutcome: (row) => (closed === "staff" && prov.calls.length >= 1 ? "staff_email_off" : envOutcome(row, ENV_OPEN)),
      tamper: async (row, stage) => {
        if (stage !== "before_decide" || handed || prov.calls.length !== 1) return;
        handed = prov.calls[0].envelope.to;
        const from = (await one(db, "select id from public.users where email = $1", [handed])).id;
        const to = from === gm ? s.mgr : gm;
        await db.query("update public.users set email = $2 where id = $1", [from, `moved-away-gg3-${closed}@example.test`]);
        await db.query("update public.users set email = $2 where id = $1", [to, handed]);
        if (closed === "house") await setMode(db, "preview"); // the house switch closes before the second decision
      },
    };
    await step(db, s, ctx);
    check(handed !== null, `${closed}: fixture: one recipient was sent, its mailbox handed to the other, then the ${closed} switch closed before the second decision`);
    for (let i = 0; i < 3; i++) await step(db, s, ctx);
    const rows = await deliveries(db, "kind = 'staff_unconfirmed' and request_id = $1", [q]);
    eq(rows.map((d) => `${d.state}${d.reason ? "/" + d.reason : ""}`).sort(), ["accepted", "obsolete/duplicate_destination"],
      `${closed} switch closed: the second row ends obsolete / duplicate_destination (the mailbox check runs FIRST), never ${closed === "house" ? "suppressed / email_off" : "suppressed / staff_email_off"}`);
    eq(rows.filter((d) => d.recipient_address === handed).length, 1, `${closed}: that mailbox is frozen on ONE row of the occurrence only`);
    eq(prov.calls.filter((c) => c.envelope.to === handed).length, 1, `${closed}: exactly one provider call to it`);
    if (closed === "house") await setMode(db, "live");
    // retire this round's gm address, then restore the contact's, for the next round
    await db.query("update public.users set email = $2 where id = $1", [gm, `retired-gg3-${closed}@example.test`]);
    await db.query("update public.users set email = 'mgr@example.test' where id = $1", [s.mgr]);
  }
});

group("gg4_recovery_counted_from_the_recorded_reason (GG4)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300);
  await seen(db, s, [r], p); await step(db, s, { provider: prov }); // the receipt is decided (scheduled)
  for (const st of ["requires_action", "pending"]) { r.status = st; await later(db, "1 minute"); await mirror(db, s, p, [r]); await observe(db); }
  eq((await occurrences(db, "kind = 'staff_reversal' and refund_id = $1", [r.id])).map((o) => o.observed_status).sort(), ["pending", "requires_action"],
    "fixture: after the decided receipt B2 OBSERVED requires_action, then pending (two staff notices raised, neither sent)");
  r.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, p, [r]); await observe(db); // back to succeeded before ONE notices pass
  const before = prov.calls.length;
  await step(db, s, { provider: prov });
  eq(await states(db, "kind = 'staff_reversal' and refund_id = $1", [r.id]), ["staff_reversal:obsolete/recovered", "staff_reversal:obsolete/recovered"],
    "BOTH notices went obsolete with the reason recorded at that moment: recovered");
  eq(prov.calls.length - before, 0, "…neither is mailed");
  eq(Number((await inventory(db)).reversals_obsoleted_by_recovery), 2, "the inventory counts BOTH occurrences, from the recorded reason (not observed_seq + 1)");
  // control: a notice superseded by a NEWER non-success status (the refund not back to succeeded then) is not a recovery
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 400);
  await seen(db, s, [r2], p2); await step(db, s, { provider: prov });
  for (const st of ["requires_action", "pending"]) { r2.status = st; await later(db, "1 minute"); await mirror(db, s, p2, [r2]); await observe(db); }
  await step(db, s, { provider: prov });
  eq(await states(db, "kind = 'staff_reversal' and refund_id = $1", [r2.id]), ["staff_reversal:accepted", "staff_reversal:obsolete"],
    "control: requires_action superseded by pending (no recovery: reason none), pending mailed");
  eq(Number((await inventory(db)).reversals_obsoleted_by_recovery), 2, "…and it is not counted as a recovery");
});

group("gg5_failure_notified_receipt_never_schedules (GG5)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300, { status: "failed" });
  await seen(db, s, [r], p);
  // ONE pass that sends only the failure notice: the receipt is leased but not reached (the pass ran out of time)
  const b = await beginRaw(db);
  const st = rowOf(b, (x) => x.kind === "staff_reversal" && x.refund_id === r.id);
  eq((await rpc(db, "catering_refund_notice_decide", [st.notice_id, b.claim_id, st.address_fp, st.principal, "open"])).state, "scheduled", "fixture: the failure notice is decided");
  const io = await beginIo(db, b, st);
  eq(io.result, "go", "fixture: …admitted");
  const ans = await prov.send(envelopeFor(st), io.idempotency_key);
  await rpc(db, "catering_refund_notice_settle", [st.notice_id, b.claim_id, "accepted", ans.id, null]);
  await endRaw(db, b.claim_id);
  eq([(await receipt(db, r.id)).state, (await deliveries(db, "id = $1", [st.notice_id]))[0].state], ["new", "accepted"],
    "fixture: the failure notice was SENT while the customer receipt is still new (undecided)");
  r.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, p, [r]);
  const ob = await observe(db);
  const d = await receipt(db, r.id);
  eq([d.state, d.reason, d.recipient_address], ["withheld", "failure_notified", null],
    "the statement that raises the recovery staff item ends the unattempted receipt: withheld / failure_notified");
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1 and observed_status = 'succeeded'", [r.id]), 1,
    `…in the SAME call that raised ONE recovery staff item (${js(ob)})`);
  await later(db, "40 minutes"); // past the 30-minute hold
  for (let i = 0; i < 2; i++) await step(db, s, { provider: prov });
  eq([custCalls(prov), (await receipt(db, r.id)).state], [0, "withheld"], "run past the hold: no customer send, the receipt never scheduled (Juan Q1: staff only)");
  eq(await states(db, "kind = 'staff_reversal' and refund_id = $1", [r.id]), ["staff_reversal:accepted", "staff_reversal:accepted"],
    "the failure notice and the ONE recovery staff item were both mailed to staff");
  await tryEdge(db, "F1", "update public.catering_refund_notices set state = 'withheld', reason = 'failure_notified' where id = $1", [st.notice_id],
    "refund_notice_terminal", "F1 never touches a terminal row");
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2 = refund(p2, 500, { status: "failed" });
  await seen(db, s, [r2], p2);
  const rc2 = await receipt(db, r2.id);
  await tryEdge(db, "F1", "update public.catering_refund_notices set state = 'withheld', reason = 'refund_failed', settled_at = now() where id = $1", [rc2.id],
    "(failure_notified_only)", "F1 writes only the reason failure_notified");
  const sr2 = (await deliveries(db, "kind = 'staff_reversal' and refund_id = $1", [r2.id]))[0];
  await tryEdge(db, "F1", "update public.catering_refund_notices set state = 'withheld', reason = 'failure_notified', settled_at = now() where id = $1", [sr2.id],
    "(receipt_only)", "F1 on a STAFF row (a valid state pair; the kind refused)");
});

group("gg6_tell_recorded_by_begin_io_survives_off (GG6)", async (db) => {
  const b = fnBody("catering_refund_notice_begin_io");
  const usersAt = b.indexOf("perform 1 from public.users u where u.id = any(v_tell_users) order by u.id for key share");
  const payAt = b.indexOf("for no key update of p");
  check(usersAt > b.indexOf("for share") && usersAt < payAt, `begin_io: control FOR SHARE -> the tell's users FOR KEY SHARE -> the payment row (${[usersAt, payAt].join(",")})`);
  const s = await scene2(db);
  const prov = fakeProvider();
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300);
  await seen(db, s, [r], p); await step(db, s, { provider: prov }); await later(db, "32 minutes");
  await db.query("update public.catering_customers set email = 'moved-gg6@example.test' where id = $1", [s.cust]);
  const out = await step(db, s, { provider: prov, skipEnd: true }); // _begin_io ends the receipt; NO _end yet
  eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason], ["suppressed", "recipient_changed"], "fixture: begin_io: suppressed / recipient_changed");
  const tell = async () => [await kinds(db, "kind = 'staff_tell_customer' and refund_id = $1", [r.id]), await states(db, "kind = 'staff_tell_customer' and refund_id = $1", [r.id])];
  eq(await tell(), [["staff_tell_customer:live"], ["staff_tell_customer:new"]], "the staff item exists BEFORE _end: recorded in the SAME transaction as the terminal");
  await noticesSet(db, false); // OFF commits between _begin_io and _end
  const end = await endRaw(db, out.begin.claim_id);
  eq(Number(end.tells ?? 0), 0, "fixture: _end ran while OFF (it raises no tells)");
  eq(await tell(), [["staff_tell_customer:live"], ["staff_tell_customer:new"]], "…and the item is not lost: it waits, still new");
  await later(db, "1 minute");
  await noticesSet(db, true);
  eq(await tell(), [["staff_tell_customer:live"], ["staff_tell_customer:new"]], "ON again: never baselined away (still live, still new)");
  const before = prov.calls.length;
  await step(db, s, { provider: prov });
  eq(prov.calls.slice(before).filter((c) => c.envelope.text === "staff_tell_customer").length, 1, "the next ON pass mails it, once");
  eq((await tell())[1], ["staff_tell_customer:accepted"], "…accepted");
  await db.query("update public.catering_customers set email = 'customer-restored@example.test' where id = $1", [s.cust]);
});

group("gg8_address_only_with_the_decision (GG8)", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 700);
  await seen(db, s, [r]);
  let b = await beginRaw(db);
  const st = rowOf(b, (x) => x.kind === "staff_dashboard_refund");
  for (const [col, val] of [["recipient_address", "'x@example.test'"], ["recipient_fp", "repeat('a', 32)"], ["allowlist_outcome", "'open'"], ["payer_customer_id", "gen_random_uuid()"]]) {
    await tryEdge(db, "D2", `update public.catering_refund_notices set state = 'deferred', evaluations = 1, ${col} = ${val} where id = $1`, [st.notice_id],
      "address_without_decision", `D2 new -> deferred (a valid pair, still undecided) carrying ${col}`);
  }
  eq((await rpc(db, "catering_refund_notice_decide", [st.notice_id, b.claim_id, st.address_fp, st.principal, "deferred"])).state, "deferred", "fixture: the real D2");
  await endRaw(db, b.claim_id);
  eq((await deliveries(db, "id = $1", [st.notice_id])).map((d) => [d.state, d.recipient_address, d.recipient_decided_at]), [["deferred", null, null]],
    "D2 wrote no address (undecided)");
  await db.query("update public.users set email = 'mgr-moved-gg8@example.test' where id = $1", [s.mgr]);
  await later(db, "1 minute");
  b = await beginRaw(db);
  const st2 = rowOf(b, (x) => x.notice_id === st.notice_id);
  eq((await rpc(db, "catering_refund_notice_decide", [st2.notice_id, b.claim_id, st2.address_fp, st2.principal, "open"])).state, "scheduled",
    "a later decision with a CHANGED address succeeds");
  eq((await deliveries(db, "id = $1", [st.notice_id]))[0].recipient_address, "mgr-moved-gg8@example.test", "…and freezes the changed address");
  await endRaw(db, b.claim_id);
  await db.query("update public.users set email = 'mgr@example.test' where id = $1", [s.mgr]);
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Fix round 3 (RULINGS-refundB2-fix3.md HH1-HH3): one named group per ruling (HH3 is the shared token table, vitest)
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
/** The provider calls made FOR one delivery row (its idempotency key). */
const callsFor = (prov, noticeId) => prov.calls.filter((c) => c.key === `catering-refund-notice:${noticeId}`).length;

const tellFor = (db, refundId) => one(db,
  "select * from public.catering_refund_notices where kind = 'staff_tell_customer' and refund_id = $1", [refundId]);
const noticeById = (db, id) => one(db, "select * from public.catering_refund_notices where id = $1", [id]);

/** A GG6 tell actually born inside begin_io, after that pass has already picked its rows. */
async function addressChangeTell(db, s, { beforeAdmission } = {}) {
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust });
  s.payments.set(p.id, p);
  const r = refund(p, 300);
  await db.query("update public.catering_customers set email = $2 where id = $1", [s.cust, `payer-${r.id}@example.test`]);
  await seen(db, s, [r], p);
  await step(db, s);
  await later(db, "32 minutes");
  await db.query("update public.catering_customers set email = $2 where id = $1", [s.cust, `moved-${r.id}@example.test`]);
  const out = await step(db, s, { skipEnd: true, tamper: async (row, at) => {
    if (row.refund_id === r.id && row.kind === "customer_receipt" && at === "before_begin_io") await beforeAdmission?.();
  } });
  const rc = await receipt(db, r.id);
  eq([rc.state, rc.reason], ["suppressed", "recipient_changed"], "fixture: _begin_io detects the recipient change");
  const tell = await tellFor(db, r.id);
  check(Boolean(tell), "fixture: _begin_io records the tell before _end");
  await endRaw(db, out.begin.claim_id);
  return tell;
}

async function ordinaryTellControls(db, s) {
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust });
  const r = refund(p, 200);
  await seen(db, s, [r], p);
  return r.id;
}

const ordinaryControlStates = (db, refundId) => states(db,
  "refund_id = $1 and kind in ('customer_receipt', 'staff_dashboard_refund')", [refundId]);
const ordinaryAged = ["customer_receipt:too_late", "staff_dashboard_refund:too_late"];
const decideTell = (db, b, row, outcome = "open") => rpc(db, "catering_refund_notice_decide",
  [row.notice_id, b.claim_id, row.address_fp, row.principal, outcome]);

group("kk1_delayed_first_on_lease (KK1)", async (db) => {
  const s = await scene2(db);
  for (const [variant, maintenance] of [["c", false], ["d", true]]) {
    const tell = await addressChangeTell(db, s);
    const controlRefund = await ordinaryTellControls(db, s);
    await noticesSet(db, false);
    await noticesSet(db, true);
    await later(db, "73 hours");
    if (maintenance) {
      const maint = await beginRaw(db, 50, true);
      eq([maint.claimed, maint.reason], [false, "maintenance"], "d: ON maintenance did not lease");
      eq(await ordinaryControlStates(db, controlRefund), ordinaryAged, "d: ON maintenance ended the ordinary controls");
      eq((await noticeById(db, tell.id)).state, "new", "d: ON maintenance leaves the tell new after 73 hours");
      eq((await noticeById(db, tell.id)).first_offered_at, null, "d: ON maintenance leaves the tell unstamped");
    }
    const provider = fakeProvider();
    const out = await step(db, s, { provider });
    const after = await noticeById(db, tell.id);
    eq([after.state, callsFor(provider, tell.id)], ["accepted", 1], `${variant}: first lease after 73 hours results in exactly one staff call`);
    check(out.begin.rows.some((row) => row.notice_id === tell.id), `${variant}: tell reached by the first pick`);
    check(after.first_offered_at != null && after.first_offered_at >= (await control(db)).on_since,
      `${variant}: picked tell stamped in the current ON period`);
    eq(await ordinaryControlStates(db, controlRefund), ordinaryAged, `${variant}: ordinary clocks still expire`);
    await step(db, s, { provider });
    eq(callsFor(provider, tell.id), 1, `${variant}: replay does not call the provider again`);
  }
  const excluded = await addressChangeTell(db, s);
  const older = await ordinaryTellControls(db, s);
  await fx(db, "update public.catering_refund_notices set created_at = created_at - interval '1 minute' where refund_id = $1", [older]);
  const b = await beginRaw(db, 1);
  check(b.rows.length === 1 && b.rows[0].notice_id !== excluded.id, "one older control fills the lease limit");
  eq((await noticeById(db, excluded.id)).first_offered_at, null, "a due tell outside the pick is unstamped");
  await endRaw(db, b.claim_id);
});

group("kk1_first_lease_no_off_73h (KK6 Opus 2)", async (db) => {
  const s = await scene2(db);
  const tell = await addressChangeTell(db, s);
  const controlRefund = await ordinaryTellControls(db, s);
  await later(db, "73 hours");
  const provider = fakeProvider();
  await step(db, s, { provider });
  eq([(await noticeById(db, tell.id)).state, callsFor(provider, tell.id)], ["accepted", 1],
    "with notices ON throughout, first offer after 73 hours sends the tell");
  eq(await ordinaryControlStates(db, controlRefund), ordinaryAged, "ordinary same-age rows expire in the same scan");
});

group("kk1_offer_write_once_on_release_and_repick (KK6 Opus 3)", async (db) => {
  const s = await scene2(db);
  const tell = await addressChangeTell(db, s);
  const first = await beginRaw(db);
  check(first.rows.some((row) => row.notice_id === tell.id), "first claim picks the tell");
  check((await noticeById(db, tell.id)).first_offered_at instanceof Date, "first claim writes the stamp");
  await later(db, "6 minutes"); // the worker crashed, so both leases expire without _end
  const beforeRepick = (await noticeById(db, tell.id)).first_offered_at;
  const provider = fakeProvider();
  const next = await step(db, s, { provider });
  check(next.begin.claim_id !== first.claim_id && next.begin.rows.some((row) => row.notice_id === tell.id), "expired lease re-picked in a new claim");
  const after = await noticeById(db, tell.id);
  eq([after.first_offered_at, after.state, callsFor(provider, tell.id)], [beforeRepick, "accepted", 1],
    "re-pick keeps the first stamp in the same fixture time frame and sends once");
});

group("kk5_deferred_same_period_outage (KK6 Opus 4)", async (db) => {
  const s = await scene2(db);
  const tell = await addressChangeTell(db, s);
  const b = await beginRaw(db);
  eq((await decideTell(db, b, rowOf(b, (row) => row.notice_id === tell.id), "deferred")).state, "deferred",
    "first lease is followed by a real D2 deferral");
  await endRaw(db, b.claim_id);
  await later(db, "73 hours");
  const before = await noticeById(db, tell.id);
  check(before.first_offered_at != null && before.first_offered_at >= (await control(db)).on_since, "stamp belongs to the current ON period");
  const notSent = Number((await inventory(db)).staff_not_sent);
  const next = await beginRaw(db);
  eq((await noticeById(db, tell.id)).state, "too_late", "S7 ends the tell after 73 hours without a pass");
  check(!next.rows.some((row) => row.notice_id === tell.id), "S7 ended the row before the pick");
  eq(Number((await inventory(db)).staff_not_sent), notSent + 1, "staff notices not sent includes the ended tell");
  await endRaw(db, next.claim_id);
});

group("kk1_old_period_stamp_survives_off (KK6 Opus 5)", async (db) => {
  const s = await scene2(db);
  const tell = await addressChangeTell(db, s);
  const b = await beginRaw(db);
  eq((await decideTell(db, b, rowOf(b, (row) => row.notice_id === tell.id), "deferred")).state, "deferred", "real D2 deferral");
  await endRaw(db, b.claim_id);
  await noticesSet(db, false);
  await later(db, "73 hours");
  await noticesSet(db, true);
  await later(db, "73 hours");
  const stamp = (await noticeById(db, tell.id)).first_offered_at;
  check(stamp != null && stamp < (await control(db)).on_since, "stamp predates the current ON period");
  const provider = fakeProvider();
  await step(db, s, { provider });
  const after = await noticeById(db, tell.id);
  eq([after.state, after.first_offered_at, callsFor(provider, tell.id)], ["accepted", stamp, 1],
    "first new-period leasing pass sends once and retains the old stamp");

  const current = await addressChangeTell(db, s);
  const currentPick = await beginRaw(db);
  await endRaw(db, currentPick.claim_id);
  // Set the clock against the database clock close to the threshold, with a one-second cushion
  // for wall-clock execution of _begin's maintenance work. The SQL pin checks the inclusive operator.
  await fx(db, "update public.catering_refund_notice_control set on_since = clock_timestamp() - interval '73 hours'");
  await fx(db, "update public.catering_refund_notices set first_offered_at = clock_timestamp() - interval '72 hours' + interval '1 second' where id = $1", [current.id]);
  await beginRaw(db, 50, true);
  eq((await noticeById(db, current.id)).state, "new", "S7 retains a current-period tell immediately before the boundary");
  await fx(db, "update public.catering_refund_notices set first_offered_at = clock_timestamp() - interval '72 hours' where id = $1", [current.id]);
  await beginRaw(db, 50, true);
  eq((await noticeById(db, current.id)).state, "too_late", "S7 ends a current-period tell when 72 hours have passed");
});

group("kk8_owed_tell_d8_and_b7_periods (KK8 Fable 2)", async (db) => {
  const s = await scene2(db);
  for (const [edge, stage, action] of [["D8", "before_decide", "decide"], ["B7", "before_begin_io", "begin_io"]]) {
    for (const oldPeriod of [false, true]) {
      const label = `${edge} ${oldPeriod ? "old" : "current"} period`;
      const tell = await addressChangeTell(db, s);
      const first = await beginRaw(db);
      await endRaw(db, first.claim_id);
      await later(db, "71 hours 59 minutes");
      if (oldPeriod) {
        await noticesSet(db, false);
        await noticesSet(db, true);
      }
      const provider = fakeProvider();
      const out = await step(db, s, { provider, tamper: async (row, at) => {
        if (row.notice_id === tell.id && at === stage) {
          // S7 and the pick already ran. Cross 72 h within the new 330-second lease.
          await later(db, "2 minutes");
        }
      } });
      const trace = out.rows.find((row) => row.id === tell.id)?.steps;
      const after = await noticeById(db, tell.id);
      check(after.first_offered_at != null && (after.first_offered_at < (await control(db)).on_since) === oldPeriod,
        `${label}: pick had the intended ON-period stamp`);
      const answer = trace?.find(([name]) => name === action)?.[1];
      check(Boolean(answer), `${label}: reached the ${action} RPC after pick`);
      if (oldPeriod) {
        eq([after.state, callsFor(provider, tell.id)], ["accepted", 1], `${label}: sends once despite the stamp's age`);
      } else {
        eq([answer?.state ?? answer?.result, after.state, callsFor(provider, tell.id)], ["too_late", "too_late", 0],
          `${label}: ends after the boundary without a provider call`);
      }
    }
  }
});

group("kk9_maintenance_without_leasing (KK9 Fable 3)", async (db) => {
  const s = await scene2(db);
  const stamped = await addressChangeTell(db, s);
  const first = await beginRaw(db);
  await endRaw(db, first.claim_id);
  await later(db, "72 hours");
  const provider = fakeProvider();
  const maintenance = () => step(db, s, { provider, maintenance: true });
  const maint = await maintenance();
  eq([maint.begin.claimed, maint.begin.reason], [false, "maintenance"], "environment-disabled worker only runs maintenance");
  eq((await noticeById(db, stamped.id)).state, "too_late", "ON maintenance ends the stamped tell at 72 hours");
  eq(callsFor(provider, stamped.id), 0, "maintenance did not call the provider for the ended tell");
  const unstamped = await addressChangeTell(db, s);
  for (const interval of ["24 hours", "24 hours", "25 hours"]) {
    await later(db, interval);
    await maintenance();
    const waiting = await noticeById(db, unstamped.id);
    eq([waiting.state, waiting.first_offered_at, callsFor(provider, unstamped.id)], ["new", null, 0],
      `after another ${interval} with only maintenance, the unoffered tell still waits`);
  }
  await step(db, s, { provider });
  const delivered = await noticeById(db, unstamped.id);
  eq([delivered.state, callsFor(provider, unstamped.id)], ["accepted", 1], "first leasing pass sends the surviving tell");
  check(delivered.first_offered_at != null, "the leasing pass records the offer");
});

group("kk1_tell_on_toggle_between_pick_and_decide (KK1 Fable 4)", async (db) => {
  const s = await scene2(db);
  const tell = await addressChangeTell(db, s);
  const provider = fakeProvider();
  const out = await step(db, s, { provider, tamper: async (row, at) => {
    if (row.notice_id === tell.id && at === "before_decide") {
      const active = (await control(db)).last_claim_id;
      await noticesSet(db, false);
      await later(db, "1 second");
      await noticesSet(db, true);
      check(active != null && (await control(db)).last_claim_id === active, "OFF then ON keeps the active claim");
    }
  } });
  const after = await noticeById(db, tell.id);
  const decision = out.rows.find((row) => row.id === tell.id)?.steps.find(([name]) => name === "decide")?.[1];
  eq([decision?.state, after.state, callsFor(provider, tell.id)], ["scheduled", "accepted", 1],
    "the still-valid claim decides and sends once after toggling");
  check(after.first_offered_at != null && after.first_offered_at < (await control(db)).on_since,
    "the delivery retains its offer from before the toggle");
});

group("kk1_it_and_i_birth_guard (KK6 Opus 12)", async (db) => {
  const s = await scene2(db);
  const r = await scheduledReceipt(db, s);
  const provider = fakeProvider({ answer: ({ envelope }) => envelope.text === "customer_receipt" ? "refuse" : "accept" });
  await step(db, s, { provider });
  eq((await receipt(db, r.id)).state, "send_failed", "fixture: the generic tell arises when the provider refuses a receipt");
  const generic = await tellFor(db, r.id);
  eq([generic.state, generic.delivery_owed, generic.first_offered_at], ["new", false, null],
    "fan-out I: ordinary tell born unowed and unstamped");
  const tell = await addressChangeTell(db, s);
  eq([tell.state, tell.delivery_owed, tell.first_offered_at], ["new", true, null],
    "begin_io IT: address-change tell born owed and unstamped");
  const other = await s.w.user("catering_mgr");
  const dashboard = (await deliveries(db, "kind = 'staff_dashboard_refund' and refund_id = $1", [r.id]))[0];
  for (const [stepName, parent, owed, stamp, detail, label] of [
    ["IT", tell, false, "null", "delivery_owed", "IT with owed false"],
    ["I", tell, true, "null", "delivery_owed", "I with owed true"],
    ["IT", dashboard, true, "null", "delivery_owed", "IT for a non-tell kind"],
    ["IT", tell, true, "clock_timestamp()", "write_once", "IT with a forged start stamp"],
  ]) {
    await tryEdge(db, stepName, `insert into public.catering_refund_notices
      (occurrence_id, kind, recipient_key, recipient_user_id, payment_id, refund_id, language, policy_mode,
       policy_decided_at, state, delivery_owed, first_offered_at)
      values ($1, $2, $3::uuid::text, $3::uuid, $4, $5, 'en', 'live', clock_timestamp(), 'new', $6, ${stamp})`,
      [parent.occurrence_id, parent.kind, other, parent.payment_id, parent.refund_id, owed], detail, label);
  }

  const terminal = await addressChangeTell(db, s, { beforeAdmission: () =>
    db.query("update public.users set active = false where id in ($1, $2, $3)", [s.mgr, s.owner, other]) });
  eq([terminal.state, terminal.reason, terminal.delivery_owed, terminal.first_offered_at],
    ["no_recipient", null, true, null], "IT: terminal tell born without an eligible staff recipient");
  const terminalPass = await step(db, s, { provider });
  check(!terminalPass.begin.rows.some((row) => row.notice_id === terminal.id), "terminal birth is never picked");
  eq([(await noticeById(db, terminal.id)).first_offered_at, callsFor(provider, terminal.id)], [null, 0],
    "terminal birth never gets a stamp or provider call");
});

group("kk3_owed_tell_offer_guard (KK3)", async (db) => {
  const s = await scene2(db);
  const tell = await addressChangeTell(db, s);
  const ordinary = await ordinaryTellControls(db, s);
  const b = await beginRaw(db);
  check(b.rows.some((row) => row.notice_id === tell.id), "real claim picked the tell");
  const unrelated = (await deliveries(db, "refund_id = $1 and kind = 'staff_dashboard_refund'", [ordinary]))[0];
  check(b.rows.some((row) => row.notice_id === unrelated.id), "real claim also picked the unowed control");
  const stamp = "update public.catering_refund_notices set first_offered_at = clock_timestamp() where id = $1";
  await tryEdge(db, "O", stamp, [unrelated.id], "offer", "O refuses an unowed leased row");
  await tryEdge(db, "O", "update public.catering_refund_notices set first_offered_at = first_offered_at - interval '1 second' where id = $1",
    [tell.id], "offer", "O refuses to replace an existing stamp");

  // Reset only the fixture's offer marker so each refusal exercises a would-be first write.
  await fx(db, "update public.catering_refund_notices set first_offered_at = null where id = $1", [tell.id]);
  for (const [stepName, assignment, detail, label] of [
    ["D2", "first_offered_at = clock_timestamp(), state = 'deferred', evaluations = 1", "first_offered_at", "a legal D2 state change cannot stamp the row"],
    ["lease", "first_offered_at = clock_timestamp()", "lease", "lease step cannot stamp the row"],
    ["O", "first_offered_at = lease_until", "offer", "offer at the lease deadline is invalid"],
    ["O", "first_offered_at = lease_until + interval '1 second'", "offer", "offer after the lease deadline is invalid"],
    ["O", "first_offered_at = clock_timestamp(), lease_until = lease_until + interval '1 second'", "lease_by_edge", "O cannot move the lease deadline"],
    ["O", "first_offered_at = clock_timestamp(), lease_claim = gen_random_uuid()", "lease_by_edge", "O cannot change the claim"],
    ["O", "first_offered_at = clock_timestamp(), evaluations = 1", "offer", "O cannot change an unrelated column"],
    ["D2", "delivery_owed = false, state = 'deferred', evaluations = 1", "delivery_owed", "owed identity cannot be cleared"],
  ]) {
    await tryEdge(db, stepName, `update public.catering_refund_notices set ${assignment} where id = $1`, [tell.id], detail, label);
  }
  await fx(db, "update public.catering_refund_notices set state = 'no_recipient' where id = $1", [tell.id]);
  await tryEdge(db, "O", stamp, [tell.id], "offer", "O refuses a terminal row even while leased");
  await fx(db, "update public.catering_refund_notices set state = 'new' where id = $1", [tell.id]);
  await endRaw(db, b.claim_id);
  await tryEdge(db, "O", stamp, [tell.id], "offer", "O refuses a row after its lease is released");
});

group("hh1_begin_io_tell_survives_a_long_off (HH1)", async (db) => {
  for (const [fn, on] of [["catering_refund_notice_dated_ends", "v_on"],
                          ["catering_refund_notice_decide", "c.on_since"],
                          ["catering_refund_notice_begin_io", "c.on_since"]]) {
    const body = fnBody(fn);
    check(body.includes(`d.first_offered_at >= ${on}`), `${fn}: owed tells use the current ON period`);
    check(body.includes("d.first_offered_at + public.catering_refund_notice_too_late() <= v_now"), `${fn}: owed tells use the inclusive first-offer deadline`);
    check(body.includes("d.created_at + public.catering_refund_notice_too_late() <= v_now"), `${fn}: ordinary rows keep the creation deadline`);
  }
  check(fnBody("catering_refund_notice_begin_io").includes("d.send_not_before + public.catering_refund_notice_too_late() <= v_now"),
    "B7 keeps the send_not_before deadline for receipts");
  const s = await scene2(db);
  const prov = fakeProvider();
  for (const [variant, passesWhileOff] of [["a", true], ["b", false]]) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
    await db.query("update public.catering_customers set email = $2 where id = $1", [s.cust, `payer-hh1${variant}@example.test`]);
    const r = refund(p, 300);
    await seen(db, s, [r], p); await step(db, s, { provider: prov }); await later(db, "32 minutes");
    await db.query("update public.catering_customers set email = $2 where id = $1", [s.cust, `moved-hh1${variant}@example.test`]);
    const out = await step(db, s, { provider: prov, skipEnd: true }); // _begin_io ends the receipt and records the tell; NO _end yet
    eq([(await receipt(db, r.id)).state, (await receipt(db, r.id)).reason], ["suppressed", "recipient_changed"], `${variant}: fixture: begin_io: suppressed / recipient_changed`);
    const tellRows = () => deliveries(db, "kind = 'staff_tell_customer' and refund_id = $1", [r.id]);
    eq((await tellRows()).map((d) => d.state), ["new"], `${variant}: the tell is recorded by _begin_io (new)`);
    // FX-7 control: an ordinary undecided row of the same age (a fresh refund's Dashboard staff row and receipt, never leased)
    const pc = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(pc.id, pc);
    const rc = refund(pc, 200); await seen(db, s, [rc], pc);
    await noticesSet(db, false); // OFF commits between _begin_io and _end
    await endRaw(db, out.begin.claim_id);
    await later(db, "73 hours"); // OFF held past every 72-hour dated end
    if (passesWhileOff) {
      const off = await beginRaw(db, 50, false);
      const maint = await beginRaw(db, 50, true);
      eq([off.claimed, off.reason, maint.claimed, maint.reason], [false, "notices_not_recorded", false, "notices_not_recorded"],
        `${variant}: fixture: an OFF dated-ends pass and a maintenance pass ran while OFF`);
      eq((await tellRows()).map((d) => d.state), ["new"], `${variant}: no dated end evaluated while OFF ends the tell (S7 skips it), 73 h on`);
      eq(await states(db, "refund_id = $1 and kind in ('customer_receipt', 'staff_dashboard_refund')", [rc.id]),
        ["customer_receipt:too_late", "staff_dashboard_refund:too_late"], `${variant}: FX-7 unchanged: every other row of that age ended too_late while OFF`);
    }
    await later(db, "1 minute");
    await noticesSet(db, true);
    const tell = (await tellRows())[0];
    eq(tell.state, "new", `${variant}: ON again: the first ON scan has not run yet, the tell still new (never baselined)`);
    await step(db, s, { provider: prov }); // the first ON scan (its dated ends run BEFORE leasing), then the pass
    eq((await tellRows()).map((d) => d.state), ["accepted"], `${variant}: the first ON pass did not end it too_late: it was leased and mailed`);
    eq(callsFor(prov, tell.id), 1, `${variant}: exactly ONE staff send of that tell`);
    if (!passesWhileOff) {
      eq(await states(db, "refund_id = $1 and kind in ('customer_receipt', 'staff_dashboard_refund')", [rc.id]),
        ["customer_receipt:too_late", "staff_dashboard_refund:too_late"], `${variant}: FX-7 unchanged: the first ON scan ended every other row of that age too_late`);
    }
    await step(db, s, { provider: prov });
    eq(callsFor(prov, tell.id), 1, `${variant}: …and never again`);
  }
  await db.query("update public.catering_customers set email = 'customer-restored@example.test' where id = $1", [s.cust]);
});

const recoverySql = `insert into public.catering_refund_notice_occurrences
      (kind, occurrence_key, decision, refund_id, payment_id, observed_seq, observed_status, observed_at, trigger_at)
    values ($1, $2, $3, $4, $5, $6, $7, statement_timestamp(), statement_timestamp()) returning id`;
const recoveryOwed = (db, r) => occurrences(db, "kind = 'recovery_owed' and refund_id = $1", [r.id]);
const refundSightings = (db, r) => occurrences(db, "kind = 'refund_sighting' and refund_id = $1", [r.id]);
const recoveryItems = (db, r) => occurrences(db, "kind = 'staff_reversal' and observed_status = 'succeeded' and refund_id = $1", [r.id]);
const decideRaw = (db, b, row) => rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, row.address_fp, row.principal, "open"]);

async function sendStaffRow(db, b, row, provider) {
  const io = await beginIo(db, b, row);
  if (io.result !== "go") throw new Error(`staff fixture did not reach admission: ${js(io)}`);
  const answer = await provider.send(io.envelope ?? envelopeFor(row), io.idempotency_key);
  await rpc(db, "catering_refund_notice_settle", [row.notice_id, b.claim_id, answer.id ? "accepted" : "refused", answer.id ?? null, answer.code ?? null]);
}

group("hh2_no_receipt_scheduled_after_a_failure_notice (HH2)", async (db) => {
  const s = await scene2(db);
  const prov = fakeProvider();
  // ── D4: Astra's interleaving ──
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p.id, p);
  const r = refund(p, 300, { status: "failed" });
  await seen(db, s, [r], p);
  let b = await beginRaw(db); // a pass that sends only the failure notice (the receipt is leased but not reached)
  const st = rowOf(b, (x) => x.kind === "staff_reversal" && x.refund_id === r.id);
  eq((await rpc(db, "catering_refund_notice_decide", [st.notice_id, b.claim_id, st.address_fp, st.principal, "open"])).state, "scheduled", "D4 fixture: the failure notice is decided");
  const io = await beginIo(db, b, st);
  const ans = await prov.send(envelopeFor(st), io.idempotency_key);
  await rpc(db, "catering_refund_notice_settle", [st.notice_id, b.claim_id, "accepted", ans.id, null]);
  await endRaw(db, b.claim_id);
  eq([(await receipt(db, r.id)).state, (await deliveries(db, "id = $1", [st.notice_id]))[0].state], ["new", "accepted"],
    "D4 fixture: the failure notice was SENT while the receipt is still new");
  await later(db, "1 minute");
  b = await beginRaw(db); // the scan, with the mirror still `failed` (no new sighting), leases the receipt
  const rc = rowOf(b, (x) => x.kind === "customer_receipt" && x.refund_id === r.id);
  check(!!rc, "D4: the scan (mirror failed) leased the still-new receipt");
  r.status = "succeeded"; await mirror(db, s, p, [r]); // B1's real read commits `succeeded` (B2 has not sighted it)
  const d = await rpc(db, "catering_refund_notice_decide", [rc.notice_id, b.claim_id, rc.address_fp, rc.principal, "open"]);
  eq([d.result, d.why], ["not_decidable", "recovery_pending"], "D4: _decide re-checks the predicate under the payment lock and does NOT schedule");
  const r1 = await receipt(db, r.id);
  eq([r1.state, r1.first_success_seen_at, r1.send_not_before, r1.recipient_decided_at], ["new", null, null, null], "D4: …nothing written (never scheduled)");
  await endRaw(db, b.claim_id);
  await later(db, "1 minute");
  await step(db, s, { provider: prov }); // the next scan's sighting of `succeeded`: GG5's statement
  const r2 = await receipt(db, r.id);
  eq([r2.state, r2.reason], ["withheld", "failure_notified"], "D4: the next sighting's GG5 statement ends it withheld / failure_notified");
  eq(await count(db, "select count(*) as n from public.catering_refund_notice_occurrences where kind = 'staff_reversal' and refund_id = $1 and observed_status = 'succeeded'", [r.id]), 1,
    "D4: …and raises exactly ONE recovery staff item");
  await later(db, "40 minutes"); // past the 30-minute hold
  for (let i = 0; i < 2; i++) await step(db, s, { provider: prov });
  eq([custCalls(prov), (await receipt(db, r.id)).state, (await receipt(db, r.id)).first_success_seen_at], [0, "withheld", null],
    "D4: run past the hold: no customer provider call; the receipt was never scheduled");
  eq(await states(db, "kind = 'staff_reversal' and refund_id = $1", [r.id]), ["staff_reversal:accepted", "staff_reversal:accepted"],
    "D4: staff got the failure notice and the ONE recovery item");

  // ── S1: a HELD receipt, the predicate true, the mirror `succeeded`, the status edges run with no sighting ──
  const p2 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p2.id, p2);
  const r2x = refund(p2, 400, { status: "failed" });
  await seen(db, s, [r2x], p2);
  b = await beginRaw(db);
  const st2 = rowOf(b, (x) => x.kind === "staff_reversal" && x.refund_id === r2x.id);
  const rc2 = rowOf(b, (x) => x.kind === "customer_receipt" && x.refund_id === r2x.id);
  await rpc(db, "catering_refund_notice_decide", [st2.notice_id, b.claim_id, st2.address_fp, st2.principal, "open"]);
  const io2 = await beginIo(db, b, st2);
  await rpc(db, "catering_refund_notice_settle", [st2.notice_id, b.claim_id, "accepted", (await prov.send(envelopeFor(st2), io2.idempotency_key)).id, null]);
  r2x.status = "pending"; await mirror(db, s, p2, [r2x]);
  eq((await rpc(db, "catering_refund_notice_decide", [rc2.notice_id, b.claim_id, rc2.address_fp, rc2.principal, "open"])).state, "held",
    "S1 fixture: failure notice sent, then the receipt decided held (the mirror said pending)");
  await endRaw(db, b.claim_id);
  r2x.status = "succeeded"; await mirror(db, s, p2, [r2x]);
  await db.exec("begin");
  const edges = (await one(db, "select public.catering_refund_notice_status_edges() as e")).e;
  eq([(await receipt(db, r2x.id)).state, Number(edges.S1)], ["held", 0], "S1: the status edges (no sighting in between) leave it held: S1 refuses");
  await db.exec("rollback");
  await later(db, "1 minute");
  await step(db, s, { provider: prov });
  eq([(await receipt(db, r2x.id)).state, (await receipt(db, r2x.id)).reason], ["withheld", "failure_notified"], "S1: the next scan's GG5 statement ends it");

  // ── B1: a SCHEDULED receipt whose refund's failure notice may have been sent (fixture row), at admission ──
  const p3 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p3.id, p3);
  const r3 = refund(p3, 500);
  await seen(db, s, [r3], p3); await step(db, s, { provider: prov });
  eq((await receipt(db, r3.id)).state, "scheduled", "B1 fixture: the receipt is scheduled");
  await later(db, "32 minutes");
  b = await beginRaw(db);
  const rc3 = rowOf(b, (x) => x.kind === "customer_receipt" && x.refund_id === r3.id);
  check(!!rc3, "B1 fixture: leased the due receipt before seeding the obligation");
  await db.transaction(async (tx) => {
    await tx.exec("select set_config('co_ops.refund_notice_step', 'RO', true)");
    await tx.query(recoverySql, ["recovery_owed", `${r3.id}!1`, "live", r3.id, p3.id, 1, "failed"]);
  });
  const before3 = custCalls(prov);
  const current3 = await mirror(db, s, p3, [r3]);
  eq(current3.result, "complete", "B1 fixture: current complete read token for the leased receipt");
  const io3 = await beginIo(db, b, rc3, { token: current3.read_token });
  eq([io3?.result, io3?.why], ["no_call", "recovery_pending"], "B1: _begin_io re-checks the predicate under the payment lock and does not admit");
  eq([(await receipt(db, r3.id)).state, (await receipt(db, r3.id)).attempts, custCalls(prov) - before3], ["scheduled", 0, 0], "B1: …nothing written, no customer provider call");

  await endRaw(db, b.claim_id);

  // ── B5: a same-key RETRY of an attempted receipt, after a failure notice was sent and the refund is back to `succeeded` ──
  const p4 = await s.w.pay(s.q, "balance", 9000, { customer: s.cust }); s.payments.set(p4.id, p4);
  const r4 = refund(p4, 600);
  await seen(db, s, [r4], p4); await step(db, s, { provider: prov }); await later(db, "32 minutes");
  await step(db, s, { provider: fakeProvider({ answer: "server" }) }); // an uncertain first answer: possibly_sent, attempts 1
  eq([(await receipt(db, r4.id)).state, (await receipt(db, r4.id)).attempts], ["possibly_sent", 1], "B5 fixture: the receipt is attempted (possibly sent)");
  r4.status = "failed"; await later(db, "1 minute"); await mirror(db, s, p4, [r4]); await observe(db);
  await step(db, s, { provider: prov, readOptions: () => ({ result: "list_failed" }) }); // the failure notice is sent; the receipt's read fails (no retry)
  eq((await states(db, "kind = 'staff_reversal' and refund_id = $1", [r4.id])), ["staff_reversal:accepted"], "B5 fixture: the failure notice was sent");
  r4.status = "succeeded"; await later(db, "1 minute"); await mirror(db, s, p4, [r4]);
  await later(db, "6 minutes"); // past B1's settle interval after the status change, so the pass's own read is current
  const before4 = custCalls(prov);
  const rc4 = (await receipt(db, r4.id)).id;
  const out4 = await step(db, s, { provider: prov });
  const io4 = out4.rows.find((x) => x.id === rc4)?.steps.find((x) => x[0] === "begin_io")?.[1];
  eq([io4?.result, io4?.reason], ["delivery_unknown", "withdrawn_after_attempt"], "B5: _begin_io reached the retry and re-checked the predicate");
  eq([(await receipt(db, r4.id)).state, (await receipt(db, r4.id)).reason, custCalls(prov) - before4], ["delivery_unknown", "withdrawn_after_attempt", 0],
    "B5: the retry is no longer allowed: delivery_unknown / withdrawn_after_attempt, no customer provider call");
});

group("kk2_recovery_owed_recorded_at_admission", async (db) => {
  const s = await scene2(db);
  for (const discovery of ["scan", "observe"]) {
    const payment = await s.w.pay(s.q, "balance", 9000, { customer: s.cust });
    s.payments.set(payment.id, payment);
    const r = refund(payment, 300, { status: "failed" });
    const provider = fakeProvider();
    await seen(db, s, [r], payment);
    const claim = await beginRaw(db);
    const failure = rowOf(claim, (row) => row.kind === "staff_reversal" && row.refund_id === r.id);
    eq((await decideRaw(db, claim, failure)).state, "scheduled", `${discovery}: failure at sighting 1 is leased and decided`);
    r.status = "succeeded";
    await seen(db, s, [r], payment);
    eq((await refundSightings(db, r)).map((x) => x.observed_status).sort(), ["failed", "succeeded"],
      `${discovery}: observe committed sighting 2 before failure admission`);
    r.status = "failed";
    await mirror(db, s, payment, [r]);
    await sendStaffRow(db, claim, failure, provider);
    await endRaw(db, claim.claim_id);
    r.status = "succeeded";
    await mirror(db, s, payment, [r]);
    await later(db, "1 minute");
    if (discovery === "observe") eq((await observe(db)).sighted, 1, "observe: re-sights unchanged success directly");
    await step(db, s, { provider });
    const rc = await receipt(db, r.id);
    eq([rc.state, rc.reason, rc.first_success_seen_at, rc.send_not_before, rc.recipient_decided_at, rc.attempts],
      ["withheld", "failure_notified", null, null, null, 0], `${discovery}: re-sighting and GG5 withhold the never-scheduled receipt`);
    const owed = await recoveryOwed(db, r);
    eq(owed.map((x) => [Number(x.observed_seq), x.occurrence_key, x.observed_status, x.decision]),
      [[2, `${r.id}!2`, "failed", "live"]], `${discovery}: B1 records the committed horizon, beyond the failure's own sighting`);
    const successes = await recoveryItems(db, r);
    eq(successes.map((x) => [Number(x.observed_seq), x.occurrence_key, x.decision]), [[3, `${r.id}@3`, "live"]],
      `${discovery}: sighting 3 gives one live recovery`);
    await later(db, "40 minutes");
    for (let i = 0; i < 3; i++) await step(db, s, { provider });
    eq([(await refundSightings(db, r)).length, (await recoveryItems(db, r)).length, custCalls(provider),
      provider.calls.filter((call) => call.envelope.text === "staff_reversal").length],
    [3, 1, 0, 2], `${discovery}: after the receipt hold and three replays, one failure call, one recovery call, zero customer calls`);
  }
});

group("kk2_provider_refusal_keeps_obligation", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300, { status: "failed" });
  await seen(db, s, [r]);
  const b = await beginRaw(db);
  const failure = rowOf(b, (row) => row.kind === "staff_reversal");
  eq((await decideRaw(db, b, failure)).state, "scheduled", "failure email is decided before the provider refusal");
  const refused = fakeProvider({ answer: "refuse" });
  await sendStaffRow(db, b, failure, refused);
  await endRaw(db, b.claim_id);
  eq((await deliveries(db, "kind = 'staff_reversal' and refund_id = $1", [r.id])).map((row) => [row.state, row.last_error_code]),
    [["send_failed", "validation_error"]],
    "the initial failure email reached the provider and was refused");
  r.status = "succeeded";
  await mirror(db, s, s.p, [r]);
  const provider = fakeProvider();
  await step(db, s, { provider });
  const rc = await receipt(db, r.id);
  eq([rc.state, rc.reason, rc.send_not_before, custCalls(provider)], ["withheld", "failure_notified", null, 0],
    "a definitive provider refusal cannot reopen automatic customer email");
  eq([(await recoveryOwed(db, r)).length, (await recoveryItems(db, r)).length,
    provider.calls.filter((call) => call.envelope.text === "staff_reversal").length], [1, 1, 1],
  "the refusal retained the admitted obligation and success raised a staff recovery");
});

group("kk2_admission_and_obligation_roll_back_together", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300, { status: "failed" });
  await seen(db, s, [r]);
  const b = await beginRaw(db);
  const failure = rowOf(b, (row) => row.kind === "staff_reversal");
  eq((await decideRaw(db, b, failure)).state, "scheduled", "fixture: the failure is decided before admission");
  const stored = async () => (await deliveries(db, "id = $1", [failure.notice_id]))[0];
  await db.exec("begin");
  try {
    eq((await beginIo(db, b, failure)).result, "go", "B1 admits within the open transaction");
    eq([(await stored()).attempts, (await recoveryOwed(db, r)).length], [1, 1], "B1 and RO are visible in that transaction");
  } finally {
    await db.exec("rollback");
  }
  eq([(await stored()).state, (await stored()).attempts, (await recoveryOwed(db, r)).length], ["scheduled", 0, 0],
    "rollback discards the admission and its obligation together");
  await fx(db, "delete from public.catering_refund_notice_occurrences where kind = 'refund_sighting' and refund_id = $1", [r.id]);
  await refuses(() => beginIo(db, b, failure), "refund_notice_write_defect", "B1 for a failure with no sighting aborts");
  const row = await stored();
  eq([row.state, row.attempts, row.first_io_at, row.idempotency_key, (await recoveryOwed(db, r)).length],
    ["scheduled", 0, null, null, 0], "the missing-sighting error leaves neither an attempted delivery nor an obligation");
});

group("kk2_failure_retry_and_s8_keep_one_horizon", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300, { status: "failed" });
  const provider = fakeProvider({ answer: "server" });
  await seen(db, s, [r]);
  await step(db, s, { provider });
  const failuresForRefund = () => deliveries(db, "kind = 'staff_reversal' and refund_id = $1", [r.id]);
  let [failure] = await failuresForRefund();
  eq([failure.state, failure.attempts, (await recoveryOwed(db, r)).length], ["possibly_sent", 1, 1],
    "initial uncertain failure attempt records one obligation");
  await later(db, "6 minutes");
  await step(db, s, { provider });
  [failure] = await failuresForRefund();
  const keys = provider.calls.filter((call) => call.envelope.text === "staff_reversal").map((call) => call.key);
  eq([failure.attempts, keys, (await recoveryOwed(db, r)).length], [2, [failure.idempotency_key, failure.idempotency_key], 1],
    "a genuine B5 retry uses the same idempotency key and leaves one horizon");
  await later(db, "24 hours");
  const run = await step(db, s, { maintenance: true, provider });
  [failure] = await failuresForRefund();
  eq([run.begin.settled.S8 > 0, failure.state, failure.reason, (await recoveryOwed(db, r)).length],
    [true, "delivery_unknown", "cutoff_reached", 1], "S8 ends the uncertain delivery without changing the obligation");
  r.status = "succeeded";
  await seen(db, s, [r]);
  eq((await recoveryItems(db, r)).length, 1, "success still raises recovery after S8");
});

group("kk2_receipt_retry_after_recovery_closed", async (db) => {
  const s = await scene2(db);
  const r = await scheduledReceipt(db, s);
  const uncertain = fakeProvider({ answer: "server" });
  await step(db, s, { provider: uncertain });
  const rc = await receipt(db, r.id);
  eq([rc.state, rc.attempts, custCalls(uncertain)], ["possibly_sent", 1, 1], "fixture: original receipt attempt is uncertain");
  r.status = "failed";
  await seen(db, s, [r]);
  const provider = fakeProvider();
  await step(db, s, { provider, readOptions: () => ({ result: "list_failed" }) });
  r.status = "succeeded";
  await seen(db, s, [r]);
  const [obligation] = await recoveryOwed(db, r);
  const [recovery] = await recoveryItems(db, r);
  const [delivery] = await deliveries(db, "occurrence_id = $1", [recovery?.id ?? null]);
  eq([Boolean(obligation && recovery && obligation.observed_seq < recovery.observed_seq), recovery?.decision, delivery?.state], [true, "live", "new"],
    "the surviving recovery delivery closes the open obligation before retry");
  await later(db, "6 minutes");
  const run = await step(db, s, { provider });
  const entry = run.rows.find((row) => row.id === rc.id)?.steps.find(([name]) => name === "begin_io")?.[1];
  const after = await receipt(db, r.id);
  eq([entry?.result, entry?.reason, after.attempts, custCalls(provider), (await recoveryOwed(db, r)).length],
    ["delivery_unknown", "withdrawn_after_attempt", 1, 0, 1], "receipt B5 still gates on the recorded obligation after recovery closed");
});

group("kk2_waiting_class_admission", async (db) => {
  const s = await scene2(db);
  const r = await scheduledReceipt(db, s);
  await step(db, s);
  r.status = "requires_action";
  await seen(db, s, [r]);
  const provider = fakeProvider();
  await step(db, s, { provider });
  eq((await recoveryOwed(db, r)).map((row) => [row.observed_status, Number(row.observed_seq), row.decision]),
    [["requires_action", 2, "live"]], "B1 records the waiting-class reversal after a decided receipt");
  eq(provider.calls.filter((x) => x.envelope.text === "staff_reversal").length, 1, "the waiting-class notice went through provider admission");
});

group("kk2_recovery_owed_key_checks", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300);
  const args = (key, seq = 1, refundId = r.id, decision = "live", kind = "recovery_owed") =>
    [kind, key, decision, refundId, s.p.id, seq, "failed"];
  const valid = args(`${r.id}!1`);
  const owed = await db.transaction(async (tx) => {
    await tx.exec("select set_config('co_ops.refund_notice_step', 'RO', true)");
    return one(tx, recoverySql, valid);
  });
  check(!!owed.id, "valid recovery_owed is admitted under RO");
  for (const [label, params] of [
    ["sighting delimiter", args(`${r.id}#1`)],
    ["reversal delimiter", args(`${r.id}@1`)],
    ["null horizon", args(`${r.id}!2`, null)],
    ["null refund", args(`${r.id}!2`, 2, null)],
    ["zero horizon", args(`${r.id}!0`, 0)],
  ]) {
    await tryEdge(db, "RO", recoverySql, params, "catering_refund_notice_occurrences_key", label);
  }
  await tryEdge(db, "I", recoverySql, args(`${r.id}!2`, 2), "refund_notice_bad_insert", "an ordinary insert cannot create RO");
  await tryEdge(db, "RO", recoverySql, args(`${r.id}!2`, 2, r.id, "baseline"), "refund_notice_bad_insert", "RO cannot be baseline");
  await tryEdge(db, "RO", recoverySql, args(`${r.id}#2`, 2, r.id, "live", "refund_sighting"), "refund_notice_bad_insert", "RO cannot insert a sighting");
  await tryEdge(db, "I", `insert into public.catering_refund_notices
    (occurrence_id, kind, recipient_key, recipient_user_id, payment_id, refund_id, language, policy_mode, policy_decided_at, state)
    values ($1, 'staff_reversal', $2::uuid::text, $2, $3, $4, 'en', 'live', now(), 'new')`,
  [owed.id, s.mgr, s.p.id, r.id], "occurrence", "a delivery cannot attach to an obligation");
  await tryEdge(db, "RO", "update public.catering_refund_notice_occurrences set observed_status = 'canceled' where id = $1",
    [owed.id], "refund_notice_occurrence_immutable", "the recorded obligation cannot be updated");
  await tryEdge(db, "RO", "delete from public.catering_refund_notice_occurrences where id = $1",
    [owed.id], "refund_notice_occurrence_immutable", "the recorded obligation cannot be deleted");
});

group("kk2_resighting_only_live_success", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300, { status: "failed" });
  await seen(db, s, [r]);
  const b = await beginRaw(db);
  const failure = rowOf(b, (row) => row.kind === "staff_reversal");
  await decideRaw(db, b, failure);
  await sendStaffRow(db, b, failure, fakeProvider());
  await endRaw(db, b.claim_id);
  eq((await recoveryOwed(db, r)).length, 1, "there is a recovery obligation before mode changes");
  r.status = "pending";
  await seen(db, s, [r]);
  eq((await observe(db)).sighted, 0, "an unchanged pending mirror is not re-sighted while recovery is owed");
  await noticesSet(db, false);
  r.status = "succeeded";
  await mirror(db, s, s.p, [r]);
  await noticesSet(db, true);
  eq((await recoveryItems(db, r)).map((x) => x.decision), ["baseline"], "a natural status change at turn-on creates only a baseline recovery");
  const baseline = await one(db, "select public.catering_refund_notice_fanout('set', 50, array[$1::uuid]) as f", [s.p.id]);
  const tells = await one(db, "select public.catering_refund_notice_fanout('tells', 50, null) as f");
  eq([Number(baseline.f.sighted), Number(tells.f.sighted), (await refundSightings(db, r)).length], [0, 0, 3],
    "neither set nor tells re-sights the unchanged successful mirror");
  await observe(db);
  eq((await recoveryItems(db, r)).map((x) => [Number(x.observed_seq), x.decision]),
    [[3, "baseline"], [4, "live"]], "the first live observation re-sights success even after baseline");
  eq((await observe(db)).sighted, 0, "the live recovery closes the obligation");
});

group("kk2_resighting_overflow", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300, { status: "failed" });
  await seen(db, s, [r]);
  const b = await beginRaw(db);
  const failure = rowOf(b, (row) => row.kind === "staff_reversal");
  const customer = rowOf(b, (row) => row.kind === "customer_receipt");
  await decideRaw(db, b, failure);
  r.status = "succeeded";
  await seen(db, s, [r]);
  r.status = "failed";
  await mirror(db, s, s.p, [r]);
  await sendStaffRow(db, b, failure, fakeProvider());
  r.status = "pending";
  await mirror(db, s, s.p, [r]);
  eq((await decideRaw(db, b, customer)).state, "held", "the receipt is held before recovery can raise");
  await endRaw(db, b.claim_id);
  r.status = "succeeded";
  await mirror(db, s, s.p, [r]);
  await later(db, "1 minute");
  const payment = await s.w.pay(s.q, "balance", 9000, { customer: s.cust });
  await mirror(db, s, payment, [refund(payment, 300)]);
  const limited = await observe(db, 1);
  eq([limited.sighted, limited.overflow, (await recoveryItems(db, r)).length], [1, 1, 0],
    "a more recent natural sighting exhausts the limit and the recovery re-sighting counts as overflow");
  const edges = await one(db, "select public.catering_refund_notice_status_edges() as e");
  const rc = await receipt(db, r.id);
  eq([Number(edges.e.S1), rc.state, rc.send_not_before], [0, "held", null], "S1 never schedules the receipt between passes");
  const next = await observe(db, 1);
  const after = await receipt(db, r.id);
  eq([next.sighted, next.overflow, (await recoveryItems(db, r)).length, after.state, after.reason, after.send_not_before],
    [1, 0, 1, "withheld", "failure_notified", null], "the next pass raises the delayed recovery and withholds in the same transaction");
});

group("kk2_pre_admission_and_terminal_recovery", async (db) => {
  const s = await scene2(db);
  const r = refund(s.p, 300, { status: "failed" });
  await seen(db, s, [r]);
  const b = await beginRaw(db);
  const failure = rowOf(b, (row) => row.kind === "staff_reversal");
  const customer = rowOf(b, (row) => row.kind === "customer_receipt");
  await decideRaw(db, b, failure);
  eq((await decideRaw(db, b, customer)).state, "withheld", "a decided final failure withholds the receipt before staff admission");
  r.status = "succeeded";
  await seen(db, s, [r]);
  eq((await recoveryItems(db, r)).map((o) => Number(o.observed_seq)), [2], "the withheld receipt yields a pre-admission recovery");
  r.status = "failed";
  await mirror(db, s, s.p, [r]);
  await sendStaffRow(db, b, failure, fakeProvider());
  await endRaw(db, b.claim_id);
  r.status = "succeeded";
  await seen(db, s, [r]);
  eq([(await recoveryOwed(db, r)).map((o) => Number(o.observed_seq)), (await recoveryItems(db, r)).map((o) => Number(o.observed_seq))],
    [[2], [2, 3]], "a recovery at the admission horizon cannot close the new obligation");
  await step(db, s);

  for (const terminal of ["suppressed", "no_recipient"]) {
    const payment = await s.w.pay(s.q, "balance", 9000, { customer: s.cust });
    s.payments.set(payment.id, payment);
    const rf = refund(payment, 300, { status: "failed" });
    await seen(db, s, [rf], payment);
    await step(db, s);
    if (terminal === "no_recipient") await db.query("update public.users set active = false where id = $1", [s.mgr]);
    rf.status = "succeeded";
    await mirror(db, s, payment, [rf]);
    const provider = fakeProvider();
    for (let i = 0; i < 4; i++) {
      await step(db, s, { provider, decideOutcome: (row) => row.kind === "staff_reversal" ? "staff_email_off" : envOutcome(row, ENV_OPEN) });
    }
    const [recovery] = await recoveryItems(db, rf);
    eq([(await recoveryOwed(db, rf)).length, (await recoveryItems(db, rf)).length, (await refundSightings(db, rf)).length,
      (await deliveries(db, "occurrence_id = $1", [recovery.id])).map((x) => x.state), provider.calls.length], [1, 1, 2, [terminal], 0],
    `${terminal} closes the obligation without a provider call or a re-sighting loop`);
  }
});

group("kk2_two_recipients_two_horizons", async (db) => {
  const s = await scene2(db);
  const gm = await s.w.user("gm", { email: "issuer-horizon@example.test" });
  for (const different of [false, true]) {
    const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust });
    s.payments.set(p.id, p);
    await read(db, p, { refunds: [] });
    const req = await request(db, s, p, { by: gm, amount: 300 });
    const r = refund(p, 300, { status: "failed", request: req });
    const provider = fakeProvider();
    await seen(db, s, [r], p);
    const b = await beginRaw(db);
    const failures = b.rows.filter((row) => row.kind === "staff_reversal" && row.refund_id === r.id);
    eq(failures.length, 2, "the failure was fanned out to the issuer and contact");
    await decideRaw(db, b, failures[0]);
    await sendStaffRow(db, b, failures[0], provider);
    if (different) {
      r.status = "succeeded";
      await seen(db, s, [r], p);
      r.status = "failed";
      await mirror(db, s, p, [r]);
    }
    await decideRaw(db, b, failures[1]);
    await sendStaffRow(db, b, failures[1], provider);
    await endRaw(db, b.claim_id);
    const expectedHorizons = different ? [1, 2] : [1];
    eq((await recoveryOwed(db, r)).map((row) => Number(row.observed_seq)), expectedHorizons,
      different ? "a sighting between admissions gives each its own horizon" : "two first admissions at one horizon append only one obligation");
    r.status = "succeeded";
    await seen(db, s, [r], p);
    for (let i = 0; i < 3; i++) await step(db, s, { provider });
    eq([(await recoveryOwed(db, r)).map((row) => Number(row.observed_seq)), (await recoveryItems(db, r)).map((row) => Number(row.observed_seq)),
      (await refundSightings(db, r)).length, custCalls(provider)],
    [expectedHorizons, different ? [2, 3] : [2], different ? 3 : 2, 0], "a qualifying later recovery closes each horizon and replays add nothing");
  }
});

async function flapFixture(db, s, { accepted, gm = null }) {
  const p = await s.w.pay(s.q, "balance", 9000, { customer: s.cust });
  s.payments.set(p.id, p);
  await read(db, p, { refunds: [] });
  const req = gm ? await request(db, s, p, { by: gm, amount: 300 }) : null;
  const r = refund(p, 300, { status: accepted ? "succeeded" : "failed", request: req });
  const provider = fakeProvider();
  if (accepted) {
    await seen(db, s, [r], p);
    await step(db, s, { provider });
    await later(db, "32 minutes");
    await step(db, s, { provider });
    eq((await receipt(db, r.id)).state, "accepted", "fixture: customer receipt is already accepted");
    r.status = "failed";
    await seen(db, s, [r], p);
  } else {
    await mirror(db, s, p, [r]);
    await fx(db, "update public.catering_payments set status = 'due' where id = $1", [p.id]);
    await observe(db);
    await fx(db, "update public.catering_payments set status = 'paid' where id = $1", [p.id]);
    check(!await receipt(db, r.id), "fixture: first sighting on an ineligible payment created no receipt");
  }
  await step(db, s, { provider });
  const failuresSent = provider.calls.filter((call) => call.envelope.text === "staff_reversal").length;
  eq(failuresSent, gm ? 2 : 1, "fixture: the failure was sent to every intended recipient");
  const horizon = (await refundSightings(db, r)).length;
  r.status = "succeeded";
  await seen(db, s, [r], p);
  const [first] = await recoveryItems(db, r);
  eq([Number(first.observed_seq), first.decision], [horizon + 1, "live"], "the first live recovery is raised after the admission horizon");
  return { p, r, provider, horizon, first };
}

async function proveFlapReplacement(db, s, { p, r, provider, horizon, first }, expectedRecipients) {
  r.status = "failed";
  await mirror(db, s, p, [r]);
  const flop = await beginRaw(db);
  await endRaw(db, flop.claim_id);
  r.status = "succeeded";
  await mirror(db, s, p, [r]);
  const before = provider.calls.length;
  const customerBefore = custCalls(provider);
  const firstStates = (await deliveries(db, "occurrence_id = $1", [first.id])).map((row) => row.state).sort();
  await step(db, s, { provider });
  const items = await recoveryItems(db, r);
  const replacement = items.find((row) => Number(row.observed_seq) === horizon + 3);
  eq([items.length, replacement?.decision], [2, "live"], "the next success raises exactly one live replacement after the failed flap");
  eq((await deliveries(db, "occurrence_id = $1", [replacement?.id ?? first.id])).map((row) => row.state),
    expectedRecipients.map(() => "accepted"), "every replacement delivery is accepted");
  const after = provider.calls.slice(before).filter((call) => call.envelope.text === "staff_reversal");
  eq(after.map((call) => call.envelope.to).sort(), expectedRecipients.toSorted(), "the replacement calls the provider once per intended recipient");
  for (let i = 0; i < 3; i++) await step(db, s, { provider });
  eq([(await refundSightings(db, r)).length, (await recoveryItems(db, r)).length, provider.calls.length, custCalls(provider)],
    [horizon + 3, 2, before + after.length, customerBefore], "three later scans add neither a sighting nor an item nor a provider call");
  eq((await recoveryOwed(db, r)).map((row) => Number(row.observed_seq)), [horizon], "the original obligation remains stored");
  return firstStates;
}

group("kk4_two_flaps_replace_wholly_obsolete_recovery", async (db) => {
  const s = await scene2(db);
  for (const accepted of [false, true]) {
    const f = await flapFixture(db, s, { accepted });
    eq(await proveFlapReplacement(db, s, f, ["mgr@example.test"]), ["obsolete"],
      "before replacement, the first recovery's sole delivery is obsolete");
  }
});

group("kk7_partial_delivery_reopens_recovery", async (db) => {
  const s = await scene2(db);
  const gm = await s.w.user("gm", { email: "issuer-flap@example.test" });
  for (const accepted of [false, true]) {
    const f = await flapFixture(db, s, { accepted, gm });
    const b = await beginRaw(db);
    const recoveries = b.rows.filter((row) => row.kind === "staff_reversal" && row.refund_id === f.r.id);
    eq(recoveries.length, 2, "both recovery recipients were leased");
    const first = recoveries[0];
    await decideRaw(db, b, first);
    await sendStaffRow(db, b, first, f.provider);
    await endRaw(db, b.claim_id);
    eq(await proveFlapReplacement(db, s, f, ["issuer-flap@example.test", "mgr@example.test"]),
      ["accepted", "obsolete"], "first recovery reached X before Y was obsoleted by the flap");
    const recoveryCalls = f.provider.calls.filter((call) => call.envelope.text === "staff_reversal").slice(2);
    eq(recoveryCalls.filter((call) => call.envelope.to === first.address).length, 2, "X gets at most the original and replacement recovery");
    eq(recoveryCalls.filter((call) => call.envelope.to !== first.address).length, 1, "Y gets the replacement recovery once");
  }
});

group("b2f3_partial_recovery_without_failure_sighting", async (db) => {
  const s = await scene2(db);
  const gm = await s.w.user("gm", { email: "issuer-b2f3@example.test" });
  const recipients = ["issuer-b2f3@example.test", "mgr@example.test"];
  for (const accepted of [false, true]) {
    const { p, r, provider, horizon, first } = await flapFixture(db, s, { accepted, gm });
    const sightingsBeforeFlap = await refundSightings(db, r);
    const beforeRecovery = provider.calls.length;
    const customerBefore = custCalls(provider);
    const b = await beginRaw(db);
    const recoveries = b.rows.filter((row) => row.kind === "staff_reversal" && row.refund_id === r.id);
    eq(recoveries.map((row) => row.address).sort(), recipients, "both first recovery recipients were leased in one pass");
    const [x, y] = recoveries;
    await decideRaw(db, b, x);
    await sendStaffRow(db, b, x, provider);
    const beforeY = provider.calls.length;

    r.status = "failed";
    await mirror(db, s, p, [r]);
    await decideRaw(db, b, y);
    const xDelivery = await noticeById(db, x.notice_id);
    const yDelivery = await noticeById(db, y.notice_id);
    eq([xDelivery.state, yDelivery.state, yDelivery.reason], ["accepted", "obsolete", null],
      "X was accepted and Y became obsolete against the failed mirror in the same pass");
    eq([provider.calls.length, callsFor(provider, y.notice_id)], [beforeY, 0], "Y made no provider call");

    r.status = "succeeded";
    await mirror(db, s, p, [r]);
    await endRaw(db, b.claim_id);
    const sightingsAfterFlap = await refundSightings(db, r);
    eq(sightingsAfterFlap.length, horizon + 1, "the complete flap added no sighting");
    eq(sightingsAfterFlap, sightingsBeforeFlap, "the latest sighting is still the original succeeded sighting");

    await step(db, s, { provider });
    const items = await recoveryItems(db, r);
    const replacement = items.find((row) => row.id !== first.id);
    eq([items.length, replacement?.decision, Number(replacement?.observed_seq), (await refundSightings(db, r)).length],
      [2, "live", horizon + 2, horizon + 2], "the open obligation alone raised one live replacement and one sighting");
    eq((await deliveries(db, "occurrence_id = $1", [replacement?.id ?? first.id]))
      .map((row) => `${row.recipient_address}:${row.state}`).sort(), recipients.map((address) => `${address}:accepted`),
    "each intended recipient has one accepted replacement delivery");
    eq(provider.calls.slice(beforeY).map((call) => call.envelope.to).sort(), recipients,
      "the replacement made one provider call per intended recipient");
    eq(provider.calls.slice(beforeRecovery).map((call) => call.envelope.to).sort(), [...recipients, x.address].sort(),
      "X received the original and replacement recoveries and Y received only the replacement");

    for (let i = 0; i < 3; i++) await step(db, s, { provider });
    eq([(await refundSightings(db, r)).length, (await recoveryItems(db, r)).length, provider.calls.length, custCalls(provider)],
      [horizon + 2, 2, beforeY + 2, customerBefore], "later scans add no sightings, recoveries, or provider calls, including customer calls");
    eq((await recoveryOwed(db, r)).map((row) => Number(row.observed_seq)), [horizon], "the original obligation remains stored");
  }
});

group("kk7_duplicate_destination_siblings", async (db) => {
  const s = await scene2(db);
  const gm = await s.w.user("gm", { email: "issuer-duplicate@example.test" });
  for (const flap of [true, false]) {
    const f = await flapFixture(db, s, { accepted: false, gm });
    const b = await beginRaw(db);
    const noticeRows = b.rows.filter((row) => row.kind === "staff_reversal" && row.refund_id === f.r.id);
    eq(noticeRows.length, 2, "the recovery has two frozen recipient users");
    const [first, second] = noticeRows;
    await decideRaw(db, b, first);
    if (!flap) await sendStaffRow(db, b, first, f.provider);
    await db.query("update public.users set email = 'temporary-dedup-move@example.test' where id = $1", [first.principal]);
    await db.query("update public.users set email = $2 where id = $1", [second.principal, first.address]);
    await decideRaw(db, b, second);
    await db.query("update public.users set email = $2 where id = $1", [second.principal, second.address]);
    await db.query("update public.users set email = $2 where id = $1", [first.principal, first.address]);
    await endRaw(db, b.claim_id);
    const siblings = await deliveries(db, "occurrence_id = $1", [f.first.id]);
    eq(siblings.find((row) => row.id === second.notice_id)?.reason, "duplicate_destination",
      "the second decided delivery is obsolete because the sibling already froze the mailbox");
    if (flap) {
      eq(await proveFlapReplacement(db, s, f, ["issuer-duplicate@example.test", "mgr@example.test"]),
        ["obsolete", "obsolete"], "a flap obsoletes the only surviving sibling, so one replacement is raised");
    } else {
      for (let i = 0; i < 3; i++) await step(db, s, { provider: f.provider });
      eq([(await recoveryOwed(db, f.r)).length, (await refundSightings(db, f.r)).length, (await recoveryItems(db, f.r)).length],
        [1, f.horizon + 1, 1], "an accepted delivery with only a duplicate-destination sibling closes the obligation");
    }
  }
});

// @@GROUPS-END@@

// ── the dispatch ────────────────────────────────────────────────────────────────────────────────────────────
const stageAt = process.argv.indexOf("--stage");
if (stageAt !== -1) {
  const stage = process.argv[stageAt + 1];
  if (stage !== "0362" && stage !== "0364") throw new Error("--stage must be 0362 or 0364");
  process.env.REFUND_HARNESS_STAGE = stage;
}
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
else console.log(`PASS 0362: ${checks} checks in ${picked.length} groups (PGlite, one fresh database per group, the REAL 0357 -> 0358 -> 0359 -> 0362${process.env.REFUND_HARNESS_STAGE === "0364" ? " -> 0364, STAGE 0364" : ""})`);
