/**
 * Scenario toolkit for the 0362 proofs (refund Part B2), over scripts/sql-harness-0362-lib.mjs. SYNTHETIC ROWS ONLY.
 * No network, no key, no email: the "provider" here is a key-aware fake that counts calls and accepted messages.
 *
 * TIME. 0362 reads clock_timestamp() like 0359. `elapse2(db, '31 minutes')` moves EVERY stored instant of B1's and
 * B2's tables back by that much (row triggers off), so the database is what it would be that much later.
 *
 * THE WORKER. `pass(db, ctx)` drives ONE notices pass through the REAL functions in the order the app does
 * (lib/catering/refund-notices.ts): _begin -> per row decide / a B1 read through 0359's real F5 / F6 / begin_io ->
 * the fake provider -> settle -> _end. Stripe's side is `ctx.stripe` (payment id -> the refund objects a read
 * retrieves); env is `ctx.env`.
 */
import { createHash, randomUUID } from "node:crypto";
import { one, rows } from "./sql-harness-0359-lib.mjs";
import { rpc, world, ownerOf, listsOf, read, elapse } from "./sql-harness-0359-kit.mjs";

export { rpc, ownerOf, listsOf, read };

/** Fixture writes with row triggers off (the owner standing in for main / B1 state a test needs). */
export const fx = async (db, sql, params = []) => {
  await db.exec("set session_replication_role = replica");
  try { return await db.query(sql, params); } finally { await db.exec("set session_replication_role = origin"); }
};

const B2_TIMES = {
  catering_refund_notice_control: ["on_since", "transitioned_at", "lease_until", "last_claim_at", "last_pass_ended_at", "last_observe_at"],
  catering_refund_notice_occurrences: ["observed_at", "trigger_at", "created_at"],
  catering_refund_notices: ["policy_decided_at", "recipient_decided_at", "first_success_seen_at", "send_not_before", "first_evaluated_at",
    "last_evaluated_at", "lease_until", "first_io_at", "io_cutoff_at", "created_at", "settled_at"],
};
/** Make `interval` pass for B1's AND B2's stored instants. */
export async function elapse2(db, interval) {
  await elapse(db, interval);
  // The old-file comparison uses the same harness before this column existed.
  const { has_offer_stamp } = await one(db, `select exists (
    select from information_schema.columns where table_schema = 'public'
      and table_name = 'catering_refund_notices' and column_name = 'first_offered_at'
  ) as has_offer_stamp`);
  await db.exec("set session_replication_role = replica");
  try {
    for (const [table, cols] of Object.entries(B2_TIMES)) {
      const times = table === "catering_refund_notices" && has_offer_stamp ? [...cols, "first_offered_at"] : cols;
      await db.query(`update public.${table} set ${times.map((c) => `${c} = ${c} - $1::interval`).join(", ")}`, [interval]);
    }
  } finally {
    await db.exec("set session_replication_role = origin");
  }
}

let un = 0;
/** B1's world plus what B2 reads: staff with addresses and languages, customers, leads with an assignee. */
export async function world2(db) {
  const w = await world(db);
  await db.query("update public.locations set name = 'Shop ' || code");
  const user = async (role, { member = w.shop, active = true, memberActive = true, email = `staff${++un}@example.test`, language = "en", name = `Staff ${un}`, createdAgo = null } = {}) => {
    const id = await w.user(role, { member, active, memberActive });
    await db.query("update public.users set email = $2, language = $3, name = $4, created_at = now() - coalesce($5::interval, interval '0') where id = $1",
      [id, email, language, name, createdAgo]);
    return id;
  };
  const customer = async ({ email = `customer${++un}@example.test`, active = true, contact = "Pat Example" } = {}) =>
    (await one(db, "insert into public.catering_customers (name, email, active, contact_person) values ('Synthetic Co', $1, $2, $3) returning id",
      [email, active, contact])).id;
  const lead = async ({ assignee = null, shop = w.shop, contact = "Synthetic lead" } = {}) =>
    (await one(db, "insert into public.catering_pipeline (contact_name, stage, location_id, assigned_to) values ($1, 'confirmed', $2, $3) returning id",
      [contact, shop, assignee])).id;
  const quote = async ({ shop = w.shop, root = null, customer: cust = null, pipeline = null, eventDate = "2026-12-24" } = {}) =>
    (await one(db, `insert into public.catering_quotes (location_id, version, status, root_id, customer_id, pipeline_id, event_date)
                    values ($1, 1, 'accepted', $2, $3, $4, $5) returning id`, [shop, root, cust, pipeline, eventDate])).id;
  const pay = async (quoteId, kind, amount, opts = {}) => {
    const p = await w.pay(quoteId, kind, amount, opts);
    if (opts.customer !== undefined) await db.query("update public.catering_payments set customer_id = $2 where id = $1", [p.id, opts.customer]);
    return p;
  };
  return { ...w, user, customer, lead, quote, pay };
}

/** The operator statement. */
export const noticesSet = (db, on) => rpc(db, "catering_refund_notices_set", [on]);
/** report_settings.digest_delivery_mode, written as the reports page writes it (a JSON string), or any raw jsonb. */
export const setMode = (db, mode, { raw = false } = {}) =>
  raw ? db.query("update public.report_settings set value = $1::jsonb where key = 'digest_delivery_mode'", [mode])
      : db.query("update public.report_settings set value = to_jsonb($1::text) where key = 'digest_delivery_mode'", [mode]);

export const occurrences = (db, where = "true", params = []) =>
  rows(db, `select * from public.catering_refund_notice_occurrences where ${where} order by created_at, kind, occurrence_key`, params);
export const deliveries = (db, where = "true", params = []) =>
  rows(db, `select * from public.catering_refund_notices where ${where} order by created_at, kind, recipient_key`, params);
export const control = (db) => one(db, "select * from public.catering_refund_notice_control");

/** The fake provider (Resend's shape, B2-11): `{ id }` accepted, `{ error, code }` refused. Key-aware. */
export function fakeProvider({ answer = () => "accept" } = {}) {
  const calls = [];
  const accepted = new Map();
  return {
    calls, accepted,
    async send(envelope, key) {
      calls.push({ envelope, key });
      if (accepted.has(key)) return { id: accepted.get(key) };
      const a = typeof answer === "function" ? answer({ envelope, key, n: calls.length }) : answer;
      if (a === "accept") { const id = `msg_${calls.length}`; accepted.set(key, id); return { id }; }
      if (a === "refuse") return { error: "bad", code: "validation_error" };
      if (a === "conflict") return { error: "conflict", code: "invalid_idempotent_request" };
      if (a === "hang") return { hung: true };
      return { error: "server", code: "application_error" };
    },
  };
}
export const providerFp = (key = "re_test_key") => createHash("sha256").update(`co-ops:resend:${key}`, "utf8").digest("hex").slice(0, 16);

/** The env decision the worker makes on the EXACT address (refundNoticeDelivery / refundStaffDelivery, TS twins). */
export function envOutcome(row, env = {}) {
  if (row.kind === "customer_receipt" || row.kind === "customer_reversal") {
    const list = (env.CATERING_REFUND_EMAIL_ALLOWLIST ?? "").trim();
    if (!row.address) return "open"; // the payer outcome decides in SQL first (B2-10)
    if (list === "") return "allowlist_closed";
    if (list !== "*" && !list.split(",").map((s) => s.trim().toLowerCase()).includes(row.address)) return "not_allowlisted";
    return "open";
  }
  return env.CATERING_REFUND_STAFF_EMAIL === "1" ? "open" : "staff_email_off";
}

/** The envelope the worker renders (content is the renderer's job; the SQL checks only its addressing). */
export function envelopeFor(row, { from = "Shop <noreply@example.test>", replyTo = null, to = row.address } = {}) {
  return { to, from, reply_to: replyTo, subject: `notice ${row.kind}`, html: `<p>${row.kind}</p>`, text: row.kind };
}

/**
 * ONE notices pass through the real functions. ctx: { env, stripe: Map(paymentId -> refunds[]), payments: Map(id -> p),
 * provider, from, replyTo, providerKey, maintenance, limit, tamper(row, stage) }. Returns what happened, per row.
 */
export async function pass(db, ctx = {}) {
  const env = ctx.env ?? { CATERING_REFUND_EMAIL_ALLOWLIST: "*", CATERING_REFUND_STAFF_EMAIL: "1" };
  const provider = ctx.provider ?? fakeProvider();
  const pfp = providerFp(ctx.providerKey ?? "re_test_key");
  const b = await rpc(db, "catering_refund_notice_begin", [ctx.limit ?? 50, ctx.maintenance ?? false]);
  const out = { begin: b, rows: [], sent: 0, provider };
  if (!b.claimed) return out;
  for (let row of b.rows) {
    const log = { id: row.notice_id, kind: row.kind, steps: [] };
    out.rows.push(log);
    if (!row.decided && (row.state === "new" || row.state === "deferred")) {
      const outcome = ctx.decideOutcome?.(row) ?? envOutcome(row, env);
      if (ctx.tamper) await ctx.tamper(row, "before_decide");
      const d = await rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, row.address_fp ?? null, row.principal ?? null, outcome]);
      log.steps.push(["decide", d]);
      if (d.result !== "decided" || d.state !== "scheduled" || row.kind === "customer_receipt") continue;
      row = { ...row, state: "scheduled", decided: true }; // as the app's worker: decide froze exactly this address
    }
    if (!["scheduled", "deferred", "possibly_sent"].includes(row.state)) continue;
    let token = null;
    if (row.kind === "customer_receipt" || row.kind === "customer_reversal") {
      const p = ctx.payments?.get(row.payment_id);
      if (!p) { log.steps.push(["no_payment_fixture"]); continue; }
      const r = await read(db, p, { refunds: ctx.stripe?.get(p.id) ?? [] , ...(ctx.readOptions?.(p) ?? {}) });
      log.steps.push(["read", r.result]);
      if (r.result !== "complete") {
        if (row.state !== "possibly_sent") log.steps.push(["decide", await rpc(db, "catering_refund_notice_decide", [row.notice_id, b.claim_id, null, null, "read_incomplete"])]);
        continue;
      }
      token = r.read_token;
    }
    if (ctx.tamper) await ctx.tamper(row, "before_begin_io");
    const outcome = ctx.ioOutcome?.(row) ?? envOutcome({ ...row, address: row.address }, env);
    const retry = row.state === "possibly_sent";
    const envelope = retry && !ctx.rerenderRetry ? row.envelope : envelopeFor(row, { from: ctx.from, replyTo: ctx.replyTo });
    const to = retry ? row.sent_to : row.address;
    const io = await rpc(db, "catering_refund_notice_begin_io", [row.notice_id, b.claim_id, token, outcome, to,
      JSON.stringify(envelope), ctx.from ?? envelope?.from ?? null, ctx.replyTo !== undefined ? ctx.replyTo : (envelope?.reply_to ?? null), ctx.providerFpOverride ?? pfp,
      ctx.sentenceKey?.(row) ?? row.sentence_key ?? null]);
    log.steps.push(["begin_io", io]);
    if (io.result !== "go") continue;
    if (ctx.tamper) await ctx.tamper(row, "after_go");
    const answer = await provider.send(io.envelope ?? envelope, io.idempotency_key);
    log.steps.push(["provider", answer]);
    if (answer.hung) continue; // the wait limit: uncertain, nothing recorded
    let outcomeSettle = "uncertain";
    if (answer.id) outcomeSettle = "accepted";
    else if (answer.code === "invalid_idempotent_request") outcomeSettle = "conflict";
    else if (answer.code === "validation_error") outcomeSettle = "refused";
    if (ctx.tamper) await ctx.tamper(row, "before_settle");
    const s = await rpc(db, "catering_refund_notice_settle", [row.notice_id, b.claim_id, outcomeSettle, answer.id ?? null, answer.code ?? null]);
    log.steps.push(["settle", s]);
    if (s.result === "accepted") out.sent++;
  }
  if (!ctx.skipEnd) out.end = await rpc(db, "catering_refund_notice_end", [b.claim_id, JSON.stringify({ rows: b.rows.length, sent: out.sent })]);
  return out;
}

/** A refund object as Stripe hands it over (0359 kit refundOf's shape), with an explicit id. */
let rid = 0;
export const refund = (p, amount, { id = `re_b2x${++rid}${randomUUID().slice(0, 6)}`, status = "succeeded", created = Math.floor(Date.now() / 1000) + 5, request = null } = {}) =>
  ({ id, amount, currency: "usd", payment_intent: p.pi, charge: p.charge, status, created, request_id: request });

/** A whole B2 scene: notices ON and live, one shop with a payer, an assigned lead, a catering manager, one paid payment. */
export async function scene2(db, { on = true, mode = "live", observe = true, payerEmail, contactUser = true } = {}) {
  const { observing } = await import("./sql-harness-0359-kit.mjs");
  const w = await world2(db);
  const owner = await w.user("owner", { member: null, email: "owner@example.test" });
  const mgr = await w.user("catering_mgr", { email: "mgr@example.test", createdAgo: "300 days" });
  const lead = await w.lead({ assignee: contactUser ? mgr : null });
  const cust = await w.customer(payerEmail ? { email: payerEmail } : {});
  const q = await w.quote({ customer: cust, pipeline: lead });
  const p = await w.pay(q, "full", 10000, { customer: cust });
  if (observe) await observing(db);
  if (mode) await setMode(db, mode);
  if (on) await noticesSet(db, true);
  // Refunds created from now on are after on_since (a refund created in the turn-on second is baseline).
  await elapse2(db, "2 seconds");
  return { w, owner, mgr, lead, cust, q, p, payments: new Map([[p.id, p]]), stripe: new Map() };
}

/** B1 mirrors a refund the way a read does (0359's real F5 / F6), then 1 second passes. */
export async function mirror(db, s, p, refunds) {
  s.stripe.set(p.id, refunds);
  const r = await read(db, p, { refunds });
  return r;
}

/** The sweep side, as B1's sweep route calls it. */
export const observe = (db, limit = 500) => rpc(db, "catering_refund_notice_observe", [limit]);
